// The warm-up decision. Port of Warmy's Policy.swift (without Codex heartbeats, which Claude Code has none of).
import * as Prices from './prices.js'

const round4 = x => Math.round(x * 1e4) / 1e4

/** The policy Warmy starts from before it has history to learn from. */
export function defaultPolicy() {
  return { mode: 'rule', maxIdle: 4 * 3600, minPrompt: 40_000, dailyCap: 400, floor: 30_000, hazard: null, expectedSavingPct: null, trainedAt: null }
}

/** Block of the local day that t (seconds since 1970) falls in. */
export function hourBlock(t, blocks) {
  if (blocks <= 1) return 0
  const off = -new Date(t * 1000).getTimezoneOffset() * 60
  let s = (t + off) % 86400
  if (s < 0) s += 86400
  return Math.min(blocks - 1, Math.floor(s / (86400 / blocks)))
}

/** Size bucket of a prompt in the hazard table; -1 under the smallest edge. */
export function bucket(hz, prompt) {
  let b = -1
  hz.sizeEdges.forEach((e, i) => { if (prompt >= e) b = i })
  return b
}

/** Chance of a comeback in idle step k (1-based) for size bucket b, at time t (adjusted for the hour when trained). */
export function chance(hz, b, k, t) {
  const row = hz.p[b]
  let v = row[Math.max(1, Math.min(row.length, k)) - 1]
  if (hz.hourRatio && t != null) {
    const r = hz.hourRatio[Math.max(1, Math.min(hz.hourRatio.length, k)) - 1]
    v = Math.min(1, v * r[hourBlock(t, r.length)])
  }
  return v
}

/**
 * Expected net of warming from each step on, stopping at the best moment: v[k] for k in 1...kmax, v[kmax + 1] = 0.
 * cost is one warm-up, gain what a warm comeback saves, pr(k) the chance of a comeback in step k.
 */
export function chainValues(kmax, cost, gain, pr) {
  const v = new Array(kmax + 2).fill(0)
  for (let k = kmax; k >= 1; k--) {
    const c = pr(k)
    v[k] = Math.max(0, -cost + c * gain + (1 - c) * v[k + 1])
  }
  return v
}

/** What a comeback to a warm cache saves over a cold one. */
export function gain(policy, model, prompt, out, write = Prices.WRITE_1H) {
  return (write - Prices.read(model)) * Math.max(0, 0.97 * (prompt + out) - policy.floor)
}

/** Break-even probability of a return within the next cache lifetime for a ping to pay. */
export function needed(policy, model, prompt, out, write = Prices.WRITE_1H) {
  const g = gain(policy, model, prompt, out, write)
  return g > 0 ? Prices.expectedPingCost(model, prompt, out) / g : 1.0
}

/**
 * The plan-limit check before a warm-up; null lets it go out, otherwise the stop reason. Only the hard limit stops
 * every warm-up; near it the warm-up must clear the break-even chance by `margin`.
 */
export function limitGuard(atLimit, nearLimit, pReturn, need, margin = 2) {
  if (atLimit) return 'limit_reached'
  if (!nearLimit) return null
  return pReturn != null && pReturn >= need * margin ? null : 'near_limit'
}

/**
 * Should the chat get another keep-alive at this idle time? now is when the warm-up would go out.
 * Returns { ok, why, pReturn, need }.
 */
