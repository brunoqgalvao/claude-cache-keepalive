// The hooks module against the engine's own test kit (`claude plugin test .`): a mock clock, a mock store and a
// fork that answers from a script, so each test decides what the cache looked like. No request leaves the machine.
// The shape of the world beneath the mod follows cache-tax's tests (MIT, Karan Bansal).
import { expect, mock, test, tier } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { CommandRunInput, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, SessionStartInput, TurnCompleteInput, TurnUsage } from 'claude-code'

tier('user')

type Engine = Parameters<TestBody>[0]
const MIN = 60 * 1000
const START = Date.UTC(2026, 10, 20, 15, 0, 0)
const session: SessionStartInput = { surface: null, isInteractive: true, cwd: '/work' }
const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({ input_tokens: 4, output_tokens: 600, cache_read_input_tokens: 148_000, cache_creation_input_tokens: 2_000, model: 'claude-opus-5-5', ...over })
const run = (command: 'warmy' | 'warmy-scan', args = ''): CommandRunInput => ({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })
const bandProps: RenderPropsOf['AbovePrompt'] = { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 75, scroll: { offset: 0, bodyRows: 10 }, view: {} }

type ForkAnswer = ModelForkResult | { read: number; write?: number }
type Opts = {
  store?: Record<string, unknown>
  steps?: Array<TurnUsage | null>
  sid?: () => string
  tail?: string | null
  rateLimits?: Array<{ kind: string; percentUsed: number }>
  scan?: { exitCode: number; stdout: string; stderr?: string } | null
  env?: Record<string, string>
  forkGate?: () => Promise<void>
}
const line = (h1: number, m5: number) => `{"message":{"usage":{"cache_creation":{"ephemeral_5m_input_tokens":${m5},"ephemeral_1h_input_tokens":${h1}}}},"type":"assistant"}\n`
const HOUR_TAIL = line(2000, 0)

// A policy that warms a 150k chat for its first two idle hours and then lets go.
const p = [0.5, 0.4, 0.02, 0.02]
const learned = (rows = p) => ({
  at: START, trainedAt: '2026-11-20T15:00:00Z', expectedPct: 8.4,
  byTtl: { 3600: { mode: 'hazard', max_idle_s: 86400, min_prompt_tokens: 20000, daily_cap: 100, shared_floor_tokens: 30000,
    hazard: { size_edges: [20000, 80000, 200000, 500000], step_s: 3540, p: [rows, rows, rows, rows], lookahead: true } } },
})

function world(on: On, forkAnswers: ForkAnswer[], opts: Opts = {}) {
  const store = new Map<string, unknown>(Object.entries(opts.store ?? { policies: learned() }))
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  const forks: string[] = []
  const status: Array<string | undefined> = []
  const logs: string[] = []
  const ran: string[][] = []
  on('env.get', ($, e) => ({ value: opts.env?.[e.name] }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: opts.sid?.() ?? 'S1' }))
  on('session.info', () => ({ value: { transcriptPath: opts.tail === null ? '' : '/t/S1.jsonl' } as never }))
  on('session.usage', () => ({ value: { startedAt: START, context: { window: 1_000_000, tokens: 150_000 }, rateLimits: opts.rateLimits ?? [] } }))
  on('fs.stat', () => ({ value: { kind: 'file' as const, size: (opts.tail ?? HOUR_TAIL).length, mtimeMs: 0, isLink: false } }))
  on('fs.read', () => ({ value: opts.tail ?? HOUR_TAIL }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) {
    const u = opts.steps?.length ? opts.steps.shift() ?? null : usage()
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: u }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: u }
  })
  on('prompt.submit', ($, e) => ({ text: e.text }))
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('classic.SessionStart', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: [''] }))
  on('process.run', ($, e) => {
    ran.push([...e.argv])
    if (opts.scan === null) throw new Error('spawn ENOENT')
    const s = opts.scan ?? { exitCode: 0, stdout: JSON.stringify({ state: 'notEnoughHistory', daysOfHistory: 2, policies: {}, trained: false }) }
    return { value: { exitCode: s.exitCode, stdout: s.stdout, stderr: s.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } as never }
  })
  on('model.fork', async ($, e) => {
    forks.push(e.prompt)
    if (opts.forkGate) await opts.forkGate()
    const a = forkAnswers.shift() ?? { read: 150_000 }
    if ('isAnswered' in a) return { value: a }
    const value: ModelForkResult = { isAnswered: true, text: 'ok', usage: { input_tokens: 6, output_tokens: 4, cache_read_input_tokens: a.read, cache_creation_input_tokens: a.write ?? 300 } }
    return { value }
  })
  return { forks, status, logs, ran, store }
}

