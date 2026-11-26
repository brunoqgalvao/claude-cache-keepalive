// Which chats are kept warm. Port of Warmy's KeepRule.swift.

/** A chat is kept once it has shown this many human turns. One-shot runs and subagent tasks show one. */
export const MIN_HUMAN_TURNS = 2

/** A person's message counts as a human turn only when it came at least this long after the chat's previous answer. */
export function minHumanGap(ttl = 3600) {
  return Math.min(10, ttl / 10)
}

export function countsAsHuman(human, firstTurn, sinceLastAnswer, ttl = 3600) {
  return human && (firstTurn || sinceLastAnswer >= minHumanGap(ttl))
}

export function eligible(humanTurns) {
  return humanTurns >= MIN_HUMAN_TURNS
}

/**
 * The live rule over one chat's history. reqs: [{ start, done, human }] in any order. Requests are taken as their
 * answers finish; the gap is measured from a request's start to the answer that finished just before it.
 * Returns { human: boolean[], count: number[] } aligned with reqs.
 */
export function humanTurns(reqs, ttl = 3600) {
  const human = new Array(reqs.length).fill(false)
  const count = new Array(reqs.length).fill(0)
  const order = reqs.map((_, i) => i).sort((a, b) => reqs[a].done - reqs[b].done || a - b)
  let lastDone = null
  let n = 0
  for (const i of order) {
    const r = reqs[i]
    human[i] = countsAsHuman(r.human, lastDone === null, r.start - (lastDone ?? r.start), ttl)
    if (human[i]) n += 1
    count[i] = n
    lastDone = r.done
  }
  return { human, count }
}
