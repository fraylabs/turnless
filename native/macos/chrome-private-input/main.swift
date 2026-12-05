// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

private struct Request: Decodable {
  let profileName: String
  let allowedOrigins: [String]
  /// The window number window-open confirmed for this seat; when given, only that window is typed into.
  let windowNumber: UInt32?
  /// Key capture only: fingerprints of the key-like runs the page showed when capture was armed.
  let baseline: [String]?
}

private struct CountRequest: Decodable {
  let profileName: String
}

// An off-screen placeholder can appear alongside real windows. Discount at
// most one matching window and retain any second match.
private func countExcludingPlaceholder(
  _ windows: [(bounds: CGRect, onScreen: Bool)], mainDisplay: CGRect
) -> Int {
  let placeholder = CGRect(x: 0, y: mainDisplay.height - 500, width: 500, height: 500)
  return windows.count - (windows.contains { !$0.onScreen && $0.bounds == placeholder } ? 1 : 0)
}

// Counts only. This does not inspect titles, focus windows, or request screen capture access.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--agent-browser-window-visibility" {
  guard let pid = Int32(CommandLine.arguments[2]), pid > 1,
        let all = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
        let onScreen = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { exit(1) }
  func browserWindows(_ windows: [[String: Any]]) -> [(id: UInt32?, bounds: CGRect)] {
    windows.compactMap { window in
      guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
            (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
            let bounds = window[kCGWindowBounds as String] as? [String: Any],
            let width = bounds["Width"] as? NSNumber, let height = bounds["Height"] as? NSNumber,
            width.doubleValue >= 200, height.doubleValue >= 100 else { return nil }
      return ((window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              CGRect(dictionaryRepresentation: bounds as CFDictionary) ?? .null)
    }
  }
  let windows = browserWindows(all)
  let visible = browserWindows(onScreen)
  let visibleIDs = Set(visible.compactMap { $0.id })
  // If either observation has missing IDs or the two snapshots disagree on
  // visible IDs, keep the full count instead of discounting any window.
  var result = ["all": windows.count, "onScreen": visible.count]
  let allIDs = Set(windows.compactMap { $0.id })
  if allIDs.count == windows.count, visibleIDs.count == visible.count, visibleIDs.isSubset(of: allIDs) {
    result["excludingPlaceholder"] = countExcludingPlaceholder(
      windows.map { (bounds: $0.bounds, onScreen: $0.id.map { visibleIDs.contains($0) } ?? true) },
      mainDisplay: CGDisplayBounds(CGMainDisplayID())
    )
  }
  writeResult(result)
  exit(0)
}

if CommandLine.arguments.count == 2, CommandLine.arguments[1] == "--trust-check" {
  // A no-prompt diagnostic that uses the same process identity as private input.
  writeResult(["trusted": AXIsProcessTrusted()])
  exit(0)
}
// Electron main sends the value over stdin. Reading changeCount never reads
// pasteboard contents and lets us keep any later clipboard write intact.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--copy-delivered-secret" {
  guard let deadline = Double(CommandLine.arguments[2]),
        let bytes = readFrame(maximum: 4 * 64 * 1024),
        let value = String(bytes: bytes, encoding: .utf8),
        Date().timeIntervalSince1970 * 1000 < deadline else { exit(2) }
  // The desktop may quit or stop waiting after the write. The pasteboard
  // cleanup remains the helper's job even if it cannot deliver the receipt.
  signal(SIGPIPE, SIG_IGN)
  let pasteboard = NSPasteboard.general
  let item = NSPasteboardItem()
  guard item.setString(value, forType: .string),
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
        else { exit(1) }
  pasteboard.clearContents()
  guard pasteboard.writeObjects([item]) else { exit(1) }
  let change = pasteboard.changeCount
  try? FileHandle.standardOutput.write(contentsOf: Data([49]))
  Thread.sleep(forTimeInterval: 20)
  if pasteboard.changeCount == change { pasteboard.clearContents() }
  exit(0)
}

