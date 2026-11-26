// Runs Warmy's own Swift code (WarmCore) on the synthetic history and writes what the JS port must reproduce.
// See ../README.md for how to build it against a scratch copy of the Warmy app's sources.
import Foundation
@testable import WarmCore

let dir = URL(fileURLWithPath: CommandLine.arguments[1])
let raw = try! JSONSerialization.jsonObject(with: Data(contentsOf: dir.appendingPathComponent("streams.json"))) as! [String: Any]
let now = Util.double(raw["now"])!
var streams: [String: [UsageReq]] = [:]
for (k, v) in raw["streams"] as! [String: [[String: Any]]] {
    streams[k] = v.map {
        UsageReq(t: Util.double($0["t"])!, model: $0["model"] as? String, P: Util.int($0["P"]), cr: Util.int($0["cr"]), cc: Util.int($0["cc"]),
                 out: Util.int($0["out"]), human: ($0["human"] as? Bool) ?? false, humans: $0["humans"] == nil ? nil : Util.int($0["humans"]))
    }
}
let keys = streams.keys.sorted()
let ttl = 3600.0, lead = 60.0, step = ttl - lead

func perJSON(_ p: [String: (net: Double, rescues: Int)]) -> [String: Any] { p.mapValues { ["net": $0.net, "rescues": $0.rescues] } }
func resJSON(_ r: (net: Double, pings: Int, rescues: Int)) -> [String: Any] { ["net": r.net, "pings": r.pings, "rescues": r.rescues] }
func hzJSON(_ h: Policy.Hazard) -> [String: Any] { h.json() }
func splitJSON(_ s: Tuner.Split?) -> Any { s.map { ["from": $0.from, "trainDays": $0.trainDays, "testDays": $0.testDays] as [String: Any] } ?? NSNull() }
func holdJSON(_ h: Tuner.Holdout) -> [String: Any] {
    ["net": h.net, "base": h.base, "pings": h.pings, "rescues": h.rescues, "pct": h.pct, "perStream": perJSON(h.perStream),
     "policy": h.policy.map { $0.json() as Any } ?? NSNull()]
}
func tuneJSON(_ r: Tuner.Result?) -> Any {
    guard let r = r else { return NSNull() }
    var p = r.policy.json(); p["trained_at"] = nil
    return ["policy": p, "net": r.net, "base": r.base, "pings": r.pings, "rescues": r.rescues, "requests": r.requests, "conversations": r.conversations,
            "payable": r.payable, "hazardNet": r.hazardNet, "ruleNet": r.ruleNet.isFinite ? r.ruleNet : 0, "ruleBest": ["h": r.ruleBest.h, "m": r.ruleBest.m],
            "perStream": perJSON(r.perStream)] as [String: Any]
}

var out: [String: Any] = ["now": now, "tz": TimeZone.current.identifier]

// prices
let models: [String?] = [nil, "claude-opus-5-5", "claude-opus-5-5-20261001", "claude-sonnet-5-5[1m]", "claude-fable-5-1", "claude-fable-5-2", "claude-sonnet-4-6", "gpt-x"]
out["prices"] = models.map { m in
    ["model": m as Any? ?? NSNull(), "read": Prices.read(m), "expectedPing": Prices.expectedPingCost(model: m, prompt: 123_456, out: 789),
     "ping": Prices.pingCost(model: m, read: 100_000, write: 300, input: 12),
     "request": Prices.requestCost(model: m, prompt: 90_000, cacheRead: 70_000, cacheWrite: 15_000, output: 400)] as [String: Any]
}

// keep rule
var keep: [[String: Any]] = []
for (n, k) in keys.prefix(24).enumerated() {
    let v = streams[k]!
    let reqs = v.enumerated().map { i, r in KeepRule.Request(start: r.t - (i % 3 == 0 ? 3 : 15), done: i % 5 == 4 ? r.t + 400 : r.t, human: r.human) }
    let t = n % 2 == 0 ? 3600.0 : 300.0
    let h = KeepRule.humanTurns(reqs, ttl: t)
    keep.append(["key": k, "ttl": t, "human": h.human, "count": h.count])
}
out["keepRule"] = keep

