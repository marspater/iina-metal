//
//  MPVChapter.swift
//  iina
//
//  Created by lhc on 29/8/16.
//  Copyright © 2016 lhc. All rights reserved.
//

import Cocoa

class MPVChapter: NSObject {

  private var privTitle: String?
  var title: String {
    get {
      // "(unnamed)" is what mpv puts in place of a missing title.
      guard let privTitle, !privTitle.isEmpty, privTitle != "(unnamed)" else { return "\(Constants.String.chapter) \(index + 1)" }
      return privTitle
    }
  }
  var time: VideoTime
  var index: Int

  init(title: String?, startTime: Double, index: Int) {
    self.privTitle = title
    self.time = VideoTime(startTime)
    self.index = index
  }

}
