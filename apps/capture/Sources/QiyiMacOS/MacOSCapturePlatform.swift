import Foundation
import QiyiCaptureCore

@MainActor
public final class MacOSCapturePlatform: CapturePlatform {
    public var onStatusChanged: (() -> Void)?
    private let backend: ScreenshotBackend<MacOSCaptureProvider>
    private var hotKey: MacOSGlobalHotKey?

    public init(directory: URL) {
        backend = ScreenshotBackend(provider: MacOSCaptureProvider(), store: FileScreenshotStore(directory: directory))
    }

    public var status: CapturePlatformStatus {
        let permissions = MacOSPermissions.status()
        var value = CapturePlatformStatus(platform: "macOS", captureSupported: true,
                                          captureMode: "focusedWindow", permissionMode: "systemSettings")
        value.accessibility = permissions.accessibility
        value.screenCapture = permissions.screenCapture
        value.shortcutRegistered = hotKey != nil
        value.shortcutLabel = "⌃⌥S"
        return value
    }

    public func requestPermission(_ permission: CapturePermission) throws {
        switch permission {
        case .accessibility: MacOSPermissions.requestAccessibility()
        case .screenCapture: MacOSPermissions.requestScreenCapture()
        }
        onStatusChanged?()
    }

    public func beginCapture() throws -> Task<ScreenshotReceipt, Error>? {
        try backend.captureFocusedWindow()
    }

    public func registerShortcut(action: @escaping () -> Void) throws {
        hotKey = nil
        hotKey = try MacOSGlobalHotKey(action: action)
        onStatusChanged?()
    }

    public func stop() { hotKey = nil }
}
