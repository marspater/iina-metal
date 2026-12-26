//
//  HistoryWindowController.swift
//  iina
//
//  Created by lhc on 28/4/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Cocoa

fileprivate let MenuItemTagShowInFinder = 100
fileprivate let MenuItemTagDelete = 101
fileprivate let MenuItemTagDeleteFile = 102
fileprivate let MenuItemTagSearchFilename = 200
fileprivate let MenuItemTagSearchFullPath = 201
fileprivate let MenuItemTagPlay = 300
fileprivate let MenuItemTagPlayInNewWindow = 301
fileprivate let MenuItemTagExpandAll = 400
fileprivate let MenuItemTagCollapseAll = 401

fileprivate extension NSUserInterfaceItemIdentifier {
  static let time = NSUserInterfaceItemIdentifier("Time")
  static let filename = NSUserInterfaceItemIdentifier("Filename")
  static let progress = NSUserInterfaceItemIdentifier("Progress")
  static let group = NSUserInterfaceItemIdentifier("Group")
  static let contextMenu = NSUserInterfaceItemIdentifier("ContextMenu")
}

class HistoryWindowController: NSWindowController, NSOutlineViewDelegate, NSOutlineViewDataSource, NSMenuDelegate, NSMenuItemValidation {

  enum SortOption: Int {
    case lastPlayed = 0
    case fileLocation
  }

  enum SearchOption {
    case filename, fullPath
  }

  private static let timeColMinWidths: [SortOption: CGFloat] = [
    .lastPlayed: 60,
    .fileLocation: 145
  ]

  private let getKey: [SortOption: (PlaybackHistory) -> String] = [
    .lastPlayed: { DateFormatter.localizedString(from: $0.addedDate, dateStyle: .medium, timeStyle: .none) },
    .fileLocation: {
      if $0.url.isFileURL {
        $0.url.deletingLastPathComponent().path
      } else {
        $0.url.host(percentEncoded: false) ?? "-"
      }
    }
  ]

  private var notificationObservers: [(center: NotificationCenter, token: NSObjectProtocol)] = []

  deinit {
    for observer in notificationObservers {
      observer.center.removeObserver(observer.token)
    }
  }

  let scrollView = NSScrollView()
  let outlineView = OutlineView()

  private var groupBy: SortOption = .lastPlayed
  private var searchOption: SearchOption = .fullPath

  private var searchToolbarItem: NSSearchToolbarItem?
  private var expandCollapseControl: NSSegmentedControl?

  private var historyData: [String: [PlaybackHistory]] = [:]
  private var historyDataKeys: [String] = []
  /// Groups the user collapsed, remembered across updates and searches.
  private var collapsedGroups: Set<String> = []
  private var isShowingSearch = false

  private var emptyHistoryLabel: NSTextField!

