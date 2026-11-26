// What the mod decides for one chat: when to look at it again, whether a warm-up goes out, what a ping proved.
// Pure: no engine, no clock. The hooks module (hooks/register.ts) feeds it events and runs what it answers.
import * as Policy from './policy.js'
import * as Prices from './prices.js'
import * as KeepRule from './keeprule.js'
import { rescueValue, SIZE_GRID } from './tuner.js'
import { duration, tok, pct } from './format.js'

export const PING_PROMPT = 'Cache keep-alive, not a question. Reply with only: ok'
/** A warm ping reads the chat and writes only its own message: a write of this share of the read or more means the cache was gone. */
export const WARM_WRITE_SHARE = 0.1
/** The check comes one lead (a minute) before the expiry, so a busy API gets two quick retries: 10 s and 20 s later. */
export const MAX_RETRIES = 2
export const RETRY_MS = 10_000
/** A ping must be sent this long before the cache expires. */
export const MIN_MARGIN_MS = 15_000
/** Plan use (percent of the weekly limit) from which a warm-up has to clear the break-even chance twice over. */
export const NEAR_LIMIT_PCT = 95

export const leadFor = ttl => Math.min(60, ttl / 4)
export const stepFor = ttl => ttl - leadFor(ttl)

/** Before there is history to learn from: the app's default for the one-hour cache, a short hold (15 minutes) for the five-minute one. */
export function fallbackPolicy(ttl) {
  const p = Policy.defaultPolicy()
  if (ttl < 3600) p.maxIdle = 3 * ttl
  return p
}

/** The stored policies ({ "3600": policy.json, "300": policy.json }) as the one for this cache lifetime. */
export function policyFor(stored, ttl) {
  const j = stored && typeof stored === 'object' ? stored[String(ttl)] : null
  return j ? Policy.fromJSON(j) : fallbackPolicy(ttl)
}

/**
 * The cache lifetime the chat's last write was given, from the tail of its transcript: 3600, 300, or null when no
 * main-thread response in the tail wrote to the cache.
 */
export function ttlFromTranscript(tail) {
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]
    if (!l.includes('"type":"assistant"') || l.includes('"isSidechain":true')) continue
    const h = /"ephemeral_1h_input_tokens":(\d+)/.exec(l), m = /"ephemeral_5m_input_tokens":(\d+)/.exec(l)
    const w1h = h ? Number(h[1]) : 0, w5m = m ? Number(m[1]) : 0
    if (w1h === 0 && w5m === 0) continue
    return w5m > 0 ? 300 : 3600
  }
  return null
}

/**
 * @typedef {{ sid: string, ttl: number | null, model: string | null, ctx: number, out: number, lastRequestAt: number,
 *   touchedAt: number, lastDoneAt: number, humanTurns: number, personAt: number, canFork: boolean, phase: string, why: string,
 *   chance: { p: number, need: number } | null, pings: number, spent: number,
 *   lastPing: { at: number, read: number, write: number, cost: number } | null, retries: number, nextAt: number }} Chat
 */

/**
 * One conversation in this process. Times in ms since 1970; 0 is "not yet".
 * @returns {Chat}
 */
export function newChat(sid = '') {
  return {
    sid,
    ttl: null,            // seconds; null until a response says which cache lifetime the chat uses
    model: null,
    ctx: 0,               // prompt tokens of the last request (input + cache read + cache write)
    out: 0,               // its output tokens
    lastRequestAt: 0,     // the chat's own last request: idle time counts from here
    touchedAt: 0,         // the last request or warm ping: the cache lifetime counts from here
    lastDoneAt: 0,        // when the last answer finished
    humanTurns: 0,
    personAt: 0,          // a person's message waiting for its request
    canFork: false,       // this process has sent a turn of the chat (a restarted one has nothing to fork until then)
    phase: 'new',         // new | warm | let-go | cold | failed | paused
    why: '',
    chance: null,         // { p, need } of the last decision
    pings: 0,             // warm-ups since the chat's last request
    spent: 0,             // what they cost, in input-token equivalents
    lastPing: null,       // { at, read, write, cost }
    retries: 0,
    nextAt: 0,            // when the timer looks at the chat again
  }
}

