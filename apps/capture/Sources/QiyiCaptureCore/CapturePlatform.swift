import Foundation

public enum CapturePermission: String { case accessibility, screenCapture }

/// Capabilities describe the actual desktop session, not just the build OS.
/// Interactive capture delegates target selection and consent to the desktop.
public struct CapturePlatformStatus: Codable, Sendable {
    public var platform: String
    public var captureSupported: Bool
    public var captureMode: String
    public var permissionMode: String
    public var accessibility: Bool = false
    public var screenCapture: Bool = false
    public var shortcutRegistered: Bool = false
    public var shortcutLabel: String = ""
    public var shortcutError: String = ""
    public var message: String = ""

    public init(platform: String, captureSupported: Bool, captureMode: String,
                permissionMode: String, message: String = "") {
        self.platform = platform
        self.captureSupported = captureSupported
        self.captureMode = captureMode
        self.permissionMode = permissionMode
        self.message = message
    }
}

/// The service uses this boundary for all native desktop operations. Adapters
/// own permissions, capture targets and shortcut resources; business data stays
/// in the shared knowledge/agent modules.
@MainActor
public protocol CapturePlatform: AnyObject {
    var status: CapturePlatformStatus { get }
    var onStatusChanged: (() -> Void)? { get set }
    func requestPermission(_ permission: CapturePermission) throws
    func beginCapture() throws -> Task<ScreenshotReceipt, Error>?
    func registerShortcut(action: @escaping () -> Void) throws
    func stop()
}

public struct CapturePlatformError: LocalizedError, Sendable {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}
