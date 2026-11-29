# Native team pool on Cloudflare

The pool runs as a separate Worker and one SQLite Durable Object in an existing
Cloudflare account. It can share the account used by Claude Share, but has its own
Worker, database, encryption key, and administrator credential. An optional
private binding to Claude Share's directory enables membership-based enrollment;
Share's rooms and containers remain independent of native inference.

This is the experimental two-Mac pilot. Automated tests use fake provider
credentials. Real browser authorization has succeeded on the first Mac; provider
renewal and Desktop continuity on both Macs remain in the
[acceptance worksheet](team-pilot-acceptance.md).

## What Cloudflare handles

The coordinator stores encrypted subscription credentials, owns their refresh
operations, issues one-use invitations, accepts account contributions, and assigns
access tokens to enrolled Macs. Inference goes directly from Claude Desktop Code
to Anthropic. No API-key billing, inference gateway, or Fast-mode enablement is
introduced. Fast remains subject to the provider's separate paid-credit rules.

The singleton `team-pool-v1` serializes provider grants. It commits an in-flight
marker before any token exchange and commits successors before delivery. After
an interrupted grant, it quarantines that account or marks the contribution
uncertain rather than replaying a possibly consumed credential.

Credentials and pending PKCE verifiers are AES-GCM encrypted with an independent
Worker secret. Invitation and device tokens are stored as hashes. Only access
tokens are delivered to Macs. Revoking a device stops future deliveries; it
cannot revoke a provider token already delivered. Administrators who can change
Worker code or read its secrets remain trusted with the whole pool.

## Deploy

Use Node.js 22 or newer, Python 3.12 or newer, and an authenticated Wrangler
session for the intended Cloudflare account. Worker/Durable Object usage is billed
to that account. No container or AWS host is required.

```sh
cd cloudflare
npm ci
npm test
npm run check
```

Choose a unique Worker name in `wrangler.toml`. Set `CLOUDFLARE_ACCOUNT_ID` to the
intended account when deploying. `POOL_SWITCH_THRESHOLD` currently uses 98 percent;
change it before deployment if the pool should switch earlier. From a18,
provider polling runs on a durable alarm, normally no more often than once per
120 seconds per account. Each alarm processes one due account and schedules the
next, respecting provider backoff and the credential renewal margin. Polling
continues when no Mac is requesting the pool.
If every account is stale or exhausted, an already assigned Mac keeps its valid
token with a degraded status; a new assignment fails instead of inventing capacity.

Generate independent secrets in a private directory outside the repository:

```sh
mkdir -p "$HOME/.config/claude-desktop-swap"
chmod 700 "$HOME/.config/claude-desktop-swap"
python3 - <<'PY'
import base64, json, os, secrets
from pathlib import Path
path = Path.home() / '.config/claude-desktop-swap/worker-secrets.json'
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as output:
    json.dump({'POOL_MASTER_KEY': base64.b64encode(secrets.token_bytes(32)).decode(),
               'POOL_ADMIN_TOKEN': secrets.token_urlsafe(32)}, output)
PY
npm run deploy
npx wrangler secret bulk "$HOME/.config/claude-desktop-swap/worker-secrets.json"
```

Before secrets are installed, the Worker returns `503 coordinator-not-configured`.
Never replace `POOL_MASTER_KEY` on an existing database: existing credentials would
become unreadable. Retain its private backup. Do not rename the Durable Object
binding, class, or singleton identity during a routine update.

Create a private `cloudflare-admin.json` alongside the secret file with exactly
`server` (the deployed HTTPS origin) and `admin_token` (the value of
`POOL_ADMIN_TOKEN`). Keep its permissions at `0600`. Do not put tokens in shell
arguments, source control, shared documents, or logs.

From the repository root:

```sh
python3 scripts/cloudflare_pool_admin.py accounts
python3 scripts/cloudflare_pool_admin.py devices
python3 scripts/cloudflare_pool_admin.py maintenance
python3 scripts/cloudflare_pool_admin.py invite --out "$HOME/teammate-1.invite"
```