/** A person's message was submitted at `now`. */
export function personSpoke(s, now) {
  s.personAt = now
}

/**
 * A main-thread request goes out at `now`. Returns what the break before it was: null (no break), or
 * { gapMs, pings, spent, prevCtx } for a return after the cache lifetime, to be judged once the response is in.
 */
export function requestSent(s, now) {
  let back = null
  if (s.lastRequestAt && s.ttl && now - s.lastRequestAt > (s.ttl + 30) * 1000) {
    back = { gapMs: now - s.lastRequestAt, pings: s.pings, spent: s.spent, prevCtx: s.ctx, prevModel: s.model }
  }
  if (s.personAt) {
    if (KeepRule.countsAsHuman(true, s.lastDoneAt === 0, (s.personAt - s.lastDoneAt) / 1000, s.ttl ?? 3600)) s.humanTurns += 1
    s.personAt = 0
  }
  s.lastRequestAt = now
  s.touchedAt = now
  s.canFork = true
  s.pings = 0
  s.spent = 0
  s.retries = 0
  s.chance = null
  if (s.phase !== 'paused') { s.phase = 'new'; s.why = '' }
  return back
}

/** The response's usage: { model, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens }. */
export function responseRead(s, u) {
  if (!u) return
  if (u.model) s.model = u.model
  s.ctx = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
  s.out = u.output_tokens
}

/**
 * What a return after a break was, from the first response after it: { kind: 'rescue' | 'cold' | 'none', saved }.
 * A rescue is a return the warm-ups kept warm; saved is what it read at the cache price instead of rewriting.
 */
export function judgeReturn(back, u, policy, ttl) {
  if (!back || !u || back.prevCtx < SIZE_GRID[0]) return { kind: 'none', saved: 0 }
  const P = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
  const warm = u.cache_read_input_tokens >= 0.5 * Math.min(back.prevCtx, P)
  if (!warm) return { kind: 'cold', saved: 0 }
  if (back.pings === 0) return { kind: 'none', saved: 0 }
  return { kind: 'rescue', saved: rescueValue({ P: back.prevCtx, model: back.prevModel }, { P }, policy.floor, Prices.writeFor(ttl)) }
}

/** The answer finished at `now`. */
export function turnDone(s, now) {
  s.lastDoneAt = now
}

/** Whether the cache is past its lifetime at `now`; null when the chat has no clock yet. */
export function isCold(s, now) {
  if (!s.touchedAt || !s.ttl) return null
  return now - s.touchedAt >= s.ttl * 1000
}

/** When the chat should be looked at again (one lead before its cache expires), or 0 when there is nothing to wait for. */
export function nextCheckAt(s) {
  if (!s.touchedAt || !s.ttl || s.phase === 'paused' || s.phase === 'let-go' || s.phase === 'failed' || s.phase === 'cold') return 0
  return s.touchedAt + stepFor(s.ttl) * 1000
}

const WHY = {
  one_turn: 'a one-message chat',
  too_small: 'too small to be worth warming',
  not_worth_it: 'another warm-up would not pay',
  max_idle: 'idle too long to be worth warming',
  daily_cap: "today's warm-up cap reached",
  limit_reached: 'plan limit reached',
  near_limit: 'close to the plan limit',
  off: 'warming would not pay on your usage',
}

/**
 * The decision at a check: { action: 'ping' | 'stop' | 'cold', why, p, need }.
 * limits: { atLimit, nearLimit }; pingsToday: warm-ups sent today, all chats.
 */
