//
//  KeychainAccess.swift
//  iina
//
//  Created by Collider LI on 25/8/2018.
//  Copyright © 2018 lhc. All rights reserved.
//

import Foundation

class KeychainAccess {

  enum KeychainError: Error {
    case noResult
    case unhandledError(message: String)
    case unexpectedData
  }

  struct ServiceName: RawRepresentable {
    typealias RawValue = String
    var rawValue: String

    init(rawValue: String) {
      self.rawValue = rawValue
    }

    init(_ rawValue: String) {
      self.init(rawValue: rawValue)
    }

    static let openSubAccount = ServiceName(rawValue: "IINA OpenSubtitles Account")
    static let httpAuth = ServiceName(rawValue: "IINA Saved HTTP Password")
  }

  static func write(username: String, password: String, forService serviceName: ServiceName, server: String? = nil, port: Int? = nil) throws {
    let isGeneric = server == nil && port == nil
    let passwordData = password.data(using: String.Encoding.utf8)!
    var item: [String: Any] = [kSecClass as String: isGeneric ? kSecClassGenericPassword : kSecClassInternetPassword,
                               kSecAttrService as String: serviceName.rawValue,
                               kSecAttrAccount as String: username]
    if let server { item[kSecAttrServer as String] = server }
    if !isGeneric {
      // The keychain ignores the service of an internet password, so the label is what tells IINA's items from those of
      // other apps. An item without a port is stored with port 0; a query without one matches every port.
      item[kSecAttrLabel as String] = serviceName.rawValue
      item[kSecAttrPort as String] = port ?? 0
    }

    // if the item exists, update its password; otherwise add it
    var status = SecItemUpdate(item as CFDictionary, [kSecValueData as String: passwordData] as CFDictionary)
    if status == errSecItemNotFound {
      item[kSecAttrLabel as String] = serviceName.rawValue
      item[kSecValueData as String] = passwordData
      status = SecItemAdd(item as CFDictionary, nil)
    }

    // check result
    guard status != errSecItemNotFound else { throw KeychainError.noResult }
    guard status == errSecSuccess else {
      let message = (SecCopyErrorMessageString(status, nil) as String?) ?? ""
      throw KeychainError.unhandledError(message: message)
    }
  }

  static func read(username: String?, forService serviceName: ServiceName, server: String? = nil, port: Int? = nil) throws -> (username: String, password: String) {
    var query: [String: Any] = [kSecAttrService as String: serviceName.rawValue,
                                kSecMatchLimit as String: kSecMatchLimitOne,
                                kSecReturnAttributes as String: true,
                                kSecReturnData as String: true]
    if let username { query[kSecAttrAccount as String] = username }
    if let server { query[kSecAttrServer as String] = server }
    if let port { query[kSecAttrPort as String] = port }

    query[kSecClass as String] = server == nil && port == nil ? kSecClassGenericPassword : kSecClassInternetPassword

    // initiate the search
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status != errSecItemNotFound else { throw KeychainError.noResult }
    guard status == errSecSuccess else {
      let message = (SecCopyErrorMessageString(status, nil) as String?) ?? ""
      throw KeychainError.unhandledError(message: message)
    }

    // get data
    guard let existingItem = item as? [String : Any],
      let passwordData = existingItem[kSecValueData as String] as? Data,
      let password = String(data: passwordData, encoding: String.Encoding.utf8),
      let account = existingItem[kSecAttrAccount as String] as? String
      else {
        throw KeychainError.unexpectedData
    }
    return (account, password)
  }

}

