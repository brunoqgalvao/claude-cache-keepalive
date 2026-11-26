// Reads Claude Code's transcripts (~/.claude/projects/*/*.jsonl) into replay streams: token counts and timestamps
// only. Port of Warmy's TranscriptScanner (Scanner.swift). Nothing is written and nothing leaves the machine.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as KeepRule from '../core/keeprule.js'

const USAGE = Buffer.from('"usage"')
const USER = Buffer.from('"type":"user"')
const ASSISTANT = Buffer.from('"type":"assistant"')
const SIDECHAIN = Buffer.from('"isSidechain":true')
const TOOL_RESULT = Buffer.from('"toolUseResult"')

const int = v => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : typeof v === 'string' ? (/^[+-]?\d+$/.test(v) ? parseInt(v, 10) : 0) : 0)
const within = (line, needle, limit) => (line.length > limit ? line.subarray(0, limit) : line).includes(needle)

/** A person's message: the last user or assistant message is the user's and carries text, not a tool result. */
export function isHumanTurn(m) {
  if (!m || m.role !== 'user') return false
  if (typeof m.content === 'string') return true
  if (!Array.isArray(m.content)) return false
  let text = false
  for (const b of m.content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'tool_result') return false
    if (b.type === 'text' || b.type === 'image' || b.type === 'document') text = true
  }
  return text
}

/** Whether the message has text a person typed (not a "<command>" or "<system-reminder>" wrapper). Never returned or stored. */
export function hasUserText(m) {
  if (!m || m.role !== 'user') return false
  if (typeof m.content === 'string') return !m.content.startsWith('<')
  if (Array.isArray(m.content)) return m.content.some(b => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<'))
  return false
}

function parseTime(s) {
  if (typeof s !== 'string') return null
  const ms = Date.parse(s)
  return Number.isNaN(ms) ? null : ms / 1000
}

/** One line of a transcript into an event, or null when the scan has no use for it. */
export function readLine(line, since) {
  // api-request blobs hold whole prompts: skip them before parsing
  if (line.length > 200_000 && !within(line, ASSISTANT, 400) && !within(line, USER, 400)) return null
  // a tool's output is never a person's message, and these lines are most of the bytes
  if (line.includes(TOOL_RESULT) && !within(line, ASSISTANT, 2000)) return null
  const isUsage = line.includes(USAGE)
  const isUser = !isUsage && line.includes(USER)
  if (!isUsage && !isUser) return null
  if (line.includes(SIDECHAIN)) return null
  let o
  try { o = JSON.parse(line.toString('utf8')) } catch { return null }
  if (!o || typeof o !== 'object' || typeof o.sessionId !== 'string') return null
  const t = parseTime(o.timestamp)
  if (t === null || t < since) return null
  const e = { sid: o.sessionId, entrypoint: typeof o.entrypoint === 'string' ? o.entrypoint : null, kind: 'seen' }
  const m = o.message && typeof o.message === 'object' ? o.message : null
  if (isUser) {
    if (o.toolUseResult === undefined && m && isHumanTurn(m) && o.isMeta !== true && hasUserText(m)) { e.kind = 'human'; e.t = t }
  } else if (o.type === 'assistant' && m && m.usage && typeof m.usage === 'object' && 'cache_read_input_tokens' in m.usage && m.model !== '<synthetic>') {
    const u = m.usage
    const id = typeof m.id === 'string' ? m.id : typeof o.requestId === 'string' ? o.requestId : typeof o.uuid === 'string' ? o.uuid : crypto.randomUUID()
    const cr = int(u.cache_read_input_tokens), cc = int(u.cache_creation_input_tokens), inp = int(u.input_tokens)
    e.kind = 'call'
    e.id = id
    e.call = { t, model: typeof m.model === 'string' ? m.model : null, P: inp + cr + cc, cr, cc, out: int(u.output_tokens) }
    // which cache lifetime the write was given (not in the Swift scan: the app assumes one hour)
    const w = u.cache_creation
    if (w && typeof w === 'object') { e.w1h = int(w.ephemeral_1h_input_tokens); e.w5m = int(w.ephemeral_5m_input_tokens) }
  }
  return e
}

const CHUNK = 8 << 20

/** The events of one transcript in the window, in file order. */
export function readTranscript(file, since) {
  const events = []
  let fd
  try { fd = fs.openSync(file, 'r') } catch { return events }
  try {
    const chunk = Buffer.allocUnsafe(CHUNK)
    let carry = null
    const take = line => {
      if (line.length === 0) return
      const e = readLine(line, since)
      if (e) events.push(e)
    }
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK, null)
      if (n <= 0) break
      let from = 0
      for (;;) {
        const nl = chunk.indexOf(0x0a, from)
        if (nl < 0 || nl >= n) break
        if (carry) { take(Buffer.concat([...carry, chunk.subarray(from, nl)])); carry = null } else take(chunk.subarray(from, nl))
        from = nl + 1
      }
      if (from < n) (carry ??= []).push(Buffer.from(chunk.subarray(from, n)))
    }
    if (carry) take(Buffer.concat(carry))
  } finally {
    fs.closeSync(fd)
  }
  return events
}

