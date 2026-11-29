"""Opt-in native subscription pilot client. No inference traffic passes here."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import fcntl
import getpass
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import plistlib
import random
import re
import shlex
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


DEFAULT_CONFIG = Path.home() / ".config/claude-desktop-swap/team.json"
SERVICE = "study.paradigm.claude-desktop-swap.team"
DEVICE_SECRET = "device-token"
MAX_RESPONSE = 64 * 1024
KEYCHAIN_WAIT_SECONDS = 30
_REQUEST_ENDPOINTS = frozenset((
    "/v1/enroll", "/v1/enroll/share", "/v1/link/share", "/v1/assignment",
    "/v1/accounts/list", "/v1/contributions/start", "/v1/contributions/complete",
    "/v1/contributions/status", "/v1/contributions/cancel",
))
_REQUEST_CATEGORIES = frozenset((
    "http-error", "timeout", "dns", "tls", "connection", "invalid-json",
    "invalid-response", "response-too-large", "transport-error",
))
_COORDINATOR_CODES = frozenset((
    "share-directory-unavailable", "no-eligible-account", "share-membership-required",
    "share-not-configured", "internal-error",
))


def _duration_ms(value):
    if type(value) in (int, float) and math.isfinite(value) and value >= 0:
        return round(min(value, 86_400_000))
    return None


class ClientError(Exception):
    """An error whose text is safe to display; never wrap raw remote errors."""


class RequestError(ClientError):
    def __init__(self, status=None, *, category=None, endpoint=None, coordinator_code=None,
                 duration_ms=None, request_phase=None):
        # Only closed-vocabulary diagnostics may cross into logs or the menu.
        self.status = status if type(status) is int and 100 <= status <= 599 else None
        self.category = category if isinstance(category, str) and category in _REQUEST_CATEGORIES else (
            "http-error" if self.status else "transport-error")
        self.endpoint = endpoint if isinstance(endpoint, str) and endpoint in _REQUEST_ENDPOINTS else None
        self.coordinator_code = (coordinator_code if isinstance(coordinator_code, str)
                                 and coordinator_code in _COORDINATOR_CODES else None)
        self.duration_ms = _duration_ms(duration_ms)
        self.request_phase = (request_phase if isinstance(request_phase, str)
                              and request_phase in ("response-headers", "response-body") else None)
        details = ([f"HTTP {self.status}"] if self.status else []) + [self.category]
        if self.coordinator_code:
            details.append(self.coordinator_code)
        super().__init__("Coordinator request failed (" + "; ".join(details) + ").")


def _transport_category(error):
    # URLError.reason can be an exception or arbitrary remote text. Inspect types
    # only; never parse or retain exception strings, which can contain secrets.
    for _ in range(3):
        if isinstance(error, urllib.error.URLError):
            error = error.reason
        else:
            break
    if isinstance(error, TimeoutError):
        return "timeout"
    if isinstance(error, socket.gaierror):
        return "dns"
    if isinstance(error, ssl.SSLError):
        return "tls"
    if isinstance(error, (ConnectionError, http.client.HTTPException)):
        return "connection"
    if isinstance(error, OSError) and error.errno in (
        errno.ENETDOWN, errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ENOTCONN,
    ):
        return "connection"
    return "transport-error"


def _coordinator_code(error):
    # Error bodies are bounded just like success bodies. Only an exact known
    # code is retained; messages, headers, URLs and extra JSON are discarded.
    try:
        raw = error.read(MAX_RESPONSE + 1)
        if len(raw) <= MAX_RESPONSE:
            result = json.loads(raw)
            code = result.get("error") if isinstance(result, dict) else None
            if isinstance(code, str) and code in _COORDINATOR_CODES:
                return code
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return None


class PausedError(ClientError):
    pass


def server_url(value, allow_loopback_http=False):
    try:
        parsed = urllib.parse.urlsplit(value)
        port = parsed.port
        host = parsed.hostname
        if not host or parsed.username is not None or parsed.password is not None:
            raise ValueError
        if "?" in value or "#" in value or parsed.path not in ("", "/"):
            raise ValueError
        if any(c.isspace() for c in value) or "\\" in value:
            raise ValueError
        loopback = host == "localhost"
        try:
            loopback = loopback or ipaddress.ip_address(host).is_loopback
        except ValueError:
            pass
        if parsed.scheme != "https" and not (
            parsed.scheme == "http" and allow_loopback_http and loopback
        ):
            raise ValueError
        if port is not None and not 0 < port < 65536:
            raise ValueError
    except (ValueError, AttributeError, TypeError):
        raise ClientError("Use an HTTPS coordinator origin without credentials, path, query, or fragment.") from None
    return value.rstrip("/")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Transport:
    """Certificate-verified HTTPS, bounded JSON, and no bearer redirects."""

    def __init__(self, server, *, allow_loopback_http=False, timeout=75):
        self.server = server_url(server, allow_loopback_http)
        self.timeout = timeout
        handlers = [_NoRedirect()]
        if urllib.parse.urlsplit(self.server).scheme == "http":
            # Explicit local fixtures must not send their cleartext bearer to a proxy.
            handlers.append(urllib.request.ProxyHandler({}))
        self.opener = urllib.request.build_opener(*handlers)

    def post(self, path, body, token=None):
        if not isinstance(path, str) or path not in _REQUEST_ENDPOINTS:
            raise ClientError("Unknown coordinator endpoint.")
        headers = {"Content-Type": "application/json", "Accept": "application/json",
                   "User-Agent": "claude-desktop-swap-pilot/1"}
        if token is not None:
            headers["Authorization"] = "Bearer " + token
        request = urllib.request.Request(
            self.server + path, data=json.dumps(body).encode(), headers=headers, method="POST"
        )
        started = time.monotonic()
        # urllib's open includes DNS, connection, TLS and waiting for headers;
        # do not pretend these diagnostics distinguish those individual waits.
        phase = "response-headers"

        def failure(category, status=None, coordinator_code=None):
            return RequestError(status, category=category, endpoint=path,
                                coordinator_code=coordinator_code,
                                duration_ms=(time.monotonic() - started) * 1000,
                                request_phase=phase)

        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                phase = "response-body"
                raw = response.read(MAX_RESPONSE + 1)
                if len(raw) > MAX_RESPONSE:
                    raise failure("response-too-large")
                try:
                    result = json.loads(raw)
                except ValueError:
                    raise failure("invalid-json") from None
                if not isinstance(result, dict):
                    raise failure("invalid-response")
                return result
        except urllib.error.HTTPError as error:
            status = error.code
            try:
                code = _coordinator_code(error)
            finally:
                error.close()
            raise failure("http-error", status, code) from None
        except (OSError, ValueError, urllib.error.URLError, http.client.HTTPException) as error:
            raise failure(_transport_category(error)) from None


def _private_read(path):
    """Refuse symlinks, non-owned files, and group/world readable secret inputs."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise ClientError("Input and configuration files must be owned by you and have mode 0600.")
            raw = stream.read(MAX_RESPONSE + 1)
            if len(raw) > MAX_RESPONSE:
                raise ClientError("Input file is too large.")
            return raw
    except OSError:
        raise ClientError("Cannot securely read the input or configuration file.") from None


