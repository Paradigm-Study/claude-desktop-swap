"""Installer must leave unrelated apps and LaunchAgents untouched."""
import importlib.util
import json
from pathlib import Path
import plistlib
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "status_installer", Path(__file__).resolve().parents[1] / "scripts/install_team_status.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class StatusInstallerOwnershipTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.app, self.agent = installer.paths(self.home)

    def test_install_refuses_unrecognized_app_before_build_or_service_access(self):
        self.app.mkdir(parents=True)
        sentinel = self.app / "unrelated-user-file"
        sentinel.write_text("keep")
        with patch.object(installer, "build_bundle") as build, patch.object(installer, "launchctl") as ctl:
            with self.assertRaisesRegex(installer.InstallError, "unrecognized app"):
                installer.install(self.home)
        build.assert_not_called()
        ctl.assert_not_called()
        self.assertEqual(sentinel.read_text(), "keep")

    def test_uninstall_refuses_launch_agent_with_different_command(self):
        self.agent.parent.mkdir(parents=True)
        original = plistlib.dumps({**installer.specification(self.app), "ProgramArguments": ["/unrelated"]})
        self.agent.write_bytes(original)
        with patch.object(installer, "launchctl") as ctl:
            with self.assertRaisesRegex(installer.InstallError, "unrecognized LaunchAgent"):
                installer.uninstall(self.home)
        ctl.assert_not_called()
        self.assertEqual(self.agent.read_bytes(), original)

    def test_uninstall_refuses_symlink_even_to_expected_launch_agent(self):
        self.agent.parent.mkdir(parents=True)
        target = self.home / "other.plist"
        target.write_bytes(plistlib.dumps(installer.specification(self.app)))
        self.agent.symlink_to(target)
        with patch.object(installer, "launchctl") as ctl:
            with self.assertRaises(installer.InstallError):
                installer.uninstall(self.home)
        ctl.assert_not_called()
        self.assertTrue(self.agent.is_symlink())
        self.assertTrue(target.exists())

    def test_uninstall_does_not_stop_unowned_loaded_service(self):
        with patch.object(installer, "loaded", return_value=True), patch.object(installer, "stop") as stop:
            self.assertEqual(installer.uninstall(self.home), {"installed": False})
        stop.assert_not_called()

    def bundle(self, helper=None):
        resources = self.app / "Contents/Resources"
        resources.mkdir(parents=True)
        binary = self.app / "Contents/MacOS" / installer.EXECUTABLE
        binary.parent.mkdir()
        binary.write_text("fixture")
        (resources / "claude-swap-status.json").write_text(json.dumps(installer.MARKER))
        (self.app / "Contents/Info.plist").write_bytes(plistlib.dumps({
            "CFBundleIdentifier": installer.LABEL, "CFBundleExecutable": installer.EXECUTABLE}))
        if helper is not None:
            (resources / "helper.json").write_text(json.dumps(helper))

    def test_existing_read_only_bundle_is_recognized_for_upgrade(self):
        self.bundle()
        installer.verify_app(self.app)

    def test_old_owned_helper_path_can_be_repaired_when_runtime_is_gone(self):
        self.bundle({"python": "/retired-release/bin/python", "module": installer.HELPER_MODULE, "version": 1})
        installer.verify_app(self.app)

    def test_unknown_helper_module_is_rejected_before_service_changes(self):
        self.bundle({"python": sys.executable, "module": "unrelated.module", "version": 1})
        with patch.object(installer, "launchctl") as ctl:
            with self.assertRaisesRegex(installer.InstallError, "unrecognized app"):
                installer.install(self.home)
        ctl.assert_not_called()

    def test_writable_helper_is_rejected(self):
        self.bundle({"python": sys.executable, "module": installer.HELPER_MODULE, "version": 1})
        (self.app / "Contents/Resources/helper.json").chmod(0o666)
        with self.assertRaisesRegex(installer.InstallError, "unrecognized app"):
            installer.verify_app(self.app)

    def test_helper_preserves_virtualenv_python_path(self):
        executable = self.home / "fixture-python"
        executable.write_text("#!/bin/sh\nexit 0\n")
        executable.chmod(0o700)
        runtime = self.home / "release/venv/bin/python"
        runtime.parent.mkdir(parents=True)
        runtime.symlink_to(executable)
        self.assertEqual(installer.helper_specification(runtime), {
            "python": str(runtime), "module": installer.HELPER_MODULE, "version": 1})

    def test_build_records_private_runtime_configuration_before_signing(self):
        executable = self.home / "fixture-python"
        executable.write_text("#!/bin/sh\nexit 0\n")
        executable.chmod(0o700)
        destination = self.home / "New.app"
        with patch.object(installer.sys, "executable", str(executable)), \
             patch.object(installer.subprocess, "run") as run:
            installer.build_bundle(destination)
        path = destination / "Contents/Resources/helper.json"
        self.assertEqual(json.loads(path.read_text()), installer.helper_specification(executable))
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(run.call_args_list[-1].args[0][0], "/usr/bin/codesign")

    def test_group_or_world_writable_runtime_is_rejected(self):
        executable = self.home / "fixture-python"
        executable.write_text("#!/bin/sh\nexit 0\n")
        for mode in (0o770, 0o702):
            with self.subTest(mode=oct(mode)):
                executable.chmod(mode)
                with self.assertRaisesRegex(installer.InstallError, "persistent Claude Swap Python runtime"):
                    installer.helper_specification(executable)

    def test_failed_menu_start_restores_previous_app_and_launch_agent(self):
        self.bundle()
        original_binary = self.app / "Contents/MacOS" / installer.EXECUTABLE
        self.agent.parent.mkdir(parents=True)
        original = plistlib.dumps(installer.specification(self.app))
        self.agent.write_bytes(original)

        def build(destination):
            destination.mkdir(parents=True)
            (destination / "new-version").write_text("staged")

        def ctl(*args):
            return subprocess.CompletedProcess(args, 1 if args[0] == "bootstrap" else 0)

        with patch.object(installer, "build_bundle", side_effect=build), \
             patch.object(installer, "loaded", return_value=False), \
             patch.object(installer, "stop"), patch.object(installer, "launchctl", side_effect=ctl):
            with self.assertRaisesRegex(installer.InstallError, "Could not start"):
                installer.install(self.home)
        self.assertEqual(original_binary.read_text(), "fixture")
        self.assertEqual(self.agent.read_bytes(), original)
        self.assertFalse((self.app / "new-version").exists())