  init() {
    let window = CommonWindow(
      contentRect: NSRect(x: 0, y: 0, width: 800, height: 600),
      styleMask: [.titled, .closable, .resizable, .miniaturizable],
      backing: .buffered,
      defer: false,
      usesUnifiedToolbar: true
    )
    window.title = NSLocalizedString("history_window.title", comment: "Playback History")
    window.setFrameAutosaveName("PlaybackHistoryWindow")
    window.minSize = NSMakeSize(400, 200)
    super.init(window: window)

    let toolbar = NSToolbar(identifier: "HistoryWindowToolbar")
    toolbar.delegate = self
    toolbar.displayMode = .iconOnly
    toolbar.allowsUserCustomization = false
    toolbar.autosavesConfiguration = false
    window.toolbar = toolbar
    window.toolbarStyle = .unified

    notificationObservers.append((.default, NotificationCenter.default.addObserver(
      forName: .iinaHistoryUpdated, object: nil, queue: .main) { [weak self] _ in
        self?.reloadData()
      }))

    [NSOutlineView.itemDidExpandNotification, NSOutlineView.itemDidCollapseNotification].forEach { name in
      notificationObservers.append((.default, NotificationCenter.default.addObserver(
        forName: name, object: outlineView, queue: .main) { [weak self] _ in
          self?.updateExpandCollapseSegmentState()
        }))
    }

    scrollView.documentView = outlineView
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.hasHorizontalScroller = false
    scrollView.hasVerticalScroller = true
    scrollView.autohidesScrollers = true
    window.contentView?.addSubview(scrollView)
    scrollView.padding(.all)

    let emptyHistoryLabel = NSTextField(labelWithString: UIHelper.shared.localized("history_window.no_history"))
    emptyHistoryLabel.translatesAutoresizingMaskIntoConstraints = false
    emptyHistoryLabel.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
    emptyHistoryLabel.textColor = .secondaryLabelColor
    window.contentView?.addSubview(emptyHistoryLabel)
    emptyHistoryLabel.center(with: scrollView)
    self.emptyHistoryLabel = emptyHistoryLabel

    outlineView.style = .inset
    outlineView.usesAutomaticRowHeights = true
    outlineView.columnAutoresizingStyle = .firstColumnOnlyAutoresizingStyle
    outlineView.allowsMultipleSelection = true
    outlineView.autosaveName = "HistoryWindowTable"
    outlineView.allowsColumnReordering = false
    outlineView.indentationPerLevel = 8

    [(NSUserInterfaceItemIdentifier.filename, NSLocalizedString("history_window.col.filename", comment: "Media"), 200, 5000),
     (.progress, NSLocalizedString("history_window.col.progress", comment: "Progress"), 110, 1000),
     (.time, NSLocalizedString("history_window.col.played_at", comment: "Played at"), 60, 300)].map {
      let column = NSTableColumn(identifier: $0.0)
      column.title = $0.1
      column.minWidth = $0.2
      column.maxWidth = $0.3
      return column
    }.forEach { outlineView.addTableColumn($0) }

    outlineView.delegate = self
    outlineView.dataSource = self
    outlineView.menu = NSMenu()
    outlineView.menu?.delegate = self
    outlineView.target = self
    outlineView.doubleAction = #selector(doubleAction)
    reloadData()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// Shows the history that matches the search field, or all of it when the field is empty.
  func reloadData() {
    let searchString = searchToolbarItem?.searchField.stringValue ?? ""
    // Search results are shown expanded, so they say nothing about what the user collapsed.
    if !isShowingSearch {
      // Only items handed out by the outline view are asked about, as it may not know an equal string.
      collapsedGroups = []
      for index in 0..<outlineView.numberOfChildren(ofItem: nil) {
        let item = outlineView.child(index, ofItem: nil)
        if let key = item as? String, !outlineView.isItemExpanded(item) {
          collapsedGroups.insert(key)
        }
      }
    }
    isShowingSearch = !searchString.isEmpty
    if searchString.isEmpty {
      prepareData()
    } else {
      prepareData(fromHistory: HistoryController.shared.$history.withLock {
        $0.filter { entry in
          let string = searchOption == .filename ? entry.name : entry.url.path
          // Do a locale-aware, case and diacritic insensitive search:
          return string.localizedStandardContains(searchString)
        }
      })
    }
    emptyHistoryLabel.stringValue = UIHelper.shared.localized(
      searchString.isEmpty ? "history_window.no_history" : "general.no_result")
    adjustTimeColumnMinWidth()
    outlineView.reloadData()
    outlineView.expandItem(nil, expandChildren: true)
    if !isShowingSearch {
      for index in 0..<outlineView.numberOfChildren(ofItem: nil) {
        let item = outlineView.child(index, ofItem: nil)
        if let key = item as? String, collapsedGroups.contains(key) {
          outlineView.collapseItem(item)
        }
      }
    }
    updateExpandCollapseSegmentState()
    emptyHistoryLabel.isHidden = outlineView.numberOfRows > 0
  }

  private func updateExpandCollapseSegmentState() {
    guard let control = expandCollapseControl else { return }
    // Segment 0 = Expand All, Segment 1 = Collapse All
    control.setEnabled(hasCollapsedGroup, forSegment: 0)
    control.setEnabled(hasExpandedGroup, forSegment: 1)
  }

  // Change min width of "Played at" column
  private func adjustTimeColumnMinWidth() {
    guard let timeColumn = outlineView.tableColumn(withIdentifier: .time) else { return }
    let newMinWidth = HistoryWindowController.timeColMinWidths[groupBy]!
    guard newMinWidth != timeColumn.minWidth else { return }
    if timeColumn.width < newMinWidth {
      if let filenameColumn = outlineView.tableColumn(withIdentifier: .filename) {
        donateColWidth(to: timeColumn, targetWidth: newMinWidth, from: filenameColumn)
      }
      if timeColumn.width < timeColumn.minWidth {
        if let progressColumn = outlineView.tableColumn(withIdentifier: .progress) {
          donateColWidth(to: timeColumn, targetWidth: newMinWidth, from: progressColumn)
        }
      }
    }
    // Do not set this until after width has been adjusted! Otherwise AppKit will change its width property
    // but will not actually resize it:
    timeColumn.minWidth = newMinWidth
    outlineView.layoutSubtreeIfNeeded()
    Logger.log("Updated \"\(timeColumn.identifier.rawValue)\" col width: \(timeColumn.width), minWidth: \(timeColumn.minWidth)", level: .verbose)
  }

  private func donateColWidth(to targetColumn: NSTableColumn, targetWidth: CGFloat, from donorColumn: NSTableColumn) {
    let extraWidthNeeded = targetWidth - targetColumn.width
    // Don't take more than needed, or more than possible:
    let widthToDonate = min(extraWidthNeeded, max(donorColumn.width - donorColumn.minWidth, 0))
    if widthToDonate > 0 {
      Logger.log("Donating \(widthToDonate) pts width to col \"\(targetColumn.identifier.rawValue)\" from \"\(donorColumn.identifier.rawValue)\" width (\(donorColumn.width))")
      donorColumn.width -= widthToDonate
      targetColumn.width += widthToDonate
    }
  }

  private func prepareData(fromHistory historyList: [PlaybackHistory]? = nil) {
    // reconstruct data
    historyData.removeAll()
    historyDataKeys.removeAll()

    let historyList = historyList ?? HistoryController.shared.history

    for entry in historyList {
      addToData(entry, forKey: getKey[groupBy]!(entry))
    }

    switch groupBy {
    case .lastPlayed:
      historyDataKeys.sort { lhs, rhs in
        let lDate = historyData[lhs]?.map(\.addedDate).max() ?? .distantPast
        let rDate = historyData[rhs]?.map(\.addedDate).max() ?? .distantPast
        return lDate > rDate
      }
    case .fileLocation:
      historyDataKeys.sort { $0.localizedStandardCompare($1) == .orderedAscending }
    }

  }

  private func addToData(_ entry: PlaybackHistory, forKey key: String) {
    if historyData[key] == nil {
      historyData[key] = []
      historyDataKeys.append(key)
    }
    historyData[key]!.append(entry)
  }

  private func removeAfterConfirmation(_ entries: [PlaybackHistory]) {
    Utility.quickAskPanel("delete_history", sheetWindow: window) { respond in
      guard respond == .alertFirstButtonReturn else { return }
      HistoryController.shared.remove(entries)
    }
  }

  private func removeAllAfterConfirmation() {
    Utility.quickAskPanel("delete_all_history", sheetWindow: window) { respond in
      guard respond == .alertFirstButtonReturn else { return }
      HistoryController.shared.removeAll()
    }
  }

  private func removeFileAfterConfirmation(_ entries: [PlaybackHistory]) {
    Utility.quickAskPanel("delete_file", sheetWindow: window) { respond in
      guard respond == .alertFirstButtonReturn else { return }
      // A stream has no file to move.
      for entry in entries where entry.url.isFileURL {
        do {
          try FileManager.default.trashItem(at: entry.url, resultingItemURL: nil)
        } catch {
          Utility.showAlert("playlist.error_deleting", arguments: [error.localizedDescription])
        }
      }
      self.reloadData()
    }
  }

  // MARK: Key event

  override func keyDown(with event: NSEvent) {
    let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
    if flags == .command  {
      switch event.charactersIgnoringModifiers! {
      case "f":
        searchToolbarItem?.beginSearchInteraction()
      case "a":
        outlineView.selectAll(nil)
      case "\r":
        playInNewWindowAction(nil)
      case "l":
        showInFinderAction(nil)
      default:
        break
      }
    } else {
      let key = KeyCodeHelper.mpvKeyCode(from: event)
      switch key {
      case "DEL", "BS":
        deleteAction(nil)
      case "ENTER":
        playAction(nil)
      default:
        break
      }
    }
  }

  // MARK: NSOutlineViewDelegate

  @objc func doubleAction() {
    if let selected = outlineView.item(atRow: outlineView.clickedRow) as? PlaybackHistory {
      PlayerCore.activeOrNew.openURL(selected.url)
    }
  }

  func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
    return item is String
  }