let turns = 0
// One turn a person typed: the message, its request, the answer.
async function say($: Engine, text = 'next') {
  const turnId = 't' + ++turns
  await $.prompt.submit(prompt(text))
  for await (const c of $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', messageCount: 3 })) void c
  const done: TurnCompleteInput = { answer: 'ok', durationMs: 1000, isAborted: false, turnId, reason: 'answer', usage: usage() }
  await $.turn.complete(done)
}
// Two messages a minute apart: a chat someone talks to, last request at START + 1 min.
async function chat($: Engine, clock: { advance: (ms: number) => Promise<void> }) {
  await say($, 'first')
  await clock.advance(MIN)
  await say($, 'second')
}

test('warms by itself: no command, one fork a minute before the hour ends', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(58 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.status.at(-1)).toMatch(/^warmy · warm until \d\d:\d\d · next check in 1 min$/)
  await clock.advance(MIN)
  expect(w.forks).toEqual(['Cache keep-alive, not a question. Reply with only: ok'])
  expect(w.status.at(-1)).toMatch(/^warmy · warmed \d\d:\d\d \(read 150k\) · next check in 59 min$/)
  expect(w.store.get('day')).toEqual({ date: '2026-11-20', pings: 1 })
  expect((w.store.get('ledger') as { pings: number }).pings).toBe(1)
})

test('stops when it stops paying: two warm hours, then the chat is let go and nothing more is sent', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(2)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(2)
  expect(w.status.at(-1)).toBe('warmy · not warming: another warm-up would not pay (after 2 warm-ups)')
  await clock.advance(10 * 60 * MIN)
  expect(w.forks.length).toBe(2)
})

test('a comeback found warm is counted with what it saved, and the next break is warmed again', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN + 20 * MIN)
  expect(w.forks.length).toBe(1)
  await say($, 'back after 79 minutes')
  const ledger = w.store.get('ledger') as { rescues: number; saved: number; cold: number }
  expect(ledger.rescues).toBe(1)
  expect(ledger.cold).toBe(0)
  expect(Math.round(ledger.saved)).toBe(Math.round((2 - 0.05) * (0.98 * 150_004 - 30_000)))
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(2)
})

test('a one-message chat, a subagent and a headless run are never warmed', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await say($, 'only one')
  for await (const c of $.turn.step({ turnId: 'sub', index: 0, model: 'claude-opus-5-5', messageCount: 3, agentId: 'a1' })) void c
  await clock.advance(3 * 60 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.status.filter(Boolean)).toEqual([])
})

test('headless sessions send nothing', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start({ ...session, isInteractive: false })
  await chat($, clock)
  await clock.advance(3 * 60 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.ran.length).toBe(0)
})

test('/clear: the old chat is dropped, the new one is warmed with no command', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  let sid = 'S1'
  const w = world(on, [], { sid: () => sid })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(30 * MIN)
  await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { kind: 'none' } as never })
  sid = 'S2'
  await $.classic.SessionStart({ source: 'clear' } as never)
  await clock.advance(40 * MIN)
  expect(w.forks.length).toBe(0)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
})

test('after a restart: nothing is sent before the next message, then warming goes on by itself', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await $.classic.SessionStart({ source: 'resume', context_tokens: 150_000, seconds_since_last_response: 20 * 60, model: 'claude-opus-5-5' } as never)
  expect(w.status.at(-1)).toBe(undefined)
  await clock.advance(39 * MIN)
  expect(w.forks.length).toBe(0)
  await say($, 'back')
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
  expect(w.status.at(-1)).toMatch(/warmed/)
})

test('a process with nothing to fork yet waits for the next message', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.status.at(-1)).toBe('warmy · not warming: waiting for your next message')
  expect(w.logs).toEqual([])
  await clock.advance(5 * 60 * MIN)
  expect(w.forks.length).toBe(1)
  await say($, 'here')
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(2)
})

