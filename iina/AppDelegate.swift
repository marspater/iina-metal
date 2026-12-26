//
//  AppDelegate.swift
//  iina
//
//  Created by lhc on 8/7/16.
//  Copyright © 2016 lhc. All rights reserved.
//

import Cocoa
import MediaPlayer

let IINA_ENABLE_PLUGIN_SYSTEM = true

/** Max time interval for repeated `application(_:openFile:)` calls. */
fileprivate let OpenFileRepeatTime = TimeInterval(0.2)
/** Tags for "Open File/URL in New Window" when "Always open URL" when "Open file in new windows" is off. Vice versa. */
fileprivate let AlternativeMenuItemTag = 1


@NSApplicationMain
class AppDelegate: NSObject, NSApplicationDelegate {

  /// The `AppDelegate` singleton object.
  static var shared: AppDelegate { NSApp.delegate as! AppDelegate }

  /** Whether performed some basic initialization, like bind menu items. */
  var isReady = false
  /**
   Becomes true once `application(_:openFile:)` or `droppedText()` is called.
   Mainly used to distinguish normal launches from others triggered by drag-and-dropping files.
   */
  var openFileCalled = false
  var shouldIgnoreOpenFile = false
  /** Cached URL when launching from URL scheme. */
  var pendingURL: String?

  /** Cached file paths received in `application(_:openFile:)`. */
  private var pendingFilesForOpenFile: [String] = []
  /** The timer for `OpenFileRepeatTime` and `application(_:openFile:)`. */
  private var openFileTimer: Timer?

  private var allPlayersHaveShutdown = false

  private var commandLineStatus = CommandLineStatus()

  private(set) var isTerminating = false

  /// Longest time to wait for asynchronous shutdown tasks to finish before giving up on waiting and proceeding with termination.
  ///
  /// Ten seconds was chosen to provide plenty of time for termination and yet not be long enough that users start thinking they will
  /// need to force quit IINA. As termination may involve logging out of an online subtitles provider it can take a while to complete if
  /// the provider is slow to respond to the logout request.
  private let terminationTimeout: TimeInterval = 10

  // Windows

  lazy var openURLWindow: OpenURLWindowController = OpenURLWindowController()
  lazy var aboutWindow: AboutWindowController = AboutWindowController()
  lazy var fontPicker: FontPickerWindowController = FontPickerWindowController()
  lazy var inspector: InspectorWindowController = InspectorWindowController()
  lazy var historyWindow: HistoryWindowController = HistoryWindowController()
  lazy var guideWindow: GuideWindowController = GuideWindowController()
  lazy var logWindow: LogWindowController = LogWindowController()

  lazy var vfWindow: FilterWindowController = {
    let w = FilterWindowController(filterType: MPVProperty.vf, autosaveName: Constants.WindowAutosaveName.videoFilters)
    return w
  }()

  lazy var afWindow: FilterWindowController = {
    let w = FilterWindowController(filterType: MPVProperty.af, autosaveName: Constants.WindowAutosaveName.audioFilters)
    return w
  }()

  /// Whether the shutdown sequence timed out.
  private var timedOut = false

  @IBOutlet var menuController: MenuController!

  @IBOutlet weak var dockMenu: NSMenu!

  private func getReady() {
    menuController.bindMenuItems()
    PlayerCore.loadKeyBindings()
    isReady = true
  }

  // MARK: - Logs
  private let observedPrefKeys: [Preference.Key] = [.logLevel, .thumbnailWidth, .useMediaKeys, .preventScreenSaver, .allowScreenSaverForAudio]

