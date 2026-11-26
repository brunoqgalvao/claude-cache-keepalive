// Writes the synthetic history both the Swift reference and the JS port are run on:
//   streams.json   replay streams for the policy and tuner fixtures
//   projects/      a fake ~/.claude/projects for the transcript reader
// Deterministic (seeded). Run: node tests/fixtures/gen-input.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const NOW = Date.UTC(2026, 10, 20, 15, 0, 0) / 1000

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const MODELS = ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-opus-5-5-20261001']

function gap(r) {
  const u = r()
  if (u < 0.55) return 5 + r() * 240
  if (u < 0.75) return 600 + r() * 2400
  if (u < 0.9) return 3700 + r() * 3 * 3600
  if (u < 0.97) return 5 * 3600 + r() * 9 * 3600
  return 20 * 3600 + r() * 30 * 3600
}

/** One chat's requests on one model: [{ t, model, P, cr, cc, out, human }]. */
function chat(r, start, model, end) {
  const out = []
  let t = start
  let P = 12_000 + Math.floor(r() * 60_000)
  const turns = 3 + Math.floor(r() * 60)
  let prev = null
  for (let i = 0; i < turns && t < end; i++) {
    const cold = prev !== null && t - prev > 3630
    const cr = cold ? 18_000 + Math.floor(r() * 9_000) : Math.max(0, P - 300 - Math.floor(r() * 4000))
    const cc = Math.max(0, P - cr - Math.floor(r() * 200))
    out.push({ t: Math.round(t * 1000) / 1000, model, P, cr: Math.min(cr, P), cc: Math.min(cc, P), out: 50 + Math.floor(r() * 3000), human: r() < 0.45 })
    prev = t
    t += gap(r)
    P += Math.floor(r() * 14_000)
    if (r() < 0.02) P = 25_000 + Math.floor(r() * 20_000)
  }
  return out
}

export function streams() {
  const r = rng(20261120)
  const s = {}
  for (let i = 0; i < 140; i++) {
    const start = NOW - 14 * 86400 + r() * 13.6 * 86400
    const model = MODELS[Math.floor(r() * MODELS.length)]
    const v = chat(r, start, model, NOW)
    if (i % 17 === 0) { let n = 0; for (const q of v) { if (q.human) n += 1; q.humans = n + 2 } }
    if (v.length) s[`chat${String(i).padStart(3, '0')}|${model}|history`] = v
  }
  return s
}

const iso = t => new Date(Math.round(t * 1000)).toISOString()