let countMode = CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--profile-window-count"
/// Key capture reads the allowed page's text inside this helper: --key-baseline answers fingerprints of the
/// keys already shown, --key-capture answers the one key shown since. Nothing else from the page leaves it.
private let keyMode = CommandLine.arguments.count == 2 && ["--key-baseline", "--key-capture"].contains(CommandLine.arguments[1])
  ? CommandLine.arguments[1] : nil
guard CommandLine.arguments.count == 1 || countMode || keyMode != nil else { exit(2) }

private func readExactly(_ count: Int) -> [UInt8]? {
  var bytes: [UInt8] = []
  bytes.reserveCapacity(count)
  while bytes.count < count {
    guard let part = try? FileHandle.standardInput.read(upToCount: count - bytes.count), !part.isEmpty else { return nil }
    bytes.append(contentsOf: part)
  }
  return bytes
}

private func readFrame(maximum: Int) -> [UInt8]? {
  guard let header = readExactly(4) else { return nil }
  let count = header.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
  guard count > 0, count <= maximum else { return nil }
  return readExactly(Int(count))
}

/// Chrome shows web pages to accessibility only when an assistive app turns one of its page switches on. The
/// helper turns one on only for a confirmed window with no page and always turns it back off before it
/// answers or exits.
private let pageSwitchLock = NSLock()
private var pageSwitchApp: AXUIElement?
private var pageSwitchHeld: [(attribute: String, name: String)] = []
private var pageSwitchSetCodes: [(String, Int)] = []
private var pageSwitchRestoreCodes: [(String, Int)]?
private var pageSwitchReport: [String: Int]?

private func pageSwitchOn(_ app: AXUIElement) -> Bool {
  ChromePrivateInputPolicy.pageSwitchAttributes.contains { (attribute(app, $0.0) as? Bool) == true }
}

private func turnOnPageSwitch(_ app: AXUIElement) {
  pageSwitchLock.lock(); defer { pageSwitchLock.unlock() }
  guard pageSwitchApp == nil else { return }
  pageSwitchApp = app
  for (attribute, name) in ChromePrivateInputPolicy.pageSwitchAttributes {
    // Held before setting, so even a failed or partial set is turned back off.
    pageSwitchHeld.append((attribute, name))
    let code = AXUIElementSetAttributeValue(app, attribute as CFString, kCFBooleanTrue)
    pageSwitchSetCodes.append((name, Int(code.rawValue)))
    if code == .success { break }
  }
  pageSwitchReport = ChromePrivateInputPolicy.pageSwitchReport(setCodes: pageSwitchSetCodes, restoreCodes: nil)
}

private func restorePageSwitch() {
  pageSwitchLock.lock(); defer { pageSwitchLock.unlock() }
  guard let app = pageSwitchApp else { return }
  pageSwitchApp = nil
  pageSwitchRestoreCodes = pageSwitchHeld.map { held in
    (held.name, Int(AXUIElementSetAttributeValue(app, held.attribute as CFString, kCFBooleanFalse).rawValue))
  }
  pageSwitchHeld = []
  pageSwitchReport = ChromePrivateInputPolicy.pageSwitchReport(setCodes: pageSwitchSetCodes,
                                                               restoreCodes: pageSwitchRestoreCodes)
}

/// A typing step's last answer: the page switch is turned back off first, and whether that worked goes with it.
private func writeFinal(_ value: [String: Any]) {
  restorePageSwitch()
  var result = value
  pageSwitchLock.lock()
  if let pageSwitchReport { result["pageSwitch"] = pageSwitchReport }
  pageSwitchLock.unlock()
  writeResult(result)
}

private func writeResult(_ value: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: value),
        let line = String(data: data, encoding: .utf8) else { return }
  FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

private func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
  return value
}

// The window server's number for an AX window: a plain integer, never a title or page detail.
@_silgen_name("_AXUIElementGetWindow")
func axUIElementGetWindow(_ element: AXUIElement, _ number: UnsafeMutablePointer<UInt32>) -> AXError

private func windowNumber(_ window: AXUIElement) -> UInt32? {
  var number: UInt32 = 0
  guard axUIElementGetWindow(window, &number) == .success, number != 0 else { return nil }
  return number
}

