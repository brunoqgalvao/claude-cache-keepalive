// Anthropic's price ratios in base-input-token equivalents. Port of Warmy's Prices.swift.

export const WRITE_1H = 2.0
export const WRITE_5M = 1.25
export const OUTPUT = 5.0

const READ_TABLE = {
  'claude-opus-5-5': 0.05,
  'claude-sonnet-5-5': 0.05,
  'claude-fable-5-1': 0.025,
  'claude-fable-5-2': 0.025,
}

/** Cache read ratio per model; 0.1 when the model is not in the table. */
export function read(model) {
  if (model == null) return 0.1
  if (Object.hasOwn(READ_TABLE, model)) return READ_TABLE[model]
  for (const k of Object.keys(READ_TABLE)) if (model.startsWith(k)) return READ_TABLE[k]
  return 0.1
}

/** The cache write ratio for a cache lifetime in seconds. */
export function writeFor(ttl) {
  return ttl >= 3600 ? WRITE_1H : WRITE_5M
}

/** Cost of one keep-alive as measured: read + write + input + 10. */
export function pingCost(model, readTokens, writeTokens, input, write = WRITE_1H) {
  return read(model) * readTokens + write * writeTokens + input + 10
}

/** Expected cost of the next keep-alive for a chat of this size. */
export function expectedPingCost(model, prompt, out) {
  return read(model) * (prompt + out) + WRITE_1H * 30 + 5 * 5
}

/** Cost of one request with the cache it actually used, output included. */
export function requestCost(model, prompt, cacheRead, cacheWrite, output, write = WRITE_1H) {
  return Math.max(0, prompt - cacheRead - cacheWrite) + write * cacheWrite + read(model) * cacheRead + OUTPUT * output
}
