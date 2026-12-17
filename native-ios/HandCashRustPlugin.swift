import Capacitor
import Foundation

#if canImport(HandCashMobileFFI)
import HandCashMobileFFI
#endif

/**
 * Capacitor bridge to the headless pure-Rust mobile runtime (`HandCashMobile.xcframework`).
 *
 * - Injects Capacitor's exact iOS paths (`Application Support`, `Application Support/durable`
 *   with `isExcludedFromBackup = true`, and `Application Support/brc39-archive`).
 * - Preserves `DeviceAuthPlugin.swift` (`io.handcash.mobile.device-unlock` / `vault-dek-v1`)
 *   completely untouched.
 * - Compiles and reports `available: false` cleanly when `HandCashMobileFFI` is not linked yet.
 */
@objc(HandCashRustPlugin)
public class HandCashRustPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HandCashRustPlugin"
    public let jsName = "HandCashRust"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "invoke", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "lifecycle", returnType: CAPPluginReturnPromise),
    ]

    private let queue = DispatchQueue(label: "io.handcash.mobile.rust-ffi", qos: .userInitiated)
    private let lock = NSLock()
    private var initError: String?

    #if canImport(HandCashMobileFFI)
    private var handle: OpaquePointer?
    #endif

    public override func load() {
        super.load()
        _ = ensureInitialized(testnet: false)
    }

    deinit {
        #if canImport(HandCashMobileFFI)
        lock.lock()
        if let h = handle {
            hc_mobile_shutdown(h)
            handle = nil
        }
        lock.unlock()
        #endif
    }

    private static func mobileDirs() throws -> (userData: URL, durable: URL, archive: URL) {
        let fm = FileManager.default
        let base = try fm.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        var durable = base.appendingPathComponent("durable", isDirectory: true)
        var archive = base.appendingPathComponent("brc39-archive", isDirectory: true)
        try fm.createDirectory(at: durable, withIntermediateDirectories: true)
        try fm.createDirectory(at: archive, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? durable.setResourceValues(values)
        try? archive.setResourceValues(values)
        return (base, durable, archive)
    }

    private func ensureInitialized(testnet: Bool) -> Bool {
        #if canImport(HandCashMobileFFI)
        lock.lock()
        defer { lock.unlock() }
        if handle != nil { return true }
        do {
            let dirs = try Self.mobileDirs()
            let cfg: [String: Any] = [
                "userDataDir": dirs.userData.path,
                "durableDir": dirs.durable.path,
                "brc39ArchiveDir": dirs.archive.path,
                "testnet": testnet,
            ]
            let data = try JSONSerialization.data(withJSONObject: cfg)
            guard let json = String(data: data, encoding: .utf8) else {
                initError = "config UTF-8 encode failed"
                return false
            }
            let userData = Unmanaged.passUnretained(self).toOpaque()
            var errPtr: UnsafeMutablePointer<CChar>? = nil
            let h = json.withCString { cstr in
                hc_mobile_init(cstr, handcashRustEventCallback, userData, &errPtr)
            }
            if let err = errPtr {
                initError = String(cString: err)
                hc_mobile_free_string(err)
            }
            guard let created = h else { return false }
            handle = created
            initError = nil
            return true
        } catch {
            initError = error.localizedDescription
            return false
        }
        #else
        initError = "HandCashMobile.xcframework not linked in this build"
        return false
        #endif
    }

    fileprivate func emitNativeEvent(_ json: String) {
        guard let data = json.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else { return }
        notifyListeners("rustEvent", data: obj, retainUntilConsumed: false)
    }

    @objc func status(_ call: CAPPluginCall) {
        let ready = ensureInitialized(testnet: false)
        if ready {
            call.resolve(["available": true])
        } else {
            call.resolve([
                "available": false,
                "error": initError ?? "not initialized",
            ])
        }
    }

    @objc func invoke(_ call: CAPPluginCall) {
        guard let method = call.getString("method"), !method.isEmpty else {
            call.reject("method is required")
            return
        }
        let paramsJson = call.getString("paramsJson") ?? "{}"
        #if canImport(HandCashMobileFFI)
        guard ensureInitialized(testnet: false), let h = handle else {
            call.reject("Rust mobile runtime unavailable: \(initError ?? "unknown")")
            return
        }
        queue.async {
            let envelope: String = method.withCString { mPtr in
                paramsJson.withCString { pPtr in
                    guard let resPtr = hc_mobile_invoke(h, mPtr, pPtr) else {
                        return "{\"ok\":false,\"error\":\"null FFI response\"}"
                    }
                    defer { hc_mobile_free_string(resPtr) }
                    return String(cString: resPtr)
                }
            }
            call.resolve(["envelope": envelope])
        }
        #else
        call.reject("HandCashMobile.xcframework not linked in this build")
        #endif
    }

    @objc func lifecycle(_ call: CAPPluginCall) {
        guard let event = call.getString("event"), !event.isEmpty else {
            call.reject("event is required")
            return
        }
        #if canImport(HandCashMobileFFI)
        guard ensureInitialized(testnet: false), let h = handle else {
            call.resolve(["available": false])
            return
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        queue.async {
            let payload = "{\"event\":\"\(event)\",\"nowMs\":\(nowMs)}"
            let envelope: String = payload.withCString { ePtr in
                guard let resPtr = hc_mobile_lifecycle(h, ePtr) else {
                    return "{\"ok\":false,\"error\":\"null FFI response\"}"
                }
                defer { hc_mobile_free_string(resPtr) }
                return String(cString: resPtr)
            }
            call.resolve(["envelope": envelope])
        }
        #else
        call.resolve(["available": false])
        #endif
    }
}

#if canImport(HandCashMobileFFI)
private func handcashRustEventCallback(
    eventJson: UnsafePointer<CChar>?,
    userData: UnsafeMutableRawPointer?
) {
    guard let eventJson = eventJson, let userData = userData else { return }
    let text = String(cString: eventJson)
    let plugin = Unmanaged<HandCashRustPlugin>.fromOpaque(userData).takeUnretainedValue()
    plugin.emitNativeEvent(text)
}
#endif