// macOS lists only the current Space's windows in kAXWindows, so a window on another Space or in full
// screen is missing from it. An app still answers for such a window by its accessibility element ID, the
// lookup window switchers use; it reads the window and never activates, raises or moves it.
@_silgen_name("_AXUIElementCreateWithRemoteToken")
func axUIElementCreateWithRemoteToken(_ token: CFData) -> Unmanaged<AXUIElement>?

/// Chrome's windows on every Space, full screen included: the listed ones first, then those found by element
/// ID, one per window number. Nil when there are more than 64, as for an oversized list.
private func windowsOnEverySpace(_ application: AXUIElement, pid: pid_t) -> [AXUIElement]? {
  var windows = attribute(application, kAXWindowsAttribute as String) as? [AXUIElement] ?? []
  var numbers = Set(windows.compactMap(windowNumber))
  // The token is the pid, a zero, the "coco" tag and the element ID.
  var token = Data(count: 20)
  token.replaceSubrange(0..<4, with: withUnsafeBytes(of: Int32(pid)) { Data($0) })
  token.replaceSubrange(4..<8, with: withUnsafeBytes(of: Int32(0)) { Data($0) })
  token.replaceSubrange(8..<12, with: withUnsafeBytes(of: Int32(0x636f636f)) { Data($0) })
  for id in UInt64(0)..<ChromePrivateInputPolicy.windowElementIDLimit {
    token.replaceSubrange(12..<20, with: withUnsafeBytes(of: id) { Data($0) })
    guard let element = axUIElementCreateWithRemoteToken(token as CFData)?.takeRetainedValue(),
          (attribute(element, kAXRoleAttribute as String) as? String) == (kAXWindowRole as String),
          let number = windowNumber(element), numbers.insert(number).inserted else { continue }
    windows.append(element)
    if windows.count > 64 { return nil }
  }
  return windows.count > 64 ? nil : windows
}

private func axElement(_ value: AnyObject?) -> AXUIElement? {
  guard let value else { return nil }
  return unsafeBitCast(value, to: AXUIElement.self)
}

private func descendants(_ root: AXUIElement, pruneWebContent: Bool = false, limit: Int = 2500) -> [AXUIElement]? {
  var result: [AXUIElement] = []
  var queue = [root]
  while let next = queue.popLast() {
    guard result.count < limit else { return nil }
    result.append(next)
    let role = attribute(next, kAXRoleAttribute as String) as? String ?? ""
    if ChromePrivateInputPolicy.shouldDescend(role: role, pruneWebContent: pruneWebContent),
       let children = attribute(next, kAXChildrenAttribute as String) as? [AXUIElement] {
      queue.append(contentsOf: children)
    }
  }
  return result
}

/// A web area's page URL, as Chrome reports it; nothing on the page is read.
private func pageOrigin(_ webArea: AXUIElement) -> String? {
  let value = attribute(webArea, kAXURLAttribute as String)
  let text = (value as? URL)?.absoluteString ?? (value as? String)
  return text.flatMap(ChromePrivateInputPolicy.httpsOrigin)
}

struct ChromeTarget {
  let pid: pid_t
  let window: AXUIElement
  let focused: AXUIElement
}

struct ProfiledWindow {
  let window: AXUIElement
  let toolbar: AXUIElement
  let nodes: [AXUIElement]
}

private func profileAvatarMatchCount(_ toolbar: AXUIElement, profileName: String) -> Int? {
  guard let children = attribute(toolbar, kAXChildrenAttribute as String) as? [AXUIElement] else { return nil }
  let matching = children.filter { child in
    let role = attribute(child, kAXRoleAttribute as String) as? String ?? ""
    return ChromePrivateInputPolicy.isProfileAvatarLabel(
      role: role,
      isDirectToolbarChild: true,
      title: attribute(child, kAXTitleAttribute as String) as? String,
      description: attribute(child, kAXDescriptionAttribute as String) as? String,
      profileName: profileName
    )
  }
  return matching.count
}