/**
 * The transcripts changed in the window: [{ file, folder }], oldest file first. A resumed session copies its earlier
 * calls into a new file, and a call counts for the session that logged it first, so the order matters. (The Swift
 * scan takes the directory's own order, which the file system does not define.)
 */
export function listTranscripts(projects, since) {
  const files = []
  let dirs
  try { dirs = fs.readdirSync(projects) } catch { return null }
  for (const d of dirs) {
    let names
    try { names = fs.readdirSync(path.join(projects, d)) } catch { continue }
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue
      const file = path.join(projects, d, f)
      try {
        const mtime = fs.statSync(file).mtimeMs
        if (mtime / 1000 >= since) files.push({ file, folder: d, mtime })
      } catch { /* gone */ }
    }
  }
  files.sort((a, b) => a.mtime - b.mtime || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return files
}

const dayKey = t => {
  const d = new Date(t * 1000)
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Every event into its session, then each interactive session into streams (one per session and model, human turns
 * paced by the keep rule). reads: the events of each file, in the order of listTranscripts.
 */
export function buildPart(reads, ttl = 3600) {
  const sessions = new Map()
  const owner = new Map() // API call id -> the session that first logged it
  for (const events of reads) {
    for (const e of events) {
      let s = sessions.get(e.sid)
      if (!s) sessions.set(e.sid, (s = { calls: new Map(), humanTimes: [], entrypoint: null }))
      if (e.entrypoint) s.entrypoint = e.entrypoint
      if (e.kind === 'human') s.humanTimes.push(e.t)
      else if (e.kind === 'call') {
        // one API call spans several lines, and a resumed session copies earlier calls into its own file: count it
        // once, in the session that logged it first, with its final output
        const first = owner.get(e.id)
        if (first !== undefined) {
          const known = first === e.sid ? s.calls.get(e.id) : undefined
          if (known) known.out = Math.max(known.out, e.call.out)
          continue
        }
        owner.set(e.id, e.sid)
        s.calls.set(e.id, { ...e.call, w1h: e.w1h ?? 0, w5m: e.w5m ?? 0 })
      }
    }
  }
  const part = { streams: {}, requests: 0, conversations: 0, headless: 0, days: new Set(), first: null, last: null, w1h: 0, w5m: 0 }
  for (const [sid, s] of sessions) {
    if (s.calls.size === 0) continue
    part.requests += s.calls.size
    part.conversations += 1
    const calls = [...s.calls.values()].sort((a, b) => a.t - b.t)
    for (const c of calls) {
      part.days.add(dayKey(c.t))
      part.first = part.first === null ? c.t : Math.min(part.first, c.t)
      part.last = part.last === null ? c.t : Math.max(part.last, c.t)
    }
    if ((s.entrypoint ?? 'cli').includes('sdk')) { part.headless += 1; continue }
    const humans = s.humanTimes.slice().sort((a, b) => a - b)
    let prevT = -Infinity
    let hi = 0
    const reqs = [], asked = [], person = []
    for (const c of calls) {
      let human = false
      let at = c.t
      while (hi < humans.length && humans[hi] <= c.t) { if (humans[hi] > prevT) { human = true; at = humans[hi] } hi += 1 }
      reqs.push({ t: c.t, model: c.model, P: c.P, cr: c.cr, cc: c.cc, out: c.out, human: false, humans: 0 })
      asked.push(at); person.push(human)
      prevT = c.t
      part.w1h += c.w1h; part.w5m += c.w5m
    }
    // the live rule, per model: a message within 10 s of the last answer is not a human turn
    const byModel = new Map()
    reqs.forEach((r, i) => { const k = r.model ?? ''; (byModel.get(k) ?? byModel.set(k, []).get(k)).push(i) })
    const cid = crypto.createHash('sha256').update(sid).digest('hex').slice(0, 32)
    for (const [m, idx] of byModel) {
      const paced = KeepRule.humanTurns(idx.map(i => ({ start: asked[i], done: reqs[i].t, human: person[i] })), ttl)
      idx.forEach((i, k) => { reqs[i].human = paced.human[k]; reqs[i].humans = paced.count[k] })
      part.streams[`${cid}|${m}|history`] = idx.map(i => reqs[i])
    }
  }
  return part
}

/** Claude Code's interactive history since `since` (seconds), or null when the projects folder is missing. */
export function loadClaudeCode(projects, since, { ttl = 3600, progress = null, files = listTranscripts(projects, since) } = {}) {
  if (files === null) return null
  const reads = files.map(({ file }, i) => {
    const events = readTranscript(file, since)
    progress?.(i + 1, files.length)
    return events
  })
  return buildPart(reads, ttl)
}
