// The JS port against Warmy's Swift code: both run on the same synthetic history (tests/fixtures), and every number
// the Swift code produced (expected.json) must come out of the port.
process.env.TZ = 'America/Sao_Paulo'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Prices from '../core/prices.js'
import * as KeepRule from '../core/keeprule.js'
import * as Policy from '../core/policy.js'
import * as Tuner from '../core/tuner.js'
import * as Format from '../core/format.js'
import { loadClaudeCode } from '../scan/transcripts.mjs'
import { scanPart } from '../scan/scan.mjs'
import os from 'node:os'
import { projects as writeProjects, streams as makeStreams, NOW } from './fixtures/gen-input.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fx = name => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', name), 'utf8'))
const E = fx('expected.json')
const now = NOW, streams = makeStreams()
const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'warmy-fixture-'))
writeProjects(projects)
test.after(() => fs.rmSync(projects, { recursive: true, force: true }))
const keys = Object.keys(streams).sort()
const ttl = 3600, step = 3540
const end = Math.max(...Object.values(streams).map(v => v[v.length - 1].t))

// sums run in another order than Swift's dictionaries, so floats agree to rounding, not to the bit
const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: ${a} vs ${b}`)
const sameResult = (got, want, what) => { near(got.net, want.net, what + ' net'); assert.equal(got.pings, want.pings, what + ' pings'); assert.equal(got.rescues, want.rescues, what + ' rescues') }
const samePer = (got, want, what) => {
  assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort(), what + ' keys')
  for (const k of Object.keys(want)) { near(got[k].net, want[k].net, `${what} ${k}`); assert.equal(got[k].rescues, want[k].rescues, `${what} ${k} rescues`) }
}
const sameHazard = (got, want, what) => {
  assert.deepEqual(got.sizeEdges, want.size_edges, what + ' edges')
  assert.equal(got.step, want.step_s, what + ' step')
  assert.deepEqual(got.p, want.p, what + ' p')
  assert.deepEqual(got.hourRatio ?? undefined, want.hour_ratio, what + ' hour ratio')
  assert.equal(got.lookahead, want.lookahead, what + ' lookahead')
}
const samePolicy = (got, want, what) => {
  const j = Policy.toJSON(got)
  assert.equal(j.mode, want.mode, what + ' mode')
  assert.equal(j.max_idle_s, want.max_idle_s, what + ' max idle')
  assert.equal(j.min_prompt_tokens, want.min_prompt_tokens, what + ' min prompt')
  assert.equal(j.daily_cap, want.daily_cap, what + ' daily cap')
  assert.equal(j.shared_floor_tokens, want.shared_floor_tokens, what + ' floor')
  if (want.hazard) sameHazard(got.hazard, want.hazard, what + ' hazard')
}
const sameTune = (got, want, what) => {
  if (want === null) return assert.equal(got, null, what)
  samePolicy(got.policy, want.policy, what)
  for (const k of ['net', 'base', 'hazardNet']) near(got[k], want[k], `${what} ${k}`)
  near(Number.isFinite(got.ruleNet) ? got.ruleNet : 0, want.ruleNet, what + ' ruleNet')
  for (const k of ['pings', 'rescues', 'requests', 'conversations', 'payable']) assert.equal(got[k], want[k], `${what} ${k}`)
  assert.deepEqual(got.ruleBest, want.ruleBest, what + ' ruleBest')
  samePer(got.perStream, want.perStream, what + ' per stream')
}

test('fixture was made in the time zone the tests run in', () => {
  assert.equal(E.tz, 'America/Sao_Paulo')
  assert.equal(new Date(0).getTimezoneOffset(), 180)
  assert.equal(E.now, now)
})

test('prices', () => {
  for (const p of E.prices) {
    assert.equal(Prices.read(p.model), p.read, `read ${p.model}`)
    near(Prices.expectedPingCost(p.model, 123_456, 789), p.expectedPing, `expected ping ${p.model}`)
    near(Prices.pingCost(p.model, 100_000, 300, 12), p.ping, `ping ${p.model}`)
    near(Prices.requestCost(p.model, 90_000, 70_000, 15_000, 400), p.request, `request ${p.model}`)
  }
})

test('keep rule: which requests count as human turns', () => {
  assert.equal(E.keepRule.length, 24)
  for (const c of E.keepRule) {
    const reqs = streams[c.key].map((r, i) => ({ start: r.t - (i % 3 === 0 ? 3 : 15), done: i % 5 === 4 ? r.t + 400 : r.t, human: r.human }))
    assert.deepEqual(KeepRule.humanTurns(reqs, c.ttl), { human: c.human, count: c.count }, c.key)
  }
})

test('tuner: shared floor, baseline, eligibility', () => {
  assert.equal(Tuner.sharedFloor(streams, ttl), E.sharedFloor)
  near(Tuner.baselineCost(streams), E.baseline, 'baseline')
  for (const c of E.eligibility) assert.deepEqual(Tuner.eligibility(streams[c.key]), c.el, c.key)
})

test('tuner: rule replay', () => {
  for (const c of E.evaluate) sameResult(Tuner.evaluate(streams, { idleH: c.h, minSize: c.m, floor: E.sharedFloor, end, ttl, step }), c, `rule ${c.h}h ${c.m}`)
})

test('tuner: hazard fit', () => {
  sameHazard(Tuner.fitHazard(streams, { end, ttl, step }), E.fitHazard.legacy, 'legacy')
  sameHazard(Tuner.fitHazard(streams, { end, ttl, step, smoothing: Tuner.SMOOTH }), E.fitHazard.smooth, 'smooth')
  sameHazard(Tuner.fitHazard(streams, { end, ttl, step, hours: false }), E.fitHazard.plain, 'plain')
})

test('tuner: hazard replay', () => {
  const hz = Tuner.fitHazard(streams, { end, ttl, step, smoothing: Tuner.SMOOTH })
  const floor = E.sharedFloor
  sameResult(Tuner.evaluateHazard(streams, { hz, floor, end, ttl, step }), E.evaluateHazard.smooth, 'smooth')
  sameResult(Tuner.evaluateHazard(streams, { hz: { ...hz, lookahead: false }, floor, end, ttl, step }), E.evaluateHazard.noLookahead, 'no lookahead')
  sameResult(Tuner.evaluateHazard(streams, { hz, floor, end, ttl, step, maxIdleH: 6 }), E.evaluateHazard.maxIdle6h, '6h')
  sameResult(Tuner.evaluateHazard(streams, { hz, floor, end, ttl, step, from: now - 4 * 86400 }), E.evaluateHazard.fromMid, 'from')
})

test('tuner: the fitted policy', () => {
  sameTune(Tuner.tune(streams), E.tune, 'tune')
})

test('tuner: out-of-sample split, holdout and ceiling', () => {
  const split = Tuner.holdoutSplit(streams)
  assert.deepEqual(split, E.split)
  assert.deepEqual(Tuner.holdoutSplit(streams, 2), E.split2)
  const h = Tuner.holdout(streams, split)
  for (const k of ['net', 'base']) near(h[k], E.holdout[k], 'holdout ' + k)
  for (const k of ['pings', 'rescues', 'pct']) assert.equal(h[k], E.holdout[k], 'holdout ' + k)
  samePer(h.perStream, E.holdout.perStream, 'holdout per stream')
  samePolicy(h.policy, E.holdout.policy, 'holdout policy')
  const c = Tuner.ceiling(streams, { from: split.from, floor: E.sharedFloor })
  near(c.cold, E.ceiling.cold, 'cold'); near(c.perfect, E.ceiling.perfect, 'perfect')
})

test('tuner: short and tiny histories', () => {
  const few = {}
  for (const k of keys) { const v = streams[k].filter(r => r.t >= now - 3 * 86400); if (v.length) few[k] = v }
  assert.equal(Tuner.holdoutSplit(few), E.few.split)
  sameTune(Tuner.tune(few), E.few.tune, 'few')
  const tiny = {}
  for (const k of keys.slice(0, 30)) tiny[k] = streams[k].map(r => ({ ...r, P: 9000, cr: Math.min(r.cr, 8000), cc: 500 }))
  sameTune(Tuner.tune(tiny), E.tiny.tune, 'tiny')
  assert.equal(E.tiny.tune.payable, false)
})

test('policy: every warm-up decision', () => {
  const policies = Object.fromEntries(Object.entries(E.policies).map(([k, v]) => [k, Policy.fromJSON(v)]))
  assert.ok(E.decisions.length > 2000)
  for (const d of E.decisions) {
    const got = Policy.decide(policies[d.policy], { model: d.model, prompt: d.prompt, out: d.out, idle: d.idle, now: d.now, ttl })
    assert.deepEqual(got, { ok: d.ok, why: d.why, pReturn: d.pReturn, need: d.need }, JSON.stringify(d))
  }
  for (const k of E.keepUntil) {
    const got = Policy.keepUntil(policies[k.policy], { model: k.model, prompt: k.prompt, out: k.out, done: k.done, ttl, lead: 60 })
    assert.equal(got, k.until, JSON.stringify(k))
  }
})

test('policy: policy.json round trip and the limit guard', () => {
  for (const [name, j] of Object.entries(E.policies)) assert.deepEqual(Policy.toJSON(Policy.fromJSON(j)), j, name)
  const g = [[true, true, 0.9], [false, false, null], [false, true, null], [false, true, 0.19], [false, true, 0.2]]
  assert.deepEqual(g.map(([at, near_, p]) => Policy.limitGuard(at, near_, p, 0.1, 2)), E.limitGuard)
})

test('format', () => {
  assert.deepEqual([0, 950, 1499, 573_000, 999_600, 41_200_000, 212_000_000, 999_700_000, 1_370_000_000, 15_500_000_000].map(Format.tok), E.format.tok)
  assert.deepEqual([0, 0.4, 4.2, 9.96, 10, 18.4, 123].map(Format.pct), E.format.pct) // Swift was given 4.25; the scan's percents have one decimal
  assert.deepEqual([0, 30, 60, 2700, 4800, 10800, 36000 + 1200, 49 * 3600].map(Format.duration), E.format.duration)
})

// Swift takes the files in the directory's own order, which decided who owns the calls a resumed session copied
const swiftOrder = () => E.fileOrder.map(f => ({ file: path.join(projects, f), folder: path.dirname(f) }))

test('transcripts: the streams read from a projects folder', () => {
  const part = loadClaudeCode(projects, now - 14 * 86400, { files: swiftOrder() })
  const T = E.transcripts
  for (const k of ['requests', 'conversations', 'headless', 'first', 'last']) assert.equal(part[k], T[k], k)
  assert.deepEqual([...part.days].sort(), T.days)
  assert.deepEqual(Object.keys(part.streams).sort(), Object.keys(T.streams).sort())
  for (const [k, want] of Object.entries(T.streams)) assert.deepEqual(part.streams[k], want, k)
})

test('scan: the result the app shows', () => {
  const r = scanPart(loadClaudeCode(projects, now - 14 * 86400, { files: swiftOrder() }), { now, ttl: 3600, projects })
  const S = E.scan
  for (const k of ['wouldHaveSaved', 'pctOfUsage', 'coldStarts', 'rescues', 'daysOfHistory', 'requests', 'conversations', 'usage', 'scoredDays', 'learnedDays', 'coldCost', 'perfectSaved']) {
    assert.equal(r[k], S[k], k)
  }
  assert.equal(r.state, S.state)
  assert.equal(r.policySummary, S.policy)
  assert.equal(r.morePct, Format.more(S.pctOfUsage))
})
