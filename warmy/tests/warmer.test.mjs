// The mod's decisions for one chat: when it looks, when it pings, when it lets go, what a ping proved.
process.env.TZ = 'America/Sao_Paulo'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as W from '../core/warmer.js'
import * as Policy from '../core/policy.js'

const T0 = Date.UTC(2026, 10, 20, 15, 0, 0)
const MIN = 60_000
const usage = (read, write = 300, out = 4, input = 6) => ({ model: 'claude-opus-5-5', input_tokens: input, output_tokens: out, cache_read_input_tokens: read, cache_creation_input_tokens: write })

/** A chat a person has talked to twice, 150k tokens, one-hour cache, last request at T0. */
function talked(ttl = 3600) {
  const s = W.newChat('s1')
  s.ttl = ttl
  W.personSpoke(s, T0 - 10 * MIN)
  W.requestSent(s, T0 - 10 * MIN + 500)
  W.responseRead(s, usage(100_000, 20_000, 500))
  W.turnDone(s, T0 - 9 * MIN)
  W.personSpoke(s, T0 - 1000)
  W.requestSent(s, T0)
  W.responseRead(s, usage(120_000, 30_000, 800))
  W.turnDone(s, T0 + 20_000)
  return s
}

// p[k] = chance of a comeback in idle hour k: likely in the first two hours, then not
const hazard = (p = [0.5, 0.4, 0.02, 0.02, 0.01]) => ({
  ...Policy.defaultPolicy(), mode: 'hazard', maxIdle: 24 * 3600, minPrompt: 20_000, dailyCap: 100,
  hazard: { sizeEdges: [20_000, 80_000, 200_000, 500_000], step: 3540, p: [p, p, p, p], hourRatio: null, lookahead: true },
})

test('cache lifetime from the transcript tail', () => {
  const a = (h, m, extra = '') => `{"message":{"usage":{"cache_creation":{"ephemeral_5m_input_tokens":${m},"ephemeral_1h_input_tokens":${h}}}},"type":"assistant"${extra}}`
  assert.equal(W.ttlFromTranscript([a(500, 0), '{"type":"user"}'].join('\n')), 3600)
  assert.equal(W.ttlFromTranscript([a(500, 0), a(0, 900)].join('\n')), 300)
  assert.equal(W.ttlFromTranscript([a(0, 900), a(0, 0)].join('\n')), 300, 'a response that wrote nothing says nothing')
  assert.equal(W.ttlFromTranscript([a(700, 0), a(0, 900, ',"isSidechain":true')].join('\n')), 3600, 'subagents have their own cache')
  assert.equal(W.ttlFromTranscript('{"type":"user"}\n'), null)
  assert.equal(W.ttlFromTranscript('half a line…_tokens":5}},"type":"assistant"}\n' + a(40, 0)), 3600)
})

test('human turns: a paced message counts, an instant one and a first-ever one are told apart', () => {
  const s = W.newChat()
  s.ttl = 3600
  W.personSpoke(s, T0)
  W.requestSent(s, T0 + 100)
  assert.equal(s.humanTurns, 1, 'the first message')
  W.turnDone(s, T0 + 5000)
  W.requestSent(s, T0 + 6000)
  assert.equal(s.humanTurns, 1, 'a tool step is not a person')
  W.turnDone(s, T0 + 9000)
  W.personSpoke(s, T0 + 12_000)
  W.requestSent(s, T0 + 12_100)
  assert.equal(s.humanTurns, 1, '3 s after the answer: a script, not a person')
  W.turnDone(s, T0 + 20_000)
  W.personSpoke(s, T0 + 31_000)
  W.requestSent(s, T0 + 31_100)
  assert.equal(s.humanTurns, 2)
})

test('the chat is looked at one minute before its hour ends; a five-minute cache at four minutes', () => {
  assert.equal(W.nextCheckAt(talked()), T0 + 59 * MIN)
  assert.equal(W.nextCheckAt(talked(300)), T0 + 4 * MIN)
  const s = W.newChat()
  assert.equal(W.nextCheckAt(s), 0, 'no clock before the first request')
  const u = talked(); u.ttl = null
  assert.equal(W.nextCheckAt(u), 0, 'nothing is sent while the cache lifetime is unknown')
})