  override func observeValue(forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey : Any]?, context: UnsafeMutableRawPointer?) {
    guard let keyPath, let change else { return }

    switch keyPath {
    case Preference.Key.logLevel.rawValue:
      if let newValue = change[.newKey] as? Int {
        Logger.Level.preferred = Logger.Level(rawValue: newValue.clamped(to: 0...3))!
      }
    case Preference.Key.thumbnailWidth.rawValue:
      ThumbnailCache.clearThumbnailCache()
    case Preference.Key.useMediaKeys.rawValue:
      NowPlayingInfoManager.shared.updateInfo(withTitle: true)
    case Preference.Key.preventScreenSaver.rawValue, Preference.Key.allowScreenSaverForAudio.rawValue:
      DispatchQueue.main.async { SleepPreventer.updateSleepPrevention() }

    default:
      return
    }
  }


  /// Log details about when and from what sources IINA was built.
  ///
  /// For developers that take a development build to other machines for testing it is useful to log information that can be used to
  /// distinguish between development builds.
  ///
  /// In support of this the build populated `Info.plist` with keys giving:
  /// - The build date
  /// - The git branch
  /// - The git commit
  ///
  /// The keys carry the bundle identifier (`InfoDictionary.buildKeyPrefix`), while the keys themselves are literal in `Info.plist`. When
  /// the identifier changes they stop matching, every lookup returns `nil`, and the About window reports NIGHTLY for what is a release
  /// build. Nothing used to be logged in that case, so record the type that will be reported and name the keys that were looked for.
  private func logBuildDetails() {
    let info = InfoDictionary.shared
    if info.buildConfiguration == nil {
      let present = info.dictionary.keys.filter { $0.hasSuffix(".build.configuration") }.sorted()
      Logger.log(
        "No build information under \(info.buildKeyPrefix): the app reports \(info.buildType). "
          + "Configuration keys in the bundle: \(present.isEmpty ? "none" : present.joined(separator: ", "))",
        level: .error)
    }
    Logger.log("Build type: \(info.buildType), commit \(info.shortCommitSHA ?? "unknown")")
    guard let date = info.buildDate,
          let sdk = info.buildSDK,
          let xcode = info.buildXcode else { return }
    let toString = DateFormatter()
    toString.dateStyle = .medium
    toString.timeStyle = .medium
    // Always use the en_US locale for dates in the log file.
    toString.locale = Locale(identifier: "en_US")
    Logger.log("Built using Xcode \(xcode) and macOS SDK \(sdk) on \(toString.string(from: date))")
    guard let branch = info.buildBranch,
          let commit = info.buildCommit else { return }
    Logger.log("From branch \(branch), commit \(commit)")
  }

  /// Log details about the Mac IINA is running on.
  ///
  /// Certain IINA capabilities, such as hardware acceleration, are contingent upon aspects of the Mac IINA is running on. If available,
  /// this method will log:
  /// - macOS version
  /// - Model identifier of the Mac
  /// - Kind of processor chip
  /// - Amount of physical memory
  /// - Thermal state
  /// - Whether low power mode is active
  /// - Note: At this time IINA does not listen for changes to the thermal state or whether low power mode is active or not. For now
  ///         this information is only logged at startup. That might change if some correlation between these states and IINA's
  ///         behavior is seen.
  private func logPlatformDetails() {
    Logger.log("Running under macOS \(ProcessInfo.processInfo.operatingSystemVersionString)")
    if let cpu = Sysctl.shared.machineCpuBrandString, let model = Sysctl.shared.hwModel {
      let memory = ProcessInfo.processInfo.physicalMemory / 1073741824
      Logger.log("On a \(model) with an \(cpu) processor and \(memory) GiB of RAM")
    }
    let thermalState = ProcessInfo.processInfo.thermalState
    if thermalState != .nominal {
      Logger.log("Thermal state: \(thermalState)")
    }
    if ProcessInfo.processInfo.isLowPowerModeEnabled {
      Logger.log("Low Power Mode is active")
    }
  }

  /// Log all the available [screens](https://developer.apple.com/documentation/appkit/nsscreen) and all the
  /// connected displays.
  private func logScreenDetails() {
    DisplayController.shared.addNewDisplays()
    NSScreen.screens.enumerated().forEach { screen in
      NSScreen.log("NSScreen.screens[\(screen.offset)]" , screen.element)
    }
  }

  // MARK: - Default plugins

  /// Signature of the bundled plugin packages this installation was last offered.
  private static let defaultPluginsSignatureKey = "DefaultPluginsSignature"

  // MARK: - Vulkan driver

  /// Path of the ICD manifest for the bundled KosmicKrisp driver, relative to the bundle's resources.
  private static let bundledVulkanICDManifest = "vulkan/icd.d/kosmickrisp_mesa_icd.aarch64.json"

  /// Environment variable that selects a different ICD manifest, for driver comparisons.
  private static let vulkanICDManifestOverride = "IINA_VK_DRIVER_FILES"

  /// Points Vulkan at this app's own ICD manifest. This has to happen before the first `mpv_create`, which
  /// is where mpv initialises its Vulkan context. `IINA_VK_DRIVER_FILES` wins over the bundled driver, so
  /// the same build can be compared against another driver; with neither, mpv searches the system's
  /// Vulkan installation as it would without this method.
  private func selectVulkanDriver() {
    let environment = ProcessInfo.processInfo.environment
    var manifest: String?
    if let override = environment[AppDelegate.vulkanICDManifestOverride], !override.isEmpty {
      manifest = URL(fileURLWithPath: (override as NSString).expandingTildeInPath).standardizedFileURL.path
    } else if let resourceURL = Bundle.main.resourceURL {
      manifest = resourceURL.appendingPathComponent(AppDelegate.bundledVulkanICDManifest).path
    }
    guard let manifest else { return }
    guard FileManager.default.fileExists(atPath: manifest) else {
      Logger.log("No Vulkan ICD manifest at \(manifest)", level: .warning)
      return
    }
    setenv("VK_DRIVER_FILES", manifest, 1)
    unsetenv("VK_ICD_FILENAMES")
    Logger.log("Vulkan ICD manifest: \(manifest)")
  }

  // MARK: - App Delegate

  /// Replaces an installed copy of a bundled plugin with a newer bundled one. The old copy goes to the
  /// Trash only after the new copy has unpacked and loaded, and comes back if the move into place fails.
  /// Returns `false` only when something failed.
  private static func upgradeDefaultPlugin(_ installed: JavascriptPlugin, from url: URL, version: String) -> Bool {
    // A development plugin is loaded through a symlink (isExternal), and a copy that is the same version or newer is left alone.
    guard !installed.isExternal,
          installed.version.compare(version, options: .numeric) == .orderedAscending else { return true }
    do {
      let new = try JavascriptPlugin.create(fromPackageURL: url)
      var trashed: NSURL?
      do {
        try FileManager.default.trashItem(at: installed.root, resultingItemURL: &trashed)
      } catch {
        new.remove()
        throw error
      }
      guard new.normalizePath(), let pos = JavascriptPlugin.plugins.firstIndex(of: installed) else {
        new.remove()
        do {
          if let trashed { try FileManager.default.moveItem(at: trashed as URL, to: installed.root) }
        } catch {
          // The old copy is gone: forget it, so the next launch installs the bundled copy again.
          Logger.log("Cannot restore \(installed.identifier) from the Trash: \(error.localizedDescription)", level: .error)
          installed.remove()
          UserDefaults.standard.removeObject(forKey: JavascriptPlugin.installedDefaultPluginKey + installed.identifier)
        }
        return false
      }
      JavascriptPlugin.plugins[pos] = new
      Logger.log("Updated \(new.identifier) from \(installed.version) to \(version)")
      return true
    } catch {
      Logger.log("Cannot update \(installed.identifier): \(error.localizedDescription)", level: .error)
      return false
    }
  }

  func applicationWillFinishLaunching(_ notification: Notification) {
    // Must setup preferences before logging so log level is set correctly.
    registerUserDefaultValues()

    observedPrefKeys.forEach { key in
      UserDefaults.standard.addObserver(self, forKeyPath: key.rawValue, options: .new, context: nil)
    }

    // Start the log file by logging the version of IINA producing the log file.
    let (version, build) = InfoDictionary.shared.version
    let type = InfoDictionary.shared.buildTypeIdentifier
    Logger.log("IINA \(version) Build \(build)" + (type == nil ? "" : " " + type!))

    selectVulkanDriver()

    // The copyright is used in the Finder "Get Info" window which is a narrow window so the
    // copyright consists of multiple lines.
    let copyright = InfoDictionary.shared.copyright
    copyright.enumerateLines { line, _ in
      Logger.log(line)
    }

    // Useful to know the versions of significant dependencies that are being used so log that
    // information as well when it can be obtained.
    Logger.log(MPVOptionDefaults.shared.mpvVersion)
    Logger.log("FFmpeg \(String(cString: av_version_info()))")
    // FFmpeg libraries and their versions in alphabetical order.
    let libraries: [(name: String, version: UInt32)] = [("libavcodec", avcodec_version()), ("libavformat", avformat_version()), ("libavutil", avutil_version()), ("libswscale", swscale_version())]
    for library in libraries {
      // The version of FFmpeg libraries is encoded into an unsigned integer in a proprietary
      // format which needs to be decoded into a string for display.
      Logger.log("  \(library.name) \(AppDelegate.versionAsString(library.version))")
    }
    Logger.log("libass \(MPVOptionDefaults.shared.libassVersion)")

    logBuildDetails()
    logPlatformDetails()
    logScreenDetails()
    Preference.logSettings()

    Logger.log("App will launch")

    // Start asynchronously gathering and caching information about the hardware decoding
    // capabilities of this Mac.
    HardwareDecodeCapabilities.shared.checkCapabilities()

    // Workaround macOS Sonoma clearing the recent documents list when the IINA code is not signed
    // with IINA's certificate as is the case for developer and nightly builds.
    restoreRecentDocuments()

    // register for url event
    NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(self.handleURLEvent(event:withReplyEvent:)), forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))

    // Check for legacy pref entries and migrate them to their modern equivalents.
    LegacyMigration.shared.migrateLegacyPreferences()
    LegacyMigration.shared.migrateToneMappingTargetPeak()

    // The welcome guide belongs to a build people install, which the build configuration decides:
    // Configs/Debug.xcconfig and Configs/Nightly.xcconfig define DEVELOPMENT_BUILD, Release and Beta
    // do not. Choosing it while the app runs would mean reading back what the build already knew.
    #if !DEVELOPMENT_BUILD
    if FirstRunManager.isFirstRun(for: .init("firstLaunchAfter\(version)")) {
      guideWindow.show(pages: [.highlights])
    }
    #endif

    // Hide Window > "Enter Full Screen" menu item, because this is already present in the Video menu
    UserDefaults.standard.set(false, forKey: "NSFullScreenMenuItemEverywhere")

    // Install plugins
    if let pluginPath = Bundle.main.resourcePath?.appending("/plugins"),
       FileManager.default.fileExists(atPath: pluginPath),
       let contents = try? FileManager.default.contentsOfDirectory(atPath: pluginPath) {
      let packages = contents.filter { $0.hasSuffix(".iinaplgz") }.sorted()
      // The size and date are part of the signature, so a fixed bundled plugin is looked at again. Reading the
      // versions would mean unpacking every package on every launch.
      let signature = packages.map {
        let attributes = try? FileManager.default.attributesOfItem(atPath: pluginPath.appending("/\($0)"))
        let date = (attributes?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return "\($0) \(attributes?[.size] as? Int ?? 0) \(date)"
      }.joined(separator: "\n")
      // A build can bundle a plugin that did not exist when the app first ran, so the install cannot
      // be a first-run step: the copy in the build that predates the plugin never looks at it. Each
      // plugin records whether this installation has installed it and whether the user removed it,
      // which is what installs a newly bundled plugin without bringing back one that was removed.
      if !packages.isEmpty,
         signature != UserDefaults.standard.string(forKey: Self.defaultPluginsSignatureKey) {
        var hasError = false
        for package in packages {
          let url = URL(fileURLWithPath: pluginPath.appending("/\(package)"))
          guard let info = JavascriptPlugin.info(ofPackageAt: url) else {
            hasError = true
            Logger.log("Cannot read the identifier of the bundled plugin \(package)", level: .error)
            continue
          }
          let identifier = info.identifier
          if UserDefaults.standard.bool(forKey: JavascriptPlugin.removedDefaultPluginKey + identifier) {
            Logger.log("Skipped \(identifier), removed by the user")
            continue
          }
          if let installed = JavascriptPlugin.plugins.first(where: { $0.identifier == identifier }) {
            if !Self.upgradeDefaultPlugin(installed, from: url, version: info.version) { hasError = true }
            continue
          }
          if UserDefaults.standard.bool(forKey: JavascriptPlugin.installedDefaultPluginKey + identifier) {
            continue
          }
          do {
            let plugin = try JavascriptPlugin.create(fromPackageURL: url)
            guard plugin.normalizePath() else {
              plugin.remove()
              hasError = true
              continue
            }
            JavascriptPlugin.plugins.append(plugin)
            plugin.enabled = true
            UserDefaults.standard.set(true, forKey: JavascriptPlugin.installedDefaultPluginKey + plugin.identifier)
            Logger.log("Installed \(plugin.identifier)")
          } catch let error {
            hasError = true
            Logger.log(error.localizedDescription, level: .error)
          }
        }
        // A package that failed to install is retried on the next launch.
        if !hasError {
          UserDefaults.standard.set(signature, forKey: Self.defaultPluginsSignatureKey)
        }
      }
    } else {
      Logger.log("No default plugins are bundled", level: .debug)
    }

    // handle arguments
    let arguments = ProcessInfo.processInfo.arguments.dropFirst()
    guard arguments.count > 0 else { return }

    var iinaArgs: [String] = []
    var iinaArgFilenames: [String] = []
    var dropNextArg = false

    Logger.log("Command-line args: \(arguments.count)")
    for arg in arguments {
      if dropNextArg {
        dropNextArg = false
        continue
      }
      if arg.first == "-" {
        let indexAfterDash = arg.index(after: arg.startIndex)
        if indexAfterDash == arg.endIndex {
          // single '-'
          commandLineStatus.isStdin = true
        } else if arg[indexAfterDash] == "-" {
          // args starting with --
          iinaArgs.append(arg)
        } else {
          // args starting with -
          dropNextArg = true
        }
      } else {
        // assume args starting with nothing is a filename
        iinaArgFilenames.append(arg)
      }
    }

    commandLineStatus.parseArguments(iinaArgs)
    Logger.log("Filenames from args: \(iinaArgFilenames.count)")
    Logger.log("Derived mpv properties from args: \(commandLineStatus.mpvArguments.map(\.0))")

    print("IINA \(version) Build \(build)")

    guard !iinaArgFilenames.isEmpty || commandLineStatus.isStdin else {
      print("This binary is not intended for being used as a command line tool. Please use the bundled iina-cli.")
      print("Please ignore this message if you are running in a debug environment.")
      return
    }

    shouldIgnoreOpenFile = true
    commandLineStatus.isCommandLine = true
    commandLineStatus.filenames = iinaArgFilenames
  }

  deinit {
    ObjcUtils.silenced {
      for key in self.observedPrefKeys {
        UserDefaults.standard.removeObserver(self, forKeyPath: key.rawValue)
      }
    }
  }

  func applicationDidFinishLaunching(_ aNotification: Notification) {
    Logger.log("App launched")

    if !isReady {
      getReady()
    }

    // show alpha in color panels
    NSColorPanel.shared.showsAlpha = true

    // other initializations at App level
    NSApp.isAutomaticCustomizeTouchBarMenuItemEnabled = false
    NSWindow.allowsAutomaticWindowTabbing = false

    JavascriptPlugin.loadGlobalInstances()

    let mpv = PlayerCore.active.mpv!
    Logger.log("Configuration when building mpv: \(mpv.getString(MPVProperty.mpvConfiguration)!)", level: .verbose)

    // if have pending open request
    if let url = pendingURL {
      parsePendingURL(url)
    }

    if !commandLineStatus.isCommandLine {
      // check whether showing the welcome window after 0.1s
      Timer.scheduledTimer(timeInterval: TimeInterval(0.1), target: self, selector: #selector(self.checkForShowingInitialWindow), userInfo: nil, repeats: false)
    } else {
      stopExpectingCommandLineFiles()
      Utility.whenVolumesRespond(to: commandLineStatus.filenames) { [self] in
        var lastPlayerCore: PlayerCore? = nil
        let getNewPlayerCore = { [self] () -> PlayerCore in
          let pc = PlayerCore.newPlayerCore
          commandLineStatus.applyMPVArguments(to: pc)
          lastPlayerCore = pc
          return pc
        }
        if commandLineStatus.isStdin {
          getNewPlayerCore().openURLString("-")
        } else {
          let validFileURLs: [URL] = commandLineStatus.filenames.compactMap { filename in
            if Regex.url.matches(filename) {
              return URL(string: filename.addingPercentEncoding(withAllowedCharacters: .urlAllowed) ?? filename)
            } else {
              return FileManager.default.fileExists(atPath: filename) ? URL(fileURLWithPath: filename) : nil
            }
          }
          if commandLineStatus.openSeparateWindows {
            validFileURLs.forEach { url in
              getNewPlayerCore().openURLs([url])
            }
          } else {
            getNewPlayerCore().openURLs(validFileURLs)
          }
        }

        if let pc = lastPlayerCore {
          if commandLineStatus.enterMusicMode {
            if commandLineStatus.enterPIP {
              // PiP is not supported in music mode. Combining these options is not permitted and is
              // rejected by iina-cli. The IINA executable must have been invoked directly with
              // arguments.
              Logger.log("Cannot specify both --music-mode and --pip", level: .error)
              // Command line usage error.
              exit(EX_USAGE)
            }
            pc.switchToMiniPlayer()
          } else if commandLineStatus.enterPIP {
            pc.mainWindow.enterPIP()
          }
        }
      }
    }

    NSRunningApplication.current.activate(options: [.activateAllWindows])

    NSApplication.shared.servicesProvider = self

    AppDelegate.shared.menuController?.updatePluginMenu()

    MemoryUsage.shared.logUsage("after launching finished")
  }

  /** Show welcome window if `application(_:openFile:)` wasn't called, i.e. launched normally. */
  @objc
  func checkForShowingInitialWindow() {
    if !openFileCalled {
      showWelcomeWindow()
    }
  }

  private func showWelcomeWindow(checkingForUpdatedData: Bool = false) {
    let actionRawValue = Preference.integer(for: .actionAfterLaunch)
    let action: Preference.ActionAfterLaunch = Preference.ActionAfterLaunch(rawValue: actionRawValue) ?? .welcomeWindow
    switch action {
    case .welcomeWindow:
      let window = PlayerCore.first.initialWindow!
      window.showWindow(nil)
      if checkingForUpdatedData {
        window.reloadData()
      }
    case .openPanel:
      openFile(self)
    default:
      break
    }
  }

  func applicationShouldAutomaticallyLocalizeKeyEquivalents(_ application: NSApplication) -> Bool {
    // Do not re-map keyboard shortcuts based on keyboard position in different locales
    return false
  }

  /// Returns a Boolean value that indicates if the app terminates once the last window closes.
  ///
  /// IINA will not quit when the last window is closed unless the `Quit after all windows are closed` setting is enabled.
  /// - Note: When the welcome window is enabled this method will be called during the transition from showing the welcome
  ///     window to playing media. This happens because the welcome window will be closed before the player window is opened as
  ///     opening the player window is delayed until mpv reports the window size required. For this reason the state of the active
  ///     player core must be checked as it could be preparing to open a window.
  /// - Parameter sender: The application object whose last window was closed.
  /// - Returns: `false` if the application should not be terminated when its last window is closed; otherwise, `true` to
  ///     terminate the application.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    // If the user has not enabled the setting then no need to check anything else.
    guard Preference.bool(for: .quitWhenNoOpenedWindow) else { return false }
    // A player with a file on its way closes its window first.
    guard !PlayerCore.playerCores.contains(where: \.isOpening) else { return false }
    let player = PlayerCore.active
    guard !player.info.state.active else { return false }
    guard player.mainWindow.loaded || player.initialWindow.loaded else { return false }
    return !player.mainWindow.isWindowHidden
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    Logger.log("App should terminate")
    isTerminating = true
    MemoryUsage.shared.logUsage("before terminating")

    // Normally termination happens fast enough that the user does not have time to initiate
    // additional actions, however to be sure shutdown further input from the user.
    Logger.log("Disabling all menus")
    menuController.disableAllMenus()
    // Remove custom menu items added by IINA to the dock menu. AppKit does not allow the dock
    // supplied items to be changed by an application so there is no danger of removing them.
    // The menu items are being removed because setting the isEnabled property to false had no
    // effect under macOS 12.6.
    removeAllMenuItems(dockMenu)
    // Disable all remote media commands. This also removes IINA from the Now Playing widget.
    RemoteCommandController.shared.disable()

    // The first priority was to shutdown any new input from the user. The second priority is to
    // send a logout request if logged into an online subtitles provider as that needs time to
    // complete.
    var logoutRequested = false
    if OnlineSubtitle.loggedIn {
      logoutRequested = true
      // Force the logout request to timeout earlier than the overall termination timeout. This
      // request taking too long does not represent an error in the shutdown code, whereas the
      // intention of the overall termination timeout is to recover from some sort of hold up in the
      // shutdown sequence that should not occur.
      OnlineSubtitle.logout(timeout: terminationTimeout - 1)
    }

    // Close all windows. When a player window is closed it will send a stop command to mpv to stop
    // playback and unload the file.
    Logger.log("Closing all windows")
    for window in NSApp.windows {
      window.close()
    }

    // Check if there are any players that are not shutdown. If all players are already shutdown
    // then application termination can proceed immediately. This will happen if there is only one
    // player and shutdown was initiated by sending a quit command directly to mpv through it's IPC
    // interface causing mpv and the player to shutdown before application termination is initiated.
    allPlayersHaveShutdown = true
    for player in PlayerCore.playerCores {
      if player.info.state != .shutDown {
        allPlayersHaveShutdown = false
        break
      }
    }
    if allPlayersHaveShutdown {
      Logger.log("All players have shutdown")
    } else {
      // Shutdown of player cores involves sending the stop and quit commands to mpv. Even though
      // these commands are sent to mpv using the synchronous API mpv executes them asynchronously.
      // This requires IINA to wait for mpv to finish executing these commands.
      Logger.log("Waiting for players to stop and shutdown")
    }

    // Usually will have to wait for logout request to complete if logged into an online subtitle
    // provider.
    var canTerminateNow = allPlayersHaveShutdown
    if OnlineSubtitle.loggedIn {
      canTerminateNow = false
      Logger.log("Waiting for log out of online subtitles provider to complete")
    }

    if HistoryController.shared.tasksOutstanding != 0 {
      canTerminateNow = false
      Logger.log("Waiting for saving of playback history to complete")
    }

    // If the user pressed Q and mpv initiated the termination then players will already be
    // shutdown and it may be possible to proceed with termination.
    if canTerminateNow {
      Logger.log("Proceeding with application termination")
      // Tell Cocoa that it is ok to immediately proceed with termination.
      return .terminateNow
    }

    // To ensure termination completes and the user is not required to force quit IINA, impose an
    // arbitrary timeout that forces termination to complete. The expectation is that this timeout
    // is never triggered. If a timeout warning is logged during termination then that needs to be
    // investigated.
    let timer = Timer(timeInterval: terminationTimeout, repeats: false) { [unowned self] _ in
      timedOut = true
      if !allPlayersHaveShutdown {
        Logger.log("Timed out waiting for players to stop and shutdown", level: .warning)
        // For debugging list players that have not terminated.
        for player in PlayerCore.playerCores {
          let label = player.label ?? "unlabeled"
          if player.info.state == .stopping {
            Logger.log("Player \(label) failed to stop", level: .warning)
          } else if player.info.state == .shuttingDown {
            Logger.log("Player \(label) failed to shutdown", level: .warning)
          }
        }
        // For debugging purposes we do not remove observers in case players stop or shutdown after
        // the timeout has fired as knowing that occurred maybe useful for debugging why the
        // termination sequence failed to complete on time.
        Logger.log("Not waiting for players to shutdown; proceeding with application termination",
                   level: .warning)
      }
      if OnlineSubtitle.loggedIn {
        // The request to log out of the online subtitles provider has not completed. This should not
        // occur as the logout request uses a timeout that is shorter than the termination timeout to
        // avoid this occurring. Therefore if this message is logged something has gone wrong with the
        // shutdown code.
        Logger.log("Timed out waiting for log out of online subtitles provider to complete",
                   level: .warning)
      }
      Logger.log("Proceeding with application termination due to time out", level: .warning)
      // Tell Cocoa to proceed with termination.
      NSApp.reply(toApplicationShouldTerminate: true)
    }

    RunLoop.main.add(timer, forMode: .common)

    // Establish an observer for a player core stopping.
    let center = NotificationCenter.default
    var observers: [NSObjectProtocol] = []
    var observer = center.addObserver(forName: .iinaPlayerStopped, object: nil, queue: .main) { note in
      guard !self.timedOut else {
        // The player has stopped after IINA already timed out, gave up waiting for players to
        // shutdown, and told Cocoa to proceed with termination. AppKit will continue to process
        // queued tasks during application termination even after AppKit has called
        // applicationWillTerminate. So this observer can be called after IINA has told Cocoa to
        // proceed with termination. When the termination sequence times out IINA does not remove
        // observers as it may be useful for debugging purposes to know that a player stopped after
        // the timeout as that indicates the stopping was proceeding as opposed to being permanently
        // blocked. Log that this has occurred and take no further action as it is too late to
        // proceed with the normal termination sequence.  If the log file has already been closed
        // then the message will only be printed to the console.
        Logger.log("Player stopped after application termination timed out", level: .warning)
        return
      }
      guard let player = note.object as? PlayerCore else { return }
      // Now that the player has stopped it is safe to instruct the player to terminate. IINA MUST
      // wait for the player to stop before instructing it to terminate because sending the quit
      // command to mpv while it is still asynchronously executing the stop command can result in a
      // watch later file that is missing information such as the playback position. See issue #3939
      // for details.
      player.shutdown()
    }
    observers.append(observer)

    // AppKit must get one reply.
    var hasReplied = false

    /// Proceed with termination if all outstanding shutdown tasks have completed.
    ///
    /// This method is called when an observer receives a notification that a player has shutdown or an online subtitles provider logout
    /// request has completed. If there are no other termination tasks outstanding then this method will instruct AppKit to proceed with
    /// termination.
    func proceedWithTermination() {
      guard !hasReplied else { return }
      if !allPlayersHaveShutdown {
        // If any player has not shutdown then continue waiting.
        for player in PlayerCore.playerCores {
          guard player.info.state == .shutDown else { return }
        }
        allPlayersHaveShutdown = true
        // All players have shutdown.
        Logger.log("All players have shutdown")
      }
      // If still logged in to subtitle providers then continue waiting.
      if OnlineSubtitle.loggedIn {
        // A login that answered after the quit began was not logged out above.
        if !logoutRequested {
          logoutRequested = true
          OnlineSubtitle.logout(timeout: max(1, timer.fireDate.timeIntervalSinceNow - 1))
        }
        return
      }
      // If still saving playback history then continue waiting.
      guard HistoryController.shared.tasksOutstanding == 0 else { return }
      // All players have shutdown. No longer logged into an online subtitles provider and saving of
      // playback history has finished.
      Logger.log("Proceeding with application termination")
      // No longer need the timer that forces termination to proceed.
      timer.invalidate()
      // No longer need the observers for players stopping and shutting down, along with the
      // observer for logout requests completing and saving of playback history finishing.
      ObjcUtils.silenced {
        observers.forEach {
          NotificationCenter.default.removeObserver($0)
        }
      }
      // Tell AppKit to proceed with termination.
      hasReplied = true
      NSApp.reply(toApplicationShouldTerminate: true)
    }

    // Establish an observer for a player core shutting down.
    observer = center.addObserver(forName: .iinaPlayerShutdown, object: nil, queue: .main) { _ in
      guard !self.timedOut else {
        // The player has shutdown after IINA already timed out, gave up waiting for players to
        // shutdown, and told Cocoa to proceed with termination. AppKit will continue to process
        // queued tasks during application termination even after AppKit has called
        // applicationWillTerminate. So this observer can be called after IINA has told Cocoa to
        // proceed with termination. When the termination sequence times out IINA does not remove
        // observers as it may be useful for debugging purposes to know that a player shutdown after
        // the timeout as that indicates shutdown was proceeding as opposed to being permanently
        // blocked. Log that this has occurred and take no further action as it is too late to
        // proceed with the normal termination sequence. If the log file has already been closed
        // then the message will only be printed to the console.
        Logger.log("Player shutdown after application termination timed out", level: .warning)
        return
      }
      proceedWithTermination()
    }
    observers.append(observer)

    // Establish an observer for logging out of the online subtitle provider.
    observer = center.addObserver(forName: .iinaLogoutCompleted, object: nil, queue: .main) { _ in
      guard !self.timedOut else {
        // The request to log out of the online subtitles provider has completed after IINA already
        // timed out, gave up waiting for players to shutdown, and told Cocoa to proceed with
        // termination. This should not occur as the logout request uses a timeout that is shorter
        // than the termination timeout to avoid this occurring. Therefore if this message is logged
        // something has gone wrong with the shutdown code.
        Logger.log(
          "Log out of online subtitles provider completed after application termination timed out",
          level: .warning)
        return
      }
      proceedWithTermination()
    }
    observers.append(observer)

    // Establish an observer for saving of playback history finishing.
    observer = center.addObserver(forName: .iinaHistoryTaskFinished, object: nil, queue: .main) { _ in
      guard !self.timedOut else {
        // Saving of playback history finished after IINA already timed out, gave up waiting, and
        // told Cocoa to proceed with termination. This is a problem as it indicates playback
        // history might be being lost.
        Logger.log("Saving of playback history finished after application termination timed out",
          level: .warning)
        return
      }
      // If there are still tasks outstanding then must continue waiting.
      guard HistoryController.shared.tasksOutstanding == 0 else { return }
      Logger.log("Saving of playback history finished")
      proceedWithTermination()
    }
    observers.append(observer)

    // Instruct any players that are already stopped to start shutting down.
    for player in PlayerCore.playerCores {
      if player.info.state == .idle {
        player.shutdown()
      }
    }

    // A task that finished after it was checked above, but before its observer was added, notified nobody.
    DispatchQueue.main.async {
      if !self.timedOut { proceedWithTermination() }
    }

    // Tell AppKit that it is ok to proceed with termination, but wait for our reply.
    return .terminateLater
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    // Once termination starts subsystems such as mpv are being shutdown. Accessing mpv
    // once it has been instructed to shutdown can trigger a crash. MUST NOT permit
    // reopening once termination has started.
    guard !isTerminating else { return false }
    guard !flag else { return true }
    Logger.log("Handle reopen")
    showWelcomeWindow(checkingForUpdatedData: true)
    return true
  }

  func applicationWillTerminate(_ notification: Notification) {
    Logger.log("App will terminate")
    Logger.closeLogFile()
  }

  /**
   When dragging multiple files to App icon, cocoa will simply call this method repeatedly.
   Therefore we must cache all possible calls and handle them together.
   */
  func application(_ sender: NSApplication, openFile filename: String) -> Bool {
    // The players are shut down while the app quits, and using one then can crash.
    guard !isTerminating else { return false }
    openFileCalled = true
    openFileTimer?.invalidate()
    pendingFilesForOpenFile.append(filename)
    openFileTimer = Timer.scheduledTimer(timeInterval: OpenFileRepeatTime, target: self, selector: #selector(handleOpenFile), userInfo: nil, repeats: false)
    return true
  }

  /// AppKit delivers the files of the command line, if at all, while the app launches. An open that comes later is the
  /// user's, also of one of those files.
  private func stopExpectingCommandLineFiles() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [self] in
      if pendingFilesForOpenFile.isEmpty { shouldIgnoreOpenFile = false }
    }
  }

  /** Handle pending file paths if `application(_:openFile:)` not being called again in `OpenFileRepeatTime`. */
  @objc
  func handleOpenFile() {
    guard !isTerminating else { return }
    if !isReady {
      getReady()
    }
    var paths = pendingFilesForOpenFile
    pendingFilesForOpenFile.removeAll()
    // A launch from the command line may deliver its own files here, which are opened already. It may also not, so only
    // those are dropped, once.
    if shouldIgnoreOpenFile {
      shouldIgnoreOpenFile = false
      let folder = FileManager.default.currentDirectoryPath as NSString
      let full = { (path: String) -> String in
        (((path as NSString).isAbsolutePath ? path : folder.appendingPathComponent(path)) as NSString).standardizingPath
      }
      let given = Set(commandLineStatus.filenames.map(full))
      paths.removeAll { given.contains(full($0)) }
      if paths.isEmpty { return }
    }
    Utility.whenVolumesRespond(to: paths) {
      let urls = paths.map { URL(fileURLWithPath: $0) }

      // if installing a plugin package
      if let pluginPackageURL = urls.first(where: { $0.pathExtension == "iinaplgz" }) {
        SettingsWindow.default.installPlugin(localPackageURL: pluginPackageURL)
        return
      }

      // open pending files
      if PlayerCore.openURLs(urls) == 0 {
        Utility.showAlertOutsideMainQueue("nothing_to_open")
      }
    }
  }

  /// Method to opt-in to secure restorable state.
  ///
  /// From the `Restorable State` section of the [AppKit Release Notes for macOS 14](https://developer.apple.com/documentation/macos-release-notes/appkit-release-notes-for-macos-14#Restorable-State):
  ///
  /// Secure coding is automatically enabled for restorable state for applications linked on the macOS 14.0 SDK. Applications that
  /// target prior versions of macOS should implement `NSApplicationDelegate.applicationSupportsSecureRestorableState()`
  /// to return`true` so it’s enabled on all supported OS versions.
  ///
  /// This is about conformance to [NSSecureCoding](https://developer.apple.com/documentation/foundation/nssecurecoding)
  /// which protects against object substitution attacks. If an application does not implement this method then a warning will be emitted
  /// reporting secure coding is not enabled for restorable state.
  @MainActor func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

  // MARK: - Accept dropped string and URL

  @objc
  func droppedText(_ pboard: NSPasteboard, userData:String, error: NSErrorPointer) {
    if !isTerminating, let url = pboard.string(forType: .string) {
      openFileCalled = true
      PlayerCore.active.openURLString(url)
    }
  }

  // MARK: - Dock menu

  func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
    return dockMenu
  }

  /// Remove all menu items in the given menu and any submenus.
  ///
  /// This method recursively descends through the entire tree of menu items removing all items.
  /// - Parameter menu: Menu to remove items from
  private func removeAllMenuItems(_ menu: NSMenu) {
    for item in menu.items {
      if item.hasSubmenu {
        removeAllMenuItems(item.submenu!)
      }
      menu.removeItem(item)
    }
  }

  // MARK: - URL Scheme

  @objc func handleURLEvent(event: NSAppleEventDescriptor, withReplyEvent replyEvent: NSAppleEventDescriptor) {
    guard !isTerminating else { return }
    openFileCalled = true
    guard let url = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue else { return }
    Logger.log("URL event")
    if isReady {
      parsePendingURL(url)
    } else {
      pendingURL = url
    }
  }


  /**
   Parses the pending iina:// url.
   - Parameter url: the pending URL.
   - Note:
   The iina:// URL scheme currently supports the following actions:

   __/open__
   - `url`: a url or string to open.
   - `new_window`: 0 or 1 (default) to indicate whether open the media in a new window.
   - `enqueue`: 0 (default) or 1 to indicate whether to add the media to the current playlist.
   - `full_screen`: 0 (default) or 1 to indicate whether open the media and enter fullscreen.
   - `pip`: 0 (default) or 1 to indicate whether open the media and enter pip.
   - `mpv_*`: additional mpv options to be passed. e.g. `mpv_volume=20`.
     Options starting with `no-` are not supported.
   */
  private func parsePendingURL(_ url: String) {
    guard let parsed = URLComponents(string: url) else {
      Logger.log("Cannot parse URL using URLComponents", level: .warning)
      return
    }
    // Not the whole URL: it can hold a login.
    Logger.log("Parsing URL, scheme \(parsed.scheme ?? "none"), host \(parsed.host ?? "none")")
    
    if parsed.scheme != "iina" {
      // try to open the URL directly
      PlayerCore.activeOrNew.openURLString(url)
      return
    }
    
    // handle url scheme
    guard let host = parsed.host else { return }

    if host == "open" || host == "weblink" {
      // open a file or link
      guard let queries = parsed.queryItems else { return }
      let queryDict = [String: String](queries.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, last in last })

      // url
      guard let urlValue = queryDict["url"], !urlValue.isEmpty else {
        Logger.log("Cannot find parameter \"url\", stopped")
        return
      }

      // enqueue
      let enqueue = queryDict["enqueue"] == "1" &&
        (PlayerCore.lastActive.isOpening || !PlayerCore.lastActive.info.$playlist.withLock { $0.isEmpty })

      // new_window: what is added to a playlist stays in its player, with its options and presentation
      let player: PlayerCore
      if enqueue {
        player = PlayerCore.lastActive
      } else if queryDict["new_window"] == "1" {
        player = PlayerCore.newPlayerCore
      } else {
        player = PlayerCore.activeOrNew
      }

      // mpv options, for this file only
      var options: [(String, String)] = []
      for query in queries {
        if query.name.hasPrefix("mpv_") {
          let mpvOptionName = String(query.name.dropFirst(4))
          guard AppData.safeMPVOptions.contains(mpvOptionName) else {
            Logger.log("mpv option \(mpvOptionName) rejected when parsing URL", level: .warning)
            continue
          }
          guard let mpvOptionValue = query.value else { continue }
          Logger.log("Setting \(mpvOptionName) to \(mpvOptionValue)")
          options.append((mpvOptionName, mpvOptionValue))
        }
      }
      if enqueue {
        player.appendToPlaylist(urlValue, options: options)
        player.sendOSD(.addToPlaylist(1))
      } else {
        player.openURLString(urlValue, options: options)
      }

      // presentation options
      if let fsValue = queryDict["full_screen"], fsValue == "1" {
        // full_screen
        player.mpv.setFlag(MPVOption.Window.fullscreen, true)
      } else if let pipValue = queryDict["pip"], pipValue == "1" {
        // pip
        player.mainWindow.enterPIP()
      }

      Logger.log("Finished URL scheme handling")
    }
  }

  // MARK: - Menu actions

  @IBAction func openFile(_ sender: AnyObject) {
    Logger.log("Menu - Open file")
    let panel = NSOpenPanel()
    panel.title = NSLocalizedString("alert.choose_media_file.title", comment: "Choose Media File")
    panel.canCreateDirectories = false
    panel.canChooseFiles = true
    panel.canChooseDirectories = true
    panel.allowsMultipleSelection = true
    if panel.runModal() == .OK {
      let isAlternative = (sender as? NSMenuItem)?.tag == AlternativeMenuItemTag
      let urls = panel.urls
      Utility.whenVolumesRespond(to: urls) { [self] in
        if Preference.bool(for: .recordRecentFiles) {
          urls.forEach(noteNewRecentDocumentURL)
        }
        if PlayerCore.openURLs(urls, invertOpenInNewWindow: isAlternative) == 0 {
          Utility.showAlertOutsideMainQueue("nothing_to_open")
        }
      }
    }
  }

  @IBAction func openURL(_ sender: AnyObject) {
    Logger.log("Menu - Open URL")
    openURLWindow.isAlternativeAction = sender.tag == AlternativeMenuItemTag
    openURLWindow.showWindow(nil)
    openURLWindow.resetWindowState()
  }

  @IBAction func menuNewWindow(_ sender: Any) {
    PlayerCore.newPlayerCore.initialWindow.showWindow(nil)
  }

  @IBAction func menuOpenScreenshotFolder(_ sender: NSMenuItem) {
    let screenshotPath = Preference.string(for: .screenshotFolder)!
    let absoluteScreenshotPath = NSString(string: screenshotPath).expandingTildeInPath
    let url = URL(fileURLWithPath: absoluteScreenshotPath, isDirectory: true)
      NSWorkspace.shared.open(url)
  }

  @IBAction func menuSelectAudioDevice(_ sender: NSMenuItem) {
    if let name = sender.representedObject as? String {
      PlayerCore.active.setAudioDevice(name)
    }
  }

  @IBAction func showPreferences(_ sender: AnyObject) {
    SettingsWindow.default.show()
  }

  @objc func showPluginPreferences(_ sender: NSMenuItem) {
    SettingsWindow.default.show()
    SettingsWindow.default.navigateTo(page: "plugin")
  }

  @IBAction func showVideoFilterWindow(_ sender: AnyObject) {
    vfWindow.showWindow(self)
  }

  @IBAction func showAudioFilterWindow(_ sender: AnyObject) {
    afWindow.showWindow(self)
  }

  @IBAction func showAboutWindow(_ sender: AnyObject) {
    aboutWindow.showWindow(self)
  }

  @IBAction func showHistoryWindow(_ sender: AnyObject) {
    historyWindow.showWindow(self)
  }

  @IBAction func showLogWindow(_ sender: AnyObject) {
    logWindow.showWindow(self)
  }

  @IBAction func showHighlights(_ sender: AnyObject) {
    guideWindow.show(pages: [.highlights])
  }

  @IBAction func helpAction(_ sender: AnyObject) {
    NSWorkspace.shared.open(URL(string: AppData.wikiLink)!)
  }

  @IBAction func githubAction(_ sender: AnyObject) {
    NSWorkspace.shared.open(URL(string: AppData.githubLink)!)
  }

  @IBAction func websiteAction(_ sender: AnyObject) {
    NSWorkspace.shared.open(URL(string: AppData.websiteLink)!)
  }

  @objc func reloadAllPlugins(_ sender: NSMenuItem) {
    // Remove the developer tool menu item that retains the plugin instance
    AppDelegate.shared.menuController.pluginMenu.items
      .compactMap { $0.submenu }.flatMap { $0.items }
      .forEach { $0.representedObject = nil }
    AppDelegate.shared.menuController.pluginMenu.removeAllItems()

    for player in PlayerCore.playerCores {
      player.clearPlugins()
    }

    JavascriptPlugin.recreateAllPlugins()
    JavascriptPlugin.loadGlobalInstances()

    for player in PlayerCore.playerCores {
      for plugin in JavascriptPlugin.plugins {
        player.reloadPlugin(plugin, forced: true)
      }
    }
  }
  
  /// Dump contents of all player cores to a txt file. Strictly for debugging. No localization needed.
  @IBAction func dumpDebugInfo(_ sender: AnyObject) {
    struct FileStream: TextOutputStream {
      let handle: FileHandle
      mutating func write(_ string: String) {
        handle.write(Data(string.utf8))
      }
    }

    let alert = NSAlert()
    let path = NSString(string: "~/Downloads/iina-debug-dump-\(Date.timeIntervalSinceReferenceDate).txt").expandingTildeInPath
    let url = URL(fileURLWithPath: path)
    FileManager.default.createFile(atPath: path, contents: nil)
    guard let handle = try? FileHandle(forWritingTo: url) else {
      alert.messageText = "Error"
      alert.informativeText = "Cannot get file handle at \(path)."
      alert.alertStyle = .critical
      alert.runModal()
      return
    }

    var stream = FileStream(handle: handle)
    for player in PlayerCore.playerCores {
      dump(player, to: &stream)
      stream.write("\n\n")
    }

    alert.messageText = "Completed"
    alert.informativeText = """
      Dumped debug info to \(path).\n
      The file contains filenames and URLs in your playlist! \
      For your privacy, please consider removing them before sharing.
      """
    alert.alertStyle = .informational
    alert.runModal()
  }

  private func registerUserDefaultValues() {
    UserDefaults.standard.register(defaults: [String: Any](uniqueKeysWithValues: Preference.defaultPreference.map { ($0.0.rawValue, $0.1) }))
  }

  // MARK: - FFmpeg version parsing

  /// Extracts the major version number from the given FFmpeg encoded version number.
  ///
  /// This is a Swift implementation of the FFmpeg macro `AV_VERSION_MAJOR`.
  /// - Parameter version: Encoded version number in FFmpeg proprietary format.
  /// - Returns: The major version number
  private static func avVersionMajor(_ version: UInt32) -> UInt32 {
    version >> 16
  }

  /// Extracts the minor version number from the given FFmpeg encoded version number.
  ///
  /// This is a Swift implementation of the FFmpeg macro `AV_VERSION_MINOR`.
  /// - Parameter version: Encoded version number in FFmpeg proprietary format.
  /// - Returns: The minor version number
  private static func avVersionMinor(_ version: UInt32) -> UInt32 {
    (version & 0x00FF00) >> 8
  }

  /// Extracts the micro version number from the given FFmpeg encoded version number.
  ///
  /// This is a Swift implementation of the FFmpeg macro `AV_VERSION_MICRO`.
  /// - Parameter version: Encoded version number in FFmpeg proprietary format.
  /// - Returns: The micro version number
  private static func avVersionMicro(_ version: UInt32) -> UInt32 {
    version & 0xFF
  }

  /// Forms a string representation from the given FFmpeg encoded version number.
  ///
  /// FFmpeg returns the version number of its libraries encoded into an unsigned integer. The FFmpeg source
  /// `libavutil/version.h` describes FFmpeg's versioning scheme and provides C macros for operating on encoded
  /// version numbers. Since the macros can't be used in Swift code we've had to code equivalent functions in Swift.
  /// - Parameter version: Encoded version number in FFmpeg proprietary format.
  /// - Returns: A string containing the version number.
  private static func versionAsString(_ version: UInt32) -> String {
    let major = AppDelegate.avVersionMajor(version)
    let minor = AppDelegate.avVersionMinor(version)
    let micro = AppDelegate.avVersionMicro(version)
    return "\(major).\(minor).\(micro)"
  }

  // MARK: - Recent Documents

  /// Empties the recent documents list for the application.
  ///
  /// This is part of a workaround for macOS Sonoma clearing the list of recent documents. See the method
  /// `restoreRecentDocuments` and the issue [#4688](https://github.com/iina/iina/issues/4688) for more
  /// information..
  /// - Parameter sender: The object that initiated the clearing of the recent documents.
  @IBAction
  func clearRecentDocuments(_ sender: Any?) {
    NSDocumentController.shared.clearRecentDocuments(sender)
    saveRecentDocuments()
  }

  /// Adds or replaces an Open Recent menu item corresponding to the data located by the URL.
  ///
  /// This is part of a workaround for macOS Sonoma clearing the list of recent documents. See the method
  /// `restoreRecentDocuments` and the issue [#4688](https://github.com/iina/iina/issues/4688) for more
  /// information..
  /// - Parameter url: The URL to evaluate.
  func noteNewRecentDocumentURL(_ url: URL) {
    NSDocumentController.shared.noteNewRecentDocumentURL(url)
    saveRecentDocuments()
  }

  /// Restore the list of recently opened files.
  ///
  /// For macOS Sonoma `sharedfilelistd` was changed to tie the list of recent documents to the app based on its certificate.
  /// if `sharedfilelistd` determines the list is being accessed by a different app then it clears the list. See issue
  /// [#4688](https://github.com/iina/iina/issues/4688) for details. Apple has now applied this change to macOS
  /// Ventura as well.
  ///
  /// This new behavior does not cause a problem when the code is signed with IINA's certificate. However developer and nightly
  /// builds use an ad hoc certificate. This causes the list of recently opened files to be cleared each time a different unsigned IINA build
  /// is run. As a workaround a copy of the list of recent documents is saved in IINA's preference file to preserve the list and allow it to
  /// be restored when `sharedfilelistd` clears its list.
  ///
  /// If the following is true:
  /// - Workaround has been enabled by setting `enableRecentDocumentsWorkaround`
  /// - Running under macOS Ventura and above
  /// - Recording of recent files is enabled
  /// - The list in  [NSDocumentController.shared.recentDocumentURLs](https://developer.apple.com/documentation/appkit/nsdocumentcontroller/1514976-recentdocumenturls) is empty
  /// - The list in the IINA setting `recentDocuments` is not empty
  ///
  /// Then this method assumes that the macOS daemon `sharedfilelistd` cleared the list and it populates the list of recent
  /// document URLs with the list stored in IINA's settings.
  /// - Note: This workaround can cause significant slowdown at startup if the list of recent documents contains files on a mounted
  ///         volume that is unreachable. For this reason the workaround is disabled by default and must be enabled by running the
  ///         following command in [Terminal](https://support.apple.com/guide/terminal/welcome/mac):
  ///         `defaults write com.colliderli.iina enableRecentDocumentsWorkaround true`
  private func restoreRecentDocuments() {
    guard Preference.bool(for: .enableRecentDocumentsWorkaround),
          Preference.bool(for: .recordRecentFiles),
          NSDocumentController.shared.recentDocumentURLs.isEmpty,
          let recentDocuments = Preference.array(for: .recentDocuments),
          !recentDocuments.isEmpty else { return }
    var foundStale = false
    for document in recentDocuments {
      var isStale = false
      // Recent documents are normally stored as bookmark data.
      guard let asData = document as? Data else {
        guard let asString = document as? String, let url = URL(string: asString) else {
          // Should never occur. This is an internal error.
          Logger.log("Saved recent document is of unrecognized type: \(type(of: document))",
                     level: .error)
          continue
        }
        // Saving as a bookmark must have failed and instead the URL was saved as a string.
        NSDocumentController.shared.noteNewRecentDocumentURL(url)
        continue
      }
      // Must not cause macOS to prompt the user to mount a volume when the list contains files that
      // are on volumes that are not currently mounted.
      guard let bookmark = try? URL(resolvingBookmarkData: asData,
                                    options: [.withoutMounting, .withoutUI],
                                    bookmarkDataIsStale: &isStale) else {
        // Creating a URL from a bookmark fails if the original file can not be located or is on a
        // volume that is not mounted. Form a URL from the path contained in the bookmark.
        guard let resource = URL.resourceValues(forKeys: [.pathKey], fromBookmarkData: asData),
              let path = resource.path, let url = URL(string: path) else {
          Logger.log("Unable to obtain obtain the path from a bookmark", level: .error)
          continue
        }
        Logger.log("Unable to create a bookmark, creating URL from path for: \(path)", level: .verbose)
        NSDocumentController.shared.noteNewRecentDocumentURL(url)
        continue
      }
      foundStale = foundStale || isStale
      NSDocumentController.shared.noteNewRecentDocumentURL(bookmark)
    }
    Logger.log("Restored list of recent documents")
    guard foundStale else { return }
    Logger.log("Found stale bookmarks in saved recent documents")
    // Save the recent documents in order to refresh stale bookmarks.
    saveRecentDocuments()
  }

  /// Save the list of recently opened files.
  ///
  /// Save the list of recent documents in [NSDocumentController.shared.recentDocumentURLs](https://developer.apple.com/documentation/appkit/nsdocumentcontroller/1514976-recentdocumenturls)
  /// to `recentDocuments` in the IINA settings property file.
  ///
  /// This is part of a workaround for macOS Sonoma clearing the list of recent documents. See the method
  /// `restoreRecentDocuments` and the issue [#4688](https://github.com/iina/iina/issues/4688) for more
  /// information..
  func saveRecentDocuments() {
    guard Preference.bool(for: .enableRecentDocumentsWorkaround) else { return }
    var recentDocuments: [Any] = []
    for document in NSDocumentController.shared.recentDocumentURLs {
      guard let bookmark = try? document.bookmarkData() else {
        // Fall back to storing a string when unable to create a bookmark.
        let path = document.absoluteString
        Logger.log("Unable to create a bookmark, saving recent document as a string: \(path)")
        recentDocuments.append(path)
        continue
      }
      recentDocuments.append(bookmark)
    }
    Preference.set(recentDocuments, for: .recentDocuments)
    if recentDocuments.isEmpty {
      Logger.log("Cleared list of recent documents")
    } else {
      Logger.log("Saved list of recent documents")
    }
  }
}