export function decide(policy, { model, prompt, out, idle, now, ttl = 3600, write = Prices.writeFor(ttl) }) {
  const need = round4(needed(policy, model, prompt, out, write))
  const withinIdle = idle + ttl <= policy.maxIdle + 60
  const hz = policy.hazard
  if (policy.mode !== 'hazard' || !hz) {
    const ok = withinIdle && prompt >= policy.minPrompt
    return { ok, why: ok ? 'rule' : prompt < policy.minPrompt ? 'too_small' : 'max_idle', pReturn: null, need }
  }
  const b = bucket(hz, prompt)
  if (b < 0) return { ok: false, why: 'too_small', pReturn: null, need }
  const k = Math.max(1, Math.min(hz.p[b].length, Math.round(idle / hz.step)))
  const done = now - k * hz.step
  const pr = j => chance(hz, b, j, done + j * hz.step)
  const p = pr(k)
  let pays
  if (hz.lookahead) {
    const kmax = Math.min(hz.p[b].length, Math.floor((policy.maxIdle + 60 - ttl) / hz.step))
    const v = chainValues(Math.max(kmax, k), Prices.expectedPingCost(model, prompt, out), gain(policy, model, prompt, out, write), pr)
    pays = v[k] > 0
  } else {
    pays = p > need
  }
  const ok = pays && withinIdle
  const why = ok ? (p > need ? 'worth_it' : 'back_later') : pays ? 'max_idle' : 'not_worth_it'
  return { ok, why, pReturn: round4(p), need }
}

/** Last moment this policy would keep a chat warm, given when its last request finished. */
export function keepUntil(policy, { model, prompt, out, done, ttl = 3600, lead = Math.min(60, ttl / 4) }) {
  if (policy.maxIdle <= 0) return done + ttl
  if (policy.mode !== 'hazard' || !policy.hazard) return Math.max(done + ttl, done + policy.maxIdle)
  const step = ttl - lead
  let last = done + ttl
  let k = 1
  while (k * step + ttl <= policy.maxIdle + 60 && k <= 48) {
    const d = decide(policy, { model, prompt, out, idle: k * step, now: done + k * step, ttl })
    if (!d.ok) break
    last = done + k * step + ttl
    k += 1
  }
  return last
}

/** policy.json as the Warmy app writes it. */
export function toJSON(p) {
  const o = { mode: p.mode, max_idle_s: p.maxIdle, min_prompt_tokens: p.minPrompt, daily_cap: p.dailyCap, shared_floor_tokens: p.floor }
  if (p.hazard) {
    o.hazard = { size_edges: p.hazard.sizeEdges, step_s: p.hazard.step, p: p.hazard.p, lookahead: !!p.hazard.lookahead }
    if (p.hazard.hourRatio) o.hazard.hour_ratio = p.hazard.hourRatio
  }
  if (p.expectedSavingPct != null) o.expected_saving_pct = p.expectedSavingPct
  if (p.trainedAt) o.trained_at = p.trainedAt
  return o
}

const isRows = v => Array.isArray(v) && v.length > 0 && v.every(r => Array.isArray(r) && r.length > 0 && r.every(x => typeof x === 'number' && Number.isFinite(x)))

/** Reads policy.json; anything missing or malformed falls back to the default's value. */
export function fromJSON(o) {
  const p = defaultPolicy()
  if (!o || typeof o !== 'object') return p
  if (typeof o.mode === 'string') p.mode = o.mode
  if (Number.isFinite(o.max_idle_s)) p.maxIdle = o.max_idle_s
  if (Number.isFinite(o.min_prompt_tokens)) p.minPrompt = Math.trunc(o.min_prompt_tokens)
  if (Number.isFinite(o.daily_cap)) p.dailyCap = Math.trunc(o.daily_cap)
  if (Number.isFinite(o.shared_floor_tokens)) p.floor = Math.trunc(o.shared_floor_tokens)
  const h = o.hazard
  if (h && typeof h === 'object' && Array.isArray(h.size_edges) && h.size_edges.every(Number.isFinite) && isRows(h.p) && h.p.length === h.size_edges.length) {
    p.hazard = {
      sizeEdges: h.size_edges.map(Math.trunc),
      step: Number.isFinite(h.step_s) && h.step_s > 0 ? h.step_s : 3540,
      p: h.p,
      hourRatio: isRows(h.hour_ratio) ? h.hour_ratio : null,
      lookahead: h.lookahead === true,
    }
  }
  if (Number.isFinite(o.expected_saving_pct)) p.expectedSavingPct = o.expected_saving_pct
  if (typeof o.trained_at === 'string') p.trainedAt = o.trained_at
  return p
}
