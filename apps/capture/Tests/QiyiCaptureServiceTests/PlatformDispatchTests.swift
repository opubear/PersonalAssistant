import Foundation
import Testing
import QiyiCaptureCore
@testable import QiyiCaptureService

@MainActor
private final class FakePlatform: CapturePlatform {
    var onStatusChanged: (() -> Void)?
    var status = CapturePlatformStatus(platform: "TestDesktop", captureSupported: true,
                                       captureMode: "interactive", permissionMode: "onCapture")
    var permissions: [CapturePermission] = []
    var shortcut: (() -> Void)?
    var captures = 0
    var stopped = false
    let directory: URL
    init(directory: URL) { self.directory = directory }
    func requestPermission(_ permission: CapturePermission) throws { permissions.append(permission) }
    func registerShortcut(action: @escaping () -> Void) throws { shortcut = action }
    func stop() { stopped = true; shortcut = nil }
    func beginCapture() throws -> Task<ScreenshotReceipt, Error>? {
        captures += 1
        return Task {
            let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCfcAAAAASUVORK5CYII=")!
            return try await FileScreenshotStore(directory: directory).save(
                Screenshot(pngData: png, appName: "Test Window", capturedAt: Date()))
        }
    }
}

@MainActor
private final class ServiceFixture {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let platform: FakePlatform
    var records: [[String: Any]] = []
    lazy var service = SnapService(directory: directory, platform: platform, emit: { [weak self] in self?.records.append($0) }, finish: {})
    init() { platform = FakePlatform(directory: directory) }
    func close() { service.shutdown(); try? FileManager.default.removeItem(at: directory) }
    func request(_ method: String, _ params: [String: Any] = [:]) async throws -> [String: Any] {
        let id = UUID().uuidString
        service.receive(["id": id, "method": method, "params": params])
        for _ in 0..<200 {
            if let record = records.first(where: { $0["id"] as? String == id }) { return record }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        throw CapturePlatformError("Service did not reply")
    }
}

@MainActor
struct PlatformDispatchTests {
    @Test func initializationAndPermissionsUseInjectedPlatform() async throws {
        let fixture = ServiceFixture()
        defer { fixture.close() }
        let initialized = try await fixture.request("initialize")
        let result = try #require(initialized["result"] as? [String: Any])
        let permissions = try #require(result["permissions"] as? [String: Any])
        #expect(permissions["platform"] as? String == "TestDesktop")
        #expect(permissions["captureMode"] as? String == "interactive")
        _ = try await fixture.request("permissions/request", ["kind": "screenCapture"])
        #expect(fixture.platform.permissions == [.screenCapture])
        let invalid = try await fixture.request("permissions/request", ["kind": "unknown"])
        #expect(invalid["error"] != nil)
        #expect(fixture.platform.permissions.count == 1)
        fixture.platform.onStatusChanged?()
        #expect(fixture.records.contains { $0["event"] as? String == "permissionsChanged" })
    }

    @Test func captureAndHotkeyShareArchivalPipelineAndShutdownStopsPlatform() async throws {
        let fixture = ServiceFixture()
        defer { fixture.close() }
        let captured = try await fixture.request("capture")
        #expect(captured["error"] == nil)
        let listed = try await fixture.request("library/list")
        let items = try #require(listed["result"] as? [[String: Any]])
        #expect(items.count == 1)
        #expect(items.first?["source"] as? String == "Test Window")
        fixture.service.registerShortcut()
        fixture.platform.shortcut?()
        for _ in 0..<200 {
            if fixture.records.filter({ $0["event"] as? String == "captured" }).count == 2 { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        #expect(fixture.platform.captures == 2)
        #expect(fixture.records.filter { $0["event"] as? String == "captured" }.count == 2)
        fixture.service.shutdown()
        #expect(fixture.platform.stopped)
        #expect(fixture.platform.shortcut == nil)
    }
}
