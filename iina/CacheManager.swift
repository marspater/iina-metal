//
//  CacheManager.swift
//  iina
//
//  Created by lhc on 28/9/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Cocoa

class CacheManager {

  static let shared = CacheManager()

  /// `ThumbnailCache` sets this after a write. Nothing reads it: the folder is listed on every call, because files
  /// are also deleted without going through this class.
  @Atomic var needsRefresh = true

  /// Held while the folder is measured or cleaned. That can take a while, so do not call this class on main.
  private let lock = Lock()

  private func cacheFolderContents() -> [URL] {
    (try? FileManager.default.contentsOfDirectory(at: Utility.thumbnailCacheURL,
                                                  includingPropertiesForKeys: [.fileSizeKey, .contentAccessDateKey],
                                                  options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants])) ?? []
  }

  private func size(of url: URL) -> Int {
    (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
  }

  func getCacheSize() -> Int {
    lock.withLock {
      cacheFolderContents().reduce(0) { $0 + size(of: $1) }
    }
  }

  func clearOldCache() {
    lock.withLock {
      let maxCacheSize = Preference.integer(for: .maxThumbnailPreviewCacheSize) * FloatingPointByteCountFormatter.PrefixFactor.mi.rawValue
      let contents = cacheFolderContents()
      // Another player may have cleaned the folder while this call waited.
      guard contents.reduce(0, { $0 + size(of: $1) }) > maxCacheSize else { return }

      // sort by access date
      let sorted = contents.sorted { url1, url2 in
        let date1 = (try? url1.resourceValues(forKeys: [.contentAccessDateKey]).contentAccessDate) ?? Date.distantPast
        let date2 = (try? url2.resourceValues(forKeys: [.contentAccessDateKey]).contentAccessDate) ?? Date.distantPast
        return date1 < date2
      }

      // delete old cache: 50% of max cache
      var clearedCacheSize = 0
      for url in sorted where clearedCacheSize < maxCacheSize / 2 {
        let fileSize = size(of: url)
        try? FileManager.default.removeItem(at: url)
        clearedCacheSize += fileSize
      }
    }
  }
}
