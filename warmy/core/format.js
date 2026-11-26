// Numbers as Warmy prints them. Port of Format.swift, plus the scan's text.

const trim = (x, digits) => {
  let s = x.toFixed(digits)
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '')
  return s
}

/** 41.2M, 573k, 1.37B, 950. */
export function tok(v) {
  const sign = v < 0 ? '-' : ''
  const a = Math.abs(v)
  if (a >= 1e9) return sign + trim(a / 1e9, a >= 1e11 ? 0 : a >= 1e10 ? 1 : 2) + 'B'
  if (a >= 1e6) { const m = a / 1e6; return sign + (m >= 999.5 ? trim(a / 1e9, 2) + 'B' : trim(m, m >= 100 ? 0 : 1) + 'M') }
  if (a >= 1e3) { const k = a / 1e3; return sign + (k >= 999.5 ? trim(a / 1e6, 1) + 'M' : trim(Math.round(k), 0) + 'k') }
  return sign + String(Math.round(a))
}

/** 18%, 4.2%, 0.4%. */
export function pct(v) {
  const a = Math.abs(v)
  return (a >= 10 || a === 0 ? v.toFixed(0) : v.toFixed(1)) + '%'
}

/** 3 h, 45 min, 1 h 20 min, 30 s. */
export function duration(seconds) {
  const s = Math.round(Math.max(0, seconds))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60), rm = m % 60
  if (h < 48) return rm === 0 || h >= 10 ? `${h} h` : `${h} h ${rm} min`
  return `${Math.floor(h / 24)} d`
}

/** "% more Claude from the same plan": the same work needs (100 - pct)% of the plan. */
export const more = p => (p >= 100 ? 0 : Math.round(1000 * p / (100 - p)) / 10)

export const APP_URL = 'https://warmy.dev/?utm_source=plugin'
const APP_LINE = `With the terminal closed, across every session: ${APP_URL}`
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** What /warmy-scan prints: the result, then where the always-on app is. */
export function scanText(r) {
  if (r.state === 'noClaudeCode') return `No Claude Code history found in ${r.projects}.`
  if (r.state === 'notEnoughHistory') {
    return [
      `Not enough history yet: ${plural(r.daysOfHistory, 'day')} with Claude Code activity, 7 needed.`,
      'Scan again in a few days.',
    ].join('\n')
  }
  if (r.state === 'small') {
    return [
      `Under 1% more Claude over your last ${plural(Math.max(1, r.scoredDays), 'day')}.`,
      'Warmy pays when you keep long chats open and come back after a break.',
    ].join('\n')
  }
  return [
    `${pct(r.morePct)} more Claude from the same plan over your last ${plural(Math.max(1, r.scoredDays), 'day')}.`,
    `${plural(r.rescues, 'cold comeback')} avoided, ${tok(r.wouldHaveSaved)} tokens re-read for less.`,
    '',
    APP_LINE,
  ].join('\n')
}

/** The numbers behind the result, for --details. */
export function scanDetails(r) {
  if (r.state === 'noClaudeCode') return ''
  const lines = [
    `Last ${r.days} days: ${r.requests.toLocaleString('en-US')} requests in ${plural(r.conversations, 'chat')}, ${plural(r.daysOfHistory, 'day')} with activity` +
      (r.headless ? ` (${plural(r.headless, 'headless session')} left out)` : '') + '.',
    `Cache lifetime replayed: ${duration(r.ttl)}. Returns after it expired: ${r.coldStarts}.`,
  ]
  if (r.scoredDays > 0) {
    lines.push(`Fitted on the ${r.learnedDays} older days with activity, scored on the last ${r.scoredDays} days it did not see.`)
    lines.push(`Warm-ups would have saved ${tok(r.wouldHaveSaved)} tokens, ${pct(r.pctOfUsage)} of that usage (${r.warmUps} warm-ups, ${r.rescues} returns kept warm).`)
    if (r.coldCost > 0) lines.push(`Cold returns re-read ${tok(r.coldCost)} tokens there; perfect foresight would have saved ${tok(r.perfectSaved)}.`)
  }
  lines.push(`Policy: ${r.policySummary}.`)
  return lines.join('\n')
}

/** One line for a policy, as the app's status shows it. */
export function policySummary(p) {
  if (p.maxIdle <= 0) return 'warm-ups off (would not pay)'
  if (p.mode === 'hazard' && p.hazard) return `probability policy, chats over ${tok(p.minPrompt)}`
  return `keep up to ${duration(p.maxIdle)}, chats over ${tok(p.minPrompt)}`
}
