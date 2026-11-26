// Replays usage and fits the warm-up policy. Port of Warmy's Tuner.swift (without Codex heartbeats).
// A request is { t, model, P, cr, cc, out, human, humans? }: t in seconds, P the prompt tokens (input + cache read +
// cache write). A stream is one chat on one model, its requests in time order; streams is { key: request[] }.
import * as Prices from './prices.js'
import * as KeepRule from './keeprule.js'
import * as Policy from './policy.js'

export const IDLE_GRID_H = [0, 1, 2, 3, 4, 6, 8, 12, 24]
export const SIZE_GRID = [20_000, 40_000, 80_000, 150_000]
export const SIZE_EDGES = [20_000, 80_000, 200_000, 500_000]
export const MAX_K = 24
export const HOUR_BLOCKS = 6
export const MIN_TRAIN_DAYS = 5
export const MIN_TEST_DAYS = 2

/** How the time-of-day ratios are smoothed: pseudo-count toward 1, idle steps pooled in groups, and bounds. */
export const SMOOTH = { a: 40, groups: [[1, 3], [4, 8], [9, 24]], bounds: [0.33, 3] }
export const LEGACY = { a: 8, groups: null, bounds: null }

const round4 = x => Math.round(x * 1e4) / 1e4
const timing = (ttl = 3600, lead = Math.min(60, ttl / 4), write = Prices.writeFor(ttl)) => ({ ttl, lead, step: ttl - lead, write })

/** For each request: may it anchor a keep-alive? The chat has shown enough human turns. */
export function eligibility(v) {
  let n = 0
  return v.map(r => {
    if (r.human) n += 1
    return KeepRule.eligible(r.humans ?? n)
  })
}

/** Tokens a cold comeback still reads from the cache (the system prompt and tools every chat shares): the median seen. */
export function sharedFloor(streams, ttl) {
  const misses = []
  for (const v of Object.values(streams)) {
    for (let i = 1; i < v.length; i++) {
      const x = v[i - 1], y = v[i]
      if (y.t - x.t > ttl + 30 && y.P > 20_000 && y.cr < 0.5 * Math.min(x.P, y.P)) misses.push(y.cr)
    }
  }
  if (misses.length < 5) return 30_000
  misses.sort((a, b) => a - b)
  const n = misses.length
  return n % 2 === 1 ? misses[(n - 1) / 2] : Math.trunc((misses[n / 2 - 1] + misses[n / 2]) / 2)
}

export function pingCost(x) {
  return Prices.expectedPingCost(x.model, x.P, x.out)
}

export function rescueValue(x, y, floor, write = Prices.WRITE_1H) {
  return (write - Prices.read(x.model)) * Math.max(0, 0.98 * Math.min(x.P, y.P) - floor)
}

/** The rule policy ("keep up to idleH hours, chats over minSize") replayed: { net, pings, rescues }. */
export function evaluate(streams, { idleH, minSize, floor, end, ttl, step, write = Prices.writeFor(ttl), from = -Infinity, per = null }) {
  const nAllowed = idleH > 0 ? Math.max(0, Math.floor((idleH * 3600 + 60 - ttl) / step)) : 0
  let saved = 0, spent = 0, pings = 0, rescues = 0
  for (const [key, v] of Object.entries(streams)) {
    const el = eligibility(v)
    for (let i = 0; i < v.length; i++) {
      const x = v[i]
      if (x.t < from) continue
      if (x.P < minSize || nAllowed === 0 || !el[i]) continue
      if (i + 1 >= v.length) {
        const k = Math.max(0, Math.min(nAllowed, Math.floor((end - x.t) / step)))
        spent += k * pingCost(x); pings += k
        per?.(key, -k * pingCost(x), false)
        continue
      }
      const y = v[i + 1]
      const g = y.t - x.t
      if (g <= ttl + 30) continue
      const need = Math.ceil((g - ttl) / step)
      if (need <= nAllowed) {
        const s = rescueValue(x, y, floor, write)
        saved += s; spent += need * pingCost(x); pings += need; rescues += 1
        per?.(key, s - need * pingCost(x), true)
      } else {
        spent += nAllowed * pingCost(x); pings += nAllowed
        per?.(key, -nAllowed * pingCost(x), false)
      }
    }
  }
  return { net: saved - spent, pings, rescues }
}