private func uniqueAXElements(_ elements: [AXUIElement]) -> [AXUIElement] {
  var unique: [AXUIElement] = []
  for element in elements where !unique.contains(where: { CFEqual($0, element) }) {
    unique.append(element)
  }
  return unique
}

/// Windows whose toolbar carries exactly one avatar button for the profile; page content is never walked.
private func avatarWindows(_ windows: [AXUIElement], profileName: String) -> ([ProfiledWindow]?, String?) {
  var profiledWindows: [ProfiledWindow] = []
  for window in windows {
    // Exclude page trees from profile discovery. A crowded nonmatching window
    // is simply not a candidate; only the selected profile's web area is walked.
    guard let nodes = descendants(window, pruneWebContent: true) else { continue }
    let toolbars = mainToolbars(nodes)
    var matchedToolbars: [AXUIElement] = []
    for toolbar in toolbars {
      guard let matchCount = profileAvatarMatchCount(toolbar, profileName: profileName) else {
        return (nil, "selected_chrome_profile_not_confirmed")
      }
      if matchCount > 1 { return (nil, "selected_chrome_profile_not_confirmed") }
      if matchCount == 1 {
        matchedToolbars.append(toolbar)
      }
    }
    if matchedToolbars.count == 1 {
      profiledWindows.append(ProfiledWindow(window: window, toolbar: matchedToolbars[0], nodes: nodes))
    } else if matchedToolbars.count > 1 {
      return (nil, "selected_chrome_profile_not_confirmed")
    }
  }
  return (profiledWindows, nil)
}

/// Toolbars holding the address field. Only roles are read below the toolbar, never a field's value.
private func mainToolbars(_ nodes: [AXUIElement]) -> [AXUIElement] {
  nodes.filter { node in
    guard (attribute(node, kAXRoleAttribute as String) as? String) == (kAXToolbarRole as String) else { return false }
    var roles: [String] = []
    var queue = [(node, 0)]
    while !queue.isEmpty, roles.count < 200 {
      let (next, depth) = queue.removeFirst()
      let role = attribute(next, kAXRoleAttribute as String) as? String ?? ""
      roles.append(role)
      if depth < 3, role != "AXWebArea", role != "AXTextField",
         let children = attribute(next, kAXChildrenAttribute as String) as? [AXUIElement] {
        queue.append(contentsOf: children.map { ($0, depth + 1) })
      }
    }
    return ChromePrivateInputPolicy.isMainToolbar(subtreeRoles: roles)
  }
}

/// The focused window's kind and, for a browser window, its avatar label: the profile it shows.
/// Nothing else in the toolbar is returned.
private func windowAvatar(_ window: AXUIElement) -> (kind: String, avatar: String?) {
  let subrole = attribute(window, kAXSubroleAttribute as String) as? String
  guard let nodes = descendants(window, pruneWebContent: true), let toolbar = mainToolbars(nodes).first else
    { return (ChromePrivateInputPolicy.windowKind(hasMainToolbar: false, subrole: subrole), nil) }
  let children = attribute(toolbar, kAXChildrenAttribute as String) as? [AXUIElement] ?? []
  let roles = children.map { attribute($0, kAXRoleAttribute as String) as? String ?? "" }
  let avatar = ChromePrivateInputPolicy.avatarIndex(childRoles: roles).flatMap { index in
    ChromePrivateInputPolicy.toolbarLabel(
      title: attribute(children[index], kAXTitleAttribute as String) as? String,
      description: attribute(children[index], kAXDescriptionAttribute as String) as? String)
  }
  return ("browser", avatar)
}

