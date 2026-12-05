import CryptoKit
import Foundation

enum ChromePrivateInputPolicy {
  static func shouldDescend(role: String, pruneWebContent: Bool) -> Bool {
    !(pruneWebContent && role == "AXWebArea")
  }

  /// Chrome's main toolbar is the one holding the address field; the bookmarks bar is a toolbar too,
  /// and its buttons carry the user's bookmark names, so it is never read or matched.
  static func isMainToolbar(subtreeRoles: [String]) -> Bool {
    subtreeRoles.contains("AXTextField")
  }

  /// The avatar sits directly before the app menu, which is the main toolbar's last child.
  static func avatarIndex(childRoles: [String]) -> Int? {
    guard childRoles.count >= 2, childRoles[childRoles.count - 1] == "AXPopUpButton",
          childRoles[childRoles.count - 2] == "AXButton" else { return nil }
    return childRoles.count - 2
  }

  /// What the focused window is when it has no main toolbar: a dialog, or another window such as the profile picker.
  static func windowKind(hasMainToolbar: Bool, subrole: String?) -> String {
    if hasMainToolbar { return "browser" }
    return subrole == "AXDialog" || subrole == "AXSystemDialog" ? "dialog" : "other"
  }

  /// The avatar's label, trimmed so an odd label can't flood the result.
  static func toolbarLabel(title: String?, description: String?) -> String? {
    let label = [title, description].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
    return label.map { String($0.prefix(80)) }
  }

  static func isProfileAvatarLabel(
    role: String,
    isDirectToolbarChild: Bool,
    title: String?,
    description: String?,
    profileName: String
  ) -> Bool {
    guard role == "AXButton", isDirectToolbarChild, !profileName.isEmpty else { return false }
    // A saved account label has the form "Given (Account)". Only accept the
    // exact greeting for that given name; never match prefixes of a greeting.
    let givenName = profileName.components(separatedBy: " (").first ?? ""
    let greeting = profileName.contains(" (") && !givenName.isEmpty ? "Hi, " + givenName : nil
    return [title, description].compactMap { $0 }.contains { label in
      label == profileName || label.hasPrefix(profileName + " ") || (greeting != nil && label == greeting)
    }
  }

  /// Element IDs tried when looking for Chrome windows that are on another Space or full screen.
  static let windowElementIDLimit: UInt64 = 1000

  /// Windows are looked up on every Space, so none found means Chrome shows no window the helper can
  /// reach, even by element ID; the reason keeps its name for seats and logs that know it.
  static func windowListRefusal(count: Int?) -> String? {
    guard let count else { return "chrome_window_unavailable" }
    if count == 0 { return "chrome_window_not_on_current_space" }
    return count > 64 ? "chrome_window_unavailable" : nil
  }

  static func uniqueMatchIndex(_ matches: [Bool]) -> Int? {
    let indices = matches.indices.filter { matches[$0] }
    return indices.count == 1 ? indices[0] : nil
  }

  /// The listed window whose number is the one window-open confirmed; none or several fail closed.
  static func confirmedWindowIndex(windowNumbers: [UInt32?], confirmed: UInt32) -> Int? {
    uniqueMatchIndex(windowNumbers.map { $0 == confirmed })
  }

  /// Counts behind a profile-window refusal; no title, label or page detail is returned.
  static func windowCheck(windows: Int, numbersRead: Int, confirmedGiven: Bool, numberMatches: Int,
                          targetAvatar: Int, avatarWindows: Int?) -> [String: Int] {
    [
      "windows": min(windows, 99),
      "numbersRead": min(numbersRead, 99),
      "confirmedGiven": confirmedGiven ? 1 : 0,
      "numberMatches": min(numberMatches, 99),
      "targetAvatar": min(targetAvatar, 99),
      "avatarWindows": min(avatarWindows ?? 0, 99),
      "avatarRefused": avatarWindows == nil ? 1 : 0,
    ]
  }

  /// An exact HTTPS origin, or nil for anything else (other schemes, credentials, odd ports).
  static func httpsOrigin(_ value: String) -> String? {
    guard let url = URL(string: value), url.scheme?.lowercased() == "https",
          url.user == nil, url.password == nil, let host = url.host?.lowercased(),
          !host.isEmpty, (url.port == nil || url.port == 443) else { return nil }
    return "https://\(host)"
  }

  /// The page's origin comes from its web area's URL. Chrome's address bar hides "https://" by default,
  /// so its text must show the same host, or the same full origin when the scheme is shown.
  static func addressShowsOrigin(address: String, pageOrigin: String) -> Bool {
    let shown = address.trimmingCharacters(in: .whitespaces)
    if shown.contains("://") { return httpsOrigin(shown) == pageOrigin }
    let host = shown.prefix { $0 != "/" && $0 != "?" && $0 != "#" }.lowercased()
    guard !host.isEmpty, !host.contains("@"), !host.contains(":"), !host.contains(" ") else { return false }
    return "https://\(host)" == pageOrigin
  }

  /// The one top-level page in the window that may receive input: its page URL has an allowed https origin
  /// and the address bar shows that host. Extension side panels and other pages may sit beside it.
  /// Only when no page exposes a URL may a lone page pass on a full https address bar.
  static func originPageIndex(address: String?, pageOrigins: [String?], allowedOrigins: [String]) -> Int? {
    guard let address else { return nil }
    let matches = pageOrigins.indices.filter { index in
      guard let origin = pageOrigins[index] else { return false }
      return allowedOrigins.contains(origin) && addressShowsOrigin(address: address, pageOrigin: origin)
    }
    if matches.count == 1 { return matches[0] }
    guard matches.isEmpty, pageOrigins.count == 1, pageOrigins[0] == nil,
          let origin = httpsOrigin(address), allowedOrigins.contains(origin) else { return nil }
    return 0
  }