/**
 * Chance of a comeback in the next cache lifetime by chat size and steps idle, scaled by the time of day: per idle
 * step, how much likelier a comeback is in each 4-hour block of the day than over the whole day.
 */
export function fitHazard(streams, { end, ttl, step, hours = true, smoothing = LEGACY }) {
  const nb = SIZE_EDGES.length, nh = HOUR_BLOCKS
  const grid = (r, c) => Array.from({ length: r }, () => new Array(c).fill(0))
  const ev = grid(nb, MAX_K), risk = grid(nb, MAX_K), evH = grid(MAX_K, nh), riskH = grid(MAX_K, nh)
  const hz0 = { sizeEdges: SIZE_EDGES }
  for (const v of Object.values(streams)) {
    const el = eligibility(v)
    for (let i = 0; i < v.length; i++) {
      if (!el[i]) continue
      const x = v[i]
      const b = Policy.bucket(hz0, x.P)
      if (b < 0) continue
      const g = i + 1 < v.length ? v[i + 1].t - x.t : null
      for (let k = 1; k <= MAX_K; k++) {
        const t = k * step
        if (g !== null && g <= t) break
        if (g === null && end - x.t < t + ttl) break
        const hit = g !== null && g <= t + ttl
        const h = Policy.hourBlock(x.t + t, nh)
        risk[b][k - 1] += 1
        riskH[k - 1][h] += 1
        if (hit) { ev[b][k - 1] += 1; evH[k - 1][h] += 1 }
      }
    }
  }
  const col = (m, k) => m.reduce((s, row) => s + row[k], 0)
  const pooled = []
  for (let k = 0; k < MAX_K; k++) pooled.push((col(ev, k) + 1) / (col(risk, k) + 2))
  const a = 8.0
  const p = []
  for (let b = 0; b < nb; b++) {
    const row = []
    for (let k = 0; k < MAX_K; k++) row.push(round4((ev[b][k] + a * pooled[k]) / (risk[b][k] + a)))
    p.push(row)
  }
  let ratio = null
  if (hours) {
    const sm = smoothing
    const groups = sm.groups ?? Array.from({ length: MAX_K }, (_, i) => [i + 1, i + 1])
    ratio = Array.from({ length: MAX_K }, () => new Array(nh).fill(1.0))
    for (const [lo, hi] of groups) {
      const ks = []
      for (let k = lo; k <= hi; k++) if (k >= 1 && k <= MAX_K) ks.push(k - 1)
      if (ks.length === 0) continue
      const eAll = ks.reduce((s, k) => s + col(ev, k), 0)
      const rAll = ks.reduce((s, k) => s + col(risk, k), 0)
      const all = (eAll + 1) / (rAll + 2)
      for (let h = 0; h < nh; h++) {
        const e = ks.reduce((s, k) => s + evH[k][h], 0), r = ks.reduce((s, k) => s + riskH[k][h], 0)
        let v = (e + sm.a * all) / (r + sm.a) / all
        if (sm.bounds) v = Math.min(sm.bounds[1], Math.max(sm.bounds[0], v))
        for (const k of ks) ratio[k][h] = round4(v)
      }
    }
  }
  return { sizeEdges: SIZE_EDGES.slice(), step, p, hourRatio: ratio, lookahead: true }
}

