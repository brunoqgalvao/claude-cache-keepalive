// swift-tools-version:5.9
import PackageDescription
let package = Package(
    name: "WarmyFixture",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "WarmCore", path: "Sources/WarmCore"),
        .executableTarget(name: "fixturegen", dependencies: ["WarmCore"], path: "Sources/fixturegen"),
    ]
)