def _private_write(path, raw):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path.is_symlink():
        raise ClientError("Refusing a symbolic-link destination.")
    if path.exists():
        _private_read(path)
    fd, temporary = tempfile.mkstemp(prefix=".team-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


@contextmanager
def _lock(path, *, timeout=None):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    stream = None
    try:
        fd = os.open(path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        stream = os.fdopen(fd, "a")
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ClientError("Unsafe client lock file.")
        if timeout is None:
            fcntl.flock(stream, fcntl.LOCK_EX)
        else:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        stream.close()
                        raise ClientError("Pool synchronization is in progress. Try again shortly; no account was changed.") from None
                    time.sleep(min(0.05, max(0, deadline - time.monotonic())))
    except OSError:
        if stream:
            stream.close()
        raise ClientError("Cannot lock the client state.") from None
    except BaseException:
        if stream:
            stream.close()
        raise
    try:
        yield
    finally:
        stream.close()


def _configuration(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError
            raw = stream.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (OSError, ValueError):
        raise ClientError("Desktop native launcher configuration is missing or invalid; check the desktop-swap installation.") from None


def verify_desktop_wrapper(*, home=None, system_dir=None, managed_root=None, system_uid=0,
                           gui_runtime=None):
    from .desktop_profile import DesktopProfileError, launcher_enabled, resolve_target
    home = Path(home or Path.home())
    system_dir = Path(system_dir or "/Library/Application Support/ClaudeCode")
    try:
        target = resolve_target(home, managed_root=managed_root, system_uid=system_uid)
        if not launcher_enabled(target, system_uid=system_uid):
            raise ClientError("Enable the desktop-swap launcher with the setup command first.")
    except DesktopProfileError as error:
        raise ClientError(str(error)) from None
    launcher = system_dir / "native-subscription-launcher"
    wrapper = _configuration(system_dir / "managed-settings.json").get("processWrapper")
    try:
        if not isinstance(wrapper, str) or json.loads(wrapper) != [str(launcher)]:
            raise ValueError
        fd = os.open(launcher, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or not info.st_mode & 0o111:
                raise ValueError
            text = stream.read(16385).decode("utf-8")
        if len(text) > 16384 or f'if [ "$(/usr/bin/id -u)" = "{os.getuid()}" ]; then' not in text:
            raise ValueError
        for name in ("CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
                     "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
                     "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"):
            if not re.search(r"\bunset\s+[^\n]*\b" + name + r"\b", text):
                raise ValueError
        if 'exec "$@"' not in text:
            raise ValueError
        if gui_runtime is not None:
            selected = re.search(r'if \[ "\$\(/usr/bin/id -u\)" = "' + str(os.getuid())
                                 + r'" \]; then\n(.*?)\nfi', text, re.S)
            relay = 'exec ' + shlex.quote(str(gui_runtime)) + ' -m team_pool.gui_exec run -- "$@"'
            if selected is None or relay not in selected.group(1):
                raise ValueError
    except (OSError, ValueError):
        raise ClientError("The desktop-swap launcher is missing, changed, or installed for another user.") from None


def native_preflight():
    """A stopped cswap service is fine; a loaded selector would fight this client."""
    if sys.platform != "darwin":
        raise ClientError("Native credential synchronization requires macOS.")
    result = subprocess.run(
        ["/bin/launchctl", "print", f"gui/{os.getuid()}/com.cswap.menubar"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    if result.returncode == 0:
        raise ClientError("Stop the cswap menu-bar service before managing its native credential store.")
    verify_desktop_wrapper()


def _safe_string(value, *, maximum=4096):
    return isinstance(value, str) and 0 < len(value) <= maximum and not any(ord(c) < 32 or ord(c) == 127 for c in value)


def _number(value):
    return isinstance(value, (float, int)) and not isinstance(value, bool) and math.isfinite(value)


class Client:
    """Stateful client; inject native/transport/preflight/clock for offline tests."""

    def __init__(self, config=DEFAULT_CONFIG, *, native=None, transport=None,
                 clock=time.time, preflight=native_preflight, lock_timeout=None):
        self.config = Path(config).expanduser().absolute()
        if native is None:
            from .native import NativeStore
            native = NativeStore()
        self.native = native
        self.transport = transport
        self.clock = clock
        self.preflight = preflight
        self.lock_timeout = lock_timeout

    def locked(self):
        return _lock(self.config, timeout=self.lock_timeout)

    def _load(self, optional=False):
        if optional and not self.config.exists() and not self.config.is_symlink():
            return None
        try:
            result = json.loads(_private_read(self.config))
            if not isinstance(result, dict) or result.get("version") != 1:
                raise ValueError
            server_url(result["server"], result.get("allow_loopback_http", False))
            if not _safe_string(result["device_id"], maximum=256):
                raise ValueError
            return result
        except (ValueError, KeyError, TypeError):
            raise ClientError("Client state is invalid; preserve it for recovery before re-enrolling.") from None

    def _save(self, state):
        _private_write(self.config, (json.dumps(state, sort_keys=True, indent=2) + "\n").encode())

    def _transport(self, state):
        return self.transport or Transport(state["server"], allow_loopback_http=state.get("allow_loopback_http", False))

    def _keychain_access_required(self, state=None, error=None):
        # An access error alone never authorizes retries. Only the native
        # adapter's explicit lock metadata can enter the recoverable wait.
        locked = getattr(error, "reason", None) == "locked"
        reason = "keychain_locked" if locked else "keychain_access_required"
        message = ("The login Keychain is locked. Background synchronization will wait for it to unlock."
                   if locked else
                   "Keychain access requires foreground authorization. Run resume and then sync --once "
                   "in Terminal, approve the expected Keychain request, then restart the service.")
        if state is not None:
            if (state.get("state"), state.get("reason")) != ("paused", reason):
                state.update(state="paused", reason=reason)
                self._save(state)
            raise PausedError(message) from None
        raise ClientError(message) from None

    def _preflight(self, state=None, *, inspect_native=True):
        from .native import NativeKeychainAccessError, NativePolicyError, NativeStoreError
        try:
            self.preflight()
            if inspect_native:
                self.native.preflight()
        except ClientError:
            if state is not None:
                state.update(state="paused", reason="native_setup_or_policy")
                self._save(state)
                raise PausedError("Native setup or policy changed. Correct it, then explicitly resume the client.") from None
            raise
        except NativePolicyError:
            if state is not None:
                state.update(state="paused", reason="native_setup_or_policy")
                self._save(state)
                raise PausedError("Native setup or policy changed. Correct it, then explicitly resume the client.") from None
            raise ClientError("Native setup or policy preflight failed; verify the launcher, local selectors, and authentication settings.") from None
        except NativeKeychainAccessError as error:
            self._keychain_access_required(state, error)
        except NativeStoreError:
            raise ClientError("Native credential preflight failed; verify Keychain access.") from None

    def _retire_redundant_fallback(self, state):
        """Recover only a duplicate connector file owned by this enrollment."""
        from .native import NativeDriftError, NativeKeychainAccessError, NativePolicyError, NativeStoreError
        try:
            self.native.retire_redundant_fallback(state["fingerprint"])
        except NativeDriftError:
            state.update(state="paused", reason="native_credentials_changed")
            self._save(state)
            raise PausedError("Native credentials changed during recovery. Both credential stores were preserved.") from None
        except NativeKeychainAccessError as error:
            self._keychain_access_required(state, error)
        except NativePolicyError:
            state.update(state="paused", reason="native_setup_or_policy")
            self._save(state)
            raise PausedError("Native policy or conflicting connector credentials need review. Existing credentials and recovery data were preserved.") from None
        except NativeStoreError:
            raise ClientError("Connector-file recovery could not be verified. Existing credentials and recovery data were preserved.") from None

    def enroll(self, server, device_name, invitation, *, allow_loopback_http=False):
        server = server_url(server, allow_loopback_http)
        if not _safe_string(device_name, maximum=128) or not _safe_string(invitation):
            raise ClientError("A device name and valid invitation are required.")
        with self.locked():
            if self._load(optional=True) is not None:
                raise ClientError("Enrollment or recovery state already exists. Complete leave --restore before enrolling again.")
            self._preflight()
            state = {"version": 1, "server": server, "allow_loopback_http": allow_loopback_http}
            response = self._transport(state).post("/v1/enroll", {"invitation": invitation, "device_name": device_name})
            if not _safe_string(response.get("device_id"), maximum=256) or not _safe_string(response.get("device_token")):
                raise ClientError("Coordinator returned an invalid enrollment response.")
            state.update(device_id=response["device_id"], state="enrolled", managed=False)
            self.native.set_secret(DEVICE_SECRET, response["device_token"])
            try:
                self._save(state)
            except Exception:
                self.native.delete_secret(DEVICE_SECRET)
                raise
            return self._status(state)

    def sync(self, *, take_over_native_store=False, account_id=None):
        from .native import NativeDriftError, NativeKeychainAccessError, NativePayloadError, NativePolicyError, NativeStoreError
        if account_id is not None and (not isinstance(account_id, str)
                or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", account_id)):
            raise ClientError("Select a valid account from the shared pool.")
        with self.locked():
            state = self._load()
            if account_id is not None and not state.get("managed"):
                raise ClientError("Complete native pool setup before switching accounts.")
            if state["state"] in ("revoked", "left"):
                raise PausedError("Enrollment was revoked or left. Inspect status and follow the recovery runbook.")
            if state["state"] == "paused":
                raise PausedError("Client is paused. Inspect status and explicitly resume after correcting the reported condition.")
            self._preflight(state, inspect_native=not state.get("managed", False))
            try:
                snapshot = self.native.snapshot()
            except NativeKeychainAccessError as error:
                self._keychain_access_required(state, error)
            except NativeStoreError:
                raise ClientError("Cannot inspect native credential state; no assignment was requested.") from None
            self._recover_pending(state, snapshot)
            if state["state"] == "paused":
                raise PausedError("Client is paused. Inspect status and follow the recovery runbook.")
            initialize = not state.get("managed", False)
            if initialize and snapshot["has_credentials"] and not take_over_native_store:
                raise ClientError("Existing native credentials require an explicit --take-over-native-store first sync.")
            if not initialize and snapshot["fingerprint"] != state["fingerprint"]:
                state.update(state="paused", reason="native_credentials_changed")
                self._save(state)
                raise PausedError("Native credentials changed. Synchronization paused without overwriting them.")
            if not initialize:
                self._retire_redundant_fallback(state)
                self._preflight(state)
            try:
                token = self.native.get_secret(DEVICE_SECRET)
            except NativeKeychainAccessError as error:
                self._keychain_access_required(state, error)
            if not _safe_string(token):
                raise ClientError("Device credential is missing. Leave and enroll with a new invitation.")
            try:
                body = {} if account_id is None else {"account_id": account_id, "allow_model_limited": True}
                assignment = self._transport(state).post("/v1/assignment", body, token=token)
            except RequestError as error:
                if account_id is not None and error.status == 409:
                    raise ClientError("That account is unavailable or has reached the quota threshold. Refresh the pool and choose an available account; your native login was not changed.") from None
                if error.status == 401:
                    state.update(state="revoked", reason="device_revoked")
                else:
                    state.update(state="degraded", reason="coordinator_unavailable")
                self._save(state)
                raise
            self._validate_assignment(assignment)
            if account_id is not None and (assignment["account_id"] != account_id or assignment.get("state", "fresh") not in ("fresh", "quota_exhausted")):
                raise ClientError("The coordinator did not confirm the selected account; your native login was not changed.")
            expected = snapshot["fingerprint"] if initialize else state["fingerprint"]
            try:
                plan = self.native.plan(assignment, expected, initialize=initialize)
                if not isinstance(plan, dict) or any(
                    not isinstance(plan.get(key), str) or not re.fullmatch(r"[a-f0-9]{64}", plan[key])
                    for key in ("before", "keychain_only", "after")
                ) or plan["before"] != expected:
                    raise ClientError("Native adapter returned an invalid write plan; nothing was written.")
                pending = {key: plan[key] for key in ("before", "keychain_only", "after")}
                pending.update(self._assignment_metadata(assignment))
                state["pending_write"] = pending
                if not initialize and plan["before"] == plan["keychain_only"] == plan["after"]:
                    # plan re-reads under native locks and validates policy,
                    # expiry, ownership and backup. The credential is unchanged:
                    # commit only fresh coordinator metadata, without a Keychain
                    # write or a .claude.json rewrite on every polling interval.
                    self._finish_pending(state)
                    return self._status(state)
                self._save(state)
                fingerprint = self.native.apply(assignment, expected, initialize=initialize)
            except NativeDriftError:
                state.update(state="paused", reason="native_credentials_changed")
                self._save(state)
                raise PausedError("Native credentials changed. Synchronization paused without overwriting them.") from None
            except NativePayloadError:
                state.update(state="paused", reason="native_store_capacity")
                self._save(state)
                raise PausedError("The complete native credential payload exceeds the supported security(1) format or size. Existing credentials and MCP/plugin data were preserved.") from None
            except NativePolicyError:
                state.update(state="paused", reason="native_setup_or_policy")
                self._save(state)
                raise PausedError("Native policy blocks this assignment; correct the policy or pool, then explicitly resume.") from None
            except NativeKeychainAccessError as error:
                self._keychain_access_required(state, error)
            except NativeStoreError:
                raise ClientError("Could not update the native credential store. Enrollment is preserved.") from None
            if fingerprint != pending["after"]:
                state.update(state="paused", reason="native_credentials_changed")
                self._save(state)
                raise PausedError("Native write result differed from the durable plan; recovery state was retained.")
            self._finish_pending(state)
            return self._status(state)

    def _assignment_metadata(self, assignment):
        metadata = {
            "account_id": assignment["account_id"], "generation": assignment["generation"],
            "account_email": assignment["account"]["emailAddress"],
            "expires_at": assignment["expires_at"], "synced_at": self.clock(),
            "renew_after": min(300, max(5, assignment["renew_after"])),
            "state": "degraded" if assignment.get("state") in ("quota_stale", "quota_exhausted") else "active",
        }
        if assignment.get("state") in ("quota_stale", "quota_exhausted"):
            metadata["reason"] = assignment["state"]
        return metadata

    def _finish_pending(self, state):
        pending = state["pending_write"]
        state.update(managed=True, fingerprint=pending["after"])
        state.pop("reason", None)
        for key in ("account_id", "account_email", "generation", "expires_at", "synced_at", "renew_after", "state", "reason"):
            if key in pending:
                state[key] = pending[key]
        state.pop("pending_write")
        self._save(state)

    def _recover_pending(self, state, snapshot):
        pending = state.get("pending_write")
        if pending is None:
            return
        current = snapshot["fingerprint"]
        # Check completed first: token-only renewal can have after == keychain_only.
        if current == pending["after"] and snapshot["has_backup"]:
            self._finish_pending(state)
        elif current == pending["before"]:
            state.pop("pending_write")
            self._save(state)
        else:
            reason = "partial_native_write" if current == pending["keychain_only"] else "native_credentials_changed"
            state.update(state="paused", reason=reason)
            self._save(state)
            if reason == "partial_native_write":
                raise PausedError("An interrupted native write needs explicit leave --restore; recovery state was retained.")
            raise PausedError("Native credentials changed outside the recorded write; no recovery overwrite was attempted.")

    def _validate_assignment(self, value):
        if (
            not _safe_string(value.get("account_id"), maximum=256)
            or not isinstance(value.get("generation"), int) or isinstance(value["generation"], bool)
            or value["generation"] < 0
            or not _safe_string(value.get("access_token"), maximum=16384)
            or not _number(value.get("expires_at")) or value["expires_at"] <= self.clock()
            or not _number(value.get("renew_after")) or value["renew_after"] <= 0
            or not isinstance(value.get("scopes"), list)
            or not all(_safe_string(scope, maximum=256) for scope in value["scopes"])
            or not isinstance(value.get("account"), dict)
            or not _safe_string(value["account"].get("emailAddress"), maximum=320)
            or value.get("state", "fresh") not in ("fresh", "quota_stale", "quota_exhausted")
        ):
            raise ClientError("Coordinator returned an invalid or expired assignment.")

    def _status(self, state):
        result = {key: state[key] for key in ("state", "device_id", "account_id", "account_email", "expires_at", "reason") if key in state}
        if state.get("share_team_id") and state.get("share_account_id"):
            result["membership_linked"] = True
            result["share_team"] = state.get("share_team_name", state["share_team_id"])
        if state.get("expires_at", float("inf")) <= self.clock():
            result["credential_expired"] = True
            if result["state"] not in ("paused", "revoked", "left"):
                result["state"] = "expired"
        else:
            result["credential_expired"] = False
        if state.get("synced_at") is not None:
            result["next_sync_in"] = max(0, int(state["synced_at"] + state["renew_after"] - self.clock()))
        if "pending_write" in state:
            result["write_recovery_pending"] = True
        return result

    def status(self):
        with self.locked():
            state = self._load(optional=True)
            return self._status(state) if state else {"state": "not_enrolled"}

    def list_accounts(self):
        """Read member-visible metadata; never request an assignment or native write."""
        from .catalog import validate_catalog

        def identity(state):
            return tuple(state.get(key) for key in (
                "server", "device_id", "allow_loopback_http", "share_server",
                "share_account_id", "share_team_id",
            ))

        def context():
            # State is atomically replaced. Reading it need not wait behind a
            # sync holding the mutation lock across a coordinator request.
            # Bracket the separately stored token with identity checks so a
            # concurrent leave/enroll cannot send its token to the old origin.
            # Both enrollment paths require absent state before writing a new
            # token; leave removes the old token before unlinking its state.
            state = self._load()
            if state["state"] in ("revoked", "left"):
                raise ClientError("This Mac no longer has shared pool access.")
            token = self.native.get_secret(DEVICE_SECRET)
            current = self._load(optional=True)
            if (current is None or identity(current) != identity(state)
                    or current["state"] in ("revoked", "left")):
                raise ClientError("Pool enrollment changed while loading accounts. Refresh after setup completes.")
            if not _safe_string(token):
                raise ClientError("The device credential is missing. Repeat setup before viewing the pool.")
            return current, token

        state, token = context()
        try:
            # Schema 4 adds provider quota reset times without changing the
            # schema 3 distinction between manual and automatic availability.
            value = self._transport(state).post("/v1/accounts/list", {"usage_schema": 4}, token=token)
        except RequestError as error:
            if error.status == 400:
                raise ClientError("The coordinator does not support this menu's usage format yet. Update the shared coordinator, then refresh the pool.") from None
            if error.status == 404:
                raise ClientError("The coordinator is still updating. Refresh the pool shortly.") from None
            if error.status == 401:
                # Revocation changes state, so it still needs the writer lock.
                # Reload under it to preserve any intervening sync or setup.
                with self.locked():
                    current = self._load(optional=True)
                    if (current is not None and identity(current) == identity(state)
                            and current["state"] != "left"
                            and self.native.get_secret(DEVICE_SECRET) == token):
                        current.update(state="revoked", reason="device_revoked")
                        self._save(current)
                raise ClientError("This Mac no longer has shared pool access. Check your Claude Share membership.") from None
            raise
        catalog = validate_catalog(value, usage_schema=4)
        current, current_token = context()
        if identity(current) != identity(state) or current_token != token:
            raise ClientError("Pool enrollment changed while loading accounts. Refresh after setup completes.")
        # The checkmark describes the latest committed credential on this Mac,
        # even if a server decision has not yet been committed locally.
        catalog.update(account_id=current.get("account_id"), client_state=current["state"],
                       synced_at=current.get("synced_at"), catalog_at=self.clock())
        return catalog

    def recover_locked_keychain(self):
        """Clear only a proved lock wait after noninteractive ownership checks.

        This is not foreground resume: it accepts only a complete or untouched
        recorded write and never retires fallback files. Eligibility and recovery
        share the client lock, so a newer manual pause cannot be cleared by a
        stale observer. Normal sync rechecks ownership before any assignment.
        """
        from .native import NativeKeychainAccessError, NativePolicyError, NativeStoreError
        with self.locked():
            state = self._load()
            if state.get("state") != "paused" or state.get("reason") != "keychain_locked":
                return False

            def stop(reason, message):
                state.update(state="paused", reason=reason)
                self._save(state)
                raise PausedError(message) from None

            if not state.get("managed") or not isinstance(state.get("fingerprint"), str) or not re.fullmatch(r"[a-f0-9]{64}", state["fingerprint"]):
                self._keychain_access_required(state)
            pending = state.get("pending_write")
            if pending is not None and (not isinstance(pending, dict)
                    or any(not isinstance(pending.get(key), str) or not re.fullmatch(r"[a-f0-9]{64}", pending[key])
                           for key in ("before", "keychain_only", "after"))
                    or pending["before"] != state["fingerprint"]):
                stop("partial_native_write", "The native write recovery record needs foreground review; synchronization remains paused.")
            try:
                # Always enforce this even when called outside the daemon.
                with self.native.noninteractive():
                    self._preflight(state, inspect_native=False)
                    snapshot = self.native.snapshot()
                    if not snapshot["has_backup"]:
                        stop("native_setup_or_policy", "The native recovery backup is missing; synchronization remains paused.")
                    self.native.preflight()
                    token = self.native.get_secret(DEVICE_SECRET)
                    if not _safe_string(token):
                        self._keychain_access_required(state)
                    # A lock can happen after journaling but before native
                    # apply. Reuse the existing before/after recovery rules;
                    # an intermediate or unrelated write remains paused.
                    self._recover_pending(state, snapshot)
                    if snapshot["fingerprint"] != state["fingerprint"]:
                        stop("native_credentials_changed", "Native credentials changed while waiting; synchronization remains paused.")
            except NativeKeychainAccessError as error:
                if error.reason == "locked":
                    return False
                self._keychain_access_required(state, error)
            except NativePolicyError:
                stop("native_setup_or_policy", "Native setup or policy changed while waiting; explicitly repair and resume the client.")
            except NativeStoreError:
                # Read, ACL and guard failures are not evidence of a lock.
                self._keychain_access_required(state)
            state["state"] = "enrolled"
            state.pop("reason", None)
            self._save(state)
            return True

    def resume(self):
        """Acknowledge repaired setup; never overwrite or accept native-login drift."""
        from .native import NativeKeychainAccessError
        with self.locked():
            state = self._load()
            if state["state"] in ("revoked", "left"):
                raise ClientError("Revoked or departed enrollment cannot be resumed.")
            self._preflight(state, inspect_native=not state.get("managed", False))
            try:
                snapshot = self.native.snapshot()
                token = self.native.get_secret(DEVICE_SECRET)
            except NativeKeychainAccessError as error:
                self._keychain_access_required(state, error)
            if not _safe_string(token):
                raise ClientError("Device credential is missing. Leave and enroll with a new invitation.")
            self._recover_pending(state, snapshot)
            if state.get("managed") and snapshot["fingerprint"] != state["fingerprint"]:
                raise ClientError("Native credentials still differ; resume will not overwrite a manual login or logout.")
            if state.get("managed"):
                self._retire_redundant_fallback(state)
                self._preflight(state)
            state["state"] = "enrolled"
            state.pop("reason", None)
            self._save(state)
            return self._status(state)

    def leave(self, *, restore=False):
        from .native import NativeStoreError
        with self.locked():
            state = self._load(optional=True)
            restored = False
            if restore and state and (state.get("managed") or state.get("pending_write")):
                try:
                    snapshot = self.native.snapshot()
                    allowed = {state["fingerprint"]} if state.get("fingerprint") else set()
                    pending = state.get("pending_write")
                    if pending:
                        allowed.update(pending[key] for key in ("before", "keychain_only", "after"))
                    if snapshot["fingerprint"] not in allowed:
                        raise NativeStoreError("Unrelated native drift.")
                    if snapshot["has_backup"]:
                        self.native.restore(snapshot["fingerprint"])
                        restored = True
                    elif not pending or snapshot["fingerprint"] != pending["before"]:
                        raise NativeStoreError("Missing native recovery backup.")
                except NativeStoreError:
                    raise ClientError("Native restoration refused; preserve state and inspect credential drift.") from None
            if state and not restore:
                state.update(state="left", reason="recovery_retained")
                self._save(state)
            self.native.delete_secret(DEVICE_SECRET)
            if state and restore:
                self.config.unlink()
            return {"state": "left", "native_restored": restored, "recovery_retained": bool(state and not restore)}


def service_path(home=None):
    return Path(home or Path.home()) / "Library/LaunchAgents" / (SERVICE + ".plist")


def install_service(client, *, home=None, runner=subprocess.run, python=None):
    if sys.platform != "darwin":
        raise ClientError("LaunchAgent installation requires macOS.")
    state = client._load()
    if not state.get("managed") or state["state"] in ("paused", "revoked", "left") or state.get("pending_write"):
        raise ClientError("Complete a successful first sync before installing the service.")
    client.preflight()
    destination = service_path(home)
    if destination.exists() or destination.is_symlink():
        raise ClientError("The team service already exists; remove it before reinstalling.")
    log = client.config.parent / "agent.log"
    if not log.exists():
        _private_write(log, b"")
    else:
        _private_read(log)
    specification = {
        "Label": SERVICE,
        "ProgramArguments": [os.path.abspath(python or sys.executable), "-m", "team_pool.client", "--config", str(client.config), "run"],
        "WorkingDirectory": str(Path(__file__).resolve().parent.parent),
        "RunAtLoad": True,
        "StandardOutPath": str(log), "StandardErrorPath": str(log), "Umask": 0o077,
    }
    _private_write(destination, plistlib.dumps(specification))
    result = runner(["/bin/launchctl", "bootstrap", f"gui/{os.getuid()}", str(destination)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    if result.returncode:
        destination.unlink()
        raise ClientError("LaunchAgent could not start; the service file was removed.")


def remove_service(*, home=None, runner=subprocess.run):
    if sys.platform != "darwin":
        raise ClientError("LaunchAgent removal requires macOS.")
    destination = service_path(home)
    if not destination.exists() and not destination.is_symlink():
        return
    raw = _private_read(destination)
    try:
        if plistlib.loads(raw).get("Label") != SERVICE:
            raise ValueError
    except (ValueError, plistlib.InvalidFileException):
        raise ClientError("Refusing to remove an unrecognized service file.") from None
    runner(["/bin/launchctl", "bootout", f"gui/{os.getuid()}/{SERVICE}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    destination.unlink()


def run(client, *, sleep=time.sleep, jitter=random.uniform):
    from .native import NativeStoreError
    try:
        with client.native.noninteractive():
            return _run(client, sleep=sleep, jitter=jitter)
    except NativeStoreError:
        # Refuse to run if the background guards fail; do not retry without them
        # or expose backend exception text.
        print("Background synchronization stopped: noninteractive Keychain access could not complete.", flush=True)
        return 2


def _sync_diagnostic(event, *, started, failures, error=None, retry_in=None):
    record = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "event": event,
        "duration_ms": _duration_ms((time.monotonic() - started) * 1000),
        "failed_attempts": failures,
    }
    if error is not None:
        record.update(category="client-error", retry_in_seconds=retry_in)
        if isinstance(error, RequestError):
            record["category"] = error.category
            for key, value in (("endpoint", error.endpoint), ("http_status", error.status),
                               ("coordinator_code", error.coordinator_code),
                               ("request_duration_ms", error.duration_ms),
                               ("request_phase", error.request_phase)):
                if value is not None:
                    record[key] = value
    print(json.dumps(record, sort_keys=True), flush=True)


def _run(client, *, sleep, jitter):
    failures = 0
    last_state = None
    waiting_for_keychain = False
    while True:
        started = time.monotonic()
        failure = None
        recovered_attempts = 0
        try:
            if waiting_for_keychain and client.recover_locked_keychain():
                waiting_for_keychain = False
                _sync_diagnostic("keychain-ready", started=started, failures=0)
            status = client.sync()
            # Foreground resume can clear the persisted pause between waits.
            # A successful sync closes that wait even if this process did not
            # perform the guarded recovery itself.
            if waiting_for_keychain:
                waiting_for_keychain = False
                _sync_diagnostic("keychain-ready", started=started, failures=0)
            recovered_attempts = failures
            failures = 0
            delay = max(5, status.get("next_sync_in", 30))
        except PausedError as error:
            status = client.status()
            if status.get("state") == "paused" and status.get("reason") == "keychain_locked":
                if not waiting_for_keychain:
                    _sync_diagnostic("keychain-waiting", started=started, failures=0)
                    waiting_for_keychain = True
                sleep(KEYCHAIN_WAIT_SECONDS)
                continue
            _sync_diagnostic("sync-stopped", started=started, failures=failures + 1, error=error)
            if status.get("reason") == "keychain_access_required":
                print("Client paused: Keychain access requires foreground authorization. Run resume and sync --once in Terminal before restarting the service.", flush=True)
            else:
                print("Client paused. Inspect status and correct the reported condition.", flush=True)
            return 2
        except ClientError as error:
            failure = error
            failures += 1
            status = client.status()
            if status["state"] == "revoked":
                _sync_diagnostic("sync-stopped", started=started, failures=failures, error=error)
                print("Client stopped: enrollment revoked.", flush=True)
                return 2
            delay = min(300, 5 * 2 ** min(failures - 1, 6))
        delay = max(5, min(300, delay * jitter(0.8, 1.2)))
        if failure is not None:
            _sync_diagnostic("sync-failed", started=started, failures=failures,
                             error=failure, retry_in=delay)
        elif recovered_attempts:
            _sync_diagnostic("sync-recovered", started=started, failures=recovered_attempts)
        current = (status["state"], status.get("reason"))
        if current != last_state:
            print("Client state: " + status["state"] + ".", flush=True)
            last_state = current
        sleep(delay)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    commands = parser.add_subparsers(dest="command", required=True)
    enroll = commands.add_parser("enroll")
    enroll.add_argument("--server", required=True)
    enroll.add_argument("--device-name", required=True)
    enroll.add_argument("--invitation-file", type=Path)
    enroll.add_argument("--allow-loopback-http", action="store_true", help="Local test coordinators only")
    from .share_enrollment import DEFAULT_ACCOUNT_FILE, DEFAULT_SHARE_SERVER
    for name in ("enroll-share", "link-share"):
        share = commands.add_parser(name, help="Use this Mac's Claude Share team sign-in instead of an invitation")
        share.add_argument("--share-server", default=DEFAULT_SHARE_SERVER)
        share.add_argument("--device-name")
        share.add_argument("--account-file", type=Path, default=DEFAULT_ACCOUNT_FILE)
    sync = commands.add_parser("sync")
    sync.add_argument("--once", action="store_true", required=True)
    sync.add_argument("--take-over-native-store", action="store_true")
    for command in ("run", "status", "accounts", "resume", "service-install", "service-remove"):
        commands.add_parser(command)
    doctor = commands.add_parser("doctor", help="Inspect local SSH prerequisites without changing credentials or sessions")
    doctor.add_argument("--ssh", action="store_true", required=True)
    switch = commands.add_parser("switch-account", help="Select an available account for this Mac; quota failover continues")
    switch.add_argument("account_id")
    leave = commands.add_parser("leave")
    leave.add_argument("--restore", action="store_true")
    for name, help_text in (("contribute-account", "Share a fresh subscription login with the enrolled pool"),
                            ("recover-account", "Sign in again to recover a quarantined shared account")):
        contribute = commands.add_parser(name, help=help_text)
        if name == "recover-account":
            contribute.add_argument("account_id")
        contribution_options = contribute.add_mutually_exclusive_group()
        contribution_options.add_argument("--no-browser", action="store_true", help="Print the authorization URL for manual opening")
        if name == "contribute-account":
            contribution_options.add_argument("--status", action="store_true", help="Recover the last add or recovery receipt without exchanging a code")
            contribution_options.add_argument("--cancel", action="store_true", help="Cancel a pending add or recovery login")
    args = parser.parse_args(argv)
    try:
        if sys.platform != "darwin":
            raise ClientError("The native pool client requires macOS.")
        client = Client(args.config)
        if args.command == "enroll":
            invitation = _private_read(args.invitation_file).decode().strip() if args.invitation_file else getpass.getpass("Single-use invitation: ")
            result = client.enroll(args.server, args.device_name, invitation, allow_loopback_http=args.allow_loopback_http)
        elif args.command in ("enroll-share", "link-share"):
            from .share_enrollment import enroll_from_share
            result = enroll_from_share(client, share_server=args.share_server,
                                       device_name=args.device_name, account_file=args.account_file,
                                       link=args.command == "link-share")
        elif args.command == "sync":
            result = client.sync(take_over_native_store=args.take_over_native_store)
        elif args.command == "status":
            result = client.status()
        elif args.command == "doctor":
            from .ssh_health import doctor
            result = doctor(client)
        elif args.command == "accounts":
            result = client.list_accounts()
        elif args.command == "switch-account":
            result = client.sync(account_id=args.account_id)
        elif args.command == "resume":
            result = client.resume()
        elif args.command in ("contribute-account", "recover-account"):
            from .contribute import run_contribution
            result = run_contribution(client, account_id=getattr(args, "account_id", None), no_browser=args.no_browser,
                                      status=getattr(args, "status", False), cancel=getattr(args, "cancel", False))
        elif args.command == "run":
            return run(client)
        elif args.command == "service-install":
            install_service(client)
            result = {"state": "service_installed"}
        elif args.command == "service-remove":
            remove_service()
            result = {"state": "service_removed"}
        else:
            from .gui_exec_service import remove_service as remove_gui_service
            # Refuse active remote work before stopping sync or restoring the
            # account. The bridge atomically drains only an idle owned service.
            remove_gui_service()
            remove_service()
            result = client.leave(restore=args.restore)
        print(json.dumps(result, sort_keys=True))
        return 0
    except ClientError as error:
        print(str(error), file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130
    except Exception:
        # Keychain/backend failures may embed credentials. Do not display tracebacks.
        print("Client operation failed. Check installation and Keychain access; existing state was preserved where possible.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    # Collaborating CLI modules import this package's ClientError. Use the same
    # module instance under -m so their safe diagnostics reach the typed handler.
    from .client import main as cli_main
    raise SystemExit(cli_main())