// tuner
let end = streams.values.compactMap { $0.last?.t }.max()!
let floor = Tuner.sharedFloor(streams, ttl: ttl)
out["sharedFloor"] = floor
out["baseline"] = Tuner.baselineCost(streams)
out["eligibility"] = keys.prefix(12).map { ["key": $0, "el": Tuner.eligibility(streams[$0]!)] as [String: Any] }
out["evaluate"] = [(1.0, 20_000), (2.0, 40_000), (4.0, 80_000), (8.0, 20_000), (24.0, 150_000), (0.0, 20_000)].map { h, m in
    var r = resJSON(Tuner.evaluate(streams, idleH: h, minSize: m, floor: floor, end: end, ttl: ttl, step: step))
    r["h"] = h; r["m"] = m
    return r
}
let hzLegacy = Tuner.fitHazard(streams, end: end, ttl: ttl, step: step)
let hzSmooth = Tuner.fitHazard(streams, end: end, ttl: ttl, step: step, smoothing: .smooth)
let hzPlain = Tuner.fitHazard(streams, end: end, ttl: ttl, step: step, hours: false)
out["fitHazard"] = ["legacy": hzJSON(hzLegacy), "smooth": hzJSON(hzSmooth), "plain": hzJSON(hzPlain)]
var hzNoLook = hzSmooth; hzNoLook.lookahead = false
out["evaluateHazard"] = [
    "smooth": resJSON(Tuner.evaluateHazard(streams, hz: hzSmooth, floor: floor, end: end, ttl: ttl, step: step)),
    "noLookahead": resJSON(Tuner.evaluateHazard(streams, hz: hzNoLook, floor: floor, end: end, ttl: ttl, step: step)),
    "maxIdle6h": resJSON(Tuner.evaluateHazard(streams, hz: hzSmooth, floor: floor, end: end, ttl: ttl, step: step, maxIdleH: 6)),
    "fromMid": resJSON(Tuner.evaluateHazard(streams, hz: hzSmooth, floor: floor, end: end, ttl: ttl, step: step, from: now - 4 * 86400)),
]
let tuned = Tuner.tune(streams)
out["tune"] = tuneJSON(tuned)
let split = Tuner.holdoutSplit(streams)
out["split"] = splitJSON(split)
out["split2"] = splitJSON(Tuner.holdoutSplit(streams, testDays: 2))
if let s = split {
    out["holdout"] = holdJSON(Tuner.holdout(streams, split: s))
    let c = Tuner.ceiling(streams, from: s.from, floor: floor)
    out["ceiling"] = ["cold": c.cold, "perfect": c.perfect]
}

// a short history: too few days for a split
var few: [String: [UsageReq]] = [:]
for k in keys { let v = streams[k]!.filter { $0.t >= now - 3 * 86400 }; if !v.isEmpty { few[k] = v } }
out["few"] = ["split": splitJSON(Tuner.holdoutSplit(few)), "tune": tuneJSON(Tuner.tune(few))]
// a history where warming cannot pay: every chat is tiny
var tiny: [String: [UsageReq]] = [:]
for k in keys.prefix(30) { tiny[k] = streams[k]!.map { var r = $0; r.P = 9_000; r.cr = min(r.cr, 8_000); r.cc = 500; return r } }
out["tiny"] = ["tune": tuneJSON(Tuner.tune(tiny))]