/// How many tabs a window's tab strip lists: the radio buttons under its one outermost tab list outside page
/// content, which holds both horizontal and vertical tabs and any tab groups. Only roles are read, never a
/// tab's title; a window with no single strip counts nothing, so no open can be confirmed against it.
private func tabCount(_ window: AXUIElement) -> Int? {
  var strips: [AXUIElement] = []
  var visited = 0
  var queue = [window]
  while let next = queue.popLast() {
    visited += 1
    guard visited <= 2500 else { return nil }
    let role = attribute(next, kAXRoleAttribute as String) as? String ?? ""
    if role == (kAXTabGroupRole as String) { strips.append(next); continue }
    if ChromePrivateInputPolicy.shouldDescend(role: role, pruneWebContent: true),
       let children = attribute(next, kAXChildrenAttribute as String) as? [AXUIElement] {
      queue.append(contentsOf: children)
    }
  }
  guard strips.count == 1 else { return nil }
  var tabs = 0
  queue = [strips[0]]
  while let next = queue.popLast() {
    visited += 1
    guard visited <= 5000 else { return nil }
    let role = attribute(next, kAXRoleAttribute as String) as? String ?? ""
    if role == (kAXRadioButtonRole as String) { tabs += 1; continue }
    if ChromePrivateInputPolicy.shouldDescend(role: role, pruneWebContent: true),
       let children = attribute(next, kAXChildrenAttribute as String) as? [AXUIElement] {
      queue.append(contentsOf: children)
    }
  }
  return tabs
}

/// How many Chrome windows, on any Space, show the profile's avatar. The host counts before and after
/// opening a window, so a rise confirms the new window belongs to that profile.
private func profileWindowCount(_ request: CountRequest) -> [String: Any] {
  guard AXIsProcessTrusted() else { return ["ok": false, "reason": "accessibility_unavailable"] }
  guard !request.profileName.isEmpty, request.profileName.count <= 80 else
    { return ["ok": false, "reason": "site_configuration_invalid"] }
  let chromeApps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.Chrome")
    .filter { !$0.isTerminated && $0.activationPolicy == .regular }
  if chromeApps.isEmpty { return ["ok": true, "count": 0, "windows": 0, "windowNumbers": [Int](), "tabCounts": [Int](),
                                   "frontKind": NSNull(), "frontAvatar": NSNull()] }
  guard chromeApps.count == 1, let app = chromeApps.first else { return ["ok": false, "reason": "chrome_window_unavailable"] }
  let application = AXUIElementCreateApplication(app.processIdentifier)
  guard let windows = windowsOnEverySpace(application, pid: app.processIdentifier) else
    { return ["ok": false, "reason": "chrome_window_unavailable"] }
  let (found, refusal) = avatarWindows(windows, profileName: request.profileName)
  guard let found else { return ["ok": false, "reason": refusal ?? "selected_chrome_profile_not_confirmed"] }
  // Chrome focuses the window it just opened, so the focused window's avatar names its profile.
  let front = (axElement(attribute(application, kAXFocusedWindowAttribute as String))
    ?? axElement(attribute(application, kAXMainWindowAttribute as String)) ?? windows.first).map(windowAvatar)
  // Each avatar window's number with its tab count (-1 when its strip can't be counted), in the same order.
  let numbered = found.compactMap { profiled in windowNumber(profiled.window).map { (Int($0), tabCount(profiled.window) ?? -1) } }
  return ["ok": true, "count": found.count, "windows": windows.count,
          "windowNumbers": numbered.map { $0.0 }, "tabCounts": numbered.map { $0.1 },
          "frontKind": front?.kind ?? NSNull(), "frontAvatar": front?.avatar ?? NSNull()]
}