test('five-minute cache: checked at four minutes, on the policy for that lifetime', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { tail: line(0, 2000) })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(3 * MIN)
  expect(w.forks.length).toBe(0)
  await clock.advance(MIN)
  expect(w.forks.length).toBe(1)
  await clock.advance(4 * MIN)
  expect(w.forks.length).toBe(2)
  await clock.advance(30 * MIN)
  expect(w.forks.length).toBe(2)
  expect(w.status.at(-1)).toBe('warmy · not warming: idle too long to be worth warming (after 2 warm-ups)')
})

test('nothing is sent while the cache lifetime is unknown', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { tail: '{"type":"user"}\n' })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(2 * 60 * MIN)
  expect(w.forks.length).toBe(0)
})

test('a ping that found the cache gone stops the warming and says so', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [{ read: 20_000, write: 130_000 }])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
  expect(w.logs.at(-1)).toMatch(/the warm-up did not reuse this chat's cache \(it read 20k and wrote 130k\)\. This chat is no longer being warmed/)
  expect(w.status.at(-1)).toMatch(/^warmy · the warm-up did not reuse this chat's cache/)
  await clock.advance(5 * 60 * MIN)
  expect(w.forks.length).toBe(1)
})

test('a busy API is retried, and a failure is never silent', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const busy = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit_error', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as ModelForkResult
  const w = world(on, [busy, busy, busy])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
  expect(w.status.at(-1)).toBe('warmy · the API answered 429, retry 1 of 2')
  await clock.advance(10_000)
  expect(w.forks.length).toBe(2)
  await clock.advance(20_000)
  expect(w.forks.length).toBe(3)
  expect(w.logs.at(-1)).toMatch(/warm-up failed: the API answered 429 after 2 retries\. This chat is no longer being warmed/)
  expect(w.status.at(-1)).toBe('warmy · warm-up failed: the API answered 429 after 2 retries')
  await clock.advance(3 * 60 * MIN)
  expect(w.forks.length).toBe(3)
})

test('a busy API that answers on the retry keeps the chat warm', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const busy = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded_error', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as ModelForkResult
  const w = world(on, [busy])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN + 10_000)
  expect(w.forks.length).toBe(2)
  expect(w.status.at(-1)).toMatch(/^warmy · warmed/)
  expect(w.logs).toEqual([])
})

test('plan limit reached: no warm-up', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { rateLimits: [{ kind: 'seven_day', percentUsed: 100 }] })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.status.at(-1)).toBe('warmy · not warming: plan limit reached')
})

test('a message sent while a ping is out: the ping is billed and the chat keeps its own clock', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  let release = () => {}
  const gate = new Promise<void>(r => { release = r })
  const w = world(on, [], { forkGate: () => gate })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
  await say($, 'I am back')
  release()
  await clock.advance(1000)
  expect((w.store.get('ledger') as { pings: number }).pings).toBe(1)
  await clock.advance(58 * MIN)
  expect(w.forks.length).toBe(1)
  await clock.advance(MIN)
  expect(w.forks.length).toBe(2)
})

test('/warmy off stops every warm-up; on brings them back', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  await $.session.start(session)
  await chat($, clock)
  expect((await $.command.run(run('warmy', 'off'))).text).toBe('Warming is off in every session. /warmy on brings it back.')
  expect(w.store.get('enabled')).toBe(false)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(0)
  expect((await $.command.run(run('warmy', 'on'))).text).toBe('Warming is on.')
  await say($, 'again')
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
})

test('the Warming option off: only the scan', { options: { warming: 'off' } }, async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { store: {} })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(3 * 60 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.ran.length).toBe(0)
  expect((await $.command.run(run('warmy-scan'))).text).toMatch(/Not enough history yet/)
})

test('with the Warmy app connected the plugin sends nothing', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { store: {}, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8797' } })
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(3 * 60 * MIN)
  expect(w.forks.length).toBe(0)
  expect(w.ran.length).toBe(0)
  expect(w.status.filter(Boolean)).toEqual([])
  expect((await $.command.run(run('warmy'))).text).toMatch(/^The Warmy app is keeping this chat warm/)
})

test('several sessions opening together: one reads the history', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { store: { scanAt: START - 2 * MIN } })
  await $.session.start(session)
  await clock.advance(1000)
  expect(w.ran.length).toBe(0)
})