export function judge(s, policy, now, { atLimit = false, nearLimit = false, pingsToday = 0 } = {}) {
  if (isCold(s, now) !== false) return { action: 'cold', why: 'cold' }
  if (!KeepRule.eligible(s.humanTurns)) return { action: 'stop', why: 'one_turn' }
  if (policy.maxIdle <= 0) return { action: 'stop', why: 'off' }
  const d = Policy.decide(policy, { model: s.model, prompt: s.ctx, out: s.out, idle: (now - s.lastRequestAt) / 1000, now: now / 1000, ttl: s.ttl })
  const base = { p: d.pReturn, need: d.need }
  if (!d.ok) return { action: 'stop', why: d.why, ...base }
  if (pingsToday >= policy.dailyCap) return { action: 'stop', why: 'daily_cap', ...base }
  const limit = Policy.limitGuard(atLimit, nearLimit, d.pReturn, d.need)
  if (limit) return { action: 'stop', why: limit, ...base }
  return { action: 'ping', why: d.why, ...base }
}

/** The check's answer into the chat. */
export function applyJudgement(s, j) {
  s.chance = j.p != null ? { p: j.p, need: j.need } : null
  if (j.action === 'cold') { s.phase = 'cold'; s.why = '' }
  else if (j.action === 'stop') { s.phase = 'let-go'; s.why = j.why }
}

/** What a ping cost, in input-token equivalents, output included. */
export function pingCost(model, u, ttl) {
  return Prices.pingCost(model, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.input_tokens, Prices.writeFor(ttl)) - 10 + Prices.OUTPUT * u.output_tokens
}

/**
 * A ping sent at `sentAt` was answered with usage u. Returns { warm, cost }: warm when it read the chat from the
 * cache; a ping that wrote it instead found the cache gone, and warming stops.
 */
export function pingAnswered(s, sentAt, u) {
  const cost = pingCost(s.model, u, s.ttl ?? 3600)
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < WARM_WRITE_SHARE * u.cache_read_input_tokens
  s.lastPing = { at: sentAt, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, cost }
  s.pings += 1
  s.spent += cost
  s.retries = 0
  if (warm) { s.touchedAt = sentAt; s.phase = 'warm'; s.why = '' }
  else { s.phase = 'failed'; s.why = `the warm-up did not reuse this chat's cache (it read ${tok(u.cache_read_input_tokens)} and wrote ${tok(u.cache_creation_input_tokens)})` }
  return { warm, cost }
}

/**
 * A ping failed with an API error. Returns the ms to wait before a retry, or 0 when warming stops (not a busy API,
 * retries used up, or the retry would land too close to the cache's expiry).
 */
export function pingFailed(s, now, status) {
  const busy = status == null || status === 429 || status >= 500
  const wait = RETRY_MS * 2 ** s.retries
  const label = status == null ? 'no answer from the API' : `the API answered ${status}`
  if (busy && s.retries < MAX_RETRIES && now + wait < s.touchedAt + s.ttl * 1000 - MIN_MARGIN_MS) {
    s.retries += 1
    s.why = `${label}, retry ${s.retries} of ${MAX_RETRIES}`
    return wait
  }
  s.phase = 'failed'
  s.why = `warm-up failed: ${label}${s.retries ? ` after ${s.retries} ${s.retries === 1 ? 'retry' : 'retries'}` : ''}`
  s.retries = 0
  return 0
}

/** The conversation's context was summarized: the next request writes a new prefix, and there is nothing to warm until then. */
export function compacted(s) {
  s.touchedAt = 0
  s.lastRequestAt = 0
  s.ctx = 0
  s.pings = 0
  s.spent = 0
  s.chance = null
  if (s.phase !== 'paused') { s.phase = 'new'; s.why = '' }
}

