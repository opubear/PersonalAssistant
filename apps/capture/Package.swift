// swift-tools-version: 5.9
import PackageDescription

var products: [Product] = [
    .library(name: "QiyiCaptureCore", targets: ["QiyiCaptureCore"]),
    .library(name: "QiyiAgents", targets: ["QiyiAgents"]),
    .library(name: "QiyiKnowledge", targets: ["QiyiKnowledge"]),
    .executable(name: "qiyi-capture-service", targets: ["QiyiCaptureService"]),
]

var platformDependencies: [Target.Dependency] = ["QiyiCaptureCore"]
#if os(macOS)
platformDependencies.append("QiyiMacOS")
#endif
var targets: [Target] = [
    .target(name: "QiyiCaptureCore"),
    .testTarget(name: "QiyiCaptureCoreTests", dependencies: ["QiyiCaptureCore"]),
    .target(name: "QiyiAgents", dependencies: ["QiyiCaptureCore"]),
    .testTarget(name: "QiyiAgentsTests", dependencies: ["QiyiAgents"]),
    .target(name: "QiyiKnowledge", dependencies: ["QiyiAgents", "QiyiCaptureCore"]),
    .testTarget(name: "QiyiKnowledgeTests", dependencies: ["QiyiKnowledge"]),
    .target(name: "QiyiPlatform", dependencies: platformDependencies),
    .executableTarget(name: "QiyiCaptureService", dependencies: ["QiyiCaptureCore", "QiyiAgents", "QiyiKnowledge", "QiyiPlatform"]),
    .testTarget(name: "QiyiCaptureServiceTests", dependencies: ["QiyiCaptureService", "QiyiCaptureCore"]),
]

// Non-macOS hosts build the portable service and its tests. Native
// frameworks must never enter the Linux/Windows dependency graph.
#if os(macOS)
products += [
    .library(name: "QiyiMacOS", targets: ["QiyiMacOS"]),
    .executable(name: "qiyi-capture-cli", targets: ["QiyiCaptureCLI"]),
    .executable(name: "qiyi-native-service", targets: ["QiyiNativeService"]),
]
targets += [
    .target(name: "QiyiMacOS", dependencies: ["QiyiCaptureCore"]),
    .executableTarget(name: "QiyiCaptureCLI", dependencies: ["QiyiCaptureCore", "QiyiMacOS"]),
    .executableTarget(name: "QiyiNativeService", dependencies: ["QiyiCaptureCore", "QiyiPlatform"]),
    .testTarget(name: "QiyiMacOSTests", dependencies: ["QiyiMacOS"]),
]
#endif

let package = Package(
    name: "QiyiCapture",
    platforms: [.macOS(.v14)],
    products: products,
    targets: targets
)