test('/warmy says what it is doing for this chat', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  world(on, [])
  await $.session.start(session)
  await chat($, clock)
  await clock.advance(59 * MIN)
  const r = await $.command.run(run('warmy'))
  expect(r.isTextDisplayOnly).toBe(true)
  expect(r.text).toMatch(/^This chat: warmed \d\d:\d\d \(read 150k\) · next check in 59 min\.\nCache lifetime: 1 h\. Context: 150k tokens\.\nChance you are back before the next expiry: 50% \(a warm-up pays from \d\.\d%\)\.\nThis break: 1 warm-up, 8k token-equivalents\.\nSo far: 0 comebacks found warm, 0 saved for 8k spent on 1 warm-up; 0 cold\. Today: 1 of 100 warm-ups\.\nPolicy learned from your history on 2026-11-20 \(8\.4% saved on days it had not seen\)\.$/)
})

test('/warmy-scan prints the result and keeps the policy it fitted', async ($, on) => {
  mock.clock(on, { now: START })
  const result = { state: 'ok', morePct: 18, scoredDays: 4, rescues: 41, wouldHaveSaved: 212_000_000, pctOfUsage: 15.3, trained: true, trainedAt: '2026-11-20T15:00:00Z', policies: learned().byTtl }
  const w = world(on, [], { store: { policies: learned() }, scan: { exitCode: 0, stdout: JSON.stringify(result) } })
  await $.session.start(session)
  const r = await $.command.run(run('warmy-scan'))
  expect(r.text).toBe('18% more Claude from the same plan over your last 4 days.\n41 cold comebacks avoided, 212M tokens re-read for less.\n\nWith the terminal closed, across every session: https://warmy.dev/?utm_source=plugin')
  expect(r.isTextDisplayOnly).toBe(true)
  expect(w.ran[0]?.slice(0, 1)).toEqual(['node'])
  expect(w.ran[0]?.[1]).toMatch(/\/bin\/warmy-scan\.mjs$/)
  expect(w.ran[0]?.slice(2)).toEqual(['--json'])
  expect((w.store.get('policies') as { expectedPct: number }).expectedPct).toBe(15.3)
})

test('the policy is learned in the background once a day', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { store: {} })
  await $.session.start(session)
  await clock.advance(1000)
  expect(w.ran.length).toBe(1)
  expect((w.store.get('policies') as { at: number }).at).toBeGreaterThan(0)
})

test('without Node the scan says so, and warming goes on with the default policy', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [], { store: {}, scan: null })
  await $.session.start(session)
  expect((await $.command.run(run('warmy-scan'))).text).toBe('The scan needs Node.js to read your history: Node.js 18 or later was not found on PATH.')
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: the band shows the chat being warmed`, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, surface })
    const ui = await $.ui.mount({ plugin: 'warmy', surface, component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Text', text: 'warmy' })).toBe(undefined)
    await chat($, clock)
    expect((await ui.find({ type: 'Text', text: /warm until/ }))?.text).toMatch(/ · warm until \d\d:\d\d · next check in 59 min/)
    expect((await ui.find({ type: 'Text', text: /^warmy$/ }))?.props.color).toBe('success')
    await clock.advance(59 * MIN)
    expect((await ui.find({ type: 'Text', text: /warmed/ }))?.text).toMatch(/ · warmed \d\d:\d\d \(read 150k\) · next check in 59 min/)
    expect(w.status.filter(Boolean)).toEqual([])
    await ui.unmount()
  })
}

// The kit starts no agent, so a spawn comes back with no id here. What the forked agent reads was measured on the
// real API (notes: live-test.md); this holds the routing.
test('auto mode: the warm-up goes out as a forked agent, not as a fork', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  const w = world(on, [])
  const spawned: string[] = []
  on('agent.spawn', ($, e) => { spawned.push(JSON.stringify(e)); return { model: 'claude-opus-5-5' } })
  await $.session.start(session)
  await $.classic.UserPromptSubmit({ permission_mode: 'auto' } as never)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(0)
  expect(spawned.length).toBe(1)
  expect(spawned[0]).toMatch(/"prompt":"Cache keep-alive, not a question\. Reply with only: ok".*"subagent_type":"fork"/)
  expect(w.status.at(-1)).toBe('warmy · not warming: waiting for your next message')
  await $.classic.UserPromptSubmit({ permission_mode: 'default' } as never)
  await chat($, clock)
  await clock.advance(59 * MIN)
  expect(w.forks.length).toBe(1)
  expect(spawned.length).toBe(1)
})