/** The hazard policy replayed: { net, pings, rescues }. */
export function evaluateHazard(streams, { hz, floor, end, ttl, step, write = Prices.writeFor(ttl), maxIdleH = 24, from = -Infinity, per = null }) {
  const probe = { ...Policy.defaultPolicy(), floor }
  let saved = 0, spent = 0, pings = 0, rescues = 0
  const kmax = Math.min(MAX_K, hz.p[0]?.length ?? MAX_K, Math.max(0, Math.floor((maxIdleH * 3600 + 60 - ttl) / step)))
  for (const [key, v] of Object.entries(streams)) {
    const el = eligibility(v)
    for (let i = 0; i < v.length; i++) {
      const x = v[i]
      if (!el[i] || x.t < from) continue
      const b = Policy.bucket(hz, x.P)
      if (b < 0) continue
      const need = Policy.needed(probe, x.model, x.P, x.out, write)
      const nxt = i + 1 < v.length ? v[i + 1] : null
      const g = nxt ? nxt.t - x.t : null
      if (g !== null && g <= ttl + 30) continue
      const pr = k => Policy.chance(hz, b, k, x.t + k * hz.step)
      const chain = hz.lookahead ? Policy.chainValues(kmax, pingCost(x), Policy.gain(probe, x.model, x.P, x.out, write), pr) : []
      let n = 0
      let covered = false
      for (let k = 1; k <= MAX_K; k++) {
        const t = k * step
        if (g !== null && t >= g) break
        if (g === null && t > end - x.t) break
        if (t + ttl > maxIdleH * 3600 + 60) break
        if (hz.lookahead) {
          if (k >= chain.length || chain[k] <= 0) break
        } else if (pr(k) <= need) break
        n += 1
        if (g !== null && t + ttl >= g) { covered = true; break }
      }
      spent += n * pingCost(x); pings += n
      let s = 0
      if (covered && nxt) { s = rescueValue(x, nxt, floor, write); saved += s; rescues += 1 }
      per?.(key, s - n * pingCost(x), covered)
    }
  }
  return { net: saved - spent, pings, rescues }
}

/** What the requests cost with the cache they used (input side only). */
export function baselineCost(streams, write = Prices.WRITE_1H) {
  let total = 0
  for (const v of Object.values(streams)) {
    for (const r of v) total += Math.max(0, r.P - r.cr - r.cc) + write * r.cc + Prices.read(r.model) * r.cr
  }
  return total
}

const lastT = streams => Object.values(streams).reduce((m, v) => (v.length ? Math.max(m, v[v.length - 1].t) : m), -Infinity)
const firstT = streams => Object.values(streams).reduce((m, v) => (v.length ? Math.min(m, v[0].t) : m), Infinity)
const perStream = () => {
  const per = {}
  return [per, (k, v, r) => { const e = per[k] ?? (per[k] = { net: 0, rescues: 0 }); e.net += v; if (r) e.rescues += 1 }]
}

/** Fits the policy on the streams: the better of the rule grid and the hazard table. null when there are no requests. */
export function tune(streams, opts = {}) {
  const { ttl, step, write } = timing(opts.ttl, opts.lead, opts.write)
  const n = Object.values(streams).reduce((s, v) => s + v.length, 0)
  if (n === 0) return null
  const end = lastT(streams)
  const start = firstT(streams)
  const floor = sharedFloor(streams, ttl)
  const base = Math.max(1, baselineCost(streams, write))
  let best = { h: 0, m: SIZE_GRID[0], net: -Infinity, pings: 0, rescues: 0 }
  for (const h of IDLE_GRID_H) {
    for (const m of SIZE_GRID) {
      const r = evaluate(streams, { idleH: h, minSize: m, floor, end, ttl, step, write })
      if (r.net > best.net) best = { h, m, net: r.net, pings: r.pings, rescues: r.rescues }
    }
  }
  const hz = fitHazard(streams, { end, ttl, step, smoothing: SMOOTH })
  const hres = evaluateHazard(streams, { hz, floor, end, ttl, step, write })
  const useHazard = hres.net >= best.net && hres.net > 0
  const spanDays = Math.max(1e-6, (end - start) / 86400)
  const p = Policy.defaultPolicy()
  p.mode = useHazard ? 'hazard' : 'rule'
  p.maxIdle = useHazard ? 24 * 3600 : best.h * 3600
  p.minPrompt = useHazard ? SIZE_EDGES[0] : best.m
  const chosenPings = useHazard ? hres.pings : best.pings
  p.dailyCap = Math.max(100, Math.ceil(chosenPings / spanDays * 1.5 / 50) * 50)
  p.floor = floor
  p.hazard = hz
  const net = useHazard ? hres.net : best.net
  const payable = Math.max(hres.net, best.net) > 0
  if (!payable) p.maxIdle = 0
  p.trainedAt = new Date(opts.nowMs ?? Date.now()).toISOString().replace(/\.\d+Z$/, 'Z')
  const [per, acc] = perStream()
  if (payable) {
    if (useHazard) evaluateHazard(streams, { hz, floor, end, ttl, step, write, per: acc })
    else evaluate(streams, { idleH: best.h, minSize: best.m, floor, end, ttl, step, write, per: acc })
  }
  return {
    policy: p, net: payable ? net : 0, base, pings: payable ? chosenPings : 0,
    rescues: payable ? (useHazard ? hres.rescues : best.rescues) : 0,
    requests: n, conversations: Object.keys(streams).length, payable, perStream: per,
    hazardNet: hres.net, ruleNet: best.net, ruleBest: { h: best.h, m: best.m },
  }
}

