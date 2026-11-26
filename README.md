# Warmy for Claude Code

**More Claude from the same plan.**

Claude Code's prompt cache lasts an hour. Come back after that and your next message rewrites the whole chat at twice the input price. Warmy keeps the chats you come back to warm, and leaves the rest alone.

![The row above the prompt while a chat is being warmed](docs/warmy-band.png)

Free and MIT. Not affiliated with Anthropic.

## Install

Needs Claude Code 2.1.287 or later. The scan also needs Node.js 18 or later.

```
/plugin marketplace add brunoqgalvao/claude-cache-keepalive
/plugin install warmy@warmy
```

From a shell, the same two lines after `claude`: `claude plugin marketplace add ...`, `claude plugin install warmy@warmy`.

## The scan

```
/warmy-scan
```

```
18% more Claude from the same plan over your last 4 days.
41 cold comebacks avoided, 212M tokens re-read for less.
```

That is an example; yours comes from your own last 14 days. It reads token counts and timestamps from `~/.claude/projects` on your machine. Nothing is written and nothing is sent anywhere. If the number is small, it says so.

`/warmy-scan details` adds the numbers behind it. Without Claude Code: `node warmy/bin/warmy-scan.mjs --details`.

## Warming

Nothing to arm. Talk to a chat twice and Warmy watches it. A minute before its cache expires, it sends a warm-up if you are likely to be back, and stops when you are not.

It is the same after `/clear`, in a new session and after a restart.

A row above the prompt says what is happening:

```
warmy · warm until 15:02 · next check in 41 min
warmy · warmed 15:01 (read 182k) · next check in 59 min
warmy · not warming: another warm-up would not pay (after 2 warm-ups)
warmy · warm-up failed: the API answered 429 after 2 retries
```

`/warmy` shows this chat's numbers and what Warmy has spent and saved so far. `/warmy off` stops every warm-up, `/warmy on` brings them back.

## What it costs

A warm-up is a real request. It reads your chat at the cache price and gets a one-word answer.

| | 150k-token chat, in input-token equivalents |
|---|---|
| One warm-up (read at 0.05x, Opus 5.5) | about 7.5k |
| One cold comeback (rewrite at 2x) | about 300k |

A warm-up you come back to saves about 40 times its cost. One you do not come back to is spent for nothing. Warm-ups count against your plan like any request; on an API key they are billed.

Warmy sends one only when the chance you return, times what a warm comeback saves, is more than the warm-up costs. `/warmy` shows what it spent and what it saved.

## Want it with the terminal closed?

The plugin lives inside Claude Code. It warms the sessions you have open, and stops when you quit Claude Code or your Mac sleeps.

The [Warmy app](https://warmy.dev/?utm_source=plugin) for Mac is the always-on version: it works with the terminal closed, across all your sessions and accounts, from the menu bar, with a receipt of what it saved you.

## How it works

**Prediction.** Once a day Warmy replays your last 14 days of Claude Code and learns, for chats of each size, how likely you are to be back in each idle hour, and how that changes with the time of day. At each check it compares the expected saving of staying warm with the cost of the warm-ups that takes, looking at the hours ahead together, so a chat can be held through a quiet hour before a likely one. With under 200 requests of history it uses a fixed rule: chats over 40k tokens, up to four hours.

**The scan's number.** The policy is fitted on the older days and scored on the newest days it has not seen, so the percentage is not the policy grading its own homework. It is in Anthropic's price ratios (cache read 0.05x to 0.1x, one-hour write 2x, five-minute write 1.25x). "18% more" means the same work would have used 15% less.

**Which chats.** Only chats with at least two messages you typed, of 20k tokens or more. Headless runs (`claude -p`, the SDK), subagents and one-shot chats are never warmed.

**The warm-up.** A fork of the chat with no tools, sent by a timer inside Claude Code. It reads the chat from the cache, which renews it. Nothing is added to your conversation.

**The cache lifetime.** Read from what your own session was given: one hour on a subscription, five minutes on an API key unless you set `promptCacheTtl`. A five-minute cache is checked at four minutes, on a policy fitted for it. Until a response says which one the chat has, nothing is sent.

**When it stops.** When another warm-up would not pay; at the daily cap; at your plan's limit, and near the weekly limit unless a comeback is twice as likely as needed; when a warm-up does not reuse the chat's cache; when the API keeps failing (two quick retries). Each reason is shown.

**Privacy.** No telemetry. No network request other than the warm-ups Claude Code itself sends to the model you are using.

## Limits

- It runs only while Claude Code is open and the machine is awake. A check that comes late sends nothing.
- After a restart or `--resume`, Claude Code has nothing to fork until you send a message in that chat. Warming starts again then.
- In auto mode the warm-up runs as a background agent. Each one leaves a finished "Warmy cache keep-alive" row in `/tasks`, nothing in the chat, and Claude Code reviews its one-word reply with a small extra request.
- The warm-up is a forked request. Measured on the real API (subscription, 26/11/2026): it reads the whole chat from the cache and writes at most a few hundred tokens. That a read renews the hour is how Anthropic documents the cache, not something this plugin has timed.
- Anthropic does not publish how plan limits count cached tokens. The numbers here use the published price ratios.
- With the Warmy app connected, the plugin sends nothing: the app is already warming.
- Mods can be switched off by settings or by an organization's policy.

## Options and commands

In `/config`, under warmy:

    Warming:  on | off      off leaves only the scan
    Display:  band | status the row above the prompt, or the status entry under it

    /warmy-scan [details]   the scan
    /warmy                  what Warmy is doing for this chat
    /warmy off | on         stop or resume warm-ups, in every session

## Development

```sh
cd warmy
npm test                    # the JS port against fixtures made by Warmy's Swift code, and the warming decisions
claude plugin validate .
claude plugin test .        # the mod on the engine's test kit, with a mock clock and a scripted fork
```

To watch it in a real Claude Code without spending a token, `warmy/dev/mock-api.mjs` stands in for the API, and `WARMY_DEV_TTL_S=90` makes the cache lifetime 90 seconds:

```sh
node warmy/dev/mock-api.mjs 8899 /tmp/mock.jsonl &
WARMY_DEV_TTL_S=90 ANTHROPIC_BASE_URL=http://127.0.0.1:8899 ANTHROPIC_API_KEY=sk-ant-mock \
  CLAUDE_CONFIG_DIR=/tmp/cc claude --plugin-dir warmy
```

The policy, tuner and scan are a port of the Warmy app's (`warmy/core`, `warmy/scan`); `warmy/tests/fixtures` says how the fixtures are made.

## Credits

[Cache Tax](https://github.com/karanb192/cache-tax) by Karan Bansal (MIT) showed that a mod can keep the cache warm with a fork. The tests of this mod follow the shape of its test world.

## Also here

The first form of this project, a pass-through proxy for Claude Code and a patch for opencodex: [docs/proxy-and-opencodex.md](docs/proxy-and-opencodex.md).

MIT. See [LICENSE](LICENSE).