struct CommandLineStatus {
  var isCommandLine = false
  var isStdin = false
  var openSeparateWindows = false
  var enterMusicMode = false
  var enterPIP = false
  var mpvArguments: [(String, String)] = []
  var iinaArguments: [(String, String)] = []
  var filenames: [String] = []

  mutating func parseArguments(_ args: [String]) {
    mpvArguments.removeAll()
    iinaArguments.removeAll()
    for arg in args {
      // `--mpv-x=` sets x to nothing, so the empty part after the "=" is kept.
      let splitted = arg.dropFirst(2).split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      guard let first = splitted.first else { continue }
      if first.isEmpty { continue }  // a bare "--"
      let name = String(first)
      if (name.hasPrefix("mpv-")) {
        // mpv args
        let strippedName = String(name.dropFirst(4))
        if strippedName == "-" {
          isStdin = true
        } else {
          let argPair: (String, String)
          if splitted.count <= 1 {
            argPair = (strippedName, "yes")
          } else {
            argPair = (strippedName, String(splitted[1]))
          }
          mpvArguments.append(argPair)
        }
      } else {
        // other args
        if splitted.count <= 1 {
          iinaArguments.append((name, "yes"))
        } else {
          iinaArguments.append((name, String(splitted[1])))
        }
        if name == "stdin" {
          isStdin = true
        }
        if name == "separate-windows" {
          openSeparateWindows = true
        }
        if name == "music-mode" {
          enterMusicMode = true
        }
        if name == "pip" {
          enterPIP = true
        }
      }
    }
  }

