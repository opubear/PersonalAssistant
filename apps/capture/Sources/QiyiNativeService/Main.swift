import Foundation
import QiyiCaptureCore
import QiyiPlatform

/// The shipping Swift helper exposes native desktop operations only. Library
/// storage, model protocols and conversation lifecycle live in the Node host.
@MainActor
final class NativeService {
    private let platform: any CapturePlatform
    private let emit: ([String: Any]) -> Void
    private let directory: URL
    private var closing = false
    private var shortcutError: String?

    init(directory: URL, hotkey: Bool, emit: @escaping ([String: Any]) -> Void) {
        self.directory = directory
        self.emit = emit
        platform = PlatformRuntime.makeCapturePlatform(directory: directory)
        platform.onStatusChanged = { [weak self] in
            guard let self else { return }
            self.emit(["event": "permissionsChanged", "data": self.status()])
        }
        if hotkey {
            do { try platform.registerShortcut { [weak self] in self?.captureFromShortcut() } }
            catch { shortcutError = error.localizedDescription }
        }
    }
    private func captureFromShortcut() {
        do {
            // Pin focus in the native key callback, before the Node round trip.
            guard let capture = try platform.beginCapture() else { throw CapturePlatformError("正在截图，请稍后重试。") }
            Task {
                do { self.emit(["event": "captured", "data": try self.json(await capture.value)]) }
                catch { self.emit(["event": "warning", "data": ["message": error.localizedDescription]]) }
            }
        } catch { emit(["event": "warning", "data": ["message": error.localizedDescription]]) }
    }
    private func status() -> [String: Any] {
        var value = (try? json(platform.status) as? [String: Any]) ?? [:]
        if let shortcutError { value["shortcutError"] = shortcutError }
        return value
    }
    func receive(_ record: [String: Any]) {
        guard !closing, let id = record["id"] as? String, let method = record["method"] as? String else { return }
        Task {
            do {
                let result: Any
                switch method {
                case "initialize": result = ["protocolVersion": 1, "directory": directory.path, "permissions": status()] as [String: Any]
                case "permissions/status": result = status()
                case "permissions/request":
                    let params = record["params"] as? [String: Any]
                    guard let raw = params?["kind"] as? String, let permission = CapturePermission(rawValue: raw) else {
                        throw CapturePlatformError("未知权限类型。")
                    }
                    try platform.requestPermission(permission)
                    result = status()
                case "screen/frame": result = ["png": try await captureMainDisplay().base64EncodedString()]
                case "capture":
                    guard let capture = try platform.beginCapture() else { throw CapturePlatformError("正在截图，请稍后重试。") }
                    result = try json(await capture.value)
                case "shutdown": shutdown(); return
                default: throw CapturePlatformError("原生服务不支持此方法：\(method)")
                }
                emit(["id": id, "result": result])
            } catch { emit(["id": id, "error": ["message": error.localizedDescription]]) }
        }
    }
    func shutdown() {
        guard !closing else { return }
        closing = true
        platform.stop()
        exit(0)
    }
    private func json<T: Encodable>(_ value: T) throws -> Any {
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        return try JSONSerialization.jsonObject(with: encoder.encode(value))
    }
}

@main
enum NativeMain {
    @MainActor
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        guard args.count >= 2, args[0] == "--directory", !args[1].isEmpty,
              args.count == 2 || (args.count == 3 && args[2] == "--no-hotkey") else {
            FileHandle.standardError.write(Data("qiyi-native-service --directory <directory> [--no-hotkey]\n".utf8)); exit(2)
        }
        PlatformRuntime.prepare()
        let directory = URL(fileURLWithPath: args[1], isDirectory: true)
        do { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) }
        catch { FileHandle.standardError.write(Data(error.localizedDescription.utf8)); exit(1) }
        let writer = DispatchQueue(label: "qiyi-native.stdout")
        let service = NativeService(directory: directory, hotkey: !args.contains("--no-hotkey")) { record in
            writer.async {
                guard var data = try? JSONSerialization.data(withJSONObject: record) else { return }
                data.append(10); try? FileHandle.standardOutput.write(contentsOf: data)
            }
        }
        DispatchQueue(label: "qiyi-native.stdin").async {
            var buffer = Data()
            while true {
                let chunk = FileHandle.standardInput.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let index = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<index]); buffer.removeSubrange(...index)
                    if let record = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] {
                        DispatchQueue.main.async { service.receive(record) }
                    }
                }
                if buffer.count > 2 * 1024 * 1024 { break }
            }
            DispatchQueue.main.async { service.shutdown() }
        }
        PlatformRuntime.run(keepingAlive: service)
    }
}
