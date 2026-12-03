import CoreGraphics
import Foundation
import ImageIO
import QiyiCaptureCore
import ScreenCaptureKit
import UniformTypeIdentifiers

func captureMainDisplay() async throws -> Data {
    guard CGPreflightScreenCaptureAccess() else {
        throw CapturePlatformError("请为栖忆截图服务授予屏幕录制权限，再开始共享。")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
        throw CapturePlatformError("未找到主显示器。")
    }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.width = Int((filter.contentRect.width * CGFloat(filter.pointPixelScale)).rounded())
    config.height = Int((filter.contentRect.height * CGFloat(filter.pointPixelScale)).rounded())
    config.showsCursor = false
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    let data = NSMutableData()
    guard let target = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
        throw CapturePlatformError("无法编码屏幕截图。")
    }
    CGImageDestinationAddImage(target, image, nil)
    guard CGImageDestinationFinalize(target), data.length <= 20 * 1024 * 1024 else {
        throw CapturePlatformError("屏幕截图失败或超过 20 MB。")
    }
    return data as Data
}