Each invitation is single-use and lasts 24 hours by default. Give each teammate
only their own file through a private channel. The admin CLI never prints the
invitation itself. `GET /health` returns service status without account/device data.
The a18 `maintenance` command reports the scheduled alarm, last maintenance
start/finish, and ready/stale/quarantined counts without credentials. These
cached diagnostics remain available while a provider request is running.
The alarm and account observations are durable. The start/finish/error fields
describe only the current Durable Object instance and can be null after it
restarts; use account `fetched` timestamps to verify progress across restarts.

## Teammate setup

For the Paradigm Claude Share organization, use the
[one-time Mac setup with your existing Share sign-in](share-org-setup.md).
No invitation token is needed. The invitation flow below remains available for
an independently administered pilot that does not link a Share organization.

Each teammate needs macOS, Claude Desktop with local Code initialized, and
[uv](https://docs.astral.sh/uv/getting-started/installation/). Keep their original
Desktop login so their existing conversation index remains visible. Quit Desktop
for the initial setup, then run:

```sh
git clone --single-branch --branch codex/team-pool \
  https://github.com/Paradigm-Study/claude-desktop-swap.git
cd claude-desktop-swap
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python .
sudo .venv/bin/python scripts/desktop_swap.py install --user "$USER"
```

Keep this folder in place; the background agent uses its virtual environment.
If `cswap`'s menu-bar service is running, unload it, and stop any `cswap auto`
loops. A teammate does not need to install `cswap` to use the team client.

```sh
launchctl disable "gui/$(id -u)/com.cswap.menubar"
launchctl bootout "gui/$(id -u)/com.cswap.menubar"
```

The unload command may report that the service does not exist on a fresh Mac.
Disabling it also prevents it from restarting at the next login.
Use a terminal without Claude gateway/API-key environment overrides. Replace
the coordinator URL below with the verified deployment URL:

```sh
.venv/bin/team-pool-client enroll \
  --server https://YOUR-POOL.YOUR-SUBDOMAIN.workers.dev \
  --device-name "$(scutil --get ComputerName)"
```

Paste the one-use invitation into the hidden prompt. Alternatively, pass
`--invitation-file /absolute/path/teammate-1.invite` after setting that file to
mode `0600`. Enrollment itself does not change native credentials.

If the pool is empty, contribute its first account before syncing. Otherwise:

```sh
.venv/bin/team-pool-client sync --once --take-over-native-store
.venv/bin/team-pool-client service-install
.venv/bin/team-pool-client status
python3 scripts/install_team_status.py install
```

Reopen Desktop and resume an existing local Code conversation. Verify a harmless
normal-speed turn. A running service alone does not prove Desktop interoperability.
The separate [Claude Swap menu bar](team-status-menu.md) shows all shared accounts and quota, switches this Mac through the coordinator,
and starts browser account contribution. Its helper uses the existing guarded
client; it does not run a second account selector.
Use client 0.1.0a5 or newer; earlier pilot clients could repeatedly undo Keychain
approval. See [Keychain recovery and writer limits](keychain-access.md).

## Contribute an account from any enrolled Mac

```sh
.venv/bin/team-pool-client contribute-account
```

Sign into the intended subscription account on the official Claude page. Paste
the resulting `code#state` into the terminal's hidden prompt. The coordinator owns
the resulting refresh credentials, and the account joins the common pool.
This flow does not read or replace the Mac's current native login. Only contribute
accounts authorized for this group's use; account quota and resource permissions
are shared. It does not create per-person budgets or extra subscription capacity.

If the submission result is unclear, use `contribute-account --status`; do not
resubmit a possibly consumed code. `--cancel` cancels an unfinished login. Full
recovery behavior is in the [pilot runbook](team-pilot.md).

Existing personal `cswap` credentials are not uploaded automatically. A deliberate
transfer must stop every other refresh writer and replace refresh-capable local
material. After the server rotates a token, an old local backup may no longer be
usable; rollback must use current authoritative credentials or a fresh login.

## Member menu API

Enrolled devices use `POST /v1/accounts/list` for an explicit credential-free list
of account labels, quota, freshness and eligibility. Current Share membership is
checked before and after provider waits. The list does not change assignment.

`POST /v1/assignment` still accepts `{}` for automatic selection. A request with
`account_id` selects that account only if fresh usage and token validity make it
eligible. Unavailable selections return HTTP 409 without changing the assignment.
Manual selection applies only to that device and stays sticky until normal quota
failover; it does not reserve quota exclusively.
The native client commits through the same ownership checks and recovery journal.
Changing credentials does not retry a failed turn or replace credentials already
cached inside an in-flight turn or subagent.

Client a16 requests catalog `usage_schema: 3`. This preserves automatic
`eligible` / `reason` and adds `selectable` / `selection_reason` for explicit
manual selection. Schemas 1 and 2 retain their previous shape and policy. With
`account_id` and `allow_model_limited: true`, assignment checks the same
authentication, freshness, token and overall weekly/session quota guards, but a
model-specific weekly limit does not block the explicit choice. A limited model
remains limited. Such a selection returns `quota_exhausted` to retain the warning
about automatic eligibility; a16 accepts that result only for the requested
account. Requests without the opt-in keep the old all-meter selection rule.

Automatic assignment does not change: it prefers an account with all reported
meters below the threshold. When none is eligible, it retains the current usable
credential. A manually selected model-limited account may therefore be replaced
as soon as a fully eligible alternative appears. Deploy the schema-3 coordinator
before updating clients; a new client fails clearly against an older coordinator
instead of guessing manual eligibility.

Client a17 requests `usage_schema: 4`, adding `reset_at` alongside the schema-3
fields. This map uses the same keys as `usage`, with provider-reported Unix
timestamps or null for unknown reset times. Old catalog schemas remain unchanged.
The coordinator stores reset metadata with the matching usage reading from one
provider request. Reset dates do not participate in quota eligibility and do not
establish that a past window has renewed. Existing rows receive unknown dates
until their next ordinary successful poll; deployment does not force provider
polling or change credential renewal.

## Operations and limits

Use `cloudflare_pool_admin.py revoke DEVICE_ID` to stop further deliveries to a
device. Lists expose only operational metadata, never tokens. The explicit
`import-account` command is reserved for credentials whose refresh ownership has
already been transferred; teammates normally use browser contribution.

The a12 menu supports targeted recovery of a quarantined account through a fresh
browser authorization. Its pending contribution is bound to the selected account
and generation. Completion must match the account and organization and replace
the old refresh credential with a fresh one. The existing pool ID is retained;
cached quota and backoff are cleared for a new provider check. Ordinary additions
continue to return duplicate for existing accounts, including quarantined ones.

Admin account metadata records an allowlisted stage, reason, and time for future
refresh failures. It never includes raw exceptions, provider response bodies,
authorization URLs, or credentials. Historical failures remain unknown. A
provider response error, successor validation failure, encryption failure, or
persistence failure can leave a renewal uncertain; these diagnostics help
distinguish them without retrying a potentially consumed refresh credential.

The Worker is deliberately a small shared pool. Provider grants and assignment
changes remain serialized, but a catalog read does not wait behind provider
network requests. Assignments use committed quota and credential state instead
of polling the entire pool inline. They still require fresh usage for a new
selection and preserve the valid current credential when usage is unavailable.
Initial account addition or recovery may briefly await the first scheduled
usage check. Provider outages and rejected sign-ins still appear honestly as
unavailable or stale; a18 does not relax the freshness limit or replay uncertain
refresh tokens. No claims are made that changing accounts will automatically
retry a failed turn or an already running subagent.

For normal code deployments, retain the existing Worker secrets and Durable Object
identity. Do not restore an old database snapshot containing consumed refresh
tokens; quarantine uncertain accounts and authorize fresh lineages instead.

To stop synchronization and restore the Mac's displaced personal login, quit
Desktop and use:

```sh
.venv/bin/team-pool-client service-remove
.venv/bin/team-pool-client leave --restore
```

Only restart a personal `cswap` selector after the team service has stopped and
the original native state has been restored. Re-enable its LaunchAgent with
`launchctl enable "gui/$(id -u)/com.cswap.menubar"` before loading it again.
Keep the original Desktop profile.
