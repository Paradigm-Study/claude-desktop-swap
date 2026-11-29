import AppKit
import Darwin
import Foundation

// Local status stays read-only. Pool actions use the installed team client bridge;
// the coordinator remains the sole owner of provider refresh credentials.
private let teamService = "study.paradigm.claude-desktop-swap.team"
private let stateURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".config/claude-desktop-swap/team.json")

private struct PoolStatus {
    var heading = "Checking shared pool…"
    var detail = "Native subscription mode"
    var account: String?
    var accountID: String?
    var canSwitch = false
    var syncedAt: Date?
    var expiresAt: Date?
    var needsAttention = false
    var contribution: [String: Any]?
}

private func timestamp(_ value: Any?) -> Date? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite, number.doubleValue > 0 else { return nil }
    return Date(timeIntervalSince1970: number.doubleValue)
}

private func safeLabel(_ value: Any?) -> String? {
    guard let value = value as? String else { return nil }
    let cleaned = value.components(separatedBy: .controlCharacters).joined(separator: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? nil : String(cleaned.prefix(160))
}

private func serviceRunning() -> Bool {
    let task = Process()
    let output = Pipe()
    task.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    task.arguments = ["print", "gui/\(getuid())/\(teamService)"]
    task.standardOutput = output
    task.standardError = FileHandle.nullDevice
    do {
        try task.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard task.terminationStatus == 0,
              let result = String(data: data, encoding: .utf8) else { return false }
        return result.split(separator: "\n").contains {
            $0.trimmingCharacters(in: .whitespaces) == "state = running"
        }
    } catch { return false }
}

private func readStatus(statePath: URL = stateURL, runningOverride: Bool? = nil) -> PoolStatus {
    let running = runningOverride ?? serviceRunning()
    var status = PoolStatus()
    let state: [String: Any]
    do {
        let attributes = try FileManager.default.attributesOfItem(atPath: statePath.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let size = attributes[.size] as? NSNumber, size.intValue <= 1_048_576,
              let value = try JSONSerialization.jsonObject(with: Data(contentsOf: statePath)) as? [String: Any]
        else { throw CocoaError(.fileReadCorruptFile) }
        state = value
    } catch {
        status.heading = "Shared pool is not ready"
        status.detail = FileManager.default.fileExists(atPath: statePath.path)
            ? "Local status could not be read" : "Enroll this Mac to join the pool"
        status.needsAttention = true
        return status
    }

    status.contribution = state["contribution"] as? [String: Any]
    status.accountID = state["account_id"] as? String
    status.account = safeLabel(state["account_label"]) ?? safeLabel(state["account_email"])
    status.syncedAt = timestamp(state["synced_at"])
    status.expiresAt = timestamp(state["expires_at"])
    let mode = state["state"] as? String ?? "unknown"
    let reason = state["reason"] as? String ?? ""
    let details = [
        "native_setup_or_policy": "Native setup needs attention",
        "native_credentials_changed": "Native sign-in changed outside the pool",
        "partial_native_write": "Interrupted sign-in update needs recovery",
        "coordinator_unavailable": "Shared coordinator is unavailable",
        "quota_stale": "Waiting for fresh account usage",
        "quota_exhausted": "Some reported quotas reached the threshold; check model limits or choose another account",
        "device_revoked": "This Mac’s pool access was revoked",
        "keychain_access_required": "Keychain access needs attention; run setup in Terminal",
        "keychain_locked": "Unlock your login Keychain; sync will recheck access automatically",
        "native_store_capacity": "Native credential data exceeds the supported writer size",
        "recovery_retained": "Pool access ended; local recovery is available",
    ]
    if mode == "revoked" || mode == "left" {
        status.heading = "Shared pool access ended"
        status.detail = details[reason] ?? "Enroll this Mac again to join the pool"
    } else if mode == "paused" && reason == "keychain_locked" && running && state["pending_write"] == nil {
        status.heading = "Waiting for Keychain"
        status.detail = details[reason] ?? "Unlock your login Keychain"
    } else if state["pending_write"] != nil || mode == "paused" {
        status.heading = "Automatic switching paused"
        status.detail = details[reason] ?? "A sign-in update needs attention"
    } else if !running {
        status.heading = "Automatic switching paused"
        status.detail = "Shared pool background service is stopped"
    } else if let expiry = status.expiresAt, expiry <= Date() {
        status.heading = "Shared sign-in expired"
        status.detail = "Waiting for the background service to renew access"
    } else if mode == "enrolled" || state["managed"] as? Bool != true {
        status.heading = "Shared pool setup incomplete"
        status.detail = "Complete the first native subscription sync"
    } else if mode == "degraded" {
        status.heading = "Shared pool needs attention"
        status.detail = details[reason] ?? "Background sync has reported a problem"
        if reason == "quota_exhausted", let synced = status.syncedAt,
           Date().timeIntervalSince(synced) >= 0,
           Date().timeIntervalSince(synced) <= max(180, (state["renew_after"] as? Double ?? 60) * 3),
           status.expiresAt != nil {
            status.heading = "Current account has quota limits"
            status.canSwitch = true
        }
    } else if let synced = status.syncedAt,
              Date().timeIntervalSince(synced) >= 0,
              Date().timeIntervalSince(synced) <= max(180, (state["renew_after"] as? Double ?? 60) * 3),
              status.expiresAt != nil, mode == "active" {
        status.heading = "Automatic switching active"
        status.detail = "Shared pool · Native subscription mode"
        status.canSwitch = true
        return status
    } else {
        status.heading = "Shared pool sync is overdue"
        status.detail = "The background service has not completed a recent sync"
    }
    status.needsAttention = true
    return status
}

private struct BridgeFailure: Error {
    let message: String
    var diagnostic: MenuDiagnosticKind = .helperRequestFailed
    var requestDiagnostic: MenuRequestDiagnostic?
}

// Only these fixed categories are persisted. Helper messages, response bodies,
// account metadata, and authorization requests never enter this file.
private enum MenuDiagnosticKind: String, Codable {
    case loaded
    case recovered
    case bootstrapError = "bootstrap-error"
    case helperStartFailed = "helper-start-failed"
    case helperRequestFailed = "helper-request-failed"
    case helperTimeout = "helper-timeout"
    case helperResponseInvalid = "invalid-helper-response"
    case helperResponseOversized = "oversized-helper-response"
    case httpError = "http-error"
    case timeout
    case dns
    case tls
    case connection
    case invalidJSON = "invalid-json"
    case invalidResponse = "invalid-response"
    case responseTooLarge = "response-too-large"
    case transportError = "transport-error"
    case clientError = "client-error"
    case keychainAccess = "keychain-access"
    case helperError = "helper-error"
}

private func helperDiagnosticKind(_ value: Any?) -> MenuDiagnosticKind {
    guard let value = value as? String,
          ["http-error", "timeout", "dns", "tls", "connection", "invalid-json", "invalid-response",
           "response-too-large", "transport-error", "client-error", "keychain-access", "helper-error"].contains(value)
    else { return .helperRequestFailed }
    return MenuDiagnosticKind(rawValue: value) ?? .helperRequestFailed
}

private struct MenuRequestDiagnostic: Codable {
    let duration_ms: Int?
    let http_status: Int?
    let coordinator_code: String?
    let request_phase: String?

    private static let codes: Set<String> = ["share-directory-unavailable", "no-eligible-account",
        "share-membership-required", "share-not-configured", "internal-error"]
    private static let phases: Set<String> = ["response-headers", "response-body"]

    private static func integer(_ raw: Any?, in bounds: ClosedRange<Int>) -> Int? {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue.rounded() == number.doubleValue,
              number.doubleValue >= Double(bounds.lowerBound),
              number.doubleValue <= Double(bounds.upperBound) else { return nil }
        return number.intValue
    }

    init?(_ raw: Any?) {
        guard let value = raw as? [String: Any] else { return nil }
        duration_ms = Self.integer(value["duration_ms"], in: 0...86_400_000)
        http_status = Self.integer(value["http_status"], in: 100...599)
        coordinator_code = (value["coordinator_code"] as? String).flatMap { Self.codes.contains($0) ? $0 : nil }
        request_phase = (value["request_phase"] as? String).flatMap { Self.phases.contains($0) ? $0 : nil }
        if duration_ms == nil && http_status == nil && coordinator_code == nil && request_phase == nil { return nil }
    }

    private enum CodingKeys: String, CodingKey {
        case duration_ms, http_status, coordinator_code, request_phase
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let duration = try? values.decode(Int.self, forKey: .duration_ms)
        let status = try? values.decode(Int.self, forKey: .http_status)
        duration_ms = duration.flatMap { (0...86_400_000).contains($0) ? $0 : nil }
        http_status = status.flatMap { (100...599).contains($0) ? $0 : nil }
        let code = try? values.decode(String.self, forKey: .coordinator_code)
        let phase = try? values.decode(String.self, forKey: .request_phase)
        coordinator_code = code.flatMap { Self.codes.contains($0) ? $0 : nil }
        request_phase = phase.flatMap { Self.phases.contains($0) ? $0 : nil }
    }
}

private struct MenuDiagnosticEvent: Codable {
    let at: Double
    let category: MenuDiagnosticKind
    let request: MenuRequestDiagnostic?
}

private func recordMenuDiagnostic(_ category: MenuDiagnosticKind, now: Date = Date(),
                                  request: MenuRequestDiagnostic? = nil,
                                  directory: URL = stateURL.deletingLastPathComponent()) {
    // The existing private client directory owns this small rolling history.
    // Refuse links, shared files, and unexpected ownership rather than repairing
    // their permissions. A logging failure must not prevent pool access.
    let directoryFD = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard directoryFD >= 0 else { return }
    defer { close(directoryFD) }
    var directoryStat = stat()
    guard fstat(directoryFD, &directoryStat) == 0, directoryStat.st_uid == getuid(),
          directoryStat.st_mode & 0o077 == 0 else { return }
    let fd = openat(directoryFD, "menu-diagnostics.json", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return }
    defer { close(fd) }
    var fileStat = stat()
    guard fstat(fd, &fileStat) == 0, fileStat.st_uid == getuid(),
          fileStat.st_mode & S_IFMT == S_IFREG, fileStat.st_mode & 0o077 == 0,
          fileStat.st_nlink == 1, fileStat.st_size <= 16_384 else { return }
    var bytes = [UInt8](repeating: 0, count: Int(fileStat.st_size))
    let count = bytes.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
    guard count == bytes.count else { return }
    var events = (try? JSONDecoder().decode([MenuDiagnosticEvent].self, from: Data(bytes))) ?? []
    events = Array(events.filter { $0.at.isFinite && $0.at > 0 }.suffix(63))
    let at = now.timeIntervalSince1970
    guard at.isFinite, at > 0 else { return }
    events.append(MenuDiagnosticEvent(at: at, category: category, request: request))
    guard let data = try? JSONEncoder().encode(events), data.count <= 16_384,
          lseek(fd, 0, SEEK_SET) == 0, ftruncate(fd, 0) == 0 else { return }
    _ = data.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
}

// Pipes are drained on a dedicated queue so a helper cannot block waiting for the
// menu to read. Neither credentials nor helper stderr are logged by this app.
private final class BoundedOutput: @unchecked Sendable {
    private let lock = NSLock()
    private var bytes = Data()
    private var overflow = false

    func append(_ data: Data) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if bytes.count + data.count > 1_048_576 { overflow = true; return false }
        bytes.append(data)
        return true
    }

    func result() throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        if overflow { throw BridgeFailure(message: "Pool response exceeded the supported size.", diagnostic: .helperResponseOversized) }
        return bytes
    }
}

