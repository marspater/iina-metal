//
//  PrefPluginPermissionListView.swift
//  iina
//
//  Created by Collider LI on 14/3/2020.
//  Copyright © 2020 lhc. All rights reserved.
//

import Cocoa

class PrefPluginPermissionListView: NSStackView {
  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    self.orientation = .vertical
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
  }

  func setPlugin(_ plugin: JavascriptPlugin, onlyShowAddedFrom previousPlugin: JavascriptPlugin? = nil) {
    views.forEach { removeView($0) }

    var permissions: Set<JavascriptPlugin.Permission>
    var showWebPages = true
    if let previous = previousPlugin {
      permissions = plugin.permissions.subtracting(previous.permissions)
      showWebPages = plugin.domainList != previous.domainList
      if showWebPages && plugin.permissions.contains(.networkRequest) {
        permissions.insert(.networkRequest)
      }
    } else {
      permissions = plugin.permissions
    }

    var localized = plugin.localizedPermissions(permissions)
    if showWebPages, let webPages = plugin.localizedWebPagesDisclosure() {
      localized.append(webPages)
    }
    // Not something an update adds.
    if previousPlugin == nil {
      localized.append(JavascriptPlugin.localizedHistoryDisclosure())
    }

    for p in localized {
      let vc = PrefPluginPermissionView(name: p.name, desc: p.desc, isDangerous: p.isDangerous)
      addView(vc.view, in: .top)
      Utility.quickConstraints(["H:|-0-[v]-0-|"], ["v": vc.view])
    }
  }
}
