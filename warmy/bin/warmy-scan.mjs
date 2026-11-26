#!/usr/bin/env node
// warmy-scan: how much more Claude you would get from the same plan with warm-ups, replayed on your own history.
// Reads ~/.claude/projects (token counts and timestamps). Writes nothing; nothing leaves this machine.
import { scan } from '../scan/scan.mjs'
import { scanText, scanDetails } from '../core/format.js'

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

if (flag('--help') || flag('-h')) {
  console.log(`warmy-scan [--days 14] [--ttl 1h|5m] [--details] [--json] [--projects <folder>]

Replays your last days of Claude Code on this machine and prints how much more Claude the same plan would
have given you with warm-ups. Read-only; nothing is sent anywhere.`)
  process.exit(0)
}

const days = Number(option('--days')) > 0 ? Number(option('--days')) : 14
const ttlArg = option('--ttl')
const ttl = ttlArg === '5m' ? 300 : ttlArg === '1h' ? 3600 : undefined
const now = Number(process.env.WARMY_SCAN_NOW) > 0 ? Number(process.env.WARMY_SCAN_NOW) : Date.now() / 1000
const tty = process.stderr.isTTY && !flag('--json')
let shown = 0
const r = scan({
  days, ttl, now, projects: option('--projects'),
  progress: tty ? (done, total) => {
    const at = Date.now()
    if (at - shown < 100 && done < total) return
    shown = at
    process.stderr.write(`\r  reading transcripts ${done}/${total}   `)
  } : null,
})
if (tty) process.stderr.write('\r\x1b[K')
if (flag('--json')) console.log(JSON.stringify(r))
else {
  console.log(scanText(r))
  if (flag('--details')) console.log('\n' + scanDetails(r))
}