/// Typing needs one focused field on the allowed page; key capture needs only the allowed page, whose web area
/// stands in as the target's focused element.
private func inspect(_ request: Request, page: Bool = false) -> (ChromeTarget?, String?, [String: Int]?) {
  // This deliberately uses the no-prompt API. Never call the options variant.
  guard AXIsProcessTrusted() else { return (nil, "accessibility_unavailable", nil) }
  guard !request.profileName.isEmpty, request.profileName.count <= 80,
        !request.allowedOrigins.isEmpty, request.allowedOrigins.count <= 16 else
    { return (nil, "site_configuration_invalid", nil) }

  // Resolve Chrome by its signed application identity, never by whichever app
  // happens to be frontmost. Ambiguity fails closed instead of selecting a PID.
  let chromeApps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.Chrome")
    .filter { !$0.isTerminated && $0.activationPolicy == .regular }
  guard chromeApps.count == 1, let app = chromeApps.first,
        app.bundleIdentifier == "com.google.Chrome" else {
    return (nil, "chrome_window_unavailable", nil)
  }
  let pid = app.processIdentifier
  let application = AXUIElementCreateApplication(pid)
  // A confirmed window already in the current Space's list needs no lookup by element ID.
  let currentSpace = attribute(application, kAXWindowsAttribute as String) as? [AXUIElement]
  let listedWindows = request.windowNumber.flatMap { confirmed in
    currentSpace.flatMap { $0.contains { windowNumber($0) == confirmed } ? $0 : nil }
  } ?? windowsOnEverySpace(application, pid: pid)
  if let refusal = ChromePrivateInputPolicy.windowListRefusal(count: listedWindows?.count) { return (nil, refusal, nil) }
  guard let windows = listedWindows else { return (nil, "chrome_window_unavailable", nil) }
  // With a confirmed window number, only that window is checked for the avatar and typed into;
  // other windows, even other agent-profile windows, are never candidates.
  let numbers = windows.map(windowNumber)
  let candidates = request.windowNumber.map { confirmed in
    ChromePrivateInputPolicy.confirmedWindowIndex(windowNumbers: numbers, confirmed: confirmed).map { [windows[$0]] } ?? []
  } ?? windows
  let (found, _) = avatarWindows(candidates, profileName: request.profileName)
  let selectedWindow = found.flatMap { profiledWindows in
    ChromePrivateInputPolicy.uniqueMatchIndex(
      candidates.map { window in profiledWindows.contains(where: { CFEqual($0.window, window) }) }
    ).flatMap { index in profiledWindows.first(where: { CFEqual($0.window, candidates[index]) }) }
  }
  guard let selectedWindow else {
    return (nil, "selected_chrome_profile_not_confirmed", ChromePrivateInputPolicy.windowCheck(
      windows: windows.count, numbersRead: numbers.compactMap { $0 }.count,
      confirmedGiven: request.windowNumber != nil,
      numberMatches: request.windowNumber.map { confirmed in numbers.filter { $0 == confirmed }.count } ?? 0,
      targetAvatar: request.windowNumber == nil ? 0 : found?.count ?? 0,
      avatarWindows: avatarWindows(windows, profileName: request.profileName).0?.count))
  }
  guard let toolbarNodes = descendants(selectedWindow.toolbar) else { return (nil, "chrome_window_unavailable", nil) }
  let address = toolbarNodes.first { node in
    let role = attribute(node, kAXRoleAttribute as String) as? String
    let description = attribute(node, kAXDescriptionAttribute as String) as? String ?? ""
    return (role == kAXComboBoxRole as String || role == kAXTextFieldRole as String) &&
      (description.localizedCaseInsensitiveContains("address") || description.localizedCaseInsensitiveContains("search bar"))
  }
  let webAreas = selectedWindow.nodes.filter {
    (attribute($0, kAXRoleAttribute as String) as? String) == "AXWebArea"
  }
  let addressValue = address.flatMap { attribute($0, kAXValueAttribute as String) as? String }
  let pageOrigins = webAreas.map(pageOrigin)
  guard let pageIndex = ChromePrivateInputPolicy.originPageIndex(
    address: addressValue, pageOrigins: pageOrigins, allowedOrigins: request.allowedOrigins
  ) else {
    return (nil, "origin_not_allowed", ChromePrivateInputPolicy.originCheck(
      addressFound: address != nil, address: addressValue, pageOrigins: pageOrigins, allowedOrigins: request.allowedOrigins))
  }
  if page {
    guard !app.isTerminated,
          NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.google.Chrome" else {
      return (nil, "focus_changed", nil)
    }
    return (ChromeTarget(pid: pid, window: selectedWindow.window, focused: webAreas[pageIndex]), nil, nil)
  }
  // Only the allowed page is walked; a side panel or other page beside it is never read.
  guard let webNodes = descendants(webAreas[pageIndex]) else { return (nil, "focused_field_not_supported", nil) }
  let focusedElements = webNodes.filter {
    (attribute($0, kAXFocusedAttribute as String) as? Bool) == true
  }
  let uniqueFocusedElements = uniqueAXElements(focusedElements)
  guard uniqueFocusedElements.count == 1, let focused = uniqueFocusedElements.first else {
    return (nil, "focused_field_not_supported", nil)
  }
  let role = attribute(focused, kAXRoleAttribute as String) as? String ?? ""
  let subrole = attribute(focused, kAXSubroleAttribute as String) as? String
  guard ChromePrivateInputPolicy.supportsFocusedField(role: role, subrole: subrole) else {
    return (nil, "focused_field_not_supported", nil)
  }
  var valueSettable = DarwinBoolean(false)
  guard AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &valueSettable) == .success,
        valueSettable.boolValue else {
    return (nil, "focused_field_not_supported", nil)
  }
  guard !app.isTerminated,
        NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.google.Chrome" else {
    return (nil, "focus_changed", nil)
  }
  return (ChromeTarget(pid: pid, window: selectedWindow.window, focused: focused), nil, nil)
}