  func outlineView(_ outlineView: NSOutlineView, isGroupItem item: Any) -> Bool {
    return item is String
  }

  func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
    if let item {
      return historyData[item as! String]!.count
    } else {
      return historyData.count
    }
  }

  func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
    if let item {
      return historyData[item as! String]![index]
    } else {
      return historyDataKeys[index]
    }
  }

  func outlineView(_ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
    if let identifier = tableColumn?.identifier {
      guard let entry = item as? PlaybackHistory else { return nil }
      let isFile = entry.url.isFileURL
      let fileExists = Utility.isProbablyAvailable(entry.url)
      switch identifier {
      case .filename:
        let cell = (outlineView.makeView(withIdentifier: .filename, owner: nil) as? HistoryFilenameCellView) ?? HistoryFilenameCellView()
        if let title = entry.title {
          cell.title.stringValue = title
          cell.title.textColor = fileExists ? .controlTextColor : .disabledControlTextColor
          cell.filename.stringValue = entry.url.isFileURL ? entry.name : entry.url.absoluteString
          cell.filename.textColor = fileExists ? .secondaryLabelColor : .disabledControlTextColor
          cell.textField?.isHidden = true
          cell.title.isHidden = false
          cell.filename.isHidden = false
        } else {
          cell.textField?.stringValue = entry.url.isFileURL ? entry.name : entry.url.absoluteString
          cell.textField?.textColor = fileExists ? .controlTextColor : .disabledControlTextColor
          cell.title.isHidden = true
          cell.filename.isHidden = true
          cell.textField?.isHidden = false
        }
        if isFile {
          cell.docImage.image = Utility.icon(for: entry.url)
        } else {
          cell.docImage.image = .sf("network")
        }
        return cell
      case .progress:
        // Progress cell
        let cell = (outlineView.makeView(withIdentifier: .progress, owner: nil) as? HistoryProgressCellView) ?? HistoryProgressCellView()
        if let progress = entry.mpvProgress, let ratio = (progress / entry.duration), ratio.isFinite && fileExists {
          cell.textField?.stringValue = progress.stringRepresentation
          cell.indicator.isHidden = false
          cell.indicator.doubleValue = min(max(ratio, 0), 1)
        } else {
          cell.textField?.stringValue = ""
          cell.indicator.isHidden = true
        }
        return cell
      case .time:
        let cell = (outlineView.makeView(withIdentifier: .time, owner: nil) as? NSTableCellView) ?? makeTimeCellView()
        cell.textField?.stringValue = getTimeString(from: entry)
        return cell
      default:
        return nil
      }
    } else {
      // group columns
      let cell = makeGroupCellView()
      if let key = item as? String {
        cell.textField?.stringValue = key
      }
      return cell
    }
  }

  private func makeTimeCellView() -> NSTableCellView {
    let cell = NSTableCellView()
    cell.identifier = .time
    let textField = NSTextField(labelWithString: "")
    textField.translatesAutoresizingMaskIntoConstraints = false
    textField.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
    cell.addSubview(textField)
    textField.padding(.leading(4), .trailing)
    textField.center(.y)
    textField.textColor = .secondaryLabelColor
    cell.textField = textField
    return cell
  }

  private func makeGroupCellView() -> NSTableCellView {
    let cell = NSTableCellView()
    cell.identifier = .group
    let textField = NSTextField(labelWithString: "")
    textField.translatesAutoresizingMaskIntoConstraints = false
    textField.lineBreakMode = .byTruncatingTail
    cell.addSubview(textField)
    textField.padding(.leading(4), .trailing)
    textField.center(.y)
    cell.textField = textField
    return cell
  }

  private func getTimeString(from entry: PlaybackHistory) -> String {
    let formatter = DateFormatter()
    if groupBy == .lastPlayed {
      formatter.setLocalizedDateFormatFromTemplate("jmm")
    } else {
      formatter.setLocalizedDateFormatFromTemplate("yyMMddjmm")
    }
    formatter.dateFormat = formatter.dateFormat
      .replacingOccurrences(of: "(?<!h)h(?!h)", with: "hh", options: .regularExpression)
      .replacingOccurrences(of: "(?<!H)H(?!H)", with: "HH", options: .regularExpression)
    return formatter.string(from: entry.addedDate)
  }

  // MARK: - Revealing

  func reveal(_ entry: PlaybackHistory) {
    showWindow(nil)
    if let searchField = searchToolbarItem?.searchField, !searchField.stringValue.isEmpty {
      searchField.stringValue = ""
      reloadData()
    }
    let key = getKey[groupBy]!(entry)
    if let groupRow = (0..<outlineView.numberOfRows).first(where: { outlineView.item(atRow: $0) as? String == key }) {
      outlineView.expandItem(outlineView.item(atRow: groupRow))
    }
    let row = outlineView.row(forItem: entry)
    guard row >= 0 else { return }
    outlineView.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
    outlineView.scrollRowToVisible(row)
  }

  // MARK: - Searching

  @objc func searchFieldAction(_ sender: NSSearchField) {
    reloadData()
  }

  // MARK: - Menu

  func menuNeedsUpdate(_ menu: NSMenu) {
    let playItem = NSMenuItem(title: NSLocalizedString("history_window.menu.play", comment: "Play"), action: #selector(playAction(_:)), keyEquivalent: "\r")
    playItem.keyEquivalentModifierMask = []
    playItem.tag = MenuItemTagPlay
    let playInNewWindowItem = NSMenuItem(title: NSLocalizedString("history_window.menu.play_new_window", comment: "Play in New Window"), action: #selector(playInNewWindowAction(_:)), keyEquivalent: "\r")
    playInNewWindowItem.tag = MenuItemTagPlayInNewWindow

    let showInFinderItem = NSMenuItem(title: NSLocalizedString("history_window.menu.show_in_finder", comment: "Show in Finder"), action: #selector(showInFinderAction(_:)), keyEquivalent: "l")
    showInFinderItem.tag = MenuItemTagShowInFinder
    let deleteItem = NSMenuItem(title: NSLocalizedString("history_window.menu.delete", comment: "Delete…"), action: #selector(deleteAction(_:)), keyEquivalent: "\u{8}")
    deleteItem.keyEquivalentModifierMask = []
    deleteItem.tag = MenuItemTagDelete
    let deleteFileItem = NSMenuItem(title: NSLocalizedString("history_window.menu.delete_file", comment: "Move to Trash…"), action: #selector(deleteFileAction(_:)), keyEquivalent: "\u{8}")
    deleteFileItem.tag = MenuItemTagDeleteFile

    menu.identifier = .contextMenu
    menu.removeAllItems()
    [playItem, playInNewWindowItem, .separator(), showInFinderItem, .separator(), deleteItem, deleteFileItem].forEach { menu.addItem($0) }
    if PlayerCore.nonIdle.count == 0 {
      menu.removeItem(at: 1)
    }
  }

  private var selectedEntries: [PlaybackHistory] {
    var indexSet = outlineView.selectedRowIndexes
    // A right click outside the selection acts on that row alone. Without a click the row is -1.
    let clickedRow = outlineView.clickedRow
    if clickedRow >= 0, !indexSet.contains(clickedRow) {
      indexSet = IndexSet(integer: clickedRow)
    }
    return indexSet.compactMap { outlineView.item(atRow: $0) as? PlaybackHistory }
  }

  private var selectedFiles: [URL] {
    if selectedEntries.isEmpty { return [] }
    return selectedEntries.map { $0.url }.filter { $0.isFileURL && Utility.isProbablyAvailable($0) }
  }

  private var selectedPlayableEntries: [URL] {
    if selectedEntries.isEmpty { return [] }
    return selectedEntries.map { $0.url }.filter { Utility.isProbablyAvailable($0) }
  }

  func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    switch menuItem.tag {
    case MenuItemTagShowInFinder, MenuItemTagDeleteFile:
      return !selectedFiles.isEmpty
    case MenuItemTagDelete:
      return !selectedEntries.isEmpty
    case MenuItemTagPlay, MenuItemTagPlayInNewWindow:
      return !selectedPlayableEntries.isEmpty
    case MenuItemTagExpandAll:
      return hasCollapsedGroup
    case MenuItemTagCollapseAll:
      return hasExpandedGroup
    default:
      break
    }
    return menuItem.isEnabled
  }

  private var hasExpandedGroup: Bool {
    let count = outlineView.numberOfChildren(ofItem: nil)
    for i in 0..<count {
      let item = outlineView.child(i, ofItem: nil)
      if outlineView.isExpandable(item) && outlineView.isItemExpanded(item) {
        return true
      }
    }
    return false
  }

  private var hasCollapsedGroup: Bool {
    let count = outlineView.numberOfChildren(ofItem: nil)
    for i in 0..<count {
      let item = outlineView.child(i, ofItem: nil)
      if outlineView.isExpandable(item) && !outlineView.isItemExpanded(item) {
        return true
      }
    }
    return false
  }

  // MARK: - Action

  @objc func playAction(_ sender: Any?) {
    guard !selectedPlayableEntries.isEmpty else { return }
    PlayerCore.active.openURLsWhenReady(selectedPlayableEntries, shouldAutoLoad: false)
  }

  @objc func playInNewWindowAction(_ sender: Any?) {
    guard !selectedPlayableEntries.isEmpty else { return }
    let urls = selectedPlayableEntries
    Utility.whenVolumesRespond(to: urls) {
      PlayerCore.newPlayerCore.openURLs(urls, shouldAutoLoad: false)
    }
  }

  @objc func showInFinderAction(_ sender: Any?) {
    guard !selectedFiles.isEmpty else { return }
    Utility.revealInFinder(selectedFiles)
  }

  @objc func deleteAction(_ sender: Any?) {
    if !selectedEntries.isEmpty {
      removeAfterConfirmation(self.selectedEntries)
    }
  }

  @objc func clear(_ sender: Any) {
    removeAllAfterConfirmation()
  }

  @objc func deleteFileAction(_ sender: Any?) {
    if !selectedFiles.isEmpty {
      removeFileAfterConfirmation(self.selectedEntries)
    }
  }

  @objc func searchInOption(_ sender: NSMenuItem) {
    searchOption = sender.tag == MenuItemTagSearchFilename ? .filename : .fullPath
    sender.menu?.items.forEach { $0.state = .off }
    sender.state = .on
    reloadData()
  }

  @objc func expandCollapseAction(_ sender: Any) {
    let shouldExpand: Bool
    if let control = sender as? NSSegmentedControl {
      shouldExpand = control.selectedSegment == 0
    } else if let item = sender as? NSMenuItem {
      shouldExpand = item.tag == MenuItemTagExpandAll
    } else {
      return
    }
    if shouldExpand {
      outlineView.expandItem(nil, expandChildren: true)
    } else {
      outlineView.collapseItem(nil, collapseChildren: true)
    }
    updateExpandCollapseSegmentState()
  }

  @objc func groupByChangedAction(_ sender: Any) {
    let tag: Int
    if let control = sender as? NSSegmentedControl {
      tag = control.selectedTag()
    } else if let item = sender as? NSMenuItem {
      tag = item.tag
    } else {
      return
    }
    groupBy = SortOption(rawValue: tag) ?? .lastPlayed
    reloadData()
  }
}

// MARK: - Toolbar

extension HistoryWindowController: NSToolbarDelegate {
  private static let clear = NSToolbarItem.Identifier("Clear")
  private static let groupBy = NSToolbarItem.Identifier("GroupBy")
  private static let expandCollapse = NSToolbarItem.Identifier("ExpandCollapse")
  private static let searchField = NSToolbarItem.Identifier("SearchField")
  private static let toolbarItems = [groupBy, expandCollapse, .space, clear, .space, searchField]

  func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    Self.toolbarItems
  }

  func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    Self.toolbarItems
  }

  func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
    switch itemIdentifier {
    case Self.clear:
      let item = NSToolbarItem(itemIdentifier: itemIdentifier)
      let button = NSButton(image: .sf("trash")!, target: self, action: #selector(clear(_:)))
      item.label = NSLocalizedString("history_window.toolbar.clear", comment: "Clear Playback History")
      button.setIconLabel(item.label)
      item.view = button
      return item

    case Self.groupBy:
      let item = NSToolbarItem(itemIdentifier: itemIdentifier)
      item.label = NSLocalizedString("history_window.toolbar.group_by", comment: "Group By")
      let byDate = NSLocalizedString("history_window.toolbar.group_by.date_tooltip", comment: "Sort by Date")
      let byLocation = NSLocalizedString("history_window.toolbar.group_by.location_tooltip",
                                         comment: "Sort by Folder and Website")
      // Image-only segments take their name from the image, so each one needs a description.
      let groupByImages = [
        NSImage(systemSymbolName: "calendar.badge.clock", accessibilityDescription: byDate),
        NSImage(systemSymbolName: "folder", accessibilityDescription: byLocation),
      ].compactMap { $0 }
      let segmentedControl = NSSegmentedControl(images: groupByImages, trackingMode: .selectOne, target: self, action: #selector(groupByChangedAction(_:)))
      segmentedControl.setTag(SortOption.lastPlayed.rawValue, forSegment: 0)
      segmentedControl.setTag(SortOption.fileLocation.rawValue, forSegment: 1)
      segmentedControl.setToolTip(NSLocalizedString("history_window.toolbar.group_by.date_tooltip", comment: "Sort by Date"), forSegment: 0)
      segmentedControl.setToolTip(NSLocalizedString("history_window.toolbar.group_by.location_tooltip", comment: "Sort by Folder and Website"), forSegment: 1)
      segmentedControl.selectedSegment = 0
      item.view = segmentedControl
      let menu = NSMenuItem(title: NSLocalizedString("history_window.toolbar.group_by.menu", comment: "Group by"), action: nil, keyEquivalent: "")
      let submenu = NSMenu()
      submenu.addItem(withTitle: NSLocalizedString("history_window.toolbar.group_by.date", comment: "Date"), action: #selector(groupByChangedAction(_:)))
      submenu.addItem(withTitle: NSLocalizedString("history_window.toolbar.group_by.location", comment: "Folder and Website"), action: #selector(groupByChangedAction(_:)))
      submenu.items[0].tag = SortOption.lastPlayed.rawValue
      submenu.items[1].tag = SortOption.fileLocation.rawValue
      menu.submenu = submenu
      item.menuFormRepresentation = menu
      return item

    case Self.expandCollapse:
      let item = NSToolbarItem(itemIdentifier: itemIdentifier)
      item.label = NSLocalizedString("history_window.toolbar.expand_collapse", comment: "Expand/Collapse")
      let expandAll = NSLocalizedString("history_window.toolbar.expand_all", comment: "Expand All")
      let collapseAll = NSLocalizedString("history_window.toolbar.collapse_all", comment: "Collapse All")
      let expandCollapseImages = [
        NSImage(systemSymbolName: "chevron.down.circle", accessibilityDescription: expandAll),
        NSImage(systemSymbolName: "chevron.up.circle", accessibilityDescription: collapseAll),
      ].compactMap { $0 }
      let segmentedControl = NSSegmentedControl(
        images: expandCollapseImages,
        trackingMode: .momentary,
        target: self,
        action: #selector(expandCollapseAction(_:))
      )
      segmentedControl.setToolTip(NSLocalizedString("history_window.toolbar.expand_all", comment: "Expand All"), forSegment: 0)
      segmentedControl.setToolTip(NSLocalizedString("history_window.toolbar.collapse_all", comment: "Collapse All"), forSegment: 1)
      item.view = segmentedControl
      self.expandCollapseControl = segmentedControl
      let menu = NSMenuItem(title: NSLocalizedString("history_window.toolbar.expand_collapse", comment: "Expand/Collapse"), action: nil, keyEquivalent: "")
      let submenu = NSMenu()
      let expandItem = NSMenuItem(title: NSLocalizedString("history_window.toolbar.expand_all", comment: "Expand All"), action: #selector(expandCollapseAction(_:)), keyEquivalent: "")
      expandItem.tag = MenuItemTagExpandAll
      let collapseItem = NSMenuItem(title: NSLocalizedString("history_window.toolbar.collapse_all", comment: "Collapse All"), action: #selector(expandCollapseAction(_:)), keyEquivalent: "")
      collapseItem.tag = MenuItemTagCollapseAll
      [expandItem, collapseItem].forEach { submenu.addItem($0) }
      menu.submenu = submenu
      item.menuFormRepresentation = menu
      updateExpandCollapseSegmentState()
      return item

    case Self.searchField:
      let item = NSSearchToolbarItem(itemIdentifier: itemIdentifier)
      item.preferredWidthForSearchField = 100
      let searchField = item.searchField
      searchField.target = self
      searchField.action = #selector(searchFieldAction(_:))
      searchField.searchMenuTemplate = makeSearchMenu()
      searchField.recentsAutosaveName = "IINAHistorySearchField"
      self.searchToolbarItem = item
      return item

    default: return nil
    }
  }

  func makeSearchMenu() -> NSMenu {
    let searchIn = NSMenuItem.sectionHeader(title: NSLocalizedString("history_window.search.search_in", comment: "Search in"))

    let filenameItem = NSMenuItem(title: NSLocalizedString("history_window.search.filename", comment: "Filename"), action: #selector(searchInOption(_:)), keyEquivalent: "")
    filenameItem.tag = MenuItemTagSearchFilename
    filenameItem.target = self

    let fullPathItem = NSMenuItem(title: NSLocalizedString("history_window.search.full_path", comment: "Full Path"), action: #selector(searchInOption(_:)), keyEquivalent: "")
    fullPathItem.tag = MenuItemTagSearchFullPath
    fullPathItem.target = self

    (searchOption == .filename ? filenameItem : fullPathItem).state = .on

    // Managed by AppKit; placeholders
    let noRecents = NSMenuItem(title: NSLocalizedString("history_window.search.no_recents", comment: "No Recent Searches"), action: nil, keyEquivalent: "")
    noRecents.tag = NSSearchField.noRecentsMenuItemTag
    noRecents.isEnabled = false
    let recentsTitle = NSMenuItem(title: NSLocalizedString("history_window.search.recents_title", comment: "Recent Searches"), action: nil, keyEquivalent: "")
    recentsTitle.tag = NSSearchField.recentsTitleMenuItemTag
    recentsTitle.isEnabled = false
    let recentItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    recentItem.tag = NSSearchField.recentsMenuItemTag
    let clear = NSMenuItem(title: NSLocalizedString("history_window.search.clear_recents", comment: "Clear Recents"), action: nil, keyEquivalent: "")
    clear.tag = NSSearchField.clearRecentsMenuItemTag
    clear.image = .sf("trash")

    let menu = NSMenu()
    [searchIn, filenameItem, fullPathItem, .separator(), noRecents, recentsTitle, recentItem, .separator(), clear].forEach { menu.addItem($0) }

    return menu
  }
}

// MARK: - Other classes

class HistoryFilenameCellView: NSTableCellView {
  let docImage = NSImageView()

  // When title is available, use title + filename
  // otherwise, use textField to show the filename
  let title = NSTextField(labelWithString: "")
  let filename = NSTextField(labelWithString: "")

  init() {
    super.init(frame: .zero)
    self.identifier = .filename

    docImage.translatesAutoresizingMaskIntoConstraints = false
    docImage.imageScaling = .scaleProportionallyDown
    addSubview(docImage)

    let textField = NSTextField(labelWithString: "")
    textField.translatesAutoresizingMaskIntoConstraints = false
    textField.lineBreakMode = .byTruncatingMiddle
    textField.allowsExpansionToolTips = true
    addSubview(textField)
    self.textField = textField

    title.translatesAutoresizingMaskIntoConstraints = false
    title.lineBreakMode = .byTruncatingMiddle
    title.allowsExpansionToolTips = true
    addSubview(title)

    filename.translatesAutoresizingMaskIntoConstraints = false
    filename.lineBreakMode = .byTruncatingMiddle
    filename.allowsExpansionToolTips = true
    filename.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
    addSubview(filename)

    textField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    filename.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    docImage.size(width: 18, height: 18)
    docImage.padding(.leading)
    docImage.spacing(.trailing(8), to: title)
    docImage.spacing(.trailing(8), to: filename)
    docImage.spacing(.trailing(8), to: textField)
    docImage.center(.y)
    title.padding(.top, .trailing)
    filename.spacing(.top(1), to: title)
    filename.padding(.bottom(2), .trailing)
    textField.center(.y)
    textField.padding(.trailing)
  }
  
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}

class ProgressIndicator: NSLevelIndicator {
  override func hitTest(_ point: NSPoint) -> NSView? {
    return nil
  }
}

class HistoryProgressCellView: NSTableCellView {
  let indicator = ProgressIndicator()

  init() {
    super.init(frame: .zero)
    self.identifier = .progress

    indicator.translatesAutoresizingMaskIntoConstraints = false
    indicator.userInterfaceLayoutDirection = .leftToRight
    indicator.minValue = 0
    indicator.maxValue = 1.0
    indicator.levelIndicatorStyle = .continuousCapacity
    indicator.controlSize = .mini
    indicator.fillColor = .controlAccentColor
    indicator.warningValue = 2
    indicator.criticalValue = 2
    let textField = NSTextField(labelWithString: "")
    textField.translatesAutoresizingMaskIntoConstraints = false
    textField.font = .monospacedDigitSystemFont(ofSize: 0, weight: .regular)
    self.textField = textField
    addSubview(indicator)
    addSubview(textField)

    [indicator, textField].forEach { $0.center(.y) }
    indicator.padding(.leading)
    indicator.widthAnchor.constraint(greaterThanOrEqualToConstant: 30).isActive = true
    indicator.spacing(.trailing(6), to: textField)
    textField.padding(.trailing)
  }
  
  @MainActor required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}
