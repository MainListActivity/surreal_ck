import Security
import CryptoKit
import Foundation

let args = CommandLine.arguments
let key = SymmetricKey(size: .bits256)
let ref = String(repeating: "d", count: 64)
let fields: [String:Any] = [
 kSecClass as String:kSecClassGenericPassword,
 kSecAttrService as String:"JijiDisposableGrant38",
 kSecAttrLabel as String:"JijiDisposableGrant38",
 kSecAttrAccount as String:ref,
 kSecValueData as String:key.withUnsafeBytes { Data($0) }
]
guard SecItemAdd(fields as CFDictionary, nil) == errSecSuccess else {exit(1)}
let plain = FileHandle.standardInput.readDataToEndOfFile()
let sealed = try AES.GCM.seal(plain, using:key, authenticating:Data(args[2].utf8))
try (Data("JJH2".utf8) + sealed.combined!).write(to:URL(fileURLWithPath:args[1]))
