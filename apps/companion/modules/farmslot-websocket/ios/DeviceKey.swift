import CryptoKit
import Foundation
import Security

/// The P-256 key that proves this device to its gateways (ADR-087). The app has one for all of them,
/// because one gateway can be saved under several addresses. The private half stays in the Secure
/// Enclave, or in this device's Keychain on hardware without one (the simulator).
enum DeviceKey {
  private enum Key {
    case enclave(SecureEnclave.P256.Signing.PrivateKey)
    case keychain(P256.Signing.PrivateKey)

    var publicKey: P256.Signing.PublicKey {
      switch self {
      case .enclave(let key): return key.publicKey
      case .keychain(let key): return key.publicKey
      }
    }

    /// The 64-byte `r || s` form that ES256 uses.
    func signature(for data: Data) throws -> Data {
      switch self {
      case .enclave(let key): return try key.signature(for: data).rawRepresentation
      case .keychain(let key): return try key.signature(for: data).rawRepresentation
      }
    }
  }

  struct StoreError: LocalizedError {
    let status: OSStatus
    var errorDescription: String? { "The device key could not be read or saved (\(status))" }
  }

  private static let lock = NSLock()
  private static var cached: Key?
  private static let service = "net.siteed.farmslot.device-key"
  private static let enclaveAccount = "enclave"
  private static let keychainAccount = "keychain"

  static func publicKey() throws -> [String: String] {
    // x || y, 32 bytes each.
    let point = try key().publicKey.rawRepresentation
    return ["x": base64Url(point.prefix(32)), "y": base64Url(point.suffix(32))]
  }

  static func sign(_ text: String) throws -> String {
    base64Url(try key().signature(for: Data(text.utf8)))
  }

  static func sha256(_ text: String) -> String {
    base64Url(Data(SHA256.hash(data: Data(text.utf8))))
  }

  static func randomId() -> String {
    // CryptoKit's own generator; a 128-bit key is 16 random bytes.
    base64Url(SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) })
  }

  /// A key that exists but cannot be opened throws. Replacing it would end every bound sign-in.
  private static func key() throws -> Key {
    lock.lock()
    defer { lock.unlock() }
    if let cached { return cached }
    let key = try stored() ?? created()
    cached = key
    return key
  }

  private static func stored() throws -> Key? {
    if let data = try read(enclaveAccount) {
      return .enclave(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data))
    }
    if let data = try read(keychainAccount) {
      return .keychain(try P256.Signing.PrivateKey(rawRepresentation: data))
    }
    return nil
  }

  private static func created() throws -> Key {
    guard SecureEnclave.isAvailable else {
      let key = P256.Signing.PrivateKey()
      try save(key.rawRepresentation, as: keychainAccount)
      return .keychain(key)
    }
    var failure: Unmanaged<CFError>?
    // Usable while locked, once unlocked after a restart: a session refreshes in the background.
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &failure)
    else {
      throw failure?.takeRetainedValue() ?? StoreError(status: errSecParam)
    }
    let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
    // Encrypted by this Secure Enclave; no other device can use it.
    try save(key.dataRepresentation, as: enclaveAccount)
    return .enclave(key)
  }

  private static func item(_ account: String) -> [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: service,
      kSecAttrAccount: account,
    ]
  }

  private static func read(_ account: String) throws -> Data? {
    var query = item(account)
    query[kSecReturnData] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw StoreError(status: status)
    }
    return data
  }

  private static func save(_ data: Data, as account: String) throws {
    var attributes = item(account)
    attributes[kSecValueData] = data
    attributes[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(attributes as CFDictionary, nil)
    guard status == errSecSuccess else { throw StoreError(status: status) }
  }

  private static func base64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}