  func applyMPVArguments(to playerCore: PlayerCore) {
    Logger.log("Setting mpv properties from arguments: \(mpvArguments.map(\.0))")
    for argPair in mpvArguments {
      if argPair.0 == "shuffle" && argPair.1 == "yes" {
        // Special handling for this one
        Logger.log("Found \"shuffle\" request in command-line args. Adding mpv hook to shuffle playlist")
        playerCore.addShufflePlaylistHook()
        continue
      }
      playerCore.mpv.setString(argPair.0, argPair.1)
    }
  }
}

/// Controller that supports using macOS media keys and remote commands.
///
/// The IINA setting `Use system media control` found on the `Key Bindings` tab of IINA's settings controls use of the
/// macOS [Control Center](https://support.apple.com/guide/mac-help/quickly-change-settings-mchl50f94f8f/mac)
/// Now Playing module. This class handles the use of the AppKit class
/// [MPRemoteCommandCenter](https://developer.apple.com/documentation/mediaplayer/mpremotecommandcenter)
/// which allows IINA to receive and respond to remote control events sent by external accessories and system controls. This includes
/// buttons in the Now Playing module, the media keys, access by Siri, etc.
/// - Important: As IINA is assuming control over a shared macOS feature it is critical that IINA releases control when no media is
///     open. See issue [#4331](https://github.com/iina/iina/issues/4331).
class RemoteCommandController {
  /// The `RemoteCommandController` singleton object.
  static let shared = RemoteCommandController()

