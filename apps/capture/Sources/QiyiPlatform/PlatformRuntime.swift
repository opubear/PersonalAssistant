import Foundation
import QiyiCaptureCore
#if os(macOS)
import AppKit
import QiyiMacOS
#elseif os(Linux)
import Glibc
#endif

/// OS selection and event-loop setup live here, outside the JSONL service.
@MainActor
public enum PlatformRuntime {
    public static func prepare() {
        #if !os(Windows)
        signal(SIGPIPE, SIG_IGN)
        #endif
        #if os(macOS)
        NSApplication.shared.setActivationPolicy(.accessory)
        #endif
    }

    public static func makeCapturePlatform(directory: URL) -> any CapturePlatform {
        #if os(macOS)
        return MacOSCapturePlatform(directory: directory)
        #else
        return UnsupportedCapturePlatform()
        #endif
    }

    public static func run(keepingAlive service: AnyObject) {
        #if os(macOS)
        withExtendedLifetime(service) { NSApplication.shared.run() }
        #else
        dispatchMain()
        #endif
    }
}

#if !os(macOS)
@MainActor
private final class UnsupportedCapturePlatform: CapturePlatform {
    var onStatusChanged: (() -> Void)?
    var status: CapturePlatformStatus {
        CapturePlatformStatus(platform: "other", captureSupported: false,
                              captureMode: "unavailable", permissionMode: "none")
    }
    func requestPermission(_ permission: CapturePermission) throws { throw unavailable() }
    func beginCapture() throws -> Task<ScreenshotReceipt, Error>? { throw unavailable() }
    func registerShortcut(action: @escaping () -> Void) throws { throw unavailable() }
    func stop() {}
    private func unavailable() -> CapturePlatformError { CapturePlatformError("当前平台尚未提供窗口截图适配。") }
}
#endif
