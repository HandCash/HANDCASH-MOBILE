import Foundation
import LocalAuthentication
import Security

/**
 * Pure Swift device unlock factor for `handcash-mobile-app` (zero Capacitor dependency).
 *
 * Upgrade continuity invariant:
 * - Preserves Keychain `service = "io.handcash.mobile.device-unlock"`, `account = "vault-dek-v1"`.
 * - Preserves `UserDefaults` install marker `handcash.deviceAuth.installed.v1`.
 * - This-device-only, never synced or backed up, invalidated if passcode is removed.
 */
public final class HandCashDeviceAuth {
    public static let service = "io.handcash.mobile.device-unlock"
    public static let account = "vault-dek-v1"
    public static let installMarker = "handcash.deviceAuth.installed.v1"

    public struct Status: Equatable {
        public let available: Bool
        public let enrolled: Bool
        public let strongBox: Bool
        public let label: String
    }

    public init() {
        if !UserDefaults.standard.bool(forKey: Self.installMarker) {
            Self.deleteItem()
            UserDefaults.standard.set(true, forKey: Self.installMarker)
        }
    }

    public func status() -> Status {
        let context = LAContext()
        var error: NSError?
        let available = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
        return Status(
            available: available,
            enrolled: available && Self.itemExists(),
            strongBox: false,
            label: Self.label(context)
        )
    }

    public func enroll(secret: Data, reason: String = "Enable device unlock for HandCash", completion: @escaping (Result<Void, Error>) -> Void) {
        guard !secret.isEmpty else {
            completion(.failure(NSError(domain: Self.service, code: -1, userInfo: [NSLocalizedDescriptionKey: "Unlock material required"])))
            return
        }
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            completion(.failure(NSError(domain: Self.service, code: -2, userInfo: [NSLocalizedDescriptionKey: "Device unlock is not available on this device"])))
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, err in
            guard ok else {
                let msg = Self.cancelledOr(err)
                completion(.failure(NSError(domain: Self.service, code: -3, userInfo: [NSLocalizedDescriptionKey: msg])))
                return
            }
            guard let access = SecAccessControlCreateWithFlags(
                nil,
                kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
                .userPresence,
                nil
            ) else {
                completion(.failure(NSError(domain: Self.service, code: -4, userInfo: [NSLocalizedDescriptionKey: "Device unlock access control unavailable"])))
                return
            }
            Self.deleteItem()
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: Self.service,
                kSecAttrAccount as String: Self.account,
                kSecValueData as String: secret,
                kSecAttrAccessControl as String: access,
                kSecUseAuthenticationContext as String: context,
            ]
            let status = SecItemAdd(query as CFDictionary, nil)
            guard status == errSecSuccess else {
                completion(.failure(NSError(domain: Self.service, code: Int(status), userInfo: [NSLocalizedDescriptionKey: "Could not seal device unlock (\(status))"])))
                return
            }
            completion(.success(()))
        }
    }

    public func unlock(reason: String = "Unlock HandCash", completion: @escaping (Result<Data, Error>) -> Void) {
        guard Self.itemExists() else {
            completion(.failure(NSError(domain: Self.service, code: -5, userInfo: [NSLocalizedDescriptionKey: "Device unlock is not enabled"])))
            return
        }
        let context = LAContext()
        context.localizedReason = reason
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: Self.account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: context,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data, !data.isEmpty else {
            let msg = status == errSecUserCanceled ? "cancelled" : "Device unlock failed (\(status))"
            completion(.failure(NSError(domain: Self.service, code: Int(status), userInfo: [NSLocalizedDescriptionKey: msg])))
            return
        }
        completion(.success(data))
    }

    public func clear() {
        Self.deleteItem()
    }

    private static func itemExists() -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail,
        ]
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    private static func deleteItem() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private static func label(_ context: LAContext) -> String {
        if #available(iOS 11.0, *) {
            switch context.biometryType {
            case .faceID: return "Face ID / passcode"
            case .touchID: return "Touch ID / passcode"
            default: return "Device passcode"
            }
        }
        return "Device passcode"
    }

    private static func cancelledOr(_ error: Error?) -> String {
        guard let ns = error as NSError?, ns.domain == LAErrorDomain else {
            return error?.localizedDescription ?? "cancelled"
        }
        switch LAError.Code(rawValue: ns.code) {
        case .userCancel, .systemCancel, .appCancel:
            return "cancelled"
        default:
            return ns.localizedDescription
        }
    }
}
