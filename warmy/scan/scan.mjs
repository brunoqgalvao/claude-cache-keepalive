// The free scan: replays the last days of Claude Code history. The policy is fitted on the older days and scored on
// the newest ones it did not see. Port of TranscriptScanner.run (Scanner.swift), Claude Code only.
import os from 'node:os'
import path from 'node:path'
import * as Tuner from '../core/tuner.js'
import * as Prices from '../core/prices.js'
import { more, policySummary } from '../core/format.js'
import { defaultPolicy, toJSON } from '../core/policy.js'
import { loadClaudeCode } from './transcripts.mjs'

export function projectsDir(env = process.env) {
  if (env.WARMY_CLAUDE_PROJECTS) return env.WARMY_CLAUDE_PROJECTS
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
}

/** The live policy needs this many requests before it replaces the default, as the app's daily retune. */
export const MIN_REQUESTS = 200

const percent = (part, whole) => (whole > 0 ? Math.round(1000 * part / whole) / 10 : 0)
const startOfDay = t => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return d }
const calendarDays = (from, to) => Math.round((Date.UTC(to.getFullYear(), to.getMonth(), to.getDate()) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000)

/** The cache lifetime the history was written with: five minutes only when most cache writes were given that. */
export function historyTtl(part) {
  return part.w5m > part.w1h ? 300 : 3600
}

/** The scan's result from loaded history. `part` is loadClaudeCode's; ttl in seconds. */
export function scanPart(part, { days = 14, now = Date.now() / 1000, ttl = historyTtl(part), projects = '' } = {}) {
  const empty = { state: 'noClaudeCode', projects, days, ttl }
  if (!part || part.requests === 0) return empty
  const write = Prices.writeFor(ttl)
  const opts = { ttl, write, nowMs: now * 1000 }
  const streams = {}
  for (const [k, v] of Object.entries(part.streams)) streams['claude-code|' + k] = v
  const tuned = Tuner.tune(streams, opts)
  const split = Tuner.holdoutSplit(streams)
  const held = split ? Tuner.holdout(streams, split, opts) : null
  let coldStarts = 0
  for (const v of Object.values(streams)) {
    const el = Tuner.eligibility(v)
    for (let i = 1; i < v.length; i++) if (el[i - 1] && v[i - 1].P >= Tuner.SIZE_GRID[0] && v[i].t - v[i - 1].t > ttl + 30) coldStarts += 1
  }
  const net = Math.max(0, held?.net ?? 0)
  const base = held?.base ?? 0
  const pct = held?.pct ?? 0
  const ceiling = Tuner.ceiling(streams, { from: split?.from ?? Infinity, floor: held?.policy?.floor ?? Tuner.sharedFloor(streams, ttl), ttl, write })
  const scoredDays = split ? calendarDays(startOfDay(split.from), startOfDay(now)) + 1 : 0
  let state = 'ok'
  if (part.days.size < 7 || !held) state = 'notEnoughHistory'
  else if (pct < 1 || net < 5_000_000 * scoredDays / 14) state = 'small'
  // the policy that warms from now on learns from every day; the % it reports is the out-of-sample one
  const interactive = Object.values(streams).reduce((s, v) => s + v.length, 0)
  const trained = !!tuned && interactive >= MIN_REQUESTS
  const live = trained ? { ...tuned.policy, expectedSavingPct: held ? held.pct : null } : defaultPolicy()
  // one policy per cache lifetime a session can have: the mod picks by what each chat actually uses
  const policies = {}
  if (trained) {
    for (const t of [3600, 300]) {
      const fit = t === ttl ? { policy: live } : Tuner.tune(streams, { ttl: t, nowMs: now * 1000 })
      if (fit) policies[t] = toJSON(fit.policy)
    }
  }
  const wouldHaveSaved = Math.trunc(net)
  const usage = Math.trunc(base)
  const perfectSaved = Math.trunc(Math.max(wouldHaveSaved, ceiling.perfect))
  return {
    state, projects, days, ttl,
    wouldHaveSaved, pctOfUsage: pct, morePct: more(pct), coldStarts, rescues: held?.rescues ?? 0, warmUps: held?.pings ?? 0,
    daysOfHistory: part.days.size, requests: part.requests, conversations: part.conversations, headless: part.headless, usage,
    scoredDays, learnedDays: split?.trainDays ?? 0, coldCost: Math.trunc(ceiling.cold), perfectSaved,
    coldPct: percent(Math.trunc(ceiling.cold), usage), perfectPct: percent(perfectSaved, usage),
    policySummary: tuned ? policySummary(tuned.policy) : '', trained, trainedAt: trained ? live.trainedAt : null,
    policy: toJSON(live), policies,
  }
}

/** Reads the transcripts and scans them. */
export function scan({ projects = projectsDir(), days = 14, now = Date.now() / 1000, ttl, progress = null } = {}) {
  const part = loadClaudeCode(projects, now - days * 86400, { progress })
  if (!part) return { state: 'noClaudeCode', projects, days, ttl: ttl ?? 3600 }
  return scanPart(part, { days, now, ttl: ttl ?? historyTtl(part), projects })
}