/// The single running Chrome, the same one inspect resolves; nil when there isn't exactly one.
private func chromeApplication() -> AXUIElement? {
  let chromeApps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.Chrome")
    .filter { !$0.isTerminated && $0.activationPolicy == .regular }
  guard chromeApps.count == 1, let app = chromeApps.first else { return nil }
  return AXUIElementCreateApplication(app.processIdentifier)
}

/// The same window and origin checks as typing, with Chrome's page switch turned on only when the confirmed
/// window shows no page. A refusal is written here, with its counts; nil means the caller stops.
private func settle(_ request: Request, page: Bool = false) -> ChromeTarget? {
  var (target, reason, check) = inspect(request, page: page)
  // The confirmed window shows its address but no page: Chrome isn't exposing pages. Turn a page switch on
  // (the second only if Chrome rejects the first), give it up to about 3 s, then run the same check. Every
  // switch touched goes back off before the helper answers.
  if let app = chromeApplication(), ChromePrivateInputPolicy.shouldTurnOnPageSwitch(
    confirmedWindow: request.windowNumber != nil, reason: reason, originCheck: check,
    switchAlreadyOn: pageSwitchOn(app)) {
    turnOnPageSwitch(app)
    var waits = 0
    repeat {
      Thread.sleep(forTimeInterval: 0.25)
      (target, reason, check) = inspect(request, page: page)
      waits += 1
    } while waits < 12 && ChromePrivateInputPolicy.shouldWaitForPage(reason: reason, originCheck: check)
  }
  guard let target, reason == nil else {
    var refusal: [String: Any] = ["ok": false, "reason": reason ?? "input_unavailable"]
    if let check { refusal[reason == "origin_not_allowed" ? "originCheck" : "windowCheck"] = check }
    writeFinal(refusal)
    return nil
  }
  return target
}

private func preflight(_ request: Request) -> ChromeTarget? {
  guard let target = settle(request) else { return nil }
  writeResult(["ok": true])
  return target
}

/// Key-like runs in the allowed page's text, and those in its focused element. Only text and key boxes are
/// read, never password boxes; runs are kept, the rest of the text is dropped as it is read.
private func pageKeyRuns(_ page: AXUIElement) -> (textNodes: Int, runs: [String], focusedRuns: [String])? {
  guard let nodes = descendants(page, limit: 20_000) else { return nil }
  var textNodes = 0
  var runs: [String] = [], focusedRuns: [String] = []
  for node in nodes {
    let role = attribute(node, kAXRoleAttribute as String) as? String ?? ""
    guard ChromePrivateInputPolicy.isKeyTextNode(role: role, subrole: attribute(node, kAXSubroleAttribute as String) as? String),
          let text = attribute(node, kAXValueAttribute as String) as? String else { continue }
    textNodes += 1
    let found = ChromePrivateInputPolicy.keyRuns(text)
    guard !found.isEmpty else { continue }
    runs.append(contentsOf: found)
    if (attribute(node, kAXFocusedAttribute as String) as? Bool) == true { focusedRuns.append(contentsOf: found) }
  }
  return (textNodes, runs, focusedRuns)
}