// decisions, on the fitted policy and on rule policies
var policies: [(String, Policy)] = []
if let p = tuned?.policy { policies.append(("tuned", p)) }
var noLook = tuned!.policy; noLook.mode = "hazard"; noLook.hazard = hzNoLook; noLook.maxIdle = 24 * 3600
policies.append(("noLookahead", noLook))
var legacy = noLook; legacy.hazard = hzLegacy; legacy.maxIdle = 8 * 3600
policies.append(("legacy8h", legacy))
policies.append(("default", Policy()))
var off = Policy(); off.maxIdle = 0
policies.append(("off", off))
var decisions: [[String: Any]] = []
var keeps: [[String: Any]] = []
for (name, p) in policies {
    for m in ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-4-6"] {
        for prompt in [10_000, 30_000, 90_000, 250_000, 600_000] {
            for k in [1, 2, 3, 5, 8, 13, 23, 24, 30] {
                for hour in [2.0, 9.5, 14.0, 21.0] {
                    let at = now - 86400 + hour * 3600
                    let idle = Double(k) * step + (k % 2 == 0 ? 40 : 0)
                    let d = p.decide(model: m, prompt: prompt, out: 800, idle: idle, now: at, ttl: ttl)
                    decisions.append(["policy": name, "model": m, "prompt": prompt, "out": 800, "idle": idle, "now": at,
                                      "ok": d.ok, "why": d.why, "pReturn": d.pReturn as Any? ?? NSNull(), "need": d.need])
                }
            }
            for hour in [1.0, 11.0, 19.0] {
                let done = now - 2 * 86400 + hour * 3600
                keeps.append(["policy": name, "model": m, "prompt": prompt, "out": 800, "done": done,
                              "until": p.keepUntil(model: m, prompt: prompt, out: 800, done: done, ttl: ttl, lead: lead)])
            }
        }
    }
}
out["policies"] = Dictionary(uniqueKeysWithValues: policies.map { ($0.0, $0.1.json() as Any) })
out["decisions"] = decisions
out["keepUntil"] = keeps
out["limitGuard"] = [
    Policy.limitGuard(atLimit: true, nearLimit: true, pReturn: 0.9, need: 0.1, margin: 2) as Any? ?? NSNull(),
    Policy.limitGuard(atLimit: false, nearLimit: false, pReturn: nil, need: 0.1, margin: 2) as Any? ?? NSNull(),
    Policy.limitGuard(atLimit: false, nearLimit: true, pReturn: nil, need: 0.1, margin: 2) as Any? ?? NSNull(),
    Policy.limitGuard(atLimit: false, nearLimit: true, pReturn: 0.19, need: 0.1, margin: 2) as Any? ?? NSNull(),
    Policy.limitGuard(atLimit: false, nearLimit: true, pReturn: 0.2, need: 0.1, margin: 2) as Any? ?? NSNull(),
]
out["format"] = [
    "tok": [0, 950, 1499, 573_000, 999_600, 41_200_000, 212_000_000, 999_700_000, 1_370_000_000, 15_500_000_000].map { Format.tok($0) },
    "pct": [0, 0.4, 4.25, 9.96, 10, 18.4, 123].map { Format.pct($0) },
    "duration": [0, 30, 60, 2700, 4800, 10800, 36000 + 1200, 49 * 3600].map { Format.duration($0) },
]

// the transcript reader and the whole scan
let projects = dir.appendingPathComponent("projects")
var scanner = TranscriptScanner(days: 14, projects: projects)
scanner.readTitles = false
let part = scanner.claudeCode(since: now - 14 * 86400, progress: nil)
out["transcripts"] = [
    "requests": part.requests, "conversations": part.conversations, "headless": part.headless, "days": part.days.sorted(),
    "first": part.first as Any? ?? NSNull(), "last": part.last as Any? ?? NSNull(),
    "streams": part.streams.mapValues { v in v.map { ["t": $0.t, "model": $0.model as Any? ?? NSNull(), "P": $0.P, "cr": $0.cr, "cc": $0.cc, "out": $0.out,
                                                      "human": $0.human, "humans": $0.humans as Any? ?? NSNull()] as [String: Any] } },
]
// the order the scan met the files in: the file system's, which decides who owns a call that a resumed session copied
var order: [String] = []
for d in (try? FileManager.default.contentsOfDirectory(atPath: projects.path)) ?? [] {
    for f in (try? FileManager.default.contentsOfDirectory(atPath: projects.appendingPathComponent(d).path)) ?? [] where f.hasSuffix(".jsonl") { order.append(d + "/" + f) }
}
out["fileOrder"] = order
let scan = TranscriptScanner(days: 14, projects: projects).run(seed: false, progress: nil)
out["scan"] = try! JSONSerialization.jsonObject(with: scan.jsonData())

let data = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
try! data.write(to: dir.appendingPathComponent("expected.json"))
print("wrote expected.json (\(data.count) bytes)")
