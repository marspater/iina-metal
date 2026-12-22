//
//  JavascriptPolyfill.swift
//  iina
//
//  Created by Collider LI on 6/3/2020.
//  Copyright © 2020 lhc. All rights reserved.
//

import JavaScriptCore

class JavascriptPolyfill {
  weak var plugin: JavascriptPluginInstance!
  var timers = [String: Timer]()

  init(pluginInstance: JavascriptPluginInstance) {
    self.plugin = pluginInstance
  }

  deinit {
    for timer in timers.values {
      timer.invalidate()
    }
  }

  func removeAllTimers() {
    for timer in timers.values {
      timer.invalidate()
    }
    timers.removeAll()
  }

  func removeTimer(identifier: String) {
    let timer = self.timers.removeValue(forKey: identifier)
    timer?.invalidate()
  }

  func createTimer(callback: JSValue, ms: Double, repeats : Bool) -> String {
    let timeInterval  = ms/1000.0
    let uuid = NSUUID().uuidString

    let create = { [weak self] in
      guard let self else { return }
      let timer = Timer.scheduledTimer(withTimeInterval: timeInterval, repeats: repeats) { [weak self] timer in
        guard timer.isValid else { return }
        if !repeats { self?.timers.removeValue(forKey: uuid) }
        callback.call(withArguments: nil)
      }
      self.timers[uuid] = timer
    }
    // Register at once on main, so a clearTimeout right after setTimeout finds the timer
    if Thread.isMainThread { create() } else { DispatchQueue.main.async(execute: create) }
    return uuid
  }

  func register(inContext context: JSContext) {
    let setInterval: @convention(block) (JSValue, Double) -> String = { [weak self] (callback, ms) in
      return self?.createTimer(callback: callback, ms: ms, repeats: true) ?? ""
    }

    let setTimeout: @convention(block) (JSValue, Double) -> String = { [weak self] (callback, ms) in
      return self?.createTimer(callback: callback, ms: ms, repeats: false) ?? ""
    }

    let clearInterval: @convention(block) (String) -> () = { [weak self] identifier in
      self?.removeTimer(identifier: identifier)
    }

    let clearTimeout: @convention(block) (String) -> () = { [weak self] identifier in
      self?.removeTimer(identifier: identifier)
    }

    // With `resolveOnly` just the path comes back, which is what the cache is keyed by.
    let require: @convention(block) (String, Bool) -> Any? = { [weak self] path, resolveOnly in
      guard let instance = self?.plugin else { return nil }
      // currentFile is empty once loading has ended, as in a callback
      let currentPath = (instance.currentFile ?? (instance.isGlobal ? instance.plugin.globalEntryURL : nil) ?? instance.plugin.entryURL).deletingLastPathComponent()
      let requiredURL = currentPath.appendingPathComponent(path).standardized
      guard isInsideFolder(requiredURL, root: instance.plugin.root) else {
        return nil
      }
      return resolveOnly ? requiredURL.path : instance.evaluateFile(requiredURL, asModule: true)
    }

    context.setObject(clearInterval, forKeyedSubscript: "clearInterval" as NSString)
    context.setObject(clearTimeout, forKeyedSubscript: "clearTimeout" as NSString)
    context.setObject(setInterval, forKeyedSubscript: "setInterval" as NSString)
    context.setObject(setTimeout, forKeyedSubscript: "setTimeout" as NSString)
    context.setObject(require, forKeyedSubscript: "__require__" as NSString)
    context.evaluateScript(requirePolyfill)
  }
}

fileprivate let requirePolyfill = """
require = (() => {
  const cache = new Map();
  return function (file) {
    const path = __require__(file, true);
    if (!path) return undefined;
    if (cache.has(path)) return cache.get(path);
    const exports = __require__(file, false);
    // A file that failed to load is tried again next time.
    if (exports !== undefined) cache.set(path, exports);
    return exports;
  };
})();
"""