private func sameTarget(_ lhs: ChromeTarget, _ rhs: ChromeTarget) -> Bool {
  lhs.pid == rhs.pid && CFEqual(lhs.window, rhs.window) && CFEqual(lhs.focused, rhs.focused)
}

if countMode {
  guard let configBytes = readFrame(maximum: 16 * 1024),
        let request = try? JSONDecoder().decode(CountRequest.self, from: Data(configBytes)) else { exit(1) }
  writeResult(profileWindowCount(request))
  exit(0)
}

// Whatever ends the typing step, Chrome's page switch goes back off: a normal exit, an early exit, or the
// host stopping the helper. Only SIGKILL can skip this.
atexit { restorePageSwitch() }
private var stopSignals: [DispatchSourceSignal] = []
for stop in [SIGTERM, SIGINT, SIGHUP] {
  signal(stop, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: stop, queue: .global())
  source.setEventHandler { restorePageSwitch(); exit(1) }
  source.resume()
  stopSignals.append(source)
}

if let keyMode {
  guard let configBytes = readFrame(maximum: 64 * 1024),
        let request = try? JSONDecoder().decode(Request.self, from: Data(configBytes)) else { exit(1) }
  guard let page = settle(request, page: true)?.focused else { exit(1) }
  guard let found = pageKeyRuns(page) else {
    writeFinal(["ok": false, "reason": "page_text_unavailable"])
    exit(1)
  }
  if keyMode == "--key-baseline" {
    let fingerprints = Set(found.runs.map(ChromePrivateInputPolicy.keyFingerprint))
    guard fingerprints.count <= 64 else {
      writeFinal(["ok": false, "reason": "page_text_unavailable"])
      exit(1)
    }
    writeFinal(["ok": true, "baseline": fingerprints.sorted()])
    exit(0)
  }
  let baseline = Set(request.baseline ?? [])
  let (key, reason) = ChromePrivateInputPolicy.newKey(runs: found.runs, focusedRuns: found.focusedRuns, baseline: baseline)
  guard let key else {
    writeFinal(["ok": false, "reason": reason ?? "page_key_not_found", "keyCheck": ChromePrivateInputPolicy.keyCheck(
      textNodes: found.textNodes, runs: found.runs, focusedRuns: found.focusedRuns, baseline: baseline)])
    exit(1)
  }
  // The key goes only to the host broker over this private pipe; it writes it to the vault and returns nothing.
  writeFinal(["ok": true, "key": key])
  exit(0)
}

guard let configBytes = readFrame(maximum: 16 * 1024),
      let request = try? JSONDecoder().decode(Request.self, from: Data(configBytes)),
      let target = preflight(request),
      var secretBytes = readFrame(maximum: 1024 * 1024),
      var secret = String(bytes: secretBytes, encoding: .utf8), !secret.isEmpty else {
  exit(1)
}

defer { secretBytes.withUnsafeMutableBytes { raw in if let base = raw.baseAddress { memset(base, 0, raw.count) } } }
let mutableSecret = NSMutableString(string: secret)
secret.removeAll(keepingCapacity: false)
defer { mutableSecret.setString("") }

let (beforeSetTarget, beforeSetReason, _) = inspect(request)
guard let beforeSetTarget, beforeSetReason == nil, sameTarget(beforeSetTarget, target) else {
  writeFinal(["ok": false, "reason": beforeSetReason ?? "focus_changed"])
  exit(1)
}

// Use AXValue on this exact focused element: process-targeted keyboard events
// still follow Chrome's key window, while this AX reference belongs to the
// uniquely profile-verified window and does not activate or raise it.
let setError = AXUIElementSetAttributeValue(
  beforeSetTarget.focused,
  kAXValueAttribute as CFString,
  mutableSecret as CFTypeRef
)
let (afterSetTarget, _, _) = inspect(request)
let targetStillMatches = afterSetTarget.map { sameTarget($0, beforeSetTarget) } ?? false
if let reason = ChromePrivateInputPolicy.mutationFailure(
  setSucceeded: setError == .success,
  targetStillMatches: targetStillMatches
) {
  writeFinal(["ok": false, "reason": reason])
  exit(1)
}
writeFinal(["ok": true, "typed": true])