const startOfDay = t => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return d.getTime() / 1000 }

/**
 * Where the history is cut for an out-of-sample number: the newest days with activity are scored, the days before
 * them are learned from. null under 7 days with activity. Returns { from, trainDays, testDays }.
 */
export function holdoutSplit(streams, testDays = 4) {
  const hours = new Set()
  const dayStarts = new Set()
  for (const v of Object.values(streams)) {
    for (const r of v) {
      const h = Math.floor(r.t / 3600)
      if (hours.has(h)) continue
      hours.add(h)
      dayStarts.add(startOfDay(r.t))
    }
  }
  const days = [...dayStarts].sort((a, b) => a - b)
  const test = Math.min(testDays, days.length - MIN_TRAIN_DAYS)
  if (test < MIN_TEST_DAYS) return null
  return { from: days[days.length - test], trainDays: days.length - test, testDays: test }
}

export const pctOf = (net, base) => (base > 0 ? Math.round(1000 * Math.max(0, net) / base) / 10 : 0)

/**
 * Fits the policy on the requests before the split and replays it on the requests after it. Chats that started
 * before the split keep their earlier turns, so they are eligible as live.
 */
export function holdout(streams, split, opts = {}) {
  const { ttl, lead, step, write } = timing(opts.ttl, opts.lead, opts.write)
  const older = {}, newer = {}
  for (const [k, v] of Object.entries(streams)) {
    const before = v.filter(r => r.t < split.from), after = v.filter(r => r.t >= split.from)
    if (before.length) older[k] = before
    if (after.length) newer[k] = after
  }
  const out = { split, policy: null, net: 0, base: baselineCost(newer, write), pings: 0, rescues: 0, perStream: {}, pct: 0 }
  const fit = tune(older, { ttl, lead, write, nowMs: opts.nowMs })
  if (!fit) return out
  out.policy = fit.policy
  if (!fit.payable) return out
  const p = fit.policy
  const lt = lastT(streams)
  const end = Number.isFinite(lt) ? lt : split.from
  const [per, acc] = perStream()
  const r = p.mode === 'hazard' && p.hazard
    ? evaluateHazard(streams, { hz: p.hazard, floor: p.floor, end, ttl, step, write, maxIdleH: p.maxIdle / 3600, from: split.from, per: acc })
    : evaluate(streams, { idleH: p.maxIdle / 3600, minSize: p.minPrompt, floor: p.floor, end, ttl, step, write, from: split.from, per: acc })
  out.net = r.net; out.pings = r.pings; out.rescues = r.rescues; out.perStream = per
  out.pct = pctOf(out.net, out.base)
  return out
}

/**
 * What cold returns cost on the scored days, and the most warming could have saved there with perfect foresight.
 * Returns { cold, perfect }.
 */
export function ceiling(streams, { from, floor, ttl = 3600, lead = Math.min(60, ttl / 4), write = Prices.writeFor(ttl) }) {
  const step = ttl - lead
  const out = { cold: 0, perfect: 0 }
  for (const v of Object.values(streams)) {
    for (let i = 1; i < v.length; i++) {
      const x = v[i - 1], y = v[i]
      if (x.t < from) continue
      const gap = y.t - x.t
      if (gap <= ttl + 30) continue
      const value = rescueValue(x, y, floor, write)
      const need = Math.ceil((gap - ttl) / step)
      out.cold += value
      out.perfect += Math.max(0, value - need * pingCost(x))
    }
  }
  return out
}
