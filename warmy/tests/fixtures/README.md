# Fixtures from the Swift code

`expected.json` is what Warmy's own Swift code (WarmCore: Policy, KeepRule, Tuner, Prices, Format, Scanner) produced
on the synthetic history that `gen-input.mjs` writes. `tests/parity.test.mjs` runs the JS port on the same history and
compares every number.

Made from the Warmy app at commit `7b9cca4` (1.0.28), time zone America/Sao_Paulo.

To regenerate (needs the Warmy app's sources, which are not in this repository):

```sh
node tests/fixtures/gen-input.mjs                       # writes streams.json and projects/ here
mkdir -p /tmp/warmy-fixture/Sources/fixturegen
cp -R <warmy>/app/Sources/WarmCore /tmp/warmy-fixture/Sources/
cp tests/fixtures/swift/main.swift /tmp/warmy-fixture/Sources/fixturegen/
cp tests/fixtures/swift/Package.swift /tmp/warmy-fixture/
cd /tmp/warmy-fixture && swift build
T=$(mktemp -d); TZ=America/Sao_Paulo WARM_HOME=$T/home WARM_OPENCODEX_HOME=$T/ocx CODEX_HOME=$T/codex \
  WARM_SCAN_NOW=1795186800 .build/debug/fixturegen <this folder>
rm -r streams.json projects                             # the tests write their own copy
```

The Swift scan takes transcript files in the directory's own order, which the file system does not define; that order
decides which session owns the calls a resumed session copied. `expected.json` records the order Swift met
(`fileOrder`) and the parity test replays it. On its own the port takes files oldest first.