  /// Counts behind an origin refusal. No URL, host or page text leaves the helper.
  static func originCheck(addressFound: Bool, address: String?, pageOrigins: [String?], allowedOrigins: [String]) -> [String: Int] {
    let known = pageOrigins.compactMap { $0 }
    let allowed = known.filter { allowedOrigins.contains($0) }
    return [
      "addressFound": addressFound ? 1 : 0,
      "addressRead": address == nil ? 0 : 1,
      "addressScheme": address?.contains("://") == true ? 1 : 0,
      "webAreas": min(pageOrigins.count, 99),
      "pageUrls": min(known.count, 99),
      "allowedPages": min(allowed.count, 99),
      "addressMatches": min(allowed.filter { origin in address.map { addressShowsOrigin(address: $0, pageOrigin: origin) } ?? false }.count, 99),
    ]
  }

  /// Chrome exposes a window's page to accessibility only after something asks, so a fresh window can
  /// show its address bar before any page. Only that case is worth waiting on; every other refusal stands.
  static func shouldWaitForPage(reason: String?, originCheck: [String: Int]?) -> Bool {
    reason == "origin_not_allowed" && originCheck?["webAreas"] == 0
  }

  /// Chrome's page switch is turned on only for the window window-open confirmed, only when it shows no
  /// page, and never when Chrome already has it on (then it is left exactly as it was).
  static func shouldTurnOnPageSwitch(confirmedWindow: Bool, reason: String?, originCheck: [String: Int]?,
                                     switchAlreadyOn: Bool) -> Bool {
    confirmedWindow && !switchAlreadyOn && shouldWaitForPage(reason: reason, originCheck: originCheck)
  }

  /// Chrome's page switches, tried in this order: the second only when Chrome rejects the first.
  static let pageSwitchAttributes = [("AXManualAccessibility", "manual"), ("AXEnhancedUserInterface", "enhanced")]

  /// What the log gets: whether any switch went on, whether every one touched went back off, and the AX
  /// error code (0 = success) of each set and restore, keyed by the switch's short name.
  static func pageSwitchReport(setCodes: [(String, Int)], restoreCodes: [(String, Int)]?) -> [String: Int] {
    var report = ["set": setCodes.contains { $0.1 == 0 } ? 1 : 0,
                  "restored": restoreCodes.map { codes in codes.allSatisfy { $0.1 == 0 } ? 1 : 0 } ?? 0]
    for (name, code) in setCodes { report["\(name)SetError"] = code }
    for (name, code) in restoreCodes ?? [] { report["\(name)RestoreError"] = code }
    return report
  }

  static func supportsFocusedField(role: String, subrole: String?) -> Bool {
    guard role == "AXTextField" || role == "AXSecureTextField" else { return false }
    return subrole != "AXAddressField" && subrole != "AXSearchField"
  }

  static func mutationFailure(setSucceeded: Bool, targetStillMatches: Bool) -> String? {
    guard setSucceeded else { return "input_unavailable" }
    guard targetStillMatches else { return "focus_changed" }
    return nil
  }

  /// Page text roles whose value is read when looking for a key; password boxes never are.
  static func isKeyTextNode(role: String, subrole: String?) -> Bool {
    (role == "AXStaticText" || role == "AXTextField" || role == "AXTextArea") && subrole != "AXSecureTextField"
  }

  /// Long key-like runs in page text, the same rule as the Boat capture's page copy: paths, hosts and query
  /// values are skipped, and a key repeated in a sample command is the same run.
  private static let keyRunPattern = try! NSRegularExpression(
    pattern: "(?<![A-Za-z0-9_./=-])[A-Za-z0-9_-]{40,4096}(?![A-Za-z0-9_./-])")

  static func keyRuns(_ text: String) -> [String] {
    let range = NSRange(text.startIndex..., in: text)
    return keyRunPattern.matches(in: text, range: range).compactMap { match in
      Range(match.range, in: text).map { String(text[$0]) }
    }
  }

  /// A key's SHA-256, so arming can name the keys already shown without the host holding them.
  static func keyFingerprint(_ key: String) -> String {
    SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The one key shown since arming: every new key-like run is the same value, or exactly one new run sits
  /// in the focused field. Anything else is refused rather than guessed.
  static func newKey(runs: [String], focusedRuns: [String], baseline: Set<String>) -> (key: String?, reason: String?) {
    let fresh = Set(runs.filter { !baseline.contains(keyFingerprint($0)) })
    if fresh.count == 1 { return (fresh.first, nil) }
    if fresh.isEmpty { return (nil, "page_key_not_found") }
    let focused = Set(focusedRuns).intersection(fresh)
    return focused.count == 1 ? (focused.first, nil) : (nil, "page_key_ambiguous")
  }

  /// Counts behind a key refusal; no text, run or fingerprint is returned.
  static func keyCheck(textNodes: Int, runs: [String], focusedRuns: [String], baseline: Set<String>) -> [String: Int] {
    let distinct = Set(runs)
    let fresh = distinct.filter { !baseline.contains(keyFingerprint($0)) }
    return ["textNodes": min(textNodes, 99_999), "runs": min(runs.count, 99), "distinct": min(distinct.count, 99),
            "known": min(distinct.count - fresh.count, 99), "fresh": min(fresh.count, 99),
            "focusedFresh": min(Set(focusedRuns).intersection(fresh).count, 99)]
  }
}