  static var useSystemMediaControl: Bool { Preference.bool(for: .useMediaKeys) }

  /// Remote commands supported by IINA.
  private let commands: [MPRemoteCommand]

  private var isEnabled = false

  /// Re-enables the commands a moment after the key bindings changed, unless they are disabled first.
  private var restart: DispatchWorkItem?

  /// Returns the value to use for the [preferredIntervals](https://developer.apple.com/documentation/mediaplayer/mpskipintervalcommand/preferredintervals) property.
  ///
  /// The [MPRemoteCommandCenter](https://developer.apple.com/documentation/MediaPlayer/MPRemoteCommandCenter)
  /// expects the media keys tied to the  [seekBackwardCommand](https://developer.apple.com/documentation/mediaplayer/mpremotecommandcenter/seekbackwardcommand) and the [seekForwardCommand](https://developer.apple.com/documentation/mediaplayer/mpremotecommandcenter/seekforwardcommand) to seek backward and
  /// forward in the current media track. The
  /// [MPSkipIntervalCommand](https://developer.apple.com/documentation/mediaplayer/mpskipintervalcommand)
  /// property [preferredIntervals](https://developer.apple.com/documentation/mediaplayer/mpskipintervalcommand/preferredintervals) provides the number of
  /// seconds pressing the key will skip.
  ///
  /// IINA allows the user to bind a mpv command to the `FORWARD` and `REWIND` media keys. This method must:
  /// - Determine if there is a key binding for the given key and if not return the default of 15 seconds
  /// - Determine if the key is bound to an IINA command and if so return an empty array indicating the property is not applicable
  /// - Determine if the key is bound to the mpv
  ///     [seek](https://mpv.io/manual/stable/#command-interface-seek-%3Ctarget%3E-[%3Cflags%3E]) command
  ///     and if not, return an empty array
  /// - Parse the `target` value of the `seek` command as an integer, if it cannot be parsed log an error and  return an empty array
  /// - If present, parse the `seek` command flags and if any flags other than `exact`, `keyframes` and `relative` are
  ///     present then return an empty array as this is not a normal seek
  /// - When all the above checks pass the key has been bound to a normal seek command and the absolute value of the seek
  ///     command target parameter can be used as the interval
  ///
  /// To see the `preferredIntervals` value open
  /// [Control Center](https://support.apple.com/guide/mac-help/quickly-change-settings-mchl50f94f8f/mac)
  /// and double click on the Now Playing module with IINA playing media. The expanded Now Playing module will contain seek
  /// backward and seek forward buttons. The interval may be shown inside the button icons.
  /// - Parameter key: Media key the value is for.
  /// - Returns: Value to use for` preferredIntervals`.
  private func formPreferredIntervalsValue(_ key: String) -> [NSNumber] {
    guard let keyBinding = PlayerCore.keyBindings[key] else { return [15] }
    guard !keyBinding.isIINACommand else { return [] }
    let action = keyBinding.action
    guard action.count > 1, action[0] == MPVCommand.seek.rawValue else { return [] }
    guard let target = Double(action[1]) else {
      log("""
          Unable to parse seek target as a Double in key binding:
              \(key) \(keyBinding.rawAction)
          """, level: .error)
      return []
    }
    if action.count > 2 {
      let allowedFlags: Set<String> = ["exact", "keyframes", "relative"]
      // Multiple flags can be composed using `+`, and each one must be valid
      let flags = action[2].split(separator: "+")

      guard flags.allSatisfy({ allowedFlags.contains(String($0)) }) else {
        log("""
            Seek flag was not one of \(allowedFlags.map({ "'\($0)'" }).joined(separator: ", ")), not setting seek interval:
                \(key) \(keyBinding.rawAction)
            """)
        return []
      }
    }
    // The seek command target may be negative to indicate seeking backwards, however the remote
    // command dictates the direction and requires that the interval to be positive.
    let seconds = abs(target)
    log("Seek interval for the \(key) key is \(seconds) s")
    return [NSNumber(value: seconds)]
  }

