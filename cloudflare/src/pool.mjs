import { DurableObject } from 'cloudflare:workers';
import { Provider, ProviderError } from './provider.mjs';

// One named Durable Object owns every refresh lineage in the pool. Inference
// never passes through this service; enrolled Macs receive access tokens only.
const FRESH_SECONDS = 300;
const POLL_SECONDS = 120;
const EXPIRY_MARGIN = 60;
const REFRESH_MARGIN = 300;
const DEVICE_ACTIVE_SECONDS = 300;
const CONTRIBUTION_TTL = 600;
const SHARE_TIMEOUT_MS = 5000;
const METADATA = ['accountUuid', 'emailAddress', 'organizationUuid', 'subscriptionType', 'rateLimitTier'];
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class PoolError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validUsage(value) {
  return object(value) && Object.hasOwn(value, 'five_hour') && Object.hasOwn(value, 'seven_day')
    && Object.entries(value).every(([key, percent]) => (key === 'five_hour' && percent === null)
      || (typeof percent === 'number' && Number.isFinite(percent) && percent >= 0));
}

function resetTimes(usage, raw) {
  if (!usage) return {};
  let resets;
  try { resets = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { resets = null; }
  return Object.fromEntries(Object.entries(usage).map(([key, percent]) => {
    const epoch = object(resets) ? resets[key] : null;
    return [key, percent !== null && typeof epoch === 'number' && Number.isFinite(epoch)
      && epoch > 0 && epoch <= 253402300799 ? epoch : null];
  }));
}

function keys(value, required, optional = []) {
  return object(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function refreshDiagnostic(stage, error, at) {
  // Record only fixed, bounded categories. Never persist an exception message,
  // upstream response body, endpoint, or rotating grant material.
  let reason = `${stage}-error`;
  if (stage === 'provider' && error instanceof ProviderError) {
    if (/^http-[1-5][0-9]{2}$/.test(error.code)
        || ['transport-or-response-error', 'bad-response', 'incomplete-refresh'].includes(error.code)) reason = error.code;
  } else if (stage === 'successor-validation' && error instanceof PoolError) {
    if (['invalid-credential-schema', 'invalid-credential-expiry', 'invalid-credential-scopes',
      'invalid-account-metadata', 'refresh-identity-mismatch'].includes(error.code)) reason = error.code;
  }
  return { stage, reason, at };
}

function base64(bytes) {
  const array = new Uint8Array(bytes);
  let binary = '';
  for (let offset = 0; offset < array.length; offset += 16384) {
    binary += String.fromCharCode(...array.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

function unbase64(value) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function randomToken(bytes) {
  return base64(crypto.getRandomValues(new Uint8Array(bytes)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function secretEqual(left, right) {
  // Compare fixed-size digests, including when the input lengths differ.
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

export function validateCredentials(value) {
  if (!keys(value, ['access_token', 'refresh_token', 'expires_at', 'scopes', 'account'])) {
    throw new PoolError('invalid-credential-schema');
  }
  for (const field of ['access_token', 'refresh_token']) {
    if (typeof value[field] !== 'string' || value[field].length < 1 || value[field].length > 16384 || /\s/u.test(value[field])) {
      throw new PoolError('invalid-credential-schema');
    }
  }
  if (typeof value.expires_at !== 'number' || !Number.isFinite(value.expires_at) || value.expires_at <= 0) {
    throw new PoolError('invalid-credential-expiry');
  }
  if (!Array.isArray(value.scopes) || !value.scopes.includes('user:inference')
      || value.scopes.some(scope => typeof scope !== 'string' || !scope || scope.length > 256)) {
    throw new PoolError('invalid-credential-scopes');
  }
  if (!keys(value.account, METADATA)
      || METADATA.some(key => typeof value.account[key] !== 'string' || !value.account[key] || value.account[key].length > 512)) {
    throw new PoolError('invalid-account-metadata');
  }
  return value;
}

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

// JSON.parse accepts duplicate object keys. Reject those before decoding so
// authorization and credential schemas have the same interpretation everywhere.
function parseBody(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new PoolError('invalid-body'); }
  let position = 0;
  const whitespace = () => { while (/\s/.test(text[position] || '\0')) position++; };
  const string = () => {
    const start = position++;
    while (position < text.length) {
      const char = text[position++];
      if (char === '\\') position++;
      else if (char === '"') return JSON.parse(text.slice(start, position));
    }
    throw new PoolError('invalid-body');
  };
  const walk = (depth = 0) => {
    if (depth > 32) throw new PoolError('invalid-body');
    whitespace();
    const char = text[position];
    if (char === '"') { string(); return; }
    if (char === '{') {
      position++;
      whitespace();
      if (text[position] === '}') { position++; return; }
      const seen = new Set();
      while (position < text.length) {
        whitespace();
        const key = string();
        if (seen.has(key)) throw new PoolError('invalid-body');
        seen.add(key);
        whitespace();
        position++; // colon (syntax already checked by JSON.parse)
        walk(depth + 1);
        whitespace();
        if (text[position++] === '}') return;
      }
    } else if (char === '[') {
      position++;
      whitespace();
      if (text[position] === ']') { position++; return; }
      while (position < text.length) {
        walk(depth + 1);
        whitespace();
        if (text[position++] === ']') return;
      }
    } else {
      while (position < text.length && !/[\s,}\]]/.test(text[position])) position++;
      return;
    }
    throw new PoolError('invalid-body');
  };
  walk();
  if (!object(value)) throw new PoolError('invalid-body');
  return value;
}

async function readBody(request, limit) {
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > limit)) {
    throw new PoolError('invalid-body-size', 413);
  }
  if (!request.body) throw new PoolError('invalid-body-size', 413);
  const reader = request.body.getReader();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(new PoolError('request-timeout', 408)); void reader.cancel().catch(() => {}); }, 15000);
  });
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw new PoolError('invalid-body-size', 413);
      }
      chunks.push(value);
    }
    if (!size || (length !== null && size !== Number(length))) throw new PoolError('invalid-body-size', 413);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let text;
    try { text = decoder.decode(bytes); } catch { throw new PoolError('invalid-body'); }
    return parseBody(text);
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export class PoolObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.provider = new Provider();
    this.lane = Promise.resolve();
    this.maintenance = { started_at: null, finished_at: null, last_error: null };
    this.ready = ctx.blockConcurrencyWhile(async () => {
      let master;
      try { master = unbase64(env.POOL_MASTER_KEY); } catch { throw new Error('invalid-pool-configuration'); }
      if (master.byteLength !== 32 || typeof env.POOL_ADMIN_TOKEN !== 'string' || env.POOL_ADMIN_TOKEN.length < 32) {
        throw new Error('invalid-pool-configuration');
      }
      this.threshold = env.POOL_SWITCH_THRESHOLD === undefined ? 90 : Number(env.POOL_SWITCH_THRESHOLD);
      if (!Number.isFinite(this.threshold) || this.threshold < 1 || this.threshold > 100) throw new Error('invalid-pool-configuration');
      this.cipher = await crypto.subtle.importKey('raw', master, 'AES-GCM', false, ['encrypt', 'decrypt']);
      const schema = [
        `CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY, secret TEXT NOT NULL, generation INTEGER NOT NULL,
          state TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
          usage TEXT, fetched REAL, next_poll REAL NOT NULL DEFAULT 0,
          failures INTEGER NOT NULL DEFAULT 0, error TEXT)`,
        `CREATE TABLE IF NOT EXISTS invitations (
          token_hash TEXT PRIMARY KEY, expires REAL NOT NULL, used INTEGER NOT NULL DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0, account_id TEXT REFERENCES accounts(id), last_seen REAL NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS contributions (
          id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id),
          created REAL NOT NULL, expires REAL NOT NULL, state TEXT NOT NULL,
          secret TEXT, invalid_attempts INTEGER NOT NULL DEFAULT 0, account_id TEXT REFERENCES accounts(id))`,
        'CREATE INDEX IF NOT EXISTS contribution_device_created ON contributions(device_id, created)',
        'CREATE TABLE IF NOT EXISTS audit (at REAL NOT NULL, event TEXT NOT NULL, subject TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS enrollment_limits (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires REAL NOT NULL)',
        'CREATE TABLE IF NOT EXISTS consumed_share_grants (grant_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL, consumed REAL NOT NULL)',
        'CREATE TABLE IF NOT EXISTS pool_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      ];
      this.transaction(() => {
        for (const statement of schema) this.query(statement);
        // Add columns in place so enrolled invitation devices keep their identity.
        const columns = new Set(this.query('PRAGMA table_info(devices)').map(row => row.name));
        for (const column of ['share_account_id', 'share_team_id']) {
          if (!columns.has(column)) this.query(`ALTER TABLE devices ADD COLUMN ${column} TEXT`);
        }
        const accountColumns = new Set(this.query('PRAGMA table_info(accounts)').map(row => row.name));
        if (!accountColumns.has('refresh_diagnostic')) this.query('ALTER TABLE accounts ADD COLUMN refresh_diagnostic TEXT');
        if (!accountColumns.has('usage_reset_at')) this.query('ALTER TABLE accounts ADD COLUMN usage_reset_at TEXT');
        this.query("UPDATE accounts SET state='quarantined',error='interrupted-refresh' WHERE state='refreshing'");
        this.query("UPDATE contributions SET state='uncertain',secret=NULL WHERE state='exchanging'");
        if (!this.one('SELECT value FROM pool_metadata WHERE key=?', 'nullable-session-usage-v2')) {
          // A parser upgrade can repair a previously rejected provider shape.
          // Retry those rows once; never waive rate-limit or grant recovery state.
          this.query("UPDATE accounts SET next_poll=0,failures=0 WHERE state='ready' AND error='bad-usage'");
          this.query('INSERT INTO pool_metadata(key,value) VALUES (?,?)', 'nullable-session-usage-v2', 'applied');
        }
        this.expireContributions();
      });
      await this.ctx.storage.sync();
      // Waking for an existing alarm runs the constructor first. Never replace
      // that alarm; a newly deployed coordinator schedules its existing pool.
      if (await this.ctx.storage.getAlarm() === null) await this.scheduleMaintenance();
    });
  }

  now() { return Date.now() / 1000; }
  query(statement, ...bindings) { return this.sql.exec(statement, ...bindings).toArray(); }
  one(statement, ...bindings) { return this.query(statement, ...bindings)[0]; }
  transaction(callback) { return this.ctx.storage.transactionSync(callback); }
  audit(event, subject) { this.query('INSERT INTO audit VALUES (?,?,?)', this.now(), event, subject); }

  async encrypt(value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.cipher, encoder.encode(JSON.stringify(value)));
    return `v1:${base64(iv)}:${base64(bytes)}`;
  }

  async decrypt(value) {
    const [version, iv, ciphertext, extra] = value.split(':');
    if (version !== 'v1' || extra !== undefined) throw new Error('invalid-encrypted-state');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64(iv) }, this.cipher, unbase64(ciphertext));
    return JSON.parse(decoder.decode(plain));
  }

  mutate(callback) {
    // Only credential/assignment mutations share this lane. Cached catalog and
    // health reads must never wait behind a provider request for another account.
    const result = this.lane.then(async () => { await this.ready; return callback(); });
    this.lane = result.then(() => {}, () => {});
    return result;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const cachedRead = (request.method === 'GET' && path === '/health')
      || (request.method === 'POST' && ['/v1/accounts/list', '/admin/accounts/list',
        '/admin/devices/list', '/admin/maintenance/status'].includes(path));
    try {
      if (cachedRead) { await this.ready; return await this.dispatch(request); }
      return await this.mutate(() => this.dispatch(request));
    } catch (error) {
      return reply(error instanceof PoolError ? error.status : 500,
        { error: error instanceof PoolError ? error.code : 'internal-error' });
    }
  }

  async dueAccounts() {
    const due = [];
    for (const row of this.query("SELECT * FROM accounts WHERE state='ready'")) {
      const credentials = await this.decrypt(row.secret);
      due.push({ row, credentials, at: Math.min(row.next_poll, credentials.expires_at - REFRESH_MARGIN) });
    }
    return due.sort((a, b) => a.at - b.at || a.row.id.localeCompare(b.row.id));
  }

  async scheduleMaintenance({ replace = false } = {}) {
    const due = await this.dueAccounts();
    const current = await this.ctx.storage.getAlarm();
    if (!due.length) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const next = Math.max(this.now() * 1000 + 1000, Math.ceil(due[0].at * 1000));
    // An already scheduled earlier wakeup is harmless. Never postpone work
    // because a client opens its menu or asks for an assignment.
    if (replace || current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  alarm() {
    return this.mutate(async () => {
      // A durable watchdog survives unexpected non-provider failures. Ordinary
      // provider failures already persist their own per-account backoff below.
      await this.ctx.storage.setAlarm(this.now() * 1000 + 60_000);
      this.maintenance.started_at = this.now();
      try {
        const due = await this.dueAccounts();
        if (due.length && due[0].at <= this.now()) await this.pollAccount(due[0].row);
        // Replace the watchdog only after computing the next deadline.
        await this.scheduleMaintenance({ replace: true });
        await this.ctx.storage.sync();
        this.maintenance.last_error = null;
      } catch (error) {
        this.maintenance.last_error = 'maintenance-failed';
        // Keep the watchdog. In particular, do not replay an account whose
        // refresh already entered the durable refreshing state.
        throw error;
      } finally {
        this.maintenance.finished_at = this.now();
      }
    });
  }

  async maintenanceStatus() {
    const alarm = await this.ctx.storage.getAlarm();
    const rows = this.query("SELECT state,fetched,next_poll FROM accounts");
    const ready = rows.filter(row => row.state === 'ready');
    const now = this.now();
    return {
      now, alarm_at: alarm === null ? null : alarm / 1000,
      ready_count: ready.length,
      stale_count: ready.filter(row => row.fetched === null || now - row.fetched > FRESH_SECONDS || now < row.fetched).length,
      quarantined_count: rows.filter(row => row.state === 'quarantined').length,
      refreshing_count: rows.filter(row => row.state === 'refreshing').length,
      started_at: this.maintenance.started_at, finished_at: this.maintenance.finished_at,
      last_error: this.maintenance.last_error,
    };
  }

  async dispatch(request) {
    const url = new URL(request.url);
    if (url.search) throw new PoolError('not-found', 404);
    if (request.method === 'GET' && url.pathname === '/health') {
      return reply(200, { ok: true, mode: 'native-subscription', version: '0.1.0a18' });
    }
    if (request.method !== 'POST') throw new PoolError('not-found', 404);
    const routes = new Set([
      '/v1/enroll', '/v1/enroll/share', '/v1/link/share', '/v1/assignment', '/v1/accounts/list', '/v1/contributions/start', '/v1/contributions/complete',
      '/v1/contributions/status', '/v1/contributions/cancel', '/admin/invites',
      '/admin/accounts/list', '/admin/accounts/import', '/admin/accounts/usage-diagnostic', '/admin/devices/list', '/admin/devices/revoke', '/admin/maintenance/status',
    ]);
    const path = url.pathname;
    if (!routes.has(path)) throw new PoolError('not-found', 404);
    let device;
    if (path.startsWith('/admin/')) {
      const token = this.bearer(request);
      if (!(await secretEqual(token, this.env.POOL_ADMIN_TOKEN))) throw new PoolError('unauthorized', 401);
    } else if (!['/v1/enroll', '/v1/enroll/share'].includes(path)) {
      device = await this.authenticateDevice(this.bearer(request));
    } else {
      await this.limitEnrollment(request.headers.get('CF-Connecting-IP') || 'unknown');
    }
    const body = await readBody(request, path === '/admin/accounts/import' ? 65536 : 8192);
    if (device) await this.checkShareMembership(device);
    let result;
    try {
      switch (path) {
        case '/v1/enroll':
          this.requireKeys(body, ['invitation', 'device_name']);
          result = await this.enroll(body.invitation, body.device_name);
          break;
        case '/v1/enroll/share':
        case '/v1/link/share':
          this.requireKeys(body, ['grant', 'verifier', 'device_name']);
          result = await this.enrollShare(body, device);
          break;
        case '/v1/assignment':
          this.requireKeys(body, [], ['account_id', 'allow_model_limited']);
          if (Object.hasOwn(body, 'account_id') && (typeof body.account_id !== 'string'
              || !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(body.account_id))) throw new PoolError('invalid-account-id');
          if (Object.hasOwn(body, 'allow_model_limited')
              && (body.allow_model_limited !== true || !Object.hasOwn(body, 'account_id'))) throw new PoolError('invalid-body');
          result = await this.assignment(device, body.account_id, body.allow_model_limited === true);
          break;
        case '/v1/accounts/list':
          this.requireKeys(body, [], ['usage_schema']);
          if (Object.hasOwn(body, 'usage_schema') && ![2, 3, 4].includes(body.usage_schema)) throw new PoolError('invalid-body');
          result = await this.memberAccounts(device, body.usage_schema ?? 1);
          break;
        case '/v1/contributions/start':
          this.requireKeys(body, [], ['account_id']);
          if (Object.hasOwn(body, 'account_id') && (typeof body.account_id !== 'string'
              || !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(body.account_id))) throw new PoolError('invalid-account-id');
          result = await this.contributionStart(device, body.account_id);
          break;
        case '/v1/contributions/complete':
          this.requireKeys(body, ['contribution_id', 'code']);
          result = await this.contributionComplete(device, body.contribution_id, body.code);
          break;
        case '/v1/contributions/status':
        case '/v1/contributions/cancel':
          this.requireKeys(body, ['contribution_id']);
          result = path.endsWith('/cancel') ? this.contributionCancel(device, body.contribution_id)
            : this.contributionStatus(device, body.contribution_id);
          break;
        case '/admin/invites':
          this.requireKeys(body, ['ttl']);
          result = await this.invite(body.ttl);
          break;
        case '/admin/maintenance/status':
          this.requireKeys(body, []);
          result = await this.maintenanceStatus();
          break;
        case '/admin/accounts/list':
          this.requireKeys(body, []);
          result = { accounts: await this.listAccounts() };
          break;
        case '/admin/accounts/usage-diagnostic':
          this.requireKeys(body, ['account_id']);
          result = await this.usageDiagnostic(body.account_id);
          break;
        case '/admin/devices/list':
          this.requireKeys(body, []);
          result = { devices: this.query('SELECT id,name,revoked,account_id,last_seen,share_account_id,share_team_id FROM devices ORDER BY last_seen DESC') };
          break;
        case '/admin/devices/revoke':
          this.requireKeys(body, ['device_id']);
          this.revoke(body.device_id);
          result = { ok: true };
          break;
        case '/admin/accounts/import':
          this.requireKeys(body, ['account_id', 'credentials', 'exclusive_owner'], ['replace_quarantined']);
          if (body.replace_quarantined !== undefined && typeof body.replace_quarantined !== 'boolean') throw new PoolError('invalid-body');
          await this.addAccount(body.account_id, body.credentials, body.exclusive_owner, body.replace_quarantined || false);
          result = { ok: true };
          break;
      }
    } finally {
      if (!['/v1/accounts/list', '/admin/accounts/list', '/admin/devices/list', '/admin/maintenance/status'].includes(path)) {
        // Scheduling is outside grant ambiguity handling and before final
        // authorization. A committed successor is never replayed on failure.
        await this.scheduleMaintenance();
      }
    }
    await this.ctx.storage.sync();
    if (device) this.currentDevice(device, { allowLink: path === '/v1/link/share' });
    return reply(200, result);
  }

  requireKeys(body, required, optional = []) {
    if (!keys(body, required, optional)) throw new PoolError('invalid-body');
  }

  bearer(request) {
    const auth = request.headers.get('Authorization') || '';
    if (!/^Bearer [A-Za-z0-9_-]{32,256}$/.test(auth)) throw new PoolError('unauthorized', 401);
    return auth.slice(7);
  }

  async authenticateDevice(token) {
    const device = this.one('SELECT * FROM devices WHERE token_hash=? AND revoked=0', await digest(token));
    if (!device) throw new PoolError('unauthorized', 401);
    return device;
  }

  currentDevice(device, { allowLink = false } = {}) {
    const current = this.one('SELECT * FROM devices WHERE id=? AND token_hash=? AND revoked=0', device.id, device.token_hash);
    if (!current) throw new PoolError('unauthorized', 401);
    if (!allowLink && (current.share_account_id !== device.share_account_id || current.share_team_id !== device.share_team_id)) {
      throw new PoolError('device-context-changed', 409);
    }
    return current;
  }

  shareConfiguration() {
    const server = this.env.POOL_PUBLIC_URL;
    const team = this.env.POOL_SHARE_TEAM_ID;
    let url;
    try { url = new URL(server); } catch { throw new PoolError('share-not-configured', 503); }
    if (!this.env.SHARE_DIRECTORY || url.protocol !== 'https:' || url.origin !== server
        || typeof team !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(team)) {
      throw new PoolError('share-not-configured', 503);
    }
    return { server, team };
  }

  async shareRpc(method, args) {
    this.shareConfiguration();
    const directory = this.env.SHARE_DIRECTORY.get(this.env.SHARE_DIRECTORY.idFromName('directory'));
    let timer;
    try {
      // Only this private cross-script DO binding receives the bridge request.
      // No Share session token is accepted or retained by the pool.
      return await Promise.race([
        (async () => {
          const response = await directory.fetch(`https://share-directory.internal/rpc/${method}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
          });
          if (!response.ok) throw new Error('directory-response');
          const data = await response.json();
          if (!object(data) || !object(data.result) || typeof data.result.ok !== 'boolean') throw new Error('directory-response');
          return data.result;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('directory-timeout')), SHARE_TIMEOUT_MS); }),
      ]);
    } catch {
      throw new PoolError('share-directory-unavailable', 503);
    } finally { clearTimeout(timer); }
  }

  async checkShareMembership(device) {
    // Enrollment checks also use a not-yet-persisted linked identity. Existing
    // bearer-backed devices must remain authorized across every network wait.
    if (device.token_hash) this.currentDevice(device);
    if (device.share_account_id === null && device.share_team_id === null
        && !this.one('SELECT device_id FROM consumed_share_grants WHERE device_id=?', device.id)) return;
    const { server, team } = this.shareConfiguration();
    if (typeof device.share_account_id !== 'string'
        || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(device.share_account_id)
        || device.share_team_id !== team) {
      // Configuration drift or damaged local identity cannot establish removal.
      // Keep the bearer recoverable while withholding every pool operation.
      throw new PoolError('share-not-configured', 503);
    }
    const result = await this.shareRpc('nativePoolMembership', [device.share_account_id, device.share_team_id, server]);
    if (result.ok) {
      if (device.token_hash) this.currentDevice(device);
      return;
    }
    // A structured bridge error is an outage, not proof of membership removal.
    if (Object.hasOwn(result, 'error') || Object.hasOwn(result, 'status')) throw new PoolError('share-directory-unavailable', 503);
    if (this.one('SELECT id FROM devices WHERE id=?', device.id)) this.revoke(device.id);
    await this.ctx.storage.sync();
    throw new PoolError('share-membership-required', 401);
  }

  async enrollShare(body, device) {
    const { server, team } = this.shareConfiguration();
    if (typeof body.grant !== 'string' || !/^[A-Za-z0-9_-]{43}(?![\s\S])/.test(body.grant)
        || typeof body.verifier !== 'string' || !/^[A-Za-z0-9_-]{32,128}(?![\s\S])/.test(body.verifier)) {
      throw new PoolError('invalid-share-grant', 401);
    }
    this.deviceName(body.device_name);
    const hash = await digest(body.grant);
    if (this.one('SELECT grant_hash FROM consumed_share_grants WHERE grant_hash=?', hash)) throw new PoolError('share-grant-used', 401);
    const grant = await this.shareRpc('consumeNativePoolGrant', [body.grant, body.verifier, server]);
    if (!grant.ok) {
      if (Number.isInteger(grant.status) && grant.status >= 400 && grant.status < 500) throw new PoolError('invalid-share-grant', 401);
      throw new PoolError('share-directory-unavailable', 503);
    }
    if (typeof grant.account_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(grant.account_id)
        || grant.team_id !== team || grant.device_name !== body.device_name
        || typeof grant.expires_at !== 'number' || !Number.isFinite(grant.expires_at)
        || grant.expires_at <= this.now() || grant.expires_at > this.now() + 600) {
      throw new PoolError('invalid-share-grant', 401);
    }
    if (device?.share_account_id && (device.share_account_id !== grant.account_id || device.share_team_id !== grant.team_id)) {
      throw new PoolError('share-identity-already-linked', 409);
    }
    const id = device?.id ?? randomToken(16);
    const token = device ? null : randomToken(32);
    const tokenHash = token ? await digest(token) : null;
    const linked = { id, share_account_id: grant.account_id, share_team_id: grant.team_id };
    await this.checkShareMembership(linked);
    return this.transaction(() => {
      // The lane covers RPC waits; the unique hash additionally prevents replay
      // after a worker restart or a bridge response being retried.
      this.query('INSERT INTO consumed_share_grants VALUES (?,?,?)', hash, id, this.now());
      if (device) {
        this.query('UPDATE devices SET share_account_id=?,share_team_id=?,name=? WHERE id=?', grant.account_id, grant.team_id, body.device_name, id);
      } else {
        this.query('INSERT INTO devices(id,token_hash,name,last_seen,share_account_id,share_team_id) VALUES (?,?,?,?,?,?)', id, tokenHash, body.device_name, this.now(), grant.account_id, grant.team_id);
      }
      this.audit(device ? 'device-share-linked' : 'device-share-enrolled', id);
      return { device_id: id, ...(token ? { device_token: token } : {}), share_account_id: grant.account_id, share_team_id: grant.team_id };
    });
  }

  deviceName(name) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new PoolError('invalid-device-name');
  }

  async limitEnrollment(address) {
    const source = await digest(address);
    const now = this.now();
    this.transaction(() => {
      this.query('DELETE FROM enrollment_limits WHERE expires<=?', now);
      for (const [seconds, maximum] of [[60, 20], [3600, 100]]) {
        const window = Math.floor(now / seconds);
        const id = `${source}:${seconds}:${window}`;
        const row = this.one('SELECT count FROM enrollment_limits WHERE id=?', id);
        if ((row?.count || 0) >= maximum) throw new PoolError('enrollment-rate-limit', 429);
        this.query('INSERT INTO enrollment_limits VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET count=count+1', id, 1, (window + 1) * seconds);
      }
    });
  }

  async invite(ttl) {
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 30 || ttl > 86400) throw new PoolError('invitation-ttl-out-of-range');
    const token = randomToken(32);
    const hashed = await digest(token);
    const expires = this.now() + ttl;
    this.transaction(() => {
      this.query('INSERT INTO invitations VALUES (?,?,0)', hashed, expires);
      this.audit('invitation-created', '');
    });
    return { invitation: token, expires_at: expires };
  }

  async enroll(invitation, name) {
    if (typeof invitation !== 'string' || invitation.length < 32 || invitation.length > 256) throw new PoolError('invalid-invitation', 401);
    this.deviceName(name);
    const invitationHash = await digest(invitation);
    const device = randomToken(16), token = randomToken(32), tokenHash = await digest(token);
    return this.transaction(() => {
      const row = this.one('SELECT * FROM invitations WHERE token_hash=? AND used=0 AND expires>?', invitationHash, this.now());
      if (!row) throw new PoolError('invalid-invitation', 401);
      this.query('UPDATE invitations SET used=1 WHERE token_hash=?', invitationHash);
      this.query('INSERT INTO devices(id,token_hash,name,last_seen) VALUES (?,?,?,?)', device, tokenHash, name, this.now());
      this.audit('device-enrolled', device);
      return { device_id: device, device_token: token };
    });
  }

  revoke(device) {
    if (typeof device !== 'string' || !this.one('SELECT id FROM devices WHERE id=?', device)) throw new PoolError('unknown-device', 404);
    this.transaction(() => {
      this.query('UPDATE devices SET revoked=1 WHERE id=?', device);
      this.query("UPDATE contributions SET state='cancelled',secret=NULL WHERE device_id=? AND state='pending'", device);
      this.audit('device-revoked', device);
    });
  }

  async listAccounts() {
    const accounts = [];
    for (const row of this.query('SELECT id,generation,state,verified,fetched,next_poll,error,usage,secret,refresh_diagnostic FROM accounts ORDER BY id')) {
      const credentials = await this.decrypt(row.secret);
      // Only cached quota and human-readable labels leave this admin endpoint.
      // Explicit fields keep grant material and provider IDs out of responses.
      accounts.push({
        id: row.id, generation: row.generation, state: row.state,
        verified: row.verified, fetched: row.fetched, next_poll: row.next_poll,
        expires_at: credentials.expires_at,
        error: row.error, usage: row.usage === null ? null : JSON.parse(row.usage),
        refresh_diagnostic: row.refresh_diagnostic === null ? null : JSON.parse(row.refresh_diagnostic),
        account: {
          emailAddress: credentials.account.emailAddress,
          subscriptionType: credentials.account.subscriptionType,
        },
      });
    }
    return accounts;
  }

  async usageDiagnostic(accountId) {
    if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(accountId)) {
      throw new PoolError('invalid-account-id');
    }
    const row = this.one('SELECT secret FROM accounts WHERE id=?', accountId);
    if (!row) throw new PoolError('unknown-account', 404);
    const credentials = await this.decrypt(row.secret);
    // This read-only diagnostic bypasses poll: inspecting an old/quarantined
    // account must not rotate its grant or change cached quota/recovery state.
    try {
      const diagnostic = await this.provider.usageDiagnostic(credentials.access_token);
      return { account_id: accountId, diagnostic };
    } catch {
      throw new PoolError('usage-diagnostic-unavailable', 502);
    }
  }

  accountAvailability(row, credentials, now) {
    const usage = row.usage === null ? null : JSON.parse(row.usage);
    let reason = null;
    if (row.state !== 'ready') reason = row.state === 'refreshing' ? 'refreshing' : 'quarantined';
    else if (!row.verified) reason = 'unverified';
    else if (credentials.expires_at <= now + EXPIRY_MARGIN) reason = 'token-expiring';
    else if (row.fetched === null || !validUsage(usage)) reason = 'quota-unavailable';
    else if (now - row.fetched < 0 || now - row.fetched > FRESH_SECONDS) reason = 'quota-stale';
    else if (Object.values(usage).some(value => value !== null && value >= this.threshold)) reason = 'quota-exhausted';
    // Automatic routing remains conservative across every reported meter. An
    // explicit selection may use other models when only a scoped meter is full,
    // but never waive identity, expiry, fresh-usage or overall-quota checks.
    let selectionReason = reason;
    if (reason === 'quota-exhausted'
        && (usage.five_hour === null || usage.five_hour < this.threshold)
        && usage.seven_day < this.threshold) selectionReason = null;
    return {
      usage, reason, eligible: reason === null,
      selectable: selectionReason === null, selection_reason: selectionReason,
      usable: row.state === 'ready' && Boolean(row.verified) && credentials.expires_at > now + EXPIRY_MARGIN,
    };
  }

  async accountSnapshots(readyOnly = false) {
    const accounts = [];
    const statement = readyOnly
      ? "SELECT * FROM accounts WHERE state='ready' AND verified=1 ORDER BY id"
      : 'SELECT * FROM accounts ORDER BY id';
    for (const row of this.query(statement)) {
      accounts.push({ row, credentials: await this.decrypt(row.secret) });
    }
    return accounts;
  }

  async memberAccounts(device, usageSchema = 1) {
    const snapshots = await this.accountSnapshots();
    // Membership may change while provider quota or encrypted storage is read.
    // Check again before releasing any pool labels, without changing assignment.
    await this.checkShareMembership(device);
    // Reads bypass the writer lane. A revoke/link may occur during decryption
    // or the membership RPC, so revalidate local authorization synchronously
    // after the last await before disclosing any account metadata.
    const current = this.currentDevice(device);
    const now = this.now();
    return {
      accounts: snapshots.map(({ row, credentials }) => {
        let { usage, eligible, reason, selectable, selection_reason } = this.accountAvailability(row, credentials, now);
        if (usageSchema === 1 && usage !== null && Object.values(usage).some(value => value === null)) {
          // Older menus require every meter to be numeric. Preserve their wire
          // contract without inventing a zero for an explicitly absent meter.
          usage = null;
          eligible = false;
          reason ??= 'quota-unavailable';
        }
        return {
          id: row.id,
          account: { emailAddress: credentials.account.emailAddress, subscriptionType: credentials.account.subscriptionType },
          usage, fetched: row.fetched, expires_at: credentials.expires_at,
          state: row.state, eligible, reason,
          ...(usageSchema >= 3 ? { selectable, selection_reason } : {}),
          ...(usageSchema === 4 ? { reset_at: resetTimes(usage, row.usage_reset_at) } : {}),
        };
      }),
      account_id: current.account_id, threshold: this.threshold,
    };
  }

  async addAccount(id, credentials, exclusiveOwner = false, replaceQuarantined = false) {
    if (exclusiveOwner !== true) throw new PoolError('exclusive-refresh-ownership-required');
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}(?![\s\S])/.test(id)) throw new PoolError('invalid-account-id');
    validateCredentials(credentials);
    const encrypted = await this.encrypt(credentials);
    const existing = this.one('SELECT * FROM accounts WHERE id=?', id);
    if (existing) {
      if (!replaceQuarantined || existing.state !== 'quarantined') throw new PoolError('account-already-exists', 409);
      const previous = await this.decrypt(existing.secret);
      if (['accountUuid', 'organizationUuid'].some(key => previous.account[key] !== credentials.account[key])) throw new PoolError('replacement-account-identity-mismatch', 409);
      if (previous.refresh_token === credentials.refresh_token) throw new PoolError('replacement-requires-fresh-credential-lineage', 409);
      this.transaction(() => {
        this.query("UPDATE accounts SET secret=?,generation=generation+1,state='ready',verified=0,usage=NULL,usage_reset_at=NULL,fetched=NULL,next_poll=0,failures=0,error=NULL,refresh_diagnostic=NULL WHERE id=?", encrypted, id);
        this.audit('quarantined-account-replaced', id);
      });
      return;
    }
    if (replaceQuarantined) throw new PoolError('unknown-quarantined-account', 404);
    for (const row of this.query('SELECT secret FROM accounts')) {
      const previous = await this.decrypt(row.secret);
      if (previous.account.accountUuid === credentials.account.accountUuid) throw new PoolError('provider-account-already-exists', 409);
    }
    this.transaction(() => {
      this.query("INSERT INTO accounts(id,secret,generation,state) VALUES (?,?,1,'ready')", id, encrypted);
      this.audit('account-added', id);
    });
  }

  expireContributions() {
    this.query("UPDATE contributions SET state='expired',secret=NULL WHERE state='pending' AND expires<=?", this.now());
  }

  contribution(device, id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,64}(?![\s\S])/.test(id)) throw new PoolError('unknown-contribution', 404);
    const row = this.one('SELECT * FROM contributions WHERE id=? AND device_id=?', id, device.id);
    if (!row) throw new PoolError('unknown-contribution', 404);
    return row;
  }

  receipt(row) {
    const result = { contribution_id: row.id, state: row.state, expires_at: row.expires };
    if (row.account_id !== null) result.account_id = row.account_id;
    return result;
  }

  finishContribution(row, state, accountId = row.account_id ?? null) {
    // Caller owns the synchronous transaction containing account + receipt.
    const current = this.one('SELECT * FROM contributions WHERE id=?', row.id);
    if (!['pending', 'exchanging'].includes(current.state)) return this.receipt(current);
    this.query('UPDATE contributions SET state=?,secret=NULL,account_id=? WHERE id=?', state, accountId, row.id);
    this.audit(`contribution-${state}`, row.id);
    return this.receipt(this.one('SELECT * FROM contributions WHERE id=?', row.id));
  }

  async contributionStart(device, accountId = null) {
    this.expireContributions();
    let row = this.one("SELECT * FROM contributions WHERE device_id=? AND state='pending'", device.id);
    if (row && row.account_id !== accountId) throw new PoolError('contribution-target-conflict', 409);
    const target = accountId === null ? null : this.one('SELECT generation,state FROM accounts WHERE id=?', accountId);
    if (accountId !== null && (!target || target.state !== 'quarantined')) throw new PoolError('account-not-recoverable', 409);
    let authorizationUrl;
    if (!row) {
      const now = this.now();
      const counts = this.one('SELECT sum(created>?) hourly,count(*) daily FROM contributions WHERE device_id=? AND created>?', now - 3600, device.id, now - 86400);
      if ((counts.hourly || 0) >= 5 || counts.daily >= 20) throw new PoolError('contribution-start-limit', 429);
      const id = randomToken(24);
      const secret = { verifier: randomToken(48), state: randomToken(32) };
      if (target) secret.target_generation = target.generation;
      const encrypted = await this.encrypt(secret);
      authorizationUrl = await this.provider.authorizationUrl(secret.verifier, secret.state);
      await this.checkShareMembership(device);
      this.transaction(() => {
        this.query("INSERT INTO contributions(id,device_id,created,expires,state,secret,account_id) VALUES (?,?,?,?,'pending',?,?)", id, device.id, now, now + CONTRIBUTION_TTL, encrypted, accountId);
        this.audit('contribution-started', id);
      });
      row = this.contribution(device, id);
    } else {
      const secret = await this.decrypt(row.secret);
      if (target && secret.target_generation !== target.generation) throw new PoolError('contribution-target-changed', 409);
      authorizationUrl = await this.provider.authorizationUrl(secret.verifier, secret.state);
      await this.checkShareMembership(device);
    }
    return { ...this.receipt(row), authorization_url: authorizationUrl };
  }

  contributionStatus(device, id) {
    this.expireContributions();
    return this.receipt(this.contribution(device, id));
  }

  contributionCancel(device, id) {
    this.expireContributions();
    const row = this.contribution(device, id);
    return row.state === 'pending' ? this.transaction(() => this.finishContribution(row, 'cancelled')) : this.receipt(row);
  }

  async contributionComplete(device, id, code) {
    this.expireContributions();
    const row = this.contribution(device, id);
    if (row.state !== 'pending') return this.receipt(row);
    const secret = await this.decrypt(row.secret);
    const recovery = row.account_id !== null;
    if (recovery) {
      const target = this.one('SELECT generation,state FROM accounts WHERE id=?', row.account_id);
      if (!target || target.state !== 'quarantined' || target.generation !== secret.target_generation) {
        return this.transaction(() => this.finishContribution(row, 'failed'));
      }
    }
    const match = typeof code === 'string' && code.length <= 4225 ? code.match(/^([\x21-\x22\x24-\x7e]{1,4096})#([A-Za-z0-9_-]{32,128})$/) : null;
    if (!match || match[0] !== code || !(await secretEqual(match[2], secret.state))) {
      const result = this.transaction(() => {
        const attempts = row.invalid_attempts + 1;
        this.query('UPDATE contributions SET invalid_attempts=? WHERE id=?', attempts, row.id);
        return attempts >= 3 ? this.finishContribution(row, 'failed') : null;
      });
      if (result) return result;
      throw new PoolError('invalid-authorization-code');
    }
    this.transaction(() => {
      this.query("UPDATE contributions SET state='exchanging' WHERE id=?", row.id);
      this.audit('contribution-exchanging', row.id);
    });
    // Explicitly establish durable ownership before sending a one-use code.
    await this.ctx.storage.sync();
    try {
      const credentials = validateCredentials(await this.provider.exchangeCode(match[1], secret.verifier, secret.state));
      if (credentials.expires_at <= this.now() + EXPIRY_MARGIN || !['pro', 'max', 'team', 'enterprise'].includes(credentials.account.subscriptionType)) {
        throw new PoolError('ineligible-subscription');
      }
      if (recovery) {
        const target = this.one('SELECT * FROM accounts WHERE id=?', row.account_id);
        const previous = target ? await this.decrypt(target.secret) : null;
        const matching = target?.state === 'quarantined' && target.generation === secret.target_generation
          && ['accountUuid', 'organizationUuid'].every(key => previous.account[key] === credentials.account[key])
          && previous.refresh_token !== credentials.refresh_token;
        // Membership may have changed during the one-use exchange or decrypt.
        await this.checkShareMembership(device);
        if (!matching) return this.transaction(() => this.finishContribution(row, 'failed'));
        const encrypted = await this.encrypt(credentials);
        await this.checkShareMembership(device);
        return this.transaction(() => {
          const current = this.contribution(device, row.id);
          if (current.state !== 'exchanging') return this.receipt(current);
          const latest = this.one('SELECT generation,state FROM accounts WHERE id=?', row.account_id);
          if (!latest || latest.state !== 'quarantined' || latest.generation !== secret.target_generation) {
            return this.finishContribution(row, 'failed');
          }
          this.query("UPDATE accounts SET secret=?,generation=generation+1,state='ready',verified=1,usage=NULL,usage_reset_at=NULL,fetched=NULL,next_poll=0,failures=0,error=NULL,refresh_diagnostic=NULL WHERE id=?", encrypted, row.account_id);
          this.audit('quarantined-account-replaced', row.account_id);
          return this.finishContribution(row, 'recovered');
        });
      }
      for (const account of this.query('SELECT id,secret FROM accounts')) {
        const previous = await this.decrypt(account.secret);
        if (previous.account.accountUuid === credentials.account.accountUuid) {
          await this.checkShareMembership(device);
          return this.transaction(() => this.finishContribution(row, 'duplicate', account.id));
        }
      }
      const accountId = `contrib-${Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
      const encrypted = await this.encrypt(credentials);
      await this.checkShareMembership(device);
      return this.transaction(() => {
        this.query("INSERT INTO accounts(id,secret,generation,state,verified) VALUES (?,?,1,'ready',1)", accountId, encrypted);
        this.audit('account-added', accountId);
        return this.finishContribution(row, 'added', accountId);
      });
    } catch (error) {
      // A failed response may follow successful consumption. Never replay it.
      const receipt = this.transaction(() => {
        const current = this.contribution(device, row.id);
        return current.state === 'exchanging' ? this.finishContribution(row, 'uncertain') : this.receipt(current);
      });
      if (error instanceof PoolError && ['share-membership-required', 'share-directory-unavailable', 'share-not-configured'].includes(error.code)) throw error;
      return receipt;
    }
  }

  quarantine(id, error, diagnostic = null) {
    this.transaction(() => {
      this.query("UPDATE accounts SET state='quarantined',error=?,refresh_diagnostic=? WHERE id=?", error, diagnostic === null ? null : JSON.stringify(diagnostic), id);
      this.audit('account-quarantined', id);
    });
  }

  async pollAccount(row) {
    if (row.state !== 'ready') return;
    const now = this.now();
    let credentials = await this.decrypt(row.secret);
    if (credentials.expires_at <= now + REFRESH_MARGIN) {
      this.transaction(() => {
        this.query("UPDATE accounts SET state='refreshing',refresh_diagnostic=NULL WHERE id=?", row.id);
        this.audit('refresh-started', row.id);
      });
      let stage = 'ownership-persistence';
      try {
        await this.ctx.storage.sync();
        stage = 'provider';
        const material = await this.provider.refresh(credentials);
        stage = 'successor-validation';
        const successor = validateCredentials(material);
        if (['accountUuid', 'organizationUuid'].some(key => successor.account[key] !== credentials.account[key])) {
          throw new PoolError('refresh-identity-mismatch');
        }
        stage = 'encryption';
        const encrypted = await this.encrypt(successor);
        stage = 'persistence';
        this.transaction(() => {
          this.query("UPDATE accounts SET secret=?,generation=generation+1,state='ready',verified=0,next_poll=0,refresh_diagnostic=NULL WHERE id=?", encrypted, row.id);
          this.audit('refresh-completed', row.id);
        });
        await this.ctx.storage.sync();
        credentials = successor;
        row = this.one('SELECT * FROM accounts WHERE id=?', row.id);
      } catch (error) {
        this.quarantine(row.id, 'refresh-uncertain-reimport-fresh-lineage', refreshDiagnostic(stage, error, this.now()));
        return;
      }
    }
    if (now < row.next_poll) return;
    try {
      if (!row.verified) {
        const identity = await this.provider.identity(credentials.access_token);
        if (['accountUuid', 'organizationUuid'].some(key => identity[key] !== credentials.account[key])) {
          this.quarantine(row.id, 'identity-mismatch');
          return;
        }
        if (identity.emailAddress) credentials.account.emailAddress = identity.emailAddress;
        const encrypted = await this.encrypt(credentials);
        this.query('UPDATE accounts SET verified=1,secret=? WHERE id=?', encrypted, row.id);
      }
      const { usage, reset_at } = await this.provider.usageSnapshot(credentials.access_token);
      if (!validUsage(usage)) throw new ProviderError('bad-usage');
      this.query('UPDATE accounts SET usage=?,usage_reset_at=?,fetched=?,next_poll=?,failures=0,error=NULL WHERE id=?', JSON.stringify(usage), JSON.stringify(resetTimes(usage, reset_at)), this.now(), this.now() + POLL_SECONDS, row.id);
    } catch (error) {
      let code = error instanceof ProviderError ? error.code : 'provider-error';
      if (!['http-429', 'http-401', 'http-403', 'bad-usage', 'bad-profile', 'transport-or-response-error'].includes(code)) code = 'provider-error';
      if (['http-401', 'http-403'].includes(code)) {
        this.quarantine(row.id, code);
        return;
      }
      const failures = row.failures + 1;
      const delay = Math.min(3600, (code === 'http-429' ? 600 : 120) * 2 ** Math.min(failures - 1, 5));
      const retry = error instanceof ProviderError ? (error.retry_after ?? error.retryAfter ?? 0) : 0;
      this.query('UPDATE accounts SET next_poll=?,failures=?,error=? WHERE id=?', this.now() + Math.max(delay, Number.isFinite(retry) ? Math.min(86400, Math.max(0, retry)) : 0), failures, code, row.id);
    }
  }

  async assignment(device, requestedAccount, allowModelLimited = false) {
    const snapshots = await this.accountSnapshots(true);
    await this.checkShareMembership(device);
    const now = this.now();
    const loads = new Map(this.query('SELECT account_id,count(*) n FROM devices WHERE revoked=0 AND last_seen>? GROUP BY account_id', now - DEVICE_ACTIVE_SECONDS).map(row => [row.account_id, row.n]));
    const usable = new Map(), selectable = new Map(), eligible = [];
    for (const snapshot of snapshots) {
      const { row, credentials } = snapshot;
      const availability = this.accountAvailability(row, credentials, now);
      if (availability.usable) usable.set(row.id, snapshot);
      if (availability.selectable) selectable.set(row.id, availability);
      if (availability.eligible) eligible.push([loads.get(row.id) || 0,
        Math.max(...Object.values(availability.usage).filter(value => value !== null)), row.id]);
    }
    const current = device.account_id;
    let chosen, state;
    if (requestedAccount !== undefined) {
      const availability = selectable.get(requestedAccount);
      if (!availability || (!availability.eligible && !allowModelLimited)) throw new PoolError('account-unavailable', 409);
      chosen = requestedAccount;
      state = availability.eligible ? 'fresh' : 'quota_exhausted';
    } else if (eligible.some(candidate => candidate[2] === current)) {
      chosen = current;
      state = 'fresh';
    } else if (eligible.length) {
      eligible.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
      chosen = eligible[0][2];
      state = 'fresh';
    } else if (usable.has(current)) {
      chosen = current;
      const row = usable.get(current).row;
      state = row.fetched === null || now - row.fetched > FRESH_SECONDS ? 'quota_stale' : 'quota_exhausted';
    } else {
      throw new PoolError('no-eligible-account', 503);
    }
    const { row, credentials } = usable.get(chosen);
    this.transaction(() => {
      this.query('UPDATE devices SET account_id=?,last_seen=? WHERE id=?', chosen, now, device.id);
      if (current !== chosen) this.audit('assignment-changed', device.id);
    });
    return {
      account_id: chosen, generation: row.generation, access_token: credentials.access_token,
      expires_at: credentials.expires_at, scopes: credentials.scopes,
      account: Object.fromEntries(METADATA.map(key => [key, credentials.account[key]])),
      renew_after: Math.min(60, Math.max(1, credentials.expires_at - now - EXPIRY_MARGIN)), state,
    };
  }
}
