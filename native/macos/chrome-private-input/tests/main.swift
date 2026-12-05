import Foundation

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
  guard condition() else {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

expect(
  ChromePrivateInputPolicy.windowListRefusal(count: 0) == "chrome_window_not_on_current_space",
  "no Chrome window found on any Space keeps the named refusal"
)
expect(
  ChromePrivateInputPolicy.windowElementIDLimit == 1000,
  "windows on other Spaces are looked up by element IDs 0 to 999"
)
expect(
  ChromePrivateInputPolicy.windowListRefusal(count: nil) == "chrome_window_unavailable" &&
    ChromePrivateInputPolicy.windowListRefusal(count: 65) == "chrome_window_unavailable" &&
    ChromePrivateInputPolicy.windowListRefusal(count: 1) == nil &&
    ChromePrivateInputPolicy.windowListRefusal(count: 64) == nil,
  "an unreadable or oversized window list stays unavailable; 1 to 64 windows are inspected"
)
expect(
  ChromePrivateInputPolicy.uniqueMatchIndex([true, true]) == nil,
  "two matching profile windows must fail closed"
)
expect(
  !ChromePrivateInputPolicy.shouldDescend(role: "AXWebArea", pruneWebContent: true),
  "window profile discovery must prune page content at the web area"
)
expect(
  ChromePrivateInputPolicy.shouldDescend(role: "AXWebArea", pruneWebContent: false),
  "the selected web area may be traversed for its focused field"
)
expect(
  !ChromePrivateInputPolicy.isProfileAvatarLabel(
    role: "AXButton",
    isDirectToolbarChild: false,
    title: "Agent Profile",
    description: nil,
    profileName: "Agent Profile"
  ),
  "a page title or nested control cannot spoof the direct toolbar avatar"
)
expect(
  !ChromePrivateInputPolicy.isProfileAvatarLabel(
    role: "AXTab",
    isDirectToolbarChild: true,
    title: "Agent Profile",
    description: nil,
    profileName: "Agent Profile"
  ),
  "a tab-strip item cannot spoof the toolbar avatar"
)
expect(
  ChromePrivateInputPolicy.mutationFailure(setSucceeded: true, targetStillMatches: false) == "focus_changed",
  "a stale target after setting must fail closed"
)
expect(
  ChromePrivateInputPolicy.mutationFailure(setSucceeded: false, targetStillMatches: true) == "input_unavailable",
  "an accessibility setter failure must fail closed"
)
expect(
  ChromePrivateInputPolicy.isProfileAvatarLabel(
    role: "AXButton",
    isDirectToolbarChild: true,
    title: "Agent Profile Switch person",
    description: nil,
    profileName: "Agent Profile"
  ),
  "the profile-name avatar label form should match"
)
expect(
  ChromePrivateInputPolicy.isProfileAvatarLabel(role: "AXButton", isDirectToolbarChild: true, title: "Hi, Alex", description: nil, profileName: "Alex (Work)") &&
    !ChromePrivateInputPolicy.isProfileAvatarLabel(role: "AXButton", isDirectToolbarChild: true, title: "Hi, Other", description: nil, profileName: "Alex (Work)") &&
    !ChromePrivateInputPolicy.isProfileAvatarLabel(role: "AXButton", isDirectToolbarChild: true, title: "Hi, Alexa", description: nil, profileName: "Alex (Work)"),
  "only the exact greeting for the saved account name matches"
)
expect(
  ChromePrivateInputPolicy.supportsFocusedField(role: "AXSecureTextField", subrole: nil),
  "secure text fields must be supported"
)
expect(
  !ChromePrivateInputPolicy.supportsFocusedField(role: "AXTextField", subrole: "AXSearchField"),
  "search fields must remain excluded"
)
expect(
  !ChromePrivateInputPolicy.isProfileAvatarLabel(
    role: "AXPopUpButton",
    isDirectToolbarChild: true,
    title: nil,
    description: "Agent Profile",
    profileName: "Agent Profile"
  ),
  "Chrome's avatar is a plain button; a pop-up such as a bookmarks folder cannot match"
)
expect(
  ChromePrivateInputPolicy.isMainToolbar(subtreeRoles: ["AXToolbar", "AXButton", "AXGroup", "AXTextField"]) &&
    !ChromePrivateInputPolicy.isMainToolbar(subtreeRoles: ["AXToolbar", "AXButton", "AXPopUpButton"]),
  "only the toolbar holding the address field is the main toolbar; the bookmarks bar is not"
)
expect(
  ChromePrivateInputPolicy.avatarIndex(childRoles: ["AXButton", "AXButton", "AXGroup", "AXButton", "AXPopUpButton"]) == 3 &&
    ChromePrivateInputPolicy.avatarIndex(childRoles: ["AXButton", "AXGroup", "AXPopUpButton"]) == nil &&
    ChromePrivateInputPolicy.avatarIndex(childRoles: ["AXPopUpButton"]) == nil,
  "the avatar is the button directly before the app menu"
)
expect(
  ChromePrivateInputPolicy.windowKind(hasMainToolbar: true, subrole: "AXStandardWindow") == "browser" &&
    ChromePrivateInputPolicy.windowKind(hasMainToolbar: false, subrole: "AXDialog") == "dialog" &&
    ChromePrivateInputPolicy.windowKind(hasMainToolbar: false, subrole: "AXStandardWindow") == "other",
  "a focused window without a main toolbar is named a dialog or other window"
)
expect(
  ChromePrivateInputPolicy.toolbarLabel(title: "  ", description: " Agent Profile ") == "Agent Profile" &&
    ChromePrivateInputPolicy.toolbarLabel(title: nil, description: nil) == nil &&
    ChromePrivateInputPolicy.toolbarLabel(title: String(repeating: "a", count: 200), description: nil)?.count == 80,
  "toolbar labels use the first non-blank label, capped at 80 characters"
)
expect(
  ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
    pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == 0 &&
    ChromePrivateInputPolicy.originPageIndex(address: "https://dash.cloudflare.com/login?x=1",
      pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == 0,
  "Chrome's scheme-less address bar passes when the page URL gives the allowed https origin"
)
expect(
  ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
    pageOrigins: [nil, "https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == 1 &&
    ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
      pageOrigins: ["https://dash.cloudflare.com", "https://chatgpt.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == 0,
  "an extension side panel beside the allowed page does not block it; only the allowed page is chosen"
)
expect(
  ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
    pageOrigins: [nil], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "https://dash.cloudflare.com/login",
      pageOrigins: [nil], allowedOrigins: ["https://dash.cloudflare.com"]) == 0 &&
    ChromePrivateInputPolicy.originPageIndex(address: "https://dash.cloudflare.com/login",
      pageOrigins: [nil, nil], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "https://dash.cloudflare.com/login",
      pageOrigins: [], allowedOrigins: ["https://dash.cloudflare.com"]) == nil,
  "without any page URL only a lone page with a full https address bar can pass"
)
expect(
  ChromePrivateInputPolicy.originPageIndex(address: "evil.example/login",
    pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
      pageOrigins: ["https://evil.example"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "http://dash.cloudflare.com/login",
      pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "user@dash.cloudflare.com",
      pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: "dash.cloudflare.com/login",
      pageOrigins: ["https://dash.cloudflare.com", "https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil &&
    ChromePrivateInputPolicy.originPageIndex(address: nil,
      pageOrigins: ["https://dash.cloudflare.com"], allowedOrigins: ["https://dash.cloudflare.com"]) == nil,
  "a different address host, page origin, http scheme, credentials, two allowed pages or no address bar fail closed"
)
expect(
  ChromePrivateInputPolicy.originCheck(addressFound: true, address: "dash.cloudflare.com/login",
    pageOrigins: [nil, "https://dash.cloudflare.com", "https://chatgpt.com"], allowedOrigins: ["https://dash.cloudflare.com"]) ==
    ["addressFound": 1, "addressRead": 1, "addressScheme": 0, "webAreas": 3, "pageUrls": 2, "allowedPages": 1, "addressMatches": 1] &&
    ChromePrivateInputPolicy.originCheck(addressFound: false, address: nil, pageOrigins: [], allowedOrigins: ["https://dash.cloudflare.com"]) ==
    ["addressFound": 0, "addressRead": 0, "addressScheme": 0, "webAreas": 0, "pageUrls": 0, "allowedPages": 0, "addressMatches": 0],
  "an origin refusal reports counts only"
)
expect(
  ChromePrivateInputPolicy.confirmedWindowIndex(windowNumbers: [11, nil, 42], confirmed: 42) == 2 &&
    ChromePrivateInputPolicy.confirmedWindowIndex(windowNumbers: [11, nil], confirmed: 42) == nil &&
    ChromePrivateInputPolicy.confirmedWindowIndex(windowNumbers: [42, 42], confirmed: 42) == nil,
  "only the one window window-open confirmed is selected"
)
expect(
  ChromePrivateInputPolicy.windowCheck(windows: 3, numbersRead: 3, confirmedGiven: true, numberMatches: 0,
    targetAvatar: 0, avatarWindows: 2) ==
    ["windows": 3, "numbersRead": 3, "confirmedGiven": 1, "numberMatches": 0, "targetAvatar": 0, "avatarWindows": 2, "avatarRefused": 0] &&
    ChromePrivateInputPolicy.windowCheck(windows: 0, numbersRead: 0, confirmedGiven: false, numberMatches: 0,
      targetAvatar: 0, avatarWindows: nil)["avatarRefused"] == 1,
  "a profile-window refusal reports counts only"
)
expect(
  ChromePrivateInputPolicy.shouldWaitForPage(reason: "origin_not_allowed", originCheck: ["webAreas": 0]) &&
    !ChromePrivateInputPolicy.shouldWaitForPage(reason: "origin_not_allowed", originCheck: ["webAreas": 1]) &&
    !ChromePrivateInputPolicy.shouldWaitForPage(reason: "selected_chrome_profile_not_confirmed", originCheck: ["webAreas": 0]) &&
    !ChromePrivateInputPolicy.shouldWaitForPage(reason: "origin_not_allowed", originCheck: nil),
  "only a window with no page yet is waited on"
)
expect(
  ChromePrivateInputPolicy.shouldTurnOnPageSwitch(confirmedWindow: true, reason: "origin_not_allowed",
    originCheck: ["webAreas": 0], switchAlreadyOn: false) &&
    !ChromePrivateInputPolicy.shouldTurnOnPageSwitch(confirmedWindow: false, reason: "origin_not_allowed",
      originCheck: ["webAreas": 0], switchAlreadyOn: false) &&
    !ChromePrivateInputPolicy.shouldTurnOnPageSwitch(confirmedWindow: true, reason: "origin_not_allowed",
      originCheck: ["webAreas": 0], switchAlreadyOn: true) &&
    !ChromePrivateInputPolicy.shouldTurnOnPageSwitch(confirmedWindow: true, reason: "origin_not_allowed",
      originCheck: ["webAreas": 1], switchAlreadyOn: false) &&
    !ChromePrivateInputPolicy.shouldTurnOnPageSwitch(confirmedWindow: true, reason: "focused_field_not_supported",
      originCheck: nil, switchAlreadyOn: false),
  "the page switch is used only for a confirmed window with no page, and only when it was off"
)
expect(
  ChromePrivateInputPolicy.pageSwitchReport(setCodes: [("manual", -25205), ("enhanced", 0)],
    restoreCodes: [("manual", -25205), ("enhanced", 0)]) ==
    ["set": 1, "restored": 0, "manualSetError": -25205, "enhancedSetError": 0,
     "manualRestoreError": -25205, "enhancedRestoreError": 0] &&
    ChromePrivateInputPolicy.pageSwitchReport(setCodes: [("manual", 0)], restoreCodes: [("manual", 0)]) ==
    ["set": 1, "restored": 1, "manualSetError": 0, "manualRestoreError": 0] &&
    ChromePrivateInputPolicy.pageSwitchReport(setCodes: [("manual", 0)], restoreCodes: nil) ==
    ["set": 1, "restored": 0, "manualSetError": 0] &&
    ChromePrivateInputPolicy.pageSwitchAttributes.map(\.0) == ["AXManualAccessibility", "AXEnhancedUserInterface"],
  "the page switch report carries each set and restore code, and restored needs every touched switch off"
)
let cfKey = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-Ab"
let otherKey = "sk_live_" + String(repeating: "Z9", count: 30)
expect(
  ChromePrivateInputPolicy.keyRuns("curl -H \"Authorization: Bearer \(cfKey)\"") == [cfKey] &&
    ChromePrivateInputPolicy.keyRuns("https://example.com/\(cfKey)/x?q=\(cfKey)").isEmpty &&
    ChromePrivateInputPolicy.keyRuns(String(cfKey.dropLast())).isEmpty,
  "a key-like run is 40+ key characters standing alone; path segments, query values and short runs are skipped"
)
expect(
  ChromePrivateInputPolicy.keyFingerprint("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "the fingerprint is the key's SHA-256 in hex"
)
let armedBaseline: Set<String> = [ChromePrivateInputPolicy.keyFingerprint(otherKey)]
expect(
  ChromePrivateInputPolicy.newKey(runs: [otherKey, cfKey, cfKey], focusedRuns: [], baseline: armedBaseline) == (cfKey, nil) &&
    ChromePrivateInputPolicy.newKey(runs: [otherKey], focusedRuns: [otherKey], baseline: armedBaseline) == (nil, "page_key_not_found"),
  "only a key shown since arming is kept, and a key repeated in a sample command counts once"
)
expect(
  ChromePrivateInputPolicy.newKey(runs: [cfKey, otherKey], focusedRuns: [], baseline: []) == (nil, "page_key_ambiguous") &&
    ChromePrivateInputPolicy.newKey(runs: [cfKey, otherKey], focusedRuns: [otherKey], baseline: []) == (otherKey, nil),
  "two new keys are refused unless exactly one sits in the focused field"
)
expect(
  ChromePrivateInputPolicy.keyCheck(textNodes: 12, runs: [otherKey, cfKey, cfKey], focusedRuns: [cfKey], baseline: armedBaseline) ==
    ["textNodes": 12, "runs": 3, "distinct": 2, "known": 1, "fresh": 1, "focusedFresh": 1],
  "the key check carries counts only"
)
expect(
  ChromePrivateInputPolicy.isKeyTextNode(role: "AXStaticText", subrole: nil) &&
    ChromePrivateInputPolicy.isKeyTextNode(role: "AXTextField", subrole: nil) &&
    !ChromePrivateInputPolicy.isKeyTextNode(role: "AXTextField", subrole: "AXSecureTextField") &&
    !ChromePrivateInputPolicy.isKeyTextNode(role: "AXButton", subrole: nil),
  "page text and key boxes are read; password boxes and controls are not"
)
