import type { EngineInterface, ModelForkResult, Register } from 'claude-code'
import * as W from '../core/warmer.js'
import { scanText, scanDetails } from '../core/format.js'

// Prompts no person typed: they never count as a human turn.
const UNATTENDED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer', 'observer-activity'])
const RETUNE_AFTER_MS = 24 * 3600 * 1000
const REFRESH_MS = 60 * 1000
const TAIL_BYTES = 256 * 1024
const SCAN_TIMEOUT_MS = 10 * 60 * 1000
const KEY_POLICIES = 'policies'
const KEY_ENABLED = 'enabled'
const KEY_LEDGER = 'ledger'
const KEY_DAY = 'day'
const KEY_SCAN_AT = 'scanAt'
const SCAN_LOCK_MS = 10 * 60 * 1000
// Claude Code routed through the Warmy app (or this repository's older proxy), which keeps chats warm itself.
const WARMY_APP = /^https?:\/\/(127\.0\.0\.1|localhost):(879[6-9]|880\d|881[0-6])(\/|$)/

type Timer = { cancel: () => void }
type Ledger = { pings: number; spent: number; rescues: number; saved: number; cold: number }
type Stored = { at: number; trainedAt: string | null; expectedPct: number | null; byTtl: Record<string, unknown> }
type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const dayOf = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` }

function readStored(v: unknown): Stored | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (!o.byTtl || typeof o.byTtl !== 'object') return null
  return { at: num(o.at), trainedAt: typeof o.trainedAt === 'string' ? o.trainedAt : null, expectedPct: typeof o.expectedPct === 'number' ? o.expectedPct : null, byTtl: o.byTtl as Record<string, unknown> }
}

function readLedger(v: unknown): Ledger {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  return { pings: num(o.pings), spent: num(o.spent), rescues: num(o.rescues), saved: num(o.saved), cold: num(o.cold) }
}

type Pending = { usage: Usage | null; done: (u: Usage | null) => void }
type Mod = {
  wanted: boolean
  display: 'band' | 'status'
  chat: ReturnType<typeof W.newChat>
  stored: Stored | null
  enabled: boolean
  interactive: boolean
  hasBand: boolean
  devTtl: number
  devPing: boolean
  agents: Map<string, Pending>
  spawning: Promise<unknown> | null
  lastPing: unknown
  viaApp: boolean
  autoMode: boolean
  ledger: Ledger
  day: { date: string; pings: number }
  timer: Timer | null
  refresh: Timer | null
  inFlight: boolean
  scanning: Promise<string> | null
  /** Bumped whenever the chat moves on (a request, /clear, a resume, a compaction, off): a ping sent before it is stale. */
  gen: number
}

const AGENT_WAIT_MS = 120_000
const active = (m: Mod) => m.wanted && m.enabled && m.interactive && !m.viaApp
const policy = (m: Mod) => W.policyFor(m.stored?.byTtl, m.chat.ttl ?? 3600)

function line(m: Mod, now: number): { state: string; text: string } | null {
  if (!m.wanted || !m.interactive || m.viaApp) return null
  if (m.inFlight) return { state: 'warm', text: 'sending a warm-up' }
  return W.statusLine(m.chat, now)
}

async function paint($: EngineInterface, m: Mod) {
  const now = await $.clock.now()
  const shown = line(m, now)
  if (m.hasBand) $.ui.invalidate('ui.render')
  else $.ui.status(shown ? `warmy · ${shown.text}` : undefined)
  // the countdown moves on its own; redrawing sends no request
  if (shown && !m.refresh) {
    const mine: Timer = $.clock.every(REFRESH_MS, () => { if (m.refresh === mine) void paint($, m) })
    m.refresh = mine
  } else if (!shown && m.refresh) {
    m.refresh.cancel()
    m.refresh = null
  }
}

function disarm(m: Mod) {
  if (m.timer) m.timer.cancel()
  m.timer = null
}

async function arm($: EngineInterface, m: Mod) {
  disarm(m)
  if (active(m)) {
    const at = W.nextCheckAt(m.chat)
    if (at) {
      const now = await $.clock.now()
      const mine: Timer = $.clock.after(Math.max(1000, at - now), () => { if (m.timer === mine) { m.timer = null; void check($, m) } })
      m.timer = mine
    }
  }
  await paint($, m)
}

async function save($: EngineInterface, m: Mod) {
  await $.store.set(KEY_LEDGER, m.ledger)
  await $.store.set(KEY_DAY, m.day)
}

async function today($: EngineInterface, m: Mod, now: number): Promise<number> {
  // other sessions send warm-ups too: the cap is over all of them
  const v = (await $.store.get(KEY_DAY)) as { date?: unknown; pings?: unknown } | undefined
  m.day = v && v.date === dayOf(now) ? { date: dayOf(now), pings: num(v.pings) } : { date: dayOf(now), pings: 0 }
  return m.day.pings
}

async function limits($: EngineInterface, m: Mod) {
  try {
    const rows = (await $.session.usage()).rateLimits
    const week = rows.find(r => r.kind === 'seven_day')?.percentUsed ?? 0
    const hours = rows.find(r => r.kind === 'five_hour')?.percentUsed ?? 0
    return { atLimit: week >= 100 || hours >= 100, nearLimit: week >= W.NEAR_LIMIT_PCT }
  } catch {
    return { atLimit: false, nearLimit: false }
  }
}

async function spend($: EngineInterface, m: Mod, cost: number, now: number) {
  await today($, m, now)
  m.ledger = readLedger(await $.store.get(KEY_LEDGER))
  m.ledger.pings += 1
  m.ledger.spent += cost
  m.day.pings += 1
  await save($, m)
}

// In auto mode $.model.fork does not reuse the conversation's cache (measured, Claude Code 2.1.332): its request
// drops a beta the chat sends, and it writes the conversation again. A forked agent sends the chat's own betas and
// reads it. It leaves a finished task in /tasks; its report is taken, so the chat is told nothing.
async function viaAgent($: EngineInterface, m: Mod): Promise<ModelForkResult> {
  let done: (u: Usage | null) => void = () => undefined
  const answered = new Promise<Usage | null>(resolve => { done = resolve })
  const mine: Pending = { usage: null, done }
  // the agent's first request can start before its id comes back: its turn.step waits for this
  const spawned = $.agent.spawn({ prompt: W.PING_PROMPT, subagentType: 'fork', description: 'Warmy cache keep-alive' })
    .then(r => { if (r.agentId) m.agents.set(r.agentId, mine); return r.agentId })
  m.spawning = spawned.catch(() => undefined)
  const id = await spawned.finally(() => { m.spawning = null })
  if (!id) return { isAnswered: false, reason: 'nothing-to-fork' }
  $.clock.after(AGENT_WAIT_MS, () => done(null))
  const usage = await answered
  m.agents.delete(id)
  return usage ? { isAnswered: true, text: 'ok', usage } : { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
}

// The timer's check: decide with the policy, and send one warm-up when it is expected to pay.
async function check($: EngineInterface, m: Mod, forced = false) {
  if (m.inFlight || (!forced && !active(m))) return
  const g = m.gen
  const now = await $.clock.now()
  if (!forced) {
    const verdict = W.judge(m.chat, policy(m), now, { ...(await limits($, m)), pingsToday: await today($, m, now) })
    if (g !== m.gen) return
    W.applyJudgement(m.chat, verdict)
    if (verdict.action !== 'ping') return paint($, m)
  }
  m.inFlight = true
  await paint($, m)
  const sent = await (m.autoMode ? viaAgent($, m) : $.model.fork({ prompt: W.PING_PROMPT })).then(reply => ({ reply }), (err: unknown) => ({ err }))
  m.inFlight = false
  const at = await $.clock.now()
  const usage: Usage | null = 'reply' in sent && sent.reply && 'usage' in sent.reply && sent.reply.usage ? sent.reply.usage : null
  m.lastPing = 'err' in sent ? { error: String(sent.err) } : sent.reply
  const read = usage !== null && usage.cache_read_input_tokens + usage.cache_creation_input_tokens > 0
  if (g !== m.gen) {
    // the chat moved on while the ping was out: it is billed, and whoever moved the chat armed it again
    if (usage && read) await spend($, m, W.pingCost(m.chat.model, usage, m.chat.ttl ?? 3600), at)
    return paint($, m)
  }
  if ('err' in sent) {
    m.chat.phase = 'failed'
    m.chat.why = `warm-up failed: ${sent.err instanceof Error ? sent.err.message : String(sent.err)}`
  } else if (usage && read) {
    const { warm, cost } = W.pingAnswered(m.chat, now, usage)
    await spend($, m, cost, at)
    if (warm) return arm($, m)
  } else if (sent.reply.isAnswered === false && sent.reply.reason === 'nothing-to-fork') {
    // a restarted process has no conversation to fork until its first turn
    m.chat.canFork = false
    m.chat.phase = 'let-go'
    m.chat.why = 'waiting for your next message'
    return paint($, m)
  } else if (sent.reply.isAnswered === false && sent.reply.reason === 'api-error') {
    const wait = W.pingFailed(m.chat, at, sent.reply.status)
    if (wait) {
      const mine: Timer = $.clock.after(wait, () => { if (m.timer === mine) { m.timer = null; void check($, m) } })
      m.timer = mine
      return paint($, m)
    }
  } else {
    m.chat.phase = 'failed'
    m.chat.why = sent.reply.isAnswered === false && sent.reply.reason === 'aborted' ? 'warm-up interrupted' : 'warm-up failed: the reply reported no cache use'
  }
  // warming stopped for a reason the person should see even when the band is not on screen
  $.ui.log(`${m.chat.why}. This chat is no longer being warmed; your next message starts it again.`)
  return paint($, m)
}

async function detectTtl($: EngineInterface, m: Mod) {
  if (m.devTtl) { m.chat.ttl = m.devTtl; return }
  try {
    const { transcriptPath } = await $.session.info()
    if (!transcriptPath) return
    const { size } = await $.fs.stat(transcriptPath)
    const offset = Math.max(0, size - TAIL_BYTES)
    const ttl = W.ttlFromTranscript(await $.fs.read(transcriptPath, { offset, length: size - offset }))
    if (ttl) m.chat.ttl = ttl
  } catch {
    // no transcript to read: the lifetime stays unknown and nothing is sent
  }
}

function startOver(m: Mod, sid: string) {
  m.gen++
  disarm(m)
  const paused = m.chat.phase === 'paused'
  m.chat = W.newChat(sid)
  if (paused || !m.enabled) m.chat.phase = 'paused'
}

// Runs the scan (a Node script of this plugin, reading the transcripts on this machine) and keeps the policy it fitted.
async function runScan($: EngineInterface, m: Mod, details: boolean): Promise<string> {
  const script = `${$.plugin.root}/bin/warmy-scan.mjs`
  let failure = 'Node.js 18 or later was not found on PATH.'
  for (const exe of ['node', 'bun']) {
    let ran
    try {
      ran = await $.process.run([exe, script, '--json'], { timeoutMs: SCAN_TIMEOUT_MS })
    } catch {
      continue
    }
    if (ran.exitCode !== 0) { failure = ran.stderr.trim().split('\n').pop() || `${exe} exited with ${ran.exitCode}`; continue }
    let r
    try { r = JSON.parse(ran.stdout) } catch { failure = 'the scan printed no result'; continue }
    if (r.policies && typeof r.policies === 'object') {
      m.stored = { at: await $.clock.now(), trainedAt: r.trained ? (typeof r.trainedAt === 'string' ? r.trainedAt : null) : null, expectedPct: r.trained && typeof r.pctOfUsage === 'number' ? r.pctOfUsage : null, byTtl: r.trained ? r.policies : {} }
      await $.store.set(KEY_POLICIES, m.stored)
    }
    return scanText(r) + (details ? '\n\n' + scanDetails(r) : '')
  }
  return `The scan needs Node.js to read your history: ${failure}`
}

function scanOnce($: EngineInterface, m: Mod, details: boolean): Promise<string> {
  if (!m.scanning) m.scanning = runScan($, m, details).finally(() => { m.scanning = null })
  return m.scanning
}

export const register: Register = (on, options) => {
  const m: Mod = {
    wanted: options.warming !== 'off',
    display: options.display === 'status' ? 'status' : 'band',
    chat: W.newChat(),
    stored: null,
    enabled: true,
    interactive: false,
    hasBand: false,
    devTtl: 0,
    devPing: false,
    agents: new Map(),
    spawning: null,
    lastPing: null,
    viaApp: false,
    autoMode: false,
    ledger: readLedger(null),
    day: { date: '', pings: 0 },
    timer: null,
    refresh: null,
    inFlight: false,
    scanning: null,
    gen: 0,
  }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    if (!m.hasBand || e.props.hasSurvey) return rest
    const shown = line(m, await $.clock.now())
    if (!shown) return rest
    const color = shown.state === 'warm' ? 'success' : shown.state === 'failed' ? 'error' : shown.state === 'cold' ? 'warning' : undefined
    const { Box, Text } = $.ui.resolve(e)
    return Box({ flexDirection: 'column', children: [
      rest,
      Box({ flexDirection: 'row', children: [
        Text({ color, bold: true, children: ['warmy'] }),
        Text({ children: [` · ${shown.text}`] }),
      ] }),
    ] })
  })

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    m.interactive = e.isInteractive
    m.hasBand = m.display === 'band' && (e.surface === 'terminal' || e.surface === 'desktop')
    m.devTtl = Math.max(0, Number(await $.env.get('WARMY_DEV_TTL_S')) || 0)
    m.devPing = (await $.env.get('WARMY_DEV_PING')) === '1'
    m.viaApp = WARMY_APP.test(String((await $.env.get('ANTHROPIC_BASE_URL')) ?? ''))
    m.stored = readStored(await $.store.get(KEY_POLICIES))
    m.enabled = (await $.store.get(KEY_ENABLED)) !== false
    m.ledger = readLedger(await $.store.get(KEY_LEDGER))
    startOver(m, await $.session.id())
    await $.command.register({ name: 'warmy-scan', description: 'How much more Claude the same plan would give you with warm-ups, replayed on your last 14 days (read-only, local)', argumentHint: '[details]', immediate: true })
    await $.command.register({ name: 'warmy', description: 'What Warmy is doing for this chat; on or off to switch warming', argumentHint: '[on | off]', immediate: true })
    // the policy learns from your history once a day, in the background
    const now = await $.clock.now()
    if (active(m) && (!m.stored || now - m.stored.at > RETUNE_AFTER_MS) && now - num(await $.store.get(KEY_SCAN_AT)) > SCAN_LOCK_MS) {
      // several sessions opening together: one of them reads the history
      await $.store.set(KEY_SCAN_AT, now)
      void scanOnce($, m, false).catch(() => undefined)
    }
    await paint($, m)
    return r
  })

  on('session.end', async ($, e, next) => {
    if ((e.reason === 'clear' || e.reason === 'resume') && e.sessionId === m.chat.sid) { startOver(m, ''); await paint($, m) }
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    const sid = await $.session.id()
    m.autoMode = e.permission_mode === 'auto'
    if (sid !== m.chat.sid || e.source === 'clear') startOver(m, sid)
    if (e.source === 'resume' || e.source === 'fork') {
      W.resumed(m.chat, e, await $.clock.now())
      await detectTtl($, m)
      await arm($, m)
    } else await paint($, m)
    return r
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    if (!e.agent_id) m.autoMode = e.permission_mode === 'auto'
    return next(e)
  })

  on('classic.Stop', async ($, e, next) => {
    if (!e.agent_id && m.autoMode !== (e.permission_mode === 'auto')) { m.autoMode = !m.autoMode; await paint($, m) }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (!UNATTENDED.has(e.origin.kind) && e.isMeta !== true && e.command === undefined) W.personSpoke(m.chat, await $.clock.now())
    return next(e)
  })

  on('agent.report', async ($, e, next) => {
    const mine = m.agents.get(e.agentId)
    if (!mine) return next(e)
    mine.done(mine.usage)
    return { consumed: 'a cache keep-alive has nothing to report' }
  })

  on('tool.call', async ($, e, next) => (e.agentId && m.agents.has(e.agentId) ? { deny: 'A cache keep-alive runs no tools.' } : next(e)))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId && m.spawning) await Promise.race([m.spawning, $.clock.sleep(2000)])
    const mine = e.agentId ? m.agents.get(e.agentId) : undefined
    if (mine) {
      const r = yield* next(e)
      if (r.usage) mine.usage = mine.usage ? { input_tokens: mine.usage.input_tokens + r.usage.input_tokens, output_tokens: mine.usage.output_tokens + r.usage.output_tokens, cache_read_input_tokens: mine.usage.cache_read_input_tokens + r.usage.cache_read_input_tokens, cache_creation_input_tokens: mine.usage.cache_creation_input_tokens + r.usage.cache_creation_input_tokens } : r.usage
      return r
    }
    if (e.agentId) return yield* next(e)
    const sid = await $.session.id()
    if (sid !== m.chat.sid) startOver(m, sid)
    m.gen++
    disarm(m)
    const back = W.requestSent(m.chat, await $.clock.now())
    const g = m.gen
    const r = yield* next(e)
    if (g !== m.gen || !r.usage) return r
    W.responseRead(m.chat, r.usage)
    if (back && m.chat.ttl) {
      const was = W.judgeReturn(back, r.usage, policy(m), m.chat.ttl)
      if (was.kind !== 'none') {
        m.ledger = readLedger(await $.store.get(KEY_LEDGER))
        if (was.kind === 'rescue') { m.ledger.rescues += 1; m.ledger.saved += was.saved } else m.ledger.cold += 1
        await $.store.set(KEY_LEDGER, m.ledger)
      }
    }
    // a turn can wait an hour on a tool: the chat is watched from each request, not only from the turn's end
    if (g === m.gen) await arm($, m)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    const g = m.gen
    W.turnDone(m.chat, await $.clock.now())
    await detectTtl($, m)
    if (g === m.gen) await arm($, m)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && r.skip === undefined) {
      m.gen++
      disarm(m)
      W.compacted(m.chat)
      await paint($, m)
    }
    return r
  })

  on('command.run', { command: 'warmy-scan' }, async ($, e) => {
    return { text: await scanOnce($, m, /\bdetails\b/.test(e.args)), isTextDisplayOnly: true }
  })

  on('command.run', { command: 'warmy' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const now = await $.clock.now()
    if (arg === 'off' || arg === 'on') {
      m.enabled = arg === 'on'
      await $.store.set(KEY_ENABLED, m.enabled)
      m.gen++
      m.chat.phase = m.enabled ? 'new' : 'paused'
      m.chat.why = ''
      await arm($, m)
      return { text: m.enabled ? 'Warming is on.' : 'Warming is off in every session. /warmy on brings it back.', isTextDisplayOnly: true }
    }
    if (arg === 'ping' && m.devPing) {
      // development only (WARMY_DEV_PING=1): one warm-up now, whatever the policy says, and the raw reply
      await check($, m, true)
      return { text: JSON.stringify(m.lastPing, null, 1), isTextDisplayOnly: true }
    }
    if (arg !== '' && arg !== 'status') return { text: 'Usage: /warmy, /warmy on, /warmy off', isTextDisplayOnly: true }
    if (m.viaApp) return { text: 'The Warmy app is keeping this chat warm. The plugin sends nothing while the app is connected.', isTextDisplayOnly: true }
    m.ledger = readLedger(await $.store.get(KEY_LEDGER))
    const text = W.card(m.chat, policy(m), now, { ledger: m.ledger, today: await today($, m, now), trainedAt: m.stored?.trainedAt ?? null, expectedPct: m.stored?.expectedPct ?? null, enabled: m.wanted && m.enabled })
    return { text, isTextDisplayOnly: true }
  })
}