  func disable() {
    restart?.cancel()
    guard isEnabled else { return }
    commands.forEach { $0.removeTarget(nil) }
    isEnabled = false
    log("Disabled media keys and remote commands")
  }

  func enable() {
    guard RemoteCommandController.useSystemMediaControl, !isEnabled else { return }
    let remoteCommand = MPRemoteCommandCenter.shared()

    // For each command, apply a configured keybinding or fallback to default values.
    remoteCommand.playCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["PLAYONLY"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.resume()
      }
      return .success
    }
    remoteCommand.pauseCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["PAUSEONLY"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.pause()
      }
      return .success
    }
    remoteCommand.togglePlayPauseCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["PLAYPAUSE"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.togglePause()
      }
      return .success
    }
    remoteCommand.stopCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["STOP"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.cancelWaitingOpen()
        PlayerCore.lastActive.stop()
      }
      return .success
    }
    remoteCommand.nextTrackCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["NEXT"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.navigateInPlaylist(nextMedia: true)
      }
      return .success
    }
    remoteCommand.previousTrackCommand.addTarget { _ in
      if let action = PlayerCore.keyBindings["PREV"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.navigateInPlaylist(nextMedia: false)
      }
      return .success
    }
    remoteCommand.skipForwardCommand.preferredIntervals = formPreferredIntervalsValue("FORWARD")
    remoteCommand.skipForwardCommand.addTarget { event in
      if let action = PlayerCore.keyBindings["FORWARD"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.seek(relativeSecond: (event as! MPSkipIntervalCommandEvent).interval, option: .exact)
      }
      return .success
    }
    remoteCommand.skipBackwardCommand.preferredIntervals = formPreferredIntervalsValue("REWIND")
    remoteCommand.skipBackwardCommand.addTarget { event in
      if let action = PlayerCore.keyBindings["REWIND"] {
        PlayerCore.lastActive.mainWindow.handleKeyBinding(action)
      } else {
        PlayerCore.lastActive.seek(relativeSecond: -(event as! MPSkipIntervalCommandEvent).interval, option: .exact)
      }
      return .success
    }
    remoteCommand.changeRepeatModeCommand.addTarget { _ in
      PlayerCore.lastActive.nextLoopMode()
      return .success
    }
    remoteCommand.changePlaybackRateCommand.supportedPlaybackRates = [0.5, 1, 1.5, 2]
    remoteCommand.changePlaybackRateCommand.addTarget { event in
      PlayerCore.lastActive.setSpeed(Double((event as! MPChangePlaybackRateCommandEvent).playbackRate))
      return .success
    }
    remoteCommand.changePlaybackPositionCommand.addTarget { event in
      PlayerCore.lastActive.seek(absoluteSecond: (event as! MPChangePlaybackPositionCommandEvent).positionTime)
      return .success
    }
    isEnabled = true
    log("Enabled media keys and remote commands")
  }

  // MARK: - Private Functions

  private func log(_ message: @autoclosure () -> String, level: Logger.Level = .debug) {
    Logger.log(message, level: level, subsystem: Logger.Sub.nowPlaying)
  }

  private init() {
    // Remote commands IINA supports.
    let remoteCommand = MPRemoteCommandCenter.shared()
    commands = [
      remoteCommand.changePlaybackPositionCommand,
      remoteCommand.changePlaybackRateCommand,
      remoteCommand.changeRepeatModeCommand,
      remoteCommand.nextTrackCommand,
      remoteCommand.pauseCommand,
      remoteCommand.playCommand,
      remoteCommand.previousTrackCommand,
      remoteCommand.skipBackwardCommand,
      remoteCommand.skipForwardCommand,
      remoteCommand.stopCommand,
      remoteCommand.togglePlayPauseCommand]

    NotificationCenter.default.addObserver(forName: .iinaGlobalKeyBindingsChanged, object: nil,
                                           queue: .main) { [unowned self] _ in
      guard isEnabled else { return }
      // The user has modified the key bindings, possibly changing the mpv commands associated with
      // the FORWARD and REWIND media keys. The preferredIntervals values are set based on the mpv
      // commands assigned to those keys. The Now Playing module may display the interval in the
      // seek backward and seek forward buttons causing the value displayed in the Now Playing
      // module buttons to be out of date. Merely updating the preferredIntervals values is
      // insufficient to get the Now Playing module to update its buttons. Support for media keys
      // and remote commands must be disabled and then re-enabled.
      log("Restarting support for remote commands due to changes to key bindings")
      disable()
      // Immediately re-enabling media keys and remote commands only partially worked. The Now
      // Playing module would update buttons if the module was expanded, but the buttons shown in
      // the module's small form would still display the old interval. Work around this curious
      // Now Playing behavior by delaying the re-enabling.
      let restart = DispatchWorkItem { self.enable() }
      self.restart = restart
      DispatchQueue.main.asyncAfter(deadline: DispatchTime.now() + 1, execute: restart)
    }
  }
}

extension ProcessInfo.ThermalState: @retroactive CustomStringConvertible {
  public var description: String {
    switch self {
    case .nominal:
      "nominal"
    case .fair:
      "fair"
    case .serious:
      "serious"
    case .critical:
      "critical"
    @unknown default:
      "unknown"
    }
  }
}