test('warms while a comeback is likely, then lets go', () => {
  const s = talked()
  const p = hazard()
  let now = W.nextCheckAt(s)
  let j = W.judge(s, p, now)
  assert.equal(j.action, 'ping')
  assert.equal(j.p, 0.5)
  W.applyJudgement(s, j)
  assert.deepEqual(W.pingAnswered(s, now, usage(150_000)).warm, true)
  assert.equal(s.phase, 'warm')
  assert.equal(s.touchedAt, now, 'the hour restarts at the ping')
  assert.equal(s.lastRequestAt, T0, 'idle time still counts from the chat itself')

  now = W.nextCheckAt(s)
  assert.equal(now, T0 + 2 * 59 * MIN)
  j = W.judge(s, p, now)
  assert.equal(j.action, 'ping', 'second hour: 40%')
  W.pingAnswered(s, now, usage(150_000))

  now = W.nextCheckAt(s)
  j = W.judge(s, p, now)
  assert.deepEqual([j.action, j.why, j.p], ['stop', 'not_worth_it', 0.02])
  W.applyJudgement(s, j)
  assert.equal(s.phase, 'let-go')
  assert.equal(W.nextCheckAt(s), 0, 'no more checks until the next message')
  assert.equal(s.pings, 2)
  assert.match(W.statusLine(s, now).text, /not warming: another warm-up would not pay \(after 2 warm-ups\)/)
})

test('the expected value decides: the same chance pays for a big chat and not for a small one', () => {
  const p = hazard([0.035])
  const big = talked(), small = talked()
  small.ctx = 30_000
  const at = W.nextCheckAt(big)
  assert.equal(W.judge(big, p, at).action, 'ping')
  const j = W.judge(small, p, at)
  assert.deepEqual([j.action, j.why], ['stop', 'not_worth_it'])
  assert.ok(j.need > j.p)
})

test('never warms a one-message chat, a tiny chat, or when the policy says warming would not pay', () => {
  const one = talked(); one.humanTurns = 1
  const at = W.nextCheckAt(one)
  assert.deepEqual(W.judge(one, hazard(), at), { action: 'stop', why: 'one_turn' })
  const tiny = talked(); tiny.ctx = 9_000
  assert.equal(W.judge(tiny, hazard(), at).why, 'too_small')
  assert.equal(W.judge(talked(), { ...hazard(), maxIdle: 0 }, at).why, 'off')
  assert.equal(W.statusLine(Object.assign(one, { phase: 'let-go', why: 'one_turn' }), at), null, 'and says nothing about it')
})

test('default policy: keeps a chat over 40k for up to four hours', () => {
  const s = talked()
  const p = W.fallbackPolicy(3600)
  let n = 0
  for (;;) {
    const now = W.nextCheckAt(s)
    const j = W.judge(s, p, now)
    if (j.action !== 'ping') { assert.equal(j.why, 'max_idle'); break }
    W.pingAnswered(s, now, usage(150_000))
    n += 1
  }
  assert.equal(n, 3, 'pings at 59, 118 and 177 minutes hold it to 3 h 57 min')
})

test('five-minute cache without history: a short hold, not four hours of pings', () => {
  const s = talked(300)
  const p = W.fallbackPolicy(300)
  let n = 0
  for (;;) {
    const now = W.nextCheckAt(s)
    if (W.judge(s, p, now).action !== 'ping') break
    W.pingAnswered(s, now, usage(150_000))
    n += 1
  }
  assert.equal(n, 2)
})

test('a check that comes late (the laptop slept) sends nothing', () => {
  const s = talked()
  const j = W.judge(s, hazard(), T0 + 61 * MIN)
  assert.equal(j.action, 'cold')
  W.applyJudgement(s, j)
  assert.equal(s.phase, 'cold')
  assert.equal(W.nextCheckAt(s), 0)
})

test('daily cap and plan limit stop a warm-up that would otherwise go out', () => {
  const s = talked()
  const at = W.nextCheckAt(s)
  const p = hazard()
  assert.equal(W.judge(s, p, at, { pingsToday: 100 }).why, 'daily_cap')
  assert.equal(W.judge(s, p, at, { atLimit: true }).why, 'limit_reached')
  assert.equal(W.judge(s, p, at, { nearLimit: true }).action, 'ping', 'near the limit a likely comeback still pays')
  assert.equal(W.judge(s, hazard([0.04]), at, { nearLimit: true }).why, 'near_limit')
})