/** A fake projects folder with the line shapes Claude Code writes, and the ones the reader must skip. */
export function projects(root) {
  fs.rmSync(root, { recursive: true, force: true })
  const r = rng(424242)
  let msg = 0
  for (let s = 0; s < 36; s++) {
    const folder = `-Users-someone-proj${s % 5}`
    const sid = `sess-${String(s).padStart(4, '0')}-0000-4000-8000-${String(1000 + s)}`
    const entrypoint = s % 6 === 5 ? 'sdk-ts' : s % 7 === 3 ? undefined : 'cli'
    const model = MODELS[s % MODELS.length]
    const lines = []
    let t = NOW - 15 * 86400 + r() * 14.5 * 86400
    let P = 15_000 + Math.floor(r() * 50_000)
    let prev = null
    const base = () => ({ sessionId: sid, cwd: `/Users/someone/proj${s % 5}`, ...(entrypoint ? { entrypoint } : {}) })
    const turns = 2 + Math.floor(r() * 40)
    for (let i = 0; i < turns && t < NOW; i++) {
      // the person's message, in the shapes the reader accepts and rejects
      const kind = r()
      const at = t - (r() < 0.2 ? 2 : 12 + r() * 20)
      if (kind < 0.5) lines.push({ type: 'user', timestamp: iso(at), ...base(), message: { role: 'user', content: 'x'.repeat(5 + Math.floor(r() * 30)) } })
      else if (kind < 0.6) lines.push({ type: 'user', timestamp: iso(at), ...base(), message: { role: 'user', content: [{ type: 'text', text: 'hello there' }] } })
      else if (kind < 0.7) lines.push({ type: 'user', timestamp: iso(at), ...base(), toolUseResult: { stdout: 'ok' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'ok' }] } })
      else if (kind < 0.76) lines.push({ type: 'user', timestamp: iso(at), ...base(), isMeta: true, message: { role: 'user', content: 'meta line' } })
      else if (kind < 0.82) lines.push({ type: 'user', timestamp: iso(at), ...base(), message: { role: 'user', content: '<command-name>/clear</command-name>' } })
      else if (kind < 0.86) lines.push({ type: 'user', timestamp: iso(at), ...base(), isSidechain: true, message: { role: 'user', content: 'subagent prompt' } })
      // the answer: one API call over several lines, the output growing
      const steps = 1 + Math.floor(r() * 3)
      for (let k = 0; k < steps; k++) {
        const id = `msg_${String(++msg).padStart(6, '0')}`
        const cold = prev !== null && t - prev > 3630
        const cr = cold ? 20_000 : Math.max(0, P - 500 - Math.floor(r() * 3000))
        const cc = Math.max(0, P - cr - 3)
        const usage = o => ({ input_tokens: 3, cache_creation_input_tokens: cc, cache_read_input_tokens: cr, output_tokens: o,
          cache_creation: s % 9 === 4 ? { ephemeral_5m_input_tokens: cc, ephemeral_1h_input_tokens: 0 } : { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: cc } })
        const final = 20 + Math.floor(r() * 2000)
        const blocks = 1 + Math.floor(r() * 3)
        for (let b = 0; b < blocks; b++) {
          lines.push({ type: 'assistant', timestamp: iso(t + b * 0.4), ...base(), requestId: `req_${id}`, uuid: `u-${id}-${b}`,
            message: { id, role: 'assistant', model, content: [{ type: 'text', text: 'answer' }], usage: usage(b === blocks - 1 ? final : 1 + b) } })
        }
        if (r() < 0.08) lines.push({ type: 'assistant', timestamp: iso(t + 1), ...base(), isSidechain: true, message: { id: `side_${id}`, role: 'assistant', model, usage: usage(9) } })
        if (r() < 0.05) lines.push({ type: 'assistant', timestamp: iso(t + 1), ...base(), message: { id: `syn_${id}`, role: 'assistant', model: '<synthetic>', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } })
        if (r() < 0.05) lines.push({ type: 'assistant', timestamp: iso(t + 1), ...base(), message: { id: `nou_${id}`, role: 'assistant', model, usage: { input_tokens: 5, output_tokens: 2 } } })
        prev = t
        t += k < steps - 1 ? 3 + r() * 40 : gap(r)
        P += Math.floor(r() * 9000)
      }
    }
    lines.push({ type: 'summary', summary: 'A chat', leafUuid: 'x' })
    lines.push('not json at all')
    lines.push({ type: 'user', ...base(), message: { role: 'user', content: 'no timestamp' } })
    const dir = path.join(root, folder)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${sid}.jsonl`)
    fs.writeFileSync(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
    fs.utimesSync(file, NOW - 3600 + s, NOW - 3600 + s)
    // a resumed session copies the earlier calls into its own file
    if (s % 8 === 2) {
      const sid2 = `${sid}-resumed`
      const copied = lines.filter(l => typeof l === 'object' && l.type === 'assistant').slice(0, 12)
      const extra = { type: 'assistant', timestamp: iso(Math.min(NOW - 60, t + 100)), sessionId: sid2, entrypoint: 'cli', message: { id: `msg_r${s}`, role: 'assistant', model, usage: { input_tokens: 3, cache_creation_input_tokens: 400, cache_read_input_tokens: P, output_tokens: 77 } } }
      // written after the original: the reader takes files oldest first
      fs.writeFileSync(path.join(dir, `${sid2}.jsonl`), [...copied.map(l => JSON.stringify({ ...l, sessionId: sid2 })), JSON.stringify(extra)].join('\n') + '\n')
      fs.utimesSync(path.join(dir, `${sid2}.jsonl`), NOW - 60 + s, NOW - 60 + s)
    }
  }
  fs.mkdirSync(path.join(root, '-Users-someone-empty'), { recursive: true })
  fs.writeFileSync(path.join(root, '-Users-someone-empty', 'notes.txt'), 'not a transcript\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(path.join(here, 'streams.json'), JSON.stringify({ now: NOW, streams: streams() }))
  projects(path.join(here, 'projects'))
  console.log('wrote streams.json and projects/')
}
