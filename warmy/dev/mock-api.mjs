#!/usr/bin/env node
// A stand-in for the Anthropic API, for trying the mod in a real Claude Code without spending a token:
//   node dev/mock-api.mjs 8899 /tmp/mock.jsonl
//   ANTHROPIC_BASE_URL=http://127.0.0.1:8899 ANTHROPIC_API_KEY=sk-ant-mock CLAUDE_CONFIG_DIR=/tmp/cc claude --plugin-dir .
// It answers every /v1/messages with one line of text and keeps a prompt cache modelled on the API's documented one:
// an entry per cache_control breakpoint, keyed by everything before it, living for the lifetime the breakpoint asked
// for, found again from a later breakpoint up to 20 blocks on, and renewed when read. So the usage it reports says
// whether a request (a warm-up included) repeated a cached prefix. It is a model, not Anthropic's server.
import http from 'node:http'
import fs from 'node:fs'
import crypto from 'node:crypto'

const port = Number(process.argv[2]) || 8899
const logFile = process.argv[3] || null
const cache = new Map() // prefix hash -> { until, ttl }
// MOCK_TOKEN_SCALE=4 makes every prompt count four times its size, to try a big chat with a short one
const scale = Number(process.env.MOCK_TOKEN_SCALE) || 1
const tokens = text => Math.ceil(text.length / 3 * scale)

/** Every block of the request in the API's order (tools, system, messages), each with a hash of everything up to and including it. */
function blocks(body) {
  const out = []
  let prefix = body.model + '\n'
  const add = (block, text) => {
    prefix += text + '\n'
    out.push({ hash: crypto.createHash('sha256').update(prefix).digest('hex'), size: tokens(prefix), ttl: block && block.cache_control ? (block.cache_control.ttl === '1h' ? 3600 : 300) : 0 })
  }
  for (const t of body.tools ?? []) add(t, JSON.stringify({ ...t, cache_control: undefined }))
  const system = typeof body.system === 'string' ? [{ type: 'text', text: body.system }] : body.system ?? []
  // the billing header block differs between the chat and its agents, and the real API reads across it (measured)
  for (const b of system) if (!String(b.text ?? '').startsWith('x-anthropic-billing-header')) add(b, JSON.stringify({ ...b, cache_control: undefined }))
  for (const m of body.messages ?? []) {
    const content = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? []
    for (const b of content) add(b, m.role + JSON.stringify({ ...b, cache_control: undefined }))
  }
  return { all: out, total: tokens(prefix) }
}

/** How far back from a breakpoint the API looks for an earlier entry. */
const LOOKBACK = 20

function usageFor(body, now) {
  const { all, total } = blocks(body)
  const points = all.filter(b => b.ttl)
  let read = 0, readTtl = null
  all.forEach((b, i) => {
    if (!b.ttl) return
    for (let j = i; j >= Math.max(0, i - LOOKBACK); j--) {
      const e = cache.get(all[j].hash)
      if (e && e.until > now) {
        if (all[j].size > read) { read = all[j].size; readTtl = e.ttl }
        e.until = now + e.ttl * 1000 // a read renews the entry for its own lifetime
        break
      }
    }
  })
  const last = points.at(-1)
  const written = last ? Math.max(0, last.size - read) : 0
  let w1h = 0, w5m = 0
  for (const p of points) if (p.size > read) cache.set(p.hash, { until: now + p.ttl * 1000, ttl: p.ttl })
  if (written > 0) { if (last.ttl === 3600) w1h = written; else w5m = written }
  return {
    usage: { input_tokens: Math.max(1, total - read - written), cache_creation_input_tokens: written, cache_read_input_tokens: read, output_tokens: 6,
      cache_creation: { ephemeral_5m_input_tokens: w5m, ephemeral_1h_input_tokens: w1h } },
    points: points.length, ttls: [...new Set(points.map(p => p.ttl))], readTtl,
  }
}

const lastUserText = body => {
  const m = [...(body.messages ?? [])].reverse().find(x => x.role === 'user')
  if (!m) return ''
  const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
  const t = [...blocks].reverse().find(b => b.type === 'text')
  return t ? t.text.slice(0, 80) : `[${blocks.map(b => b.type).join(',')}]`
}

http.createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    if (req.method !== 'POST' || !req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(req.url.includes('count_tokens') ? { input_tokens: tokens(raw) } : { type: 'error', error: { type: 'not_found_error', message: 'mock' } }))
    }
    let body
    try { body = JSON.parse(raw) } catch { res.writeHead(400); return res.end() }
    if (process.env.MOCK_DUMP_DIR) fs.writeFileSync(`${process.env.MOCK_DUMP_DIR}/${Date.now()}.json`, JSON.stringify({ url: req.url, headers: { ...req.headers, "x-api-key": undefined, authorization: undefined }, body }))
    const now = Date.now()
    const u = usageFor(body, now)
    const text = 'ok'
    if (logFile) {
      fs.appendFileSync(logFile, JSON.stringify({ at: new Date(now).toISOString(), model: body.model, messages: body.messages?.length ?? 0, tools: body.tools?.length ?? 0, stream: !!body.stream,
        maxTokens: body.max_tokens, lastUser: lastUserText(body), breakpoints: u.points, ttls: u.ttls, readTtl: u.readTtl, usage: u.usage }) + '\n')
    }
    const message = { id: 'msg_mock_' + crypto.randomBytes(6).toString('hex'), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...u.usage, output_tokens: 1 } }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: u.usage }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    send('message_start', { message })
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: u.usage })
    send('message_stop', {})
    res.end()
  })
}).listen(port, '127.0.0.1', () => console.log(`mock Anthropic API on http://127.0.0.1:${port}`))