test('a ping that wrote the chat instead of reading it stops the warming', () => {
  const s = talked()
  const at = W.nextCheckAt(s)
  const r = W.pingAnswered(s, at, usage(20_000, 130_000))
  assert.equal(r.warm, false)
  assert.equal(s.phase, 'failed')
  assert.match(s.why, /did not reuse this chat's cache/)
  assert.equal(s.touchedAt, T0, 'the clock is not moved by a cold ping')
  assert.equal(W.nextCheckAt(s), 0)
  assert.equal(W.statusLine(s, at).state, 'failed')
})

test('a busy API is retried while the ping can still land, then the failure is shown', () => {
  const s = talked()
  const at = W.nextCheckAt(s)
  assert.equal(W.pingFailed(s, at, 429), 10_000, 'retry 10 s later')
  assert.match(W.statusLine(s, at).text, /the API answered 429, retry 1 of 2/)
  assert.equal(W.pingFailed(s, at + 10_000, 529), 20_000, 'and 20 s after that')
  assert.equal(W.pingFailed(s, at + 30_000, 529), 0, 'then it stops')
  assert.equal(s.phase, 'failed')
  assert.match(s.why, /warm-up failed: the API answered 529 after 2 retries/)
  const late = talked()
  assert.equal(W.pingFailed(late, at + 40_000, null), 0, 'a retry that would land in the last seconds is not sent')
  assert.match(late.why, /warm-up failed: no answer from the API/)
  const t = talked()
  assert.equal(W.pingFailed(t, at, 400), 0, 'a refusal is not retried')
  assert.match(t.why, /warm-up failed: the API answered 400/)
})

test('what a ping cost counts its read, its write and its output', () => {
  // 150k read at 0.05, 300 written at 2x, 6 uncached, 4 output at 5x
  assert.equal(W.pingCost('claude-opus-5-5', usage(150_000), 3600), 150_000 * 0.05 + 300 * 2 + 6 + 4 * 5)
  assert.equal(W.pingCost('claude-opus-5-5', usage(150_000), 300), 150_000 * 0.05 + 300 * 1.25 + 6 + 4 * 5)
})

test('a comeback after the hour: found warm thanks to the pings, or cold', () => {
  const p = hazard()
  const s = talked()
  let at = W.nextCheckAt(s)
  W.pingAnswered(s, at, usage(150_000))
  W.personSpoke(s, T0 + 90 * MIN)
  const back = W.requestSent(s, T0 + 90 * MIN + 200)
  assert.equal(back.pings, 1)
  assert.equal(s.pings, 0, 'a new break starts')
  const warm = W.judgeReturn(back, usage(150_500, 900), p, 3600)
  assert.equal(warm.kind, 'rescue')
  assert.equal(warm.saved, (2 - 0.05) * (0.98 * 150_006 - p.floor))
  assert.equal(W.judgeReturn(back, usage(22_000, 129_000), p, 3600).kind, 'cold')
  // within the hour there is no break to judge
  const q = talked()
  assert.equal(W.requestSent(q, T0 + 30 * MIN), null)
  // warm without any ping of ours (someone else kept it): not ours to count
  const r = talked()
  assert.equal(W.judgeReturn(W.requestSent(r, T0 + 90 * MIN), usage(150_000), p, 3600).kind, 'none')
})

test('compaction and resume', () => {
  const s = talked()
  W.compacted(s)
  assert.equal(W.nextCheckAt(s), 0, 'nothing to warm until the next request writes the new prefix')
  const r = W.newChat('s2')
  W.resumed(r, { context_tokens: 210_000, seconds_since_last_response: 600, model: 'claude-opus-5-5' }, T0)
  r.ttl = 3600
  assert.equal(r.touchedAt, T0 - 10 * MIN)
  assert.equal(W.nextCheckAt(r), T0 + 49 * MIN)
  assert.equal(W.judge(r, hazard(), T0 + 49 * MIN).why, 'one_turn', 'nothing to fork before the first message of this process')
  W.personSpoke(r, T0 + 5 * MIN)
  W.requestSent(r, T0 + 5 * MIN)
  assert.equal(r.humanTurns, 2, 'the first message after a resume makes it a chat someone comes back to')
})

test('stored policies: the one for the chat\'s cache lifetime, else the fallback', () => {
  const stored = { 3600: Policy.toJSON(hazard()) }
  assert.equal(W.policyFor(stored, 3600).mode, 'hazard')
  assert.equal(W.policyFor(stored, 300).maxIdle, 15 * 60)
  assert.equal(W.policyFor(null, 3600).maxIdle, 4 * 3600)
})

test('status line and card', () => {
  const s = talked()
  assert.equal(W.statusLine(s, T0 + 20 * MIN).text, 'warm until 13:00 · next check in 39 min')
  const at = W.nextCheckAt(s)
  W.pingAnswered(s, at, usage(150_000))
  assert.equal(W.statusLine(s, at + MIN).text, 'warmed 12:59 (read 150k) · next check in 58 min')
  s.chance = { p: 0.5, need: 0.0661 }
  const card = W.card(s, hazard(), at + MIN, { ledger: { pings: 7, spent: 52_000, rescues: 3, saved: 810_000, cold: 1 }, today: 2, trainedAt: '2026-11-20T15:00:00Z', expectedPct: 8.4 })
  assert.equal(card, [
    'This chat: warmed 12:59 (read 150k) · next check in 58 min.',
    'Cache lifetime: 1 h. Context: 150k tokens.',
    'Chance you are back before the next expiry: 50% (a warm-up pays from 6.6%).',
    'This break: 1 warm-up, 8k token-equivalents.',
    'So far: 3 comebacks found warm, 810k saved for 52k spent on 7 warm-ups; 1 cold. Today: 2 of 100 warm-ups.',
    'Policy learned from your history on 2026-11-20 (8.4% saved on days it had not seen).',
  ].join('\n'))
})