/** A resumed conversation: { context_tokens, seconds_since_last_response, model } as the engine reports them. */
export function resumed(s, e, now) {
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.model === 'string') s.model = e.model
  if (typeof e.seconds_since_last_response === 'number') {
    s.lastRequestAt = now - e.seconds_since_last_response * 1000
    s.touchedAt = s.lastRequestAt
    s.lastDoneAt = s.lastRequestAt
  }
  // someone came back to it: it has had a human turn, and the next message is its second
  s.humanTurns = Math.max(s.humanTurns, 1)
  s.canFork = false
}

const clock = ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }

/** The one line the band shows, or null when there is nothing to say. state: warm | cold | off | failed | idle. */
export function statusLine(s, now) {
  if (s.phase === 'paused') return { state: 'off', text: 'warming paused (/warmy on)' }
  if (s.phase === 'failed') return { state: 'failed', text: s.why }
  if (s.phase === 'let-go') {
    if (s.why === 'one_turn' || s.why === 'too_small') return null
    return { state: isCold(s, now) ? 'cold' : 'idle', text: `not warming: ${WHY[s.why] ?? s.why}` + (s.pings ? ` (after ${s.pings} warm-up${s.pings === 1 ? '' : 's'})` : '') }
  }
  if (s.phase === 'cold') return s.pings ? { state: 'cold', text: 'cache went cold' } : null
  if (!s.touchedAt || !s.ttl || !KeepRule.eligible(s.humanTurns) || s.ctx < SIZE_GRID[0]) return null
  if (s.retries) return { state: 'warm', text: s.why }
  const next = nextCheckAt(s)
  const until = s.touchedAt + s.ttl * 1000
  const head = s.pings ? `warmed ${clock(s.lastPing.at)} (read ${tok(s.lastPing.read)})` : `warm until ${clock(until)}`
  return { state: 'warm', text: next > now ? `${head} · next check in ${duration((next - now) / 1000)}` : head }
}

/**
 * What /warmy prints. ledger: { pings, spent, rescues, saved, cold } over all chats; today: warm-ups sent today.
 * @param {Chat} s
 * @param {{ dailyCap: number }} policy
 * @param {number} now
 * @param {{ ledger?: { pings: number, spent: number, rescues: number, saved: number, cold: number }, today?: number,
 *   trainedAt?: string | null, expectedPct?: number | null, enabled?: boolean }} [options]
 */
export function card(s, policy, now, { ledger, today = 0, trainedAt = null, expectedPct = null, enabled = true } = {}) {
  const lines = []
  const line = statusLine(s, now)
  lines.push(!enabled ? 'Warming is off (/warmy on).' : line ? `This chat: ${line.text}.` : s.touchedAt ? 'This chat: not warmed yet (it takes two messages from you and 20k tokens).' : 'This chat: waiting for its first turn.')
  if (s.ttl) lines.push(`Cache lifetime: ${duration(s.ttl)}. Context: ${tok(s.ctx)} tokens.`)
  if (s.chance) lines.push(`Chance you are back before the next expiry: ${pct(Math.round(s.chance.p * 1000) / 10)} (a warm-up pays from ${pct(Math.round(s.chance.need * 1000) / 10)}).`)
  if (s.pings) lines.push(`This break: ${s.pings} warm-up${s.pings === 1 ? '' : 's'}, ${tok(s.spent)} token-equivalents.`)
  if (ledger && (ledger.pings || ledger.rescues || ledger.cold)) {
    lines.push(`So far: ${ledger.rescues} comeback${ledger.rescues === 1 ? '' : 's'} found warm, ${tok(ledger.saved)} saved for ${tok(ledger.spent)} spent on ${ledger.pings} warm-up${ledger.pings === 1 ? '' : 's'}; ${ledger.cold} cold. Today: ${today} of ${policy.dailyCap} warm-ups.`)
  }
  lines.push(trainedAt ? `Policy learned from your history on ${trainedAt.slice(0, 10)}` + (expectedPct ? ` (${pct(expectedPct)} saved on days it had not seen).` : '.') : 'Policy: default, until /warmy-scan has a week of your history.')
  return lines.join('\n')
}
