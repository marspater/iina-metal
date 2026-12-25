//
//  JavascriptAPISubtitle.swift
//  iina
//
//  Created by Collider LI on 16/3/2020.
//  Copyright © 2020 lhc. All rights reserved.
//

import Foundation
import JavaScriptCore

@objc protocol JavascriptAPISubtitleExportable: JSExport {
  func item(_ data: JSValue, _ desc: JSValue?) -> JavascriptPluginSubtitleItem
}

class JavascriptAPISubtitle: JavascriptAPI, JavascriptAPISubtitleExportable {
  override func extraSetup() {
    context.evaluateScript(extraSetupScript)
  }

  func invokeProvider(id: String,
                      completed: @convention(block) @escaping ([JavascriptPluginSubtitleItem]) -> Void,
                      failed: @convention(block) @escaping (String) -> Void) {
    let searchFunc = context.evaluateScript("iina.subtitle.__invokeSearch")!
    let c = JSValue(object: completed, in: context)!
    let f = JSValue(object: failed, in: context)!
    searchFunc.call(withArguments: [id, c, f])
  }

  func item(_ data: JSValue, _ desc: JSValue?) -> JavascriptPluginSubtitleItem {
    return JavascriptPluginSubtitleItem(data: data, desc: desc, withOwner: self)
  }
}

fileprivate let extraSetupScript = """
iina.subtitle.CUSTOM_IMPLEMENTATION = "custom-implementation";

iina.subtitle.__invokeSearch = (id, complete, fail) => {
  // A provider may throw, return no promise or return malformed items. All of it must reach `fail`,
  // otherwise the search never ends.
  const search = async () => {
    const provider = iina.subtitle.__providers[id];
    if (typeof provider !== "object") {
      throw `The provider with id "${id}" is not registered.`;
    }
    for (const name of ["search", "download"]) {
      if (!provider[name]) throw `provider.${name} doesn't exist or is not an async function.`;
    }
    function createDownloadCallback(sub) {
      return (complete, fail) => {
        const download = async () => {
          const urls = await provider.download(sub);
          if (!Array.isArray(urls)) throw `provider.download should return an array of strings.`;
          return urls;
        };
        download().then(complete, (err) => fail(String(err)));
      };
    }
    const subs = await provider.search();
    iina.console.log(subs);
    if (subs === iina.subtitle.CUSTOM_IMPLEMENTATION) return null;
    if (!Array.isArray(subs)) throw `provider.search should return an array of subtitle items.`;
    const hasDescFunction = typeof provider.description === "function";
    for (const sub of subs) {
      if (hasDescFunction && !sub.desc) sub.desc = provider.description(sub);
      sub.__setDownloadCallback(createDownloadCallback(sub));
    }
    return subs;
  };
  search().then(complete, (err) => fail(String(err)));
};

iina.subtitle.__providers = {};

iina.subtitle.registerProvider = (id, provider) => {
  if (typeof id !== "string") throw new Error("A subtitle provider should have an id.");
  iina.subtitle.__providers[id] = provider;
};
"""