@unittest.skipUnless(sys.platform == "darwin", "AppKit bridge integration requires macOS")
class NativeMenuBridgeTests(unittest.TestCase):
    """Run the compiled Swift transport against a fake helper, without opening UI."""

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix="claude-menu-contract-")
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.root = Path(cls.temporary.name)
        source = installer.SOURCE.read_text().split("let delegate = StatusApp()", 1)[0]
        harness = r'''
let command = CommandLine.arguments[1]
if command == "format" {
    precondition(percentage(32.3) == "32%")
    precondition(percentage(true) == "—")
    precondition(percentage(Double.nan) == "—")
    let absentMeter: [String: Any] = ["five_hour": NSNull(), "seven_day": 11]
    precondition(quotaDisplay(absentMeter, key: "five_hour") == "Not reported")
    precondition(quotaDisplay(absentMeter, key: "seven_day") == "11%")
    precondition(quotaDisplay(["five_hour": 0], key: "five_hour") == "0%")
    precondition(quotaDisplay([:], key: "five_hour") == "—")
    precondition(quotaDisplay(["five_hour": 100], key: "five_hour", stale: true) == "100% (stale)")
    precondition(quotaSummary(["five_hour": 100, "seven_day": 100], stale: true).hasSuffix("stale"))
    precondition(!quotaSummary(absentMeter, stale: false).contains("0%"))
    let quotaNow = Date(timeIntervalSince1970: 1000)
    precondition(quotaIsStale(["usage": absentMeter, "fetched": 699, "reason": "quarantined"], now: quotaNow))
    precondition(quotaIsStale(["usage": absentMeter, "fetched": 1001], now: quotaNow))
    precondition(quotaIsStale(["usage": absentMeter], now: quotaNow))
    precondition(!quotaIsStale(["usage": absentMeter, "fetched": 999], now: quotaNow))
    // Losing the catalog connection does not invalidate a recently fetched quota.
    let cachedAccount: [String: Any] = ["usage": absentMeter, "fetched": 999]
    precondition(!quotaIsStale(cachedAccount, now: quotaNow))
    precondition(!catalogControlsEnabled(bridgeBusy: false, catalogFailed: true))
    precondition(quotaIsStale(cachedAccount, now: quotaNow.addingTimeInterval(300)))
    precondition(quotaIsStale(["usage": absentMeter, "fetched": 999, "reason": "quota-stale"], now: quotaNow))
    precondition(catalogControlsEnabled(bridgeBusy: false, catalogFailed: false))
    precondition(!catalogControlsEnabled(bridgeBusy: true, catalogFailed: false))
    var limited: [String: Any] = ["selectable": true, "selection_reason": NSNull(),
        "eligible": false, "reason": "quota-exhausted", "state": "ready",
        "usage": ["five_hour": 10, "seven_day": 10, "seven_day_opus": 100],
        "fetched": 999, "expires_at": 2000]
    precondition(modelQuotaLimited(limited))
    precondition(accountSelectable(limited, now: quotaNow))
    precondition(accountAvailability(limited).contains("model quota limited"))
    limited["selectable"] = false
    limited["selection_reason"] = "quota-exhausted"
    precondition(!accountSelectable(limited, now: quotaNow))
    precondition(!modelQuotaLimited(limited))
    limited["selectable"] = true
    limited["selection_reason"] = NSNull()
    limited["fetched"] = 699
    precondition(!accountSelectable(limited, now: quotaNow))
    limited["fetched"] = 999
    limited["expires_at"] = 1000
    precondition(!accountSelectable(limited, now: quotaNow))
    limited["expires_at"] = 2000
    limited["state"] = "quarantined"
    precondition(!accountSelectable(limited, now: quotaNow))
    precondition(helperTimeout(for: "list") == 120)
    precondition(helperTimeout(for: "switch") == 240)
    precondition(helperTimeout(for: "contribute-complete") == 240)
    precondition(claudeAuthorizationURL("https://claude.com/cai/oauth/authorize?state=test") != nil)
    precondition(claudeAuthorizationURL("https://claude.com.evil.test/cai/oauth/authorize") == nil)
    precondition(claudeAuthorizationURL("https://evil.test@claude.com/cai/oauth/authorize") == nil)
    precondition(claudeAuthorizationURL("https://claude.com/cai/oauth/authorize#fragment") == nil)
    print("format-ok")
} else if command == "quota-resets" {
    let now = ISO8601DateFormatter().date(from: "2026-11-25T20:00:00Z")!
    let us = Locale(identifier: "en_US_POSIX")
    let pacific = TimeZone(identifier: "America/Los_Angeles")!
    var account: [String: Any] = ["state": "ready", "fetched": now.timeIntervalSince1970 - 1,
        "expires_at": now.timeIntervalSince1970 + 500,
        "usage": ["five_hour": 20, "seven_day": 50, "weekly_scoped:model": 98],
        "reset_at": ["five_hour": now.timeIntervalSince1970 + 3600,
                     "seven_day": now.timeIntervalSince1970 + 7 * 86400,
                     "weekly_scoped:model": NSNull()]]
    func display(_ key: String = "five_hour", zone: TimeZone = pacific) -> String {
        quotaResetDisplay(account, key: key, now: now, locale: us, timeZone: zone)
    }
    let future = display().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    precondition(future.hasPrefix("Resets in 1 hour · "))
    precondition(future.contains("Nov 25, 2026") && future.contains("1:00 PM PST"))
    let tokyo = display(zone: TimeZone(identifier: "Asia/Tokyo")!)
    precondition(tokyo.contains("Nov 26, 2026") && tokyo != future)
    precondition(display("seven_day").contains("Dec 2, 2026"))
    precondition(display("weekly_scoped:model") == "Reset time not reported")
    precondition(display("missing") == "Reset time not reported")
    account["reset_at"] = ["five_hour": now.timeIntervalSince1970 - 1]
    precondition(display().hasPrefix("Reset time passed; awaiting updated usage · "))
    account["reset_at"] = ["five_hour": now.timeIntervalSince1970]
    precondition(display().hasPrefix("Reset time passed; awaiting updated usage · "))
    account["reset_at"] = ["five_hour": now.timeIntervalSince1970 + 3600]
    account["fetched"] = now.timeIntervalSince1970 - 301
    precondition(display().hasPrefix("Last reported reset ") && display().hasSuffix("(stale)"))
    precondition(!display().contains("in 1 hour"))
    account["fetched"] = now.timeIntervalSince1970 - 1
    for state in ["quarantined", "refreshing"] {
        account["state"] = state
        precondition(display().hasPrefix("Last reported reset ") && display().hasSuffix("(stale)"))
    }
    account["state"] = "ready"
    for bad: Any in [NSNull(), true, false, -1, 0, Double.nan, Double.infinity,
                     253_402_300_800.0, "2026-11-25T21:00:00Z"] {
        account["reset_at"] = ["five_hour": bad]
        precondition(display() == "Reset time not reported")
    }
    account.removeValue(forKey: "reset_at")
    // Credential expiry is present, but is never substituted for quota reset.
    precondition(display() == "Reset time not reported")
    print("quota-resets-ok")
} else if command == "menu-reconcile" {
    final class ObservedMenu: NSMenu {
        var detached: [NSMenuItem] = []
        override func removeItem(_ item: NSMenuItem) {
            detached.append(item)
            super.removeItem(item)
        }
    }
    func row(_ id: String, _ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.identifier = NSUserInterfaceItemIdentifier(id)
        return item
    }
    let menu = ObservedMenu()
    let heading = row("heading", "Active")
    let account = row("account:a", "Account A · week 10%")
    let removedAccount = row("account:b", "Account B")
    let detail = ObservedMenu()
    let usage = row("usage", "Weekly usage: 10%")
    let switchAction = row("action:switch", "Switch account")
    switchAction.action = NSSelectorFromString("switchAccount:")
    switchAction.representedObject = "a"
    switchAction.isEnabled = true
    detail.addItem(usage)
    detail.addItem(switchAction)
    account.submenu = detail
    menu.addItem(heading)
    menu.addItem(account)
    menu.addItem(removedAccount)

    let desired = NSMenu()
    desired.autoenablesItems = false
    desired.addItem(row("heading", "Refreshing"))
    desired.addItem(row("operation", "Refreshing pool…"))
    let nextAccount = row("account:a", "Account A · week 12%")
    nextAccount.state = .on
    let nextDetail = NSMenu()
    nextDetail.autoenablesItems = false
    nextDetail.addItem(row("usage", "Weekly usage: 12%"))
    nextDetail.addItem(row("model", "Model usage: 98%"))
    let nextSwitch = row("action:switch", "Assigned to this Mac")
    nextSwitch.action = NSSelectorFromString("switchAccount:")
    nextSwitch.isEnabled = false
    nextSwitch.representedObject = "a"
    nextDetail.addItem(nextSwitch)
    nextAccount.submenu = nextDetail
    desired.addItem(nextAccount)
    reconcileMenu(menu, with: desired)
    precondition(menu.numberOfItems == 3 && menu.item(at: 2) === account)
    precondition(account.menu === menu && account.submenu === detail)
    precondition(account.title == "Account A · week 12%" && account.state == .on)
    precondition(heading.title == "Refreshing")
    precondition(detail.item(at: 0) === usage && usage.title == "Weekly usage: 12%")
    precondition(detail.item(at: 2) === switchAction && !switchAction.isEnabled)
    precondition(switchAction.title == "Assigned to this Mac" && switchAction.representedObject as? String == "a")
    precondition(menu.detached.count == 1 && menu.detached[0] === removedAccount)
    precondition(detail.detached.isEmpty && removedAccount.menu == nil)
    precondition(!menu.autoenablesItems && !detail.autoenablesItems)
    // A later structural change must preserve the surviving account object.
    let smaller = NSMenu()
    smaller.addItem(row("heading", "Active"))
    let survivor = row("account:a", "Account A · week 13%")
    survivor.submenu = NSMenu()
    smaller.addItem(survivor)
    reconcileMenu(menu, with: smaller)
    precondition(menu.item(at: 1) === account && account.submenu === detail)
    precondition(!menu.detached.contains(where: { $0 === account }))
    print("menu-reconcile-ok")
} else if command == "diagnostics" {
    let directory = URL(fileURLWithPath: CommandLine.arguments[2])
    for n in 1...70 {
        recordMenuDiagnostic(n == 70 ? .recovered : .timeout,
                             now: Date(timeIntervalSince1970: Double(n)), directory: directory)
    }
    print("diagnostics-ok")
} else if command == "refresh-schedule" {
    // Exercise the actual AppKit tracking run loop without opening any UI.
    NSApplication.shared.setActivationPolicy(.prohibited)
    let notifications = NotificationCenter()
    var regular = 0
    var wakes = 0
    var defaultOnly = 0
    let control = Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in defaultOnly += 1 }
    var schedule: MenuRefreshSchedule? = MenuRefreshSchedule(interval: 0.01, notifications: notifications) { woke in
        if woke { wakes += 1 } else { regular += 1 }
    }
    let deadline = Date().addingTimeInterval(0.2)
    while Date() < deadline { RunLoop.main.run(mode: .eventTracking, before: deadline) }
    precondition(regular >= 2 && defaultOnly == 0)
    notifications.post(name: NSWorkspace.didWakeNotification, object: nil)
    precondition(wakes == 1)
    schedule = nil
    let stoppedAt = regular
    notifications.post(name: NSWorkspace.didWakeNotification, object: nil)
    let stoppedDeadline = Date().addingTimeInterval(0.03)
    while Date() < stoppedDeadline { RunLoop.main.run(mode: .default, before: stoppedDeadline) }
    precondition(regular == stoppedAt && wakes == 1)
    precondition(defaultOnly > 0)
    control.invalidate()
    print("refresh-schedule-ok")
} else if command == "recovery" {
    let target = "quarantined-account"
    for state in ["pending", "submitted", "exchanging", "uncertain", "cancelled", "failed", "expired", "recovered"] {
        let receipt: [String: Any] = ["state": state, "account_id": target]
        precondition(recoveryAccountID(receipt) == target)
    }
    for state in ["added", "duplicate"] {
        let receipt: [String: Any] = ["state": state, "account_id": target]
        precondition(recoveryAccountID(receipt) == nil)
    }
    for state in ["pending"] {
        let receipt: [String: Any] = ["state": state, "account_id": target]
        precondition(canBeginRecovery(target, receipt: receipt))
        precondition(!canBeginRecovery("another-account", receipt: receipt))
        precondition(!canBeginRecovery(target, receipt: ["state": state]))
    }
    for state in ["submitted", "exchanging"] {
        precondition(!canBeginRecovery(target, receipt: ["state": state, "account_id": target]))
    }
    precondition(canBeginRecovery(target, receipt: ["state": "uncertain", "account_id": target]))
    precondition(canBeginRecovery("another-account", receipt: ["state": "uncertain", "account_id": target]))
    precondition(canBeginRecovery(target, receipt: ["state": "added", "account_id": "other"]))
    precondition(contributionNotice(["state": "cancelled", "account_id": target]) == "Account recovery cancelled")
    precondition(contributionNotice(["state": "cancelled"]) == "Account addition cancelled")
    precondition(contributionNotice(["state": "recovered", "account_id": target]).contains("reconnected to the shared pool"))
    print("recovery-ok")
} else if command == "local-status" {
    let path = URL(fileURLWithPath: CommandLine.arguments[2])
    let now = Date().timeIntervalSince1970
    var state: [String: Any] = ["state": "active", "managed": true, "account_id": "new-account",
                                "account_email": "new@example.test", "expires_at": now + 600,
                                "synced_at": now, "renew_after": 60]
    func save() { try! JSONSerialization.data(withJSONObject: state).write(to: path) }
    save()
    let active = readStatus(statePath: path, runningOverride: true)
    precondition(active.accountID == "new-account" && active.canSwitch)
    state["contribution"] = ["state": "pending", "contribution_id": "recovery-attempt", "account_id": "quarantined-account"]
    save()
    let resumed = readStatus(statePath: path, runningOverride: true)
    precondition(resumed.accountID == "new-account" && resumed.canSwitch)
    precondition(recoveryAccountID(resumed.contribution) == "quarantined-account")
    state["state"] = "degraded"
    state["reason"] = "quota_exhausted"
    save()
    let limited = readStatus(statePath: path, runningOverride: true)
    precondition(limited.canSwitch && limited.needsAttention)
    precondition(limited.heading == "Current account has quota limits")
    precondition(limited.detail.contains("Some reported quotas reached the threshold"))
    precondition(!limited.detail.contains("automatic replacement"))
    for reason in ["quota_stale", "coordinator_unavailable", "native_credentials_changed"] {
        state["reason"] = reason
        save()
        precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    }
    state["reason"] = "quota_exhausted"
    save()
    precondition(!readStatus(statePath: path, runningOverride: false).canSwitch)
    state["expires_at"] = now - 1
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state.removeValue(forKey: "expires_at")
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state["expires_at"] = now + 600
    state["synced_at"] = now - 600
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state["synced_at"] = now
    state["pending_write"] = ["account_id": "other-account"]
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state.removeValue(forKey: "pending_write")
    state["managed"] = false
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state["managed"] = true
    state.removeValue(forKey: "reason")
    state["state"] = "paused"
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state["reason"] = "keychain_locked"
    save()
    let locked = readStatus(statePath: path, runningOverride: true)
    precondition(!locked.canSwitch && locked.heading == "Waiting for Keychain")
    precondition(readStatus(statePath: path, runningOverride: false).heading == "Automatic switching paused")
    state.removeValue(forKey: "reason")
    state["state"] = "active"
    state["pending_write"] = ["account_id": "other-account"]
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    state.removeValue(forKey: "pending_write")
    save()
    precondition(!readStatus(statePath: path, runningOverride: false).canSwitch)
    state["synced_at"] = now - 600
    save()
    precondition(!readStatus(statePath: path, runningOverride: true).canSwitch)
    print("local-status-ok")
} else {
    do {
        let request: [String: Any] = command == "recover-start"
            ? ["action": "recover-start", "account_id": "quarantined-account"]
            : ["action": "contribute-complete", "contribution_id": "fixture-id", "code": "fixture-code#fixture-state"]
        let result = try bridge(request,
                                configurationURL: URL(fileURLWithPath: CommandLine.arguments[2]),
                                timeout: command == "timeout" ? 0.2 : 5)
        print(String(data: try JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
    } catch let failure as BridgeFailure {
        if command == "diagnostic-request" {
            recordMenuDiagnostic(failure.diagnostic,
                request: failure.requestDiagnostic,
                directory: URL(fileURLWithPath: CommandLine.arguments[2]).deletingLastPathComponent())
            print("diagnostic-recorded")
        } else { print("ERROR: " + failure.message) }
    }
      catch { print("ERROR: unexpected helper failure") }
}
'''
        swift = cls.root / "main.swift"
        swift.write_text(source + harness)
        cls.binary = cls.root / "MenuBridgeHarness"
        subprocess.run(["/usr/bin/xcrun", "swiftc", "-O", "-framework", "AppKit", str(swift),
                        "-o", str(cls.binary)], check=True, capture_output=True, timeout=90)

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)

    def run_helper(self, body, command="request"):
        stub = self.work / "helper.py"
        stub.write_text("import json, sys, time\n" + body)
        executable = self.work / "python"
        executable.write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable) + " " + shlex.quote(str(stub)) + ' "$@"\n')
        executable.chmod(0o700)
        config = self.work / "helper.json"
        config.write_text(json.dumps({"python": str(executable), "module": installer.HELPER_MODULE, "version": 1}))
        config.chmod(0o600)
        return subprocess.run([str(self.binary), command, str(config)], capture_output=True,
                              text=True, timeout=10, check=True).stdout.strip()

    def test_quota_format_and_official_authorization_origin(self):
        result = subprocess.run([str(self.binary), "format"], capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "format-ok")

    def test_quota_reset_times_show_local_dates_without_inventing_replenishment(self):
        result = subprocess.run([str(self.binary), "quota-resets"], capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "quota-resets-ok")

    def test_refresh_continues_while_menu_tracks_and_wake_requests_immediate_check(self):
        result = subprocess.run([str(self.binary), "refresh-schedule"],
                                capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), "refresh-schedule-ok")

    def test_refresh_preserves_open_account_and_action_identity_while_updating_state(self):
        result = subprocess.run([str(self.binary), "menu-reconcile"],
                                capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), "menu-reconcile-ok")

    def test_catalog_diagnostics_are_private_bounded_and_record_recovery(self):
        result = subprocess.run([str(self.binary), "diagnostics", str(self.work)],
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "diagnostics-ok")
        path = self.work / "menu-diagnostics.json"
        entries = json.loads(path.read_text())
        self.assertEqual(len(entries), 64)
        self.assertEqual(entries[0], {"at": 7, "category": "timeout"})
        self.assertEqual(entries[-1], {"at": 70, "category": "recovered"})
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertLess(path.stat().st_size, 16_384)

    def test_catalog_diagnostics_refuse_link_and_shared_directory(self):
        target = self.work / "unrelated"
        target.write_text("preserve")
        path = self.work / "menu-diagnostics.json"
        path.symlink_to(target)
        subprocess.run([str(self.binary), "diagnostics", str(self.work)], check=True, capture_output=True)
        self.assertEqual(target.read_text(), "preserve")
        self.assertTrue(path.is_symlink())
        path.unlink()
        self.work.chmod(0o755)
        subprocess.run([str(self.binary), "diagnostics", str(self.work)], check=True, capture_output=True)
        self.assertFalse(path.exists())

    def test_catalog_failure_diagnostics_never_store_helper_error_or_unknown_kind(self):
        for kind, expected in [("dns", "dns"), ("private-token-value", "helper-request-failed"),
                               ("loaded", "helper-request-failed"), (None, "helper-request-failed")]:
            with self.subTest(kind=kind):
                result = self.run_helper("print(json.dumps({'ok':False,"
                    "'error':'private authorization code must not be logged',"
                    "'error_kind':" + repr(kind) + "}))\nsys.exit(1)\n", command="diagnostic-request")
                self.assertEqual(result, "diagnostic-recorded")
                path = self.work / "menu-diagnostics.json"
                entries = json.loads(path.read_text())
                self.assertEqual(entries[-1]["category"], expected)
                self.assertEqual(set(entries[-1]), {"at", "category"})
                self.assertNotIn("private", path.read_text())

    def test_catalog_failure_keeps_only_bounded_request_diagnostics(self):
        expected = {"duration_ms": 75003, "http_status": 503,
                    "coordinator_code": "share-directory-unavailable", "request_phase": "response-headers"}
        supplied = {**expected, "token": "private-token", "url": "https://private.invalid"}
        result = self.run_helper("print(json.dumps({'ok':False,'error_kind':'timeout',"
            "'error':'private error text','error_diagnostic':" + repr(supplied) + "}))\nsys.exit(1)\n",
            command="diagnostic-request")
        self.assertEqual(result, "diagnostic-recorded")
        path = self.work / "menu-diagnostics.json"
        entries = json.loads(path.read_text())
        self.assertEqual(entries[-1]["request"], expected)
        self.assertNotIn("private", path.read_text())
        for invalid in (True, -1, 86_400_001, 1.5, "private-token", None):
            with self.subTest(invalid=invalid):
                supplied = {"duration_ms": invalid, "http_status": invalid,
                            "coordinator_code": "private-code", "request_phase": "private-phase"}
                self.run_helper("print(json.dumps({'ok':False,'error_kind':'timeout',"
                    "'error_diagnostic':" + repr(supplied) + "}))\nsys.exit(1)\n",
                    command="diagnostic-request")
                entries = json.loads(path.read_text())
                self.assertEqual(set(entries[-1]), {"at", "category"})
                self.assertNotIn("private", path.read_text())

    def test_existing_diagnostic_metadata_is_sanitized_when_history_is_rewritten(self):
        path = self.work / "menu-diagnostics.json"
        path.write_text(json.dumps([{"at": 1, "category": "timeout", "request": {
            "duration_ms": -1, "http_status": True, "coordinator_code": "private-code",
            "request_phase": "private-phase", "token": "private-token"}}]))
        path.chmod(0o600)
        self.run_helper("print(json.dumps({'ok':False,'error_kind':'dns'}))\nsys.exit(1)\n",
                        command="diagnostic-request")
        self.assertEqual(json.loads(path.read_text())[0], {"at": 1, "category": "timeout", "request": {}})
        self.assertNotIn("private", path.read_text())

    def test_helper_receives_code_only_on_stdin_and_reply_is_decoded(self):
        result = self.run_helper("request = json.load(sys.stdin)\n"
            "assert sys.argv[1:] == ['-I', '-m', 'team_pool.menu_bridge']\n"
            "assert request == {'action':'contribute-complete','contribution_id':'fixture-id','code':'fixture-code#fixture-state'}\n"
            "print(json.dumps({'ok':True,'result':{'state':'added'}}))\n")
        self.assertEqual(json.loads(result), {"state": "added"})

    def test_targeted_recovery_request_keeps_target_in_stdin_and_receipt(self):
        result = self.run_helper("request = json.load(sys.stdin)\n"
            "assert sys.argv[1:] == ['-I', '-m', 'team_pool.menu_bridge']\n"
            "assert request == {'action':'recover-start','account_id':'quarantined-account'}\n"
            "print(json.dumps({'ok':True,'result':{'state':'pending','account_id':request['account_id']}}))\n",
            command="recover-start")
        self.assertEqual(json.loads(result), {"state": "pending", "account_id": "quarantined-account"})

    def test_recovery_receipts_resume_without_changing_target_or_add_intent(self):
        result = subprocess.run([str(self.binary), "recovery"], capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "recovery-ok")

    def test_local_assignment_and_activity_control_manual_switching(self):
        result = subprocess.run([str(self.binary), "local-status", str(self.work / "state.json")],
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "local-status-ok")

    def test_safe_error_is_returned_without_helper_stderr(self):
        result = self.run_helper("print('private diagnostic', file=sys.stderr)\n"
            "print(json.dumps({'ok':False,'error':'Account is not available.'}))\nsys.exit(1)\n")
        self.assertEqual(result, "ERROR: Account is not available.")

    def test_malformed_and_oversized_output_fail_closed(self):
        self.assertIn("unreadable response", self.run_helper("print('not-json')\n"))
        self.assertIn("exceeded", self.run_helper("sys.stdout.write('x' * 1100000)\n"))

    def test_hung_helper_is_bounded(self):
        started = time.monotonic()
        result = self.run_helper("time.sleep(60)\n", command="timeout")
        self.assertIn("timed out", result)
        self.assertLess(time.monotonic() - started, 5)

if __name__ == "__main__":
    unittest.main()