private func helperConfiguration(configurationURL: URL? = nil) throws -> String {
    guard let url = configurationURL ?? Bundle.main.url(forResource: "helper", withExtension: "json") else {
        throw BridgeFailure(message: "Update Claude Swap with the setup command to enable pool controls.", diagnostic: .bootstrapError)
    }
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard attributes[.type] as? FileAttributeType == .typeRegular,
          (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
          let permissions = attributes[.posixPermissions] as? NSNumber,
          permissions.intValue & 0o022 == 0,
          let size = attributes[.size] as? NSNumber, size.intValue < 8192,
          let value = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
          value["version"] as? Int == 1,
          value["module"] as? String == "team_pool.menu_bridge",
          let python = value["python"] as? String,
          python.hasPrefix("/"), !python.contains("\0"),
          FileManager.default.isExecutableFile(atPath: python) else {
        throw BridgeFailure(message: "The installed pool helper needs repair. Run the setup command again.", diagnostic: .bootstrapError)
    }
    return python
}

private func helperTimeout(for action: String?) -> TimeInterval {
    // Native writes and OAuth exchange can include a full coordinator timeout.
    // The client separately bounds lock acquisition so this is not a queue wait.
    ["switch", "contribute-complete"].contains(action ?? "") ? 240 : 120
}

private func bridge(_ request: [String: Any], configurationURL: URL? = nil,
                    timeout: TimeInterval? = nil) throws -> [String: Any] {
    let python: String
    do { python = try helperConfiguration(configurationURL: configurationURL) }
    catch {
        throw BridgeFailure(message: "The installed pool helper needs repair. Run the setup command again.", diagnostic: .bootstrapError)
    }
    var input = try JSONSerialization.data(withJSONObject: request)
    input.append(0x0a)
    guard input.count <= 16_384 else { throw BridgeFailure(message: "The request is too large.") }
    let task = Process()
    let stdin = Pipe()
    let stdout = Pipe()
    let buffer = BoundedOutput()
    let exited = DispatchSemaphore(value: 0)
    let drained = DispatchGroup()
    task.executableURL = URL(fileURLWithPath: python)
    task.arguments = ["-I", "-m", "team_pool.menu_bridge"]
    task.standardInput = stdin
    task.standardOutput = stdout
    task.standardError = FileHandle.nullDevice
    var environment = ProcessInfo.processInfo.environment
    environment.removeValue(forKey: "ANTHROPIC_AUTH_TOKEN")
    environment.removeValue(forKey: "ANTHROPIC_BASE_URL")
    task.environment = environment
    task.terminationHandler = { _ in exited.signal() }
    do { try task.run() }
    catch { throw BridgeFailure(message: "The pool helper could not run. Run the setup command again.", diagnostic: .helperStartFailed) }
    defer {
        try? stdin.fileHandleForWriting.close()
        try? stdout.fileHandleForReading.close()
        if task.isRunning { kill(task.processIdentifier, SIGKILL) }
    }
    drained.enter()
    DispatchQueue.global(qos: .utility).async {
        defer { drained.leave() }
        while let data = try? stdout.fileHandleForReading.read(upToCount: 65_536), !data.isEmpty {
            if !buffer.append(data) { task.terminate(); break }
        }
    }
    do {
        try stdin.fileHandleForWriting.write(contentsOf: input)
        try stdin.fileHandleForWriting.close()
    } catch {
        task.terminate()
        throw BridgeFailure(message: "The pool helper could not receive the request.")
    }
    input.resetBytes(in: input.startIndex..<input.endIndex)
    if exited.wait(timeout: .now() + (timeout ?? helperTimeout(for: request["action"] as? String))) == .timedOut {
        task.terminate()
        if exited.wait(timeout: .now() + 2) == .timedOut { kill(task.processIdentifier, SIGKILL) }
        throw BridgeFailure(message: "The pool request timed out. Refresh status before retrying. An interrupted sign-in update may need recovery; do not resubmit an authorization code.", diagnostic: .helperTimeout)
    }
    guard drained.wait(timeout: .now() + 2) == .success else {
        throw BridgeFailure(message: "The pool helper did not finish its response.", diagnostic: .helperResponseInvalid)
    }
    let output = try buffer.result()
    guard let reply = try? JSONSerialization.jsonObject(with: output) as? [String: Any],
          let ok = reply["ok"] as? Bool else {
        throw BridgeFailure(message: "The pool helper returned an unreadable response. Run setup again if this continues.", diagnostic: .helperResponseInvalid)
    }
    guard ok, task.terminationStatus == 0 else {
        throw BridgeFailure(message: safeLabel(reply["error"]) ?? "The pool request did not complete.",
                            diagnostic: helperDiagnosticKind(reply["error_kind"]),
                            requestDiagnostic: MenuRequestDiagnostic(reply["error_diagnostic"]))
    }
    guard let result = reply["result"] as? [String: Any] else {
        throw BridgeFailure(message: "The pool helper returned an incomplete response.", diagnostic: .helperResponseInvalid)
    }
    return result
}

private let availabilityReasons = [
    "quarantined": "Needs account recovery",
    "refreshing": "Refreshing access",
    "unverified": "Account has not been verified",
    "token-expiring": "Waiting for access renewal",
    "quota-unavailable": "Usage is unavailable",
    "quota-stale": "Waiting for fresh usage",
    "quota-exhausted": "Quota threshold reached",
]

private func percentage(_ value: Any?) -> String {
    guard let value = value as? NSNumber,
          CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite,
          value.doubleValue >= 0 else { return "—" }
    return String(format: "%.0f%%", value.doubleValue)
}

private func quotaDisplay(_ usage: [String: Any], key: String, stale: Bool = false) -> String {
    // An explicit schema-2 null means the provider omitted the session meter.
    // Missing/invalid data is still unknown; neither case becomes zero usage.
    let label = key == "five_hour" && usage[key] is NSNull ? "Not reported" : percentage(usage[key])
    return stale ? "\(label) (stale)" : label
}

private func quotaSummary(_ usage: [String: Any], stale: Bool) -> String {
    let summary = "5h \(quotaDisplay(usage, key: "five_hour"))  ·  week \(quotaDisplay(usage, key: "seven_day"))"
    return stale ? "\(summary)  ·  stale" : summary
}

private func quotaIsStale(_ account: [String: Any], now: Date = Date()) -> Bool {
    guard account["usage"] is [String: Any] else { return false }
    // A failed catalog request changes connection status, not the age of the
    // last known quota. Its original timestamp continues to age normally.
    if account["reason"] as? String == "quota-stale" { return true }
    guard let fetched = timestamp(account["fetched"]) else { return true }
    let age = now.timeIntervalSince(fetched)
    return age < 0 || age > 300
}

private func quotaResetDisplay(_ account: [String: Any], key: String, now: Date = Date(),
                               locale: Locale = .current, timeZone: TimeZone = .current) -> String {
    guard let resets = account["reset_at"] as? [String: Any],
          let reset = timestamp(resets[key]), reset.timeIntervalSince1970 <= 253_402_300_799 else {
        return "Reset time not reported"
    }
    let absolute = DateFormatter()
    absolute.locale = locale
    absolute.timeZone = timeZone
    absolute.setLocalizedDateFormatFromTemplate("MMM d yyyy jm z")
    let date = absolute.string(from: reset)
    // Cached timestamps describe the provider's last response. Neither a past
    // reset nor a failed sign-in proves that its quota has replenished.
    if account["state"] as? String != "ready" || quotaIsStale(account, now: now) {
        return "Last reported reset \(date) (stale)"
    }
    if reset <= now {
        return "Reset time passed; awaiting updated usage · \(date)"
    }
    let relative = RelativeDateTimeFormatter()
    relative.locale = locale
    relative.unitsStyle = .full
    return "Resets \(relative.localizedString(for: reset, relativeTo: now)) · \(date)"
}

private func modelQuotaLimited(_ account: [String: Any]) -> Bool {
    account["selectable"] as? Bool == true && account["eligible"] as? Bool == false
        && account["reason"] as? String == "quota-exhausted"
}

private func accountSelectable(_ account: [String: Any], now: Date = Date()) -> Bool {
    guard account["selectable"] as? Bool == true,
          account["selection_reason"] is NSNull,
          account["state"] as? String == "ready",
          let expiry = timestamp(account["expires_at"]), expiry > now else { return false }
    return !quotaIsStale(account, now: now)
}

private func accountAvailability(_ account: [String: Any]) -> String {
    if account["selectable"] as? Bool == true {
        return modelQuotaLimited(account) ? "Manual selection available · model quota limited" : "Available"
    }
    let reason = account["selection_reason"] as? String
    return availabilityReasons[reason ?? ""] ?? "Currently unavailable"
}

private func catalogControlsEnabled(bridgeBusy: Bool, catalogFailed: Bool) -> Bool {
    !bridgeBusy && !catalogFailed
}

private func claudeAuthorizationURL(_ raw: Any?) -> URL? {
    guard let raw = raw as? String, raw.count <= 4096,
          let parts = URLComponents(string: raw), parts.scheme == "https",
          parts.host == "claude.com", parts.path == "/cai/oauth/authorize",
          parts.port == nil, parts.user == nil, parts.password == nil,
          parts.fragment == nil else { return nil }
    return parts.url
}

private func recoveryAccountID(_ receipt: [String: Any]?) -> String? {
    // An ordinary addition receives its new account ID only in its terminal
    // receipt. Recovery carries the target throughout authorization and retry.
    guard let receipt = receipt, let state = receipt["state"] as? String,
          !["added", "duplicate", "none"].contains(state) else { return nil }
    return receipt["account_id"] as? String
}

private func canBeginRecovery(_ accountID: String, receipt: [String: Any]?) -> Bool {
    switch receipt?["state"] as? String {
    case "submitted", "exchanging": return false
    case "pending": return recoveryAccountID(receipt) == accountID
    default: return true
    }
}

private func contributionNotice(_ value: [String: Any]) -> String {
    let recovering = recoveryAccountID(value) != nil
    let operation = recovering ? "Account recovery" : "Account addition"
    let retry = recovering ? "reconnect this account again" : "start a new account addition"
    let messages = [
        "added": "Account added to the shared pool",
        "recovered": "Account reconnected to the shared pool; this Mac’s assigned account is unchanged",
        "duplicate": "That account is already in the shared pool",
        "pending": "\(operation) is awaiting authorization",
        "exchanging": "Authorization is being checked",
        "uncertain": "\(operation) outcome is uncertain. Check its status or start a fresh authorization; do not reuse the code.",
        "cancelled": "\(operation) cancelled",
        "expired": "Authorization expired; \(retry)",
        "failed": "Authorization failed; \(retry)",
        "none": "No account authorization is pending",
    ]
    return messages[value["state"] as? String ?? ""] ?? "\(operation) status updated"
}

private final class MenuRefreshSchedule {
    private let timer: Timer
    private let notifications: NotificationCenter
    private var wakeObserver: NSObjectProtocol?

    init(interval: TimeInterval = 15,
         notifications: NotificationCenter = NSWorkspace.shared.notificationCenter,
         refresh: @escaping (Bool) -> Void) {
        self.notifications = notifications
        timer = Timer(timeInterval: interval, repeats: true) { _ in refresh(false) }
        // A default-mode timer pauses while the account menu is open. Keep
        // checking in AppKit's tracking modes as well as its normal run loop.
        RunLoop.main.add(timer, forMode: .common)
        wakeObserver = notifications.addObserver(forName: NSWorkspace.didWakeNotification,
            object: nil, queue: .main) { _ in refresh(true) }
    }

    deinit {
        timer.invalidate()
        if let observer = wakeObserver { notifications.removeObserver(observer) }
    }
}

private func reconcileMenu(_ menu: NSMenu, with desired: NSMenu) {
    // Updating a visible menu must not detach the account submenu the person
    // is reading. Match semantic rows, update their contents, and only insert
    // or remove rows whose presence actually changed.
    func key(_ row: NSMenuItem) -> String {
        row.identifier?.rawValue ?? (row.isSeparatorItem ? "separator" : "label:\(row.title)")
    }
    var existing = Dictionary(grouping: menu.items, by: key)
    var rows: [NSMenuItem] = []
    for replacement in desired.items {
        let identity = key(replacement)
        if let row = existing[identity]?.first {
            existing[identity]?.removeFirst()
            row.title = replacement.title
            row.toolTip = replacement.toolTip
            row.state = replacement.state
            row.isEnabled = replacement.isEnabled
            row.action = replacement.action
            row.target = replacement.target
            row.representedObject = replacement.representedObject
            if let submenu = row.submenu, let nextSubmenu = replacement.submenu {
                reconcileMenu(submenu, with: nextSubmenu)
            } else if row.submenu !== replacement.submenu {
                let submenu = replacement.submenu
                replacement.submenu = nil
                row.submenu = submenu
            }
            rows.append(row)
        } else {
            desired.removeItem(replacement)
            rows.append(replacement)
        }
    }
    let retained = Set(rows.map(ObjectIdentifier.init))
    for row in menu.items where !retained.contains(ObjectIdentifier(row)) { menu.removeItem(row) }
    for (index, row) in rows.enumerated() {
        if index < menu.numberOfItems && menu.item(at: index) === row { continue }
        if row.menu === menu { menu.removeItem(row) }
        menu.insertItem(row, at: index)
    }
    menu.autoenablesItems = desired.autoenablesItems
}

final class StatusApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var item: NSStatusItem!
    private var refreshSchedule: MenuRefreshSchedule?
    private var renderTarget: NSMenu?
    private var refreshing = false
    private var bridgeBusy = false
    private var current = PoolStatus()
    private var catalog: [String: Any]?
    private var lastCatalogAttempt = Date.distantPast
    private var catalogError: String?
    private var notice: String?
    private var operation: String?
    private var contribution: [String: Any]?
    private var enteringCode = false
    private var localRevision = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "Claude Swap"
        item.button?.imagePosition = .imageLeading
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        render()
        refreshLocal()
        refreshPool()
        refreshSchedule = MenuRefreshSchedule { [weak self] woke in
            guard let self = self else { return }
            // Sleeping can make the last catalog obsolete while the normal
            // throttle still considers its attempt recent. Refresh on wake;
            // an in-flight write or authorization continues to own its guard.
            if woke { self.lastCatalogAttempt = .distantPast }
            self.refreshLocal()
            self.refreshPool(force: woke)
        }
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshLocal()
        refreshPool()
    }

    private func refreshLocal() {
        guard !refreshing else { return }
        refreshing = true
        let revision = localRevision
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let value = readStatus()
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.refreshing = false
                guard revision == self.localRevision else {
                    self.refreshLocal()
                    return
                }
                self.current = value
                // In-flight requests own their receipt until the next local read.
                if !self.bridgeBusy { self.contribution = value.contribution }
                self.render()
            }
        }
    }

    private func request(_ action: String, fields: [String: Any] = [:],
                         progress: String, completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard !bridgeBusy else { return }
        bridgeBusy = true
        operation = progress
        render()
        var payload = fields
        payload["action"] = action
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result: Result<[String: Any], Error>
            do { result = .success(try bridge(payload)) }
            catch { result = .failure(error) }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.bridgeBusy = false
                self.operation = nil
                completion(result)
                self.render()
            }
        }
    }

    private func message(_ error: Error) -> String {
        (error as? BridgeFailure)?.message ?? "The pool helper could not run. Run the setup command again."
    }

    private func refreshPool(force: Bool = false) {
        guard !bridgeBusy, !enteringCode,
              Date().timeIntervalSince(lastCatalogAttempt) >= (force ? 3 : 60) else { return }
        lastCatalogAttempt = Date()
        request("list", progress: "Refreshing shared pool…") { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success(let value):
                if self.catalogError != nil { recordMenuDiagnostic(.recovered) }
                else if self.catalog == nil { recordMenuDiagnostic(.loaded) }
                self.catalog = value
                self.catalogError = nil
            case .failure(let error):
                let failure = error as? BridgeFailure
                recordMenuDiagnostic(failure?.diagnostic ?? .helperStartFailed,
                                     request: failure?.requestDiagnostic)
                self.catalogError = self.message(error)
            }
        }
    }

    @objc private func refresh() {
        refreshLocal()
        refreshPool(force: true)
    }

    private func line(_ text: String, tooltip: String? = nil, id: String? = nil, in menu: NSMenu? = nil) {
        let row = NSMenuItem(title: text, action: nil, keyEquivalent: "")
        row.isEnabled = false
        row.toolTip = tooltip
        row.identifier = NSUserInterfaceItemIdentifier("label:\(id ?? text)")
        (menu ?? renderTarget ?? item.menu)?.addItem(row)
    }

    private func action(_ title: String, _ selector: Selector, enabled: Bool = true,
                        value: Any? = nil, in menu: NSMenu? = nil) {
        let row = NSMenuItem(title: title, action: selector, keyEquivalent: "")
        row.target = self
        row.isEnabled = enabled
        row.representedObject = value
        row.identifier = NSUserInterfaceItemIdentifier("action:\(NSStringFromSelector(selector))")
        (menu ?? renderTarget ?? item.menu)?.addItem(row)
    }

    private func render() {
        guard let currentMenu = item.menu else { return }
        let menu = NSMenu()
        menu.autoenablesItems = false
        renderTarget = menu
        defer {
            renderTarget = nil
            reconcileMenu(currentMenu, with: menu)
        }
        let attention = current.needsAttention || catalogError != nil
        item.button?.image = NSImage(systemSymbolName: attention
            ? "exclamationmark.circle" : "arrow.triangle.2.circlepath", accessibilityDescription: current.heading)
        item.button?.image?.isTemplate = true
        item.button?.toolTip = current.heading
        line(current.heading, id: "heading")
        line(current.detail, id: "detail")
        if let account = current.account { line("This Mac: \(account)", id: "assignment") }
        if let operation = operation { line(operation, id: "operation") }
        if let notice = notice { line(notice, id: "notice") }
        menu.addItem(.separator())
        if let error = catalogError {
            line(catalog == nil ? "Pool could not be loaded" : "Showing last known pool — refresh failed")
            line(error)
        }
        if let catalog = catalog, let accounts = catalog["accounts"] as? [[String: Any]] {
            let selected = current.accountID
            let controlsEnabled = catalogControlsEnabled(bridgeBusy: bridgeBusy, catalogFailed: catalogError != nil)
            line("Shared accounts · % used")
            if accounts.isEmpty { line("No accounts in the pool yet") }
            for account in accounts {
                guard let id = account["id"] as? String,
                      let details = account["account"] as? [String: Any] else { continue }
                let email = safeLabel(details["emailAddress"]) ?? "Subscription account"
                let usage = account["usage"] as? [String: Any] ?? [:]
                let selectable = accountSelectable(account)
                let modelLimited = modelQuotaLimited(account)
                let isCurrent = id == selected
                let reason = account["reason"] as? String
                let staleUsage = quotaIsStale(account)
                let available = accountAvailability(account)
                let warning = modelLimited ? "  ·  Model quota limit" : ""
                let row = NSMenuItem(title: "\(email)  ·  \(quotaSummary(usage, stale: staleUsage))\(warning)",
                                     action: nil, keyEquivalent: "")
                row.identifier = NSUserInterfaceItemIdentifier("account:\(id)")
                row.state = isCurrent ? .on : .off
                row.toolTip = "\(isCurrent ? "Assigned to this Mac. " : "")\(available)"
                let detail = NSMenu()
                detail.autoenablesItems = false
                line(email, in: detail)
                if let plan = safeLabel(details["subscriptionType"]) { line("Plan: \(plan)", in: detail) }
                line("5-hour usage: \(quotaDisplay(usage, key: "five_hour", stale: staleUsage))", id: "five_hour", in: detail)
                line(quotaResetDisplay(account, key: "five_hour"), id: "reset:five_hour", in: detail)
                if usage["five_hour"] is NSNull { line("Claude did not report a 5-hour meter", in: detail) }
                line("Weekly usage: \(quotaDisplay(usage, key: "seven_day", stale: staleUsage))", id: "seven_day", in: detail)
                line(quotaResetDisplay(account, key: "seven_day"), id: "reset:seven_day", in: detail)
                for key in usage.keys.sorted() where key != "five_hour" && key != "seven_day" {
                    let label = key.replacingOccurrences(of: "seven_day_", with: "Weekly ")
                        .replacingOccurrences(of: "weekly_scoped:", with: "Weekly ")
                    line("\(String(label.prefix(80))): \(quotaDisplay(usage, key: key, stale: staleUsage))", id: key, in: detail)
                    line(quotaResetDisplay(account, key: key), id: "reset:\(key)", in: detail)
                }
                line(available, id: "availability", in: detail)
                if modelLimited {
                    line("One or more model-specific quotas reached the threshold", in: detail)
                    line("Other models may still have quota", in: detail)
                    line("Automatic switching may later choose a fully eligible account", in: detail)
                }
                if let fetched = timestamp(account["fetched"]) {
                    let relative = RelativeDateTimeFormatter()
                    line("Usage checked \(relative.localizedString(for: fetched, relativeTo: Date()))", id: "usage-checked", in: detail)
                }
                detail.addItem(.separator())
                action(isCurrent ? "Assigned to this Mac" : "Switch This Mac to This Account",
                       #selector(switchAccount(_:)), enabled: current.canSwitch && selectable && !isCurrent && controlsEnabled,
                       value: id, in: detail)
                if reason == "quarantined" {
                    action("Reconnect Account…", #selector(reconnectAccount(_:)),
                           enabled: controlsEnabled && !enteringCode
                               && canBeginRecovery(id, receipt: contribution),
                           value: ["account_id": id, "email": email], in: detail)
                }
                row.submenu = detail
                menu.addItem(row)
            }
            if let threshold = catalog["threshold"] { line("Automatic switching threshold: \(percentage(threshold))") }
            if let checked = timestamp(catalog["catalog_at"]) {
                let relative = RelativeDateTimeFormatter()
                line("Pool checked \(relative.localizedString(for: checked, relativeTo: Date()))", id: "pool-checked")
            }
        } else if catalogError == nil { line("Loading shared accounts…") }
        menu.addItem(.separator())
        let contributionState = contribution?["state"] as? String ?? "none"
        let recoveryID = recoveryAccountID(contribution)
        let authorizationKind = recoveryID == nil ? "Account Addition" : "Account Recovery"
        if contributionState == "pending" {
            line("\(authorizationKind): awaiting Claude authorization")
            if let id = recoveryID { line("Reconnect: \(accountLabel(id))") }
            action("Enter Authorization Code…", #selector(enterAuthorizationCode), enabled: !bridgeBusy && !enteringCode)
            action("Check \(authorizationKind)", #selector(checkContribution), enabled: !bridgeBusy)
            action("Cancel \(authorizationKind)", #selector(cancelContribution), enabled: !bridgeBusy)
        } else if ["submitted", "exchanging", "uncertain"].contains(contributionState) {
            line(contributionState == "uncertain" ? "\(authorizationKind): outcome uncertain" : "\(authorizationKind): checking authorization")
            if let id = recoveryID { line("Reconnect: \(accountLabel(id))") }
            action("Check \(authorizationKind)", #selector(checkContribution), enabled: !bridgeBusy)
            if contributionState == "uncertain" {
                line("Do not reuse the previous authorization code")
                if let id = recoveryID {
                    action("Restart Account Recovery…", #selector(reconnectAccount(_:)), enabled: !bridgeBusy && !enteringCode,
                           value: ["account_id": id, "email": accountLabel(id)])
                    action("Add Account to Shared Pool…", #selector(addAccount), enabled: !bridgeBusy && !enteringCode)
                } else {
                    action("Start New Account Authorization…", #selector(addAccount), enabled: !bridgeBusy && !enteringCode)
                }
            }
        } else {
            action("Add Account to Shared Pool…", #selector(addAccount), enabled: !bridgeBusy && !enteringCode)
        }
        menu.addItem(.separator())
        if let synced = current.syncedAt {
            let relative = RelativeDateTimeFormatter()
            line("This Mac synced \(relative.localizedString(for: synced, relativeTo: Date()))", id: "mac-synced")
        }
        action("Refresh Pool and Status", #selector(refresh), enabled: !bridgeBusy)
        action("Shared Pool Setup Guide…", #selector(openGuide))
        action("Quit Menu Bar", #selector(quit), enabled: !bridgeBusy && !enteringCode)
    }

    @objc private func switchAccount(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, current.canSwitch, !bridgeBusy else { return }
        notice = nil
        request("switch", fields: ["account_id": id], progress: "Switching this Mac…") { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success(let value):
                self.localRevision += 1
                self.current.accountID = value["account_id"] as? String
                self.current.account = safeLabel(value["account_email"])
                self.current.expiresAt = timestamp(value["expires_at"])
                let modelLimited = value["state"] as? String == "degraded"
                    && value["reason"] as? String == "quota_exhausted"
                self.current.canSwitch = (value["state"] as? String == "active" || modelLimited)
                    && value["write_recovery_pending"] as? Bool != true
                    && value["credential_expired"] as? Bool != true
                self.notice = modelLimited
                    ? "This Mac switched; model quotas still apply. Automatic switching may choose another account later."
                    : "This Mac switched; automatic switching remains active"
            case .failure(let error): self.notice = self.message(error)
            }
            self.refreshLocal()
            self.lastCatalogAttempt = .distantPast
            self.refreshPool(force: true)
        }
    }

    @objc private func addAccount() {
        startAuthorization()
    }

    private func accountLabel(_ id: String) -> String {
        let accounts = catalog?["accounts"] as? [[String: Any]] ?? []
        let account = accounts.first { $0["id"] as? String == id }
        return safeLabel((account?["account"] as? [String: Any])?["emailAddress"]) ?? "the selected Claude account"
    }

    @objc private func reconnectAccount(_ sender: NSMenuItem) {
        guard let target = sender.representedObject as? [String: String],
              let id = target["account_id"], canBeginRecovery(id, receipt: contribution) else { return }
        startAuthorization(accountID: id, email: safeLabel(target["email"]) ?? accountLabel(id))
    }

    private func startAuthorization(accountID: String? = nil, email: String? = nil) {
        guard !bridgeBusy, !enteringCode else { return }
        let recovering = accountID != nil
        let alert = NSAlert()
        if recovering {
            let label = email ?? "the selected Claude account"
            alert.messageText = "Reconnect \(label)?"
            alert.informativeText = "Sign in as \(label) to restore its authorization for the whole team’s shared pool. This does not switch the account currently assigned to this Mac."
        } else {
            alert.messageText = "Add a subscription account to the shared pool?"
            alert.informativeText = "Sign into the Claude account you want to share. Team devices will be able to use its subscription quota and account permissions."
        }
        if contribution?["state"] as? String == "uncertain" {
            alert.informativeText += " The previous attempt had an uncertain outcome. Start a fresh authorization and use only its new code."
        }
        alert.addButton(withTitle: "Continue to Claude")
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        notice = nil
        let fields: [String: Any] = accountID.map { ["account_id": $0] } ?? [:]
        request(recovering ? "recover-start" : "contribute-start", fields: fields,
                progress: recovering ? "Starting account recovery…" : "Starting account authorization…") { [weak self] result in
            guard let self = self else { return }
            self.localRevision += 1
            switch result {
            case .success(let value):
                self.contribution = value
                if value["state"] as? String == "pending" {
                    guard let url = claudeAuthorizationURL(value["authorization_url"]) else {
                        self.notice = "Claude returned an unrecognized sign-in URL. Cancel this authorization and try again."
                        return
                    }
                    self.notice = NSWorkspace.shared.open(url)
                        ? "Complete Claude sign-in, then choose Enter Authorization Code…"
                        : "Could not open Claude sign-in. Cancel this authorization and try again."
                } else { self.updateContributionNotice(value) }
            case .failure(let error): self.notice = self.message(error); self.refreshLocal()
            }
        }
    }

    @objc private func enterAuthorizationCode() {
        guard !bridgeBusy, !enteringCode,
              contribution?["state"] as? String == "pending",
              let id = contribution?["contribution_id"] as? String else { return }
        enteringCode = true
        let recoveryID = recoveryAccountID(contribution)
        let alert = NSAlert()
        alert.messageText = recoveryID.map { "Finish reconnecting \(accountLabel($0))" } ?? "Finish adding your Claude account"
        alert.informativeText = "Paste the complete authorization code from Claude, including #state. The code is hidden and sent directly to the shared coordinator."
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 420, height: 24))
        field.placeholderString = "Complete authorization code"
        field.maximumNumberOfLines = 1
        alert.accessoryView = field
        alert.addButton(withTitle: recoveryID == nil ? "Add Account" : "Reconnect Account")
        alert.addButton(withTitle: "Later")
        alert.window.initialFirstResponder = field
        NSApp.activate(ignoringOtherApps: true)
        let accepted = alert.runModal() == .alertFirstButtonReturn
        var code = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        field.stringValue = ""
        enteringCode = false
        guard accepted else { code = ""; render(); return }
        guard !code.isEmpty, code.utf8.count <= 4225 else {
            notice = "Paste the complete code from Claude. No code was submitted."
            code = ""
            render()
            return
        }
        request("contribute-complete", fields: ["contribution_id": id, "code": code],
                progress: recoveryID == nil ? "Adding account to shared pool…" : "Reconnecting account to shared pool…") { [weak self] result in
            guard let self = self else { return }
            self.localRevision += 1
            switch result {
            case .success(let value): self.contribution = value; self.updateContributionNotice(value)
            case .failure(let error):
                // Submission can succeed even if its response is lost. Do not
                // offer resubmission until a coordinator status check resolves it.
                self.contribution = ["contribution_id": id, "state": "submitted"]
                if let target = recoveryID { self.contribution?["account_id"] = target }
                self.notice = self.message(error)
            }
            self.refreshLocal()
            self.lastCatalogAttempt = .distantPast
            self.refreshPool(force: true)
        }
        code = ""
    }

    private func updateContributionNotice(_ value: [String: Any]) {
        notice = contributionNotice(value)
    }

    @objc private func checkContribution() { inspectContribution(cancel: false) }
    @objc private func cancelContribution() { inspectContribution(cancel: true) }

    private func inspectContribution(cancel: Bool) {
        let progress = recoveryAccountID(contribution) == nil ? "Checking account addition…" : "Checking account recovery…"
        request(cancel ? "contribute-cancel" : "contribute-status", progress: progress) { [weak self] result in
            guard let self = self else { return }
            self.localRevision += 1
            switch result {
            case .success(let value): self.contribution = value; self.updateContributionNotice(value)
            case .failure(let error): self.notice = self.message(error)
            }
            self.refreshLocal()
            self.lastCatalogAttempt = .distantPast
            self.refreshPool(force: true)
        }
    }

    @objc private func openGuide() {
        NSWorkspace.shared.open(URL(string: "https://github.com/Paradigm-Study/claude-desktop-swap/blob/codex/team-pool/docs/share-org-setup.md")!)
    }

    @objc private func quit() { NSApp.terminate(nil) }
}

let delegate = StatusApp()
let application = NSApplication.shared
application.delegate = delegate
application.run()
