import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const ADMIN = 'test-admin-token-which-is-more-than-thirty-two-bytes';
const MASTER = Buffer.alloc(32, 0x71).toString('base64');
const fixture = fileURLToPath(new URL('./fixtures/worker.mjs', import.meta.url));
const TOKEN_PATH = '/v1/oauth/token';
const PROFILE_PATH = '/api/oauth/profile';
const USAGE_PATH = '/api/oauth/usage';

function credentials(name, expiresAt) {
  return {
    access_token: `access-secret-${name}`, refresh_token: `refresh-secret-${name}`,
    expires_at: expiresAt, scopes: ['user:inference', 'user:profile'],
    account: {
      accountUuid: name, emailAddress: `${name}@example.test`,
      organizationUuid: `org-${name}`, subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_20x',
    },
  };
}

function header(options, name) {
  const headers = options.headers;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
    }
  } else if (headers?.get) return headers.get(name);
  else for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

class FakeAnthropic {
  constructor() {
    this.quotas = new Map();
    this.accesses = new Map();
    this.refreshes = new Map();
    this.grants = new Map();
    this.calls = [];
    this.usageFailure = null;
    this.refreshFailure = null;
    this.identityOverride = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const options = { headers: request.headers };
    if (url.origin === 'https://api.anthropic.com' && url.pathname === PROFILE_PATH && request.method === 'GET') {
      this.calls.push({ type: 'profile' });
      const name = this.accesses.get(header(options, 'authorization')?.replace(/^Bearer /, ''));
      if (!name) return this.reply(401, { error: 'unknown-test-token' });
      return this.reply(200, {
        account: { uuid: this.identityOverride ?? name, email: `${name}@example.test` },
        organization: { uuid: this.organizationOverride ?? `org-${name}`, organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
      });
    }
    if (url.origin === 'https://api.anthropic.com' && url.pathname === USAGE_PATH && request.method === 'GET') {
      this.calls.push({ type: 'usage' });
      await this.beforeUsage?.();
      if (this.usageFailure) return this.reply(this.usageFailure, { error: 'test-error' }, { 'retry-after': '600' });
      const name = this.accesses.get(header(options, 'authorization')?.replace(/^Bearer /, ''));
      if (!name) return this.reply(401, { error: 'unknown-test-token' });
      if (this.rawUsage) return this.reply(200, this.rawUsage);
      const quota = this.quotas.get(name) ?? { five_hour: 10, seven_day: 10 };
      return this.reply(200, Object.fromEntries(Object.entries(quota).map(([key, utilization]) => [key, { utilization }])));
    }
    if (url.origin === 'https://platform.claude.com' && url.pathname === TOKEN_PATH && request.method === 'POST') {
      const body = await request.json();
      await this.beforeGrant?.(body);
      if (body.grant_type === 'authorization_code') {
        this.calls.push({ type: 'exchange', code: body.code, verifier: body.code_verifier, state: body.state });
        const name = this.grants.get(body.code);
        if (!name) return this.reply(400, { error: 'invalid_grant' });
        return this.grant(name, 'contributed');
      }
      assert.equal(body.grant_type, 'refresh_token');
      this.calls.push({ type: 'refresh' });
      if (this.refreshFailure) return this.reply(this.refreshFailure, { error: 'sensitive-provider-error' });
      const name = this.refreshes.get(body.refresh_token);
      if (!name) return this.reply(400, { error: 'invalid_grant' });
      this.refreshes.delete(body.refresh_token);
      return this.grant(name, 'renewed');
    }
    throw new Error(`Unexpected outbound request blocked by test: ${request.method} ${url.origin}${url.pathname}`);
  }

  reply(statusCode, body, headers = {}) {
    return Response.json(body, { status: statusCode, headers });
  }

  register(value, quota = 10) {
    const name = value.account.accountUuid;
    this.accesses.set(value.access_token, name);
    this.refreshes.set(value.refresh_token, name);
    this.quotas.set(name, { five_hour: quota, seven_day: 10 });
  }

  grant(name, prefix) {
    const access = `${prefix}-access-secret-${name}`;
    const refresh = this.refreshOverride ?? `${prefix}-refresh-secret-${name}`;
    this.accesses.set(access, name);
    this.refreshes.set(refresh, name);
    return this.reply(200, { access_token: access, refresh_token: refresh,
      expires_in: 3600, token_type: 'Bearer', scope: 'user:inference user:profile' });
  }

  count(type) { return this.calls.filter((call) => call.type === type).length; }
}

class Harness {
  async start() {
    this.path = await mkdtemp(join(tmpdir(), 'claude-pool-do-'));
    this.now = Math.floor(Date.now() / 1000);
    this.provider = new FakeAnthropic();
    await this.boot();
  }

  async boot() {
    const main = this.production ? fileURLToPath(new URL('../src/worker.mjs', import.meta.url)) : fixture;
    this.mf = new Miniflare(convertV4MiniflareOptions({
      name: 'pool-integration',
      modules: await Promise.all([...new Set([main, fixture, fileURLToPath(new URL('../src/pool.mjs', import.meta.url)), fileURLToPath(new URL('../src/provider.mjs', import.meta.url))])].map(async (path) => ({ type: 'ESModule', path, contents: await readFile(path, 'utf8') + (this.production && path === main ? "\nexport { FixtureDirectory } from '../test/fixtures/worker.mjs';\n" : '') }))),
      compatibilityDate: '2026-04-01',
      durableObjects: { POOL: { className: this.production ? 'PoolObject' : 'FixturePool', useSQLite: true }, SHARE_DIRECTORY: { className: 'FixtureDirectory', useSQLite: true } },
      resourcePersistencePath: this.path,
      bindings: { POOL_MASTER_KEY: MASTER, POOL_ADMIN_TOKEN: ADMIN, POOL_SWITCH_THRESHOLD: '98', POOL_PUBLIC_URL: 'https://pool.example.test', POOL_SHARE_TEAM_ID: 'paradigm-team', FIXTURE_TIME: this.now, ...this.bindingOverrides },
      ratelimits: { ENROLL_LIMIT: { namespace_id: '991122', simple: { limit: 2, period: 60 } } },
      outboundService: (request) => this.provider.fetch(request),
    }));
    await this.mf.ready;
  }

  async restart() { await this.mf.dispose(); await this.boot(); }
  async close() { await this.mf?.dispose(); await rm(this.path, { recursive: true, force: true }); }

  async request(path, body = {}, token, { raw, expected = 200 } = {}) {
    const response = await this.mf.dispatchFetch(`https://pool.example.test${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: raw ?? JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(value)}`);
    if (!path.startsWith('/__test/')) assert.equal(response.headers.get('cache-control'), 'no-store');
    return value;
  }

  admin(path, body = {}, options) { return this.request(`/admin/${path}`, body, ADMIN, options); }
  async shareGrant({ account_id = 'share-account', team_id = 'paradigm-team', device_name = 'Share Mac', expires_at = this.now + 120, replay = false } = {}) {
    const grant = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('hex');
    await this.request('/__test/share/grant', { grant, challenge, account_id, team_id, device_name, expires_at, replay });
    return { grant, verifier, device_name };
  }
  async shareEnroll(options) { return this.request('/v1/enroll/share', await this.shareGrant(options)); }
  async shareMember(member, account_id = 'share-account', team_id = 'paradigm-team') {
    return this.request('/__test/share/member', { member, account_id, team_id });
  }
  async shareOutage(outage) { return this.request('/__test/share/outage', { outage }); }
  async invite() { return (await this.admin('invites', { ttl: 86400 })).invitation; }
  async enroll(name = 'Test Mac') { return this.request('/v1/enroll', { invitation: await this.invite(), device_name: name }); }
  async add(name = 'a', expiry = this.now + 10000, quota = 10) {
    const value = credentials(name, expiry);
    this.provider.register(value, quota);
    await this.admin('accounts/import', { account_id: name, credentials: value, exclusive_owner: true });
    return value;
  }
  assignment(device, options) { return this.request('/v1/assignment', {}, device.device_token, options); }
  async maintainedRequest(path, body = {}, token, options) {
    await this.maintain();
    return this.request(path, body, token, options);
  }
  maintainedAssignment(device, options) { return this.maintainedRequest('/v1/assignment', {}, device.device_token, options); }
  maintainedCatalog(body, token, options) { return this.maintainedRequest('/v1/accounts/list', body, token, options); }
  async maintain() {
    // Explicitly advance independent maintenance, never as a side effect of a
    // catalog/assignment request. Async-contract tests call one turn directly.
    for (let remaining = 100; remaining > 0; remaining--) {
      if (!(await this.request('/__test/maintenance-state')).due) return;
      await this.request('/__test/maintenance');
    }
    throw new Error('Maintenance failed to make progress');
  }
  async advance(seconds) { this.now += seconds; await this.request('/__test/clock', { now: this.now }); }
  async sql(sql, ...args) { return (await this.request('/__test/sql', { sql, args })).rows; }
  startContribution(device, accountId) { return this.request('/v1/contributions/start', accountId ? { account_id: accountId } : {}, device.device_token); }
  code(operation, code = 'valid-manual-code') { return `${code}#${new URL(operation.authorization_url).searchParams.get('state')}`; }
  complete(device, operation, code = this.code(operation), options) {
    return this.request('/v1/contributions/complete', { contribution_id: operation.contribution_id, code }, device.device_token, options);
  }
  receipt(action, device, operation, options) {
    return this.request(`/v1/contributions/${action}`, { contribution_id: operation.contribution_id }, device.device_token, options);
  }
}

let h;
beforeEach(async () => { h = new Harness(); await h.start(); });
afterEach(async () => { await h?.close(); });

test('single-use invitation redemption is atomic under concurrent devices', async () => {
  const invitation = await h.invite();
  const responses = await Promise.all(Array.from({ length: 16 }, (_, i) => h.mf.dispatchFetch('https://pool.example.test/v1/enroll', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invitation, device_name: `Mac ${i}` }),
  })));
  assert.equal(responses.filter((response) => response.status === 200).length, 1);
  assert.ok(responses.every((response) => [200, 401].includes(response.status)));
  assert.equal((await h.admin('devices/list')).devices.length, 1);
  await Promise.all(responses.map((response) => response.arrayBuffer()));
  const expired = await h.admin('invites', { ttl: 30 });
  await h.advance(31);
  await h.request('/v1/enroll', { invitation: expired.invitation, device_name: 'Late Mac' }, undefined, { expected: 401 });
});

test('two Macs balance fresh accounts, keep sticky assignments, and switch at configured quota', async () => {
  await h.add('a', undefined, 10); await h.add('b', undefined, 20);
  const first = await h.enroll('First Mac'); const second = await h.enroll('Second Mac');
  assert.equal((await h.maintainedAssignment(first)).account_id, 'a');
  assert.equal((await h.maintainedAssignment(first)).account_id, 'a');
  assert.equal((await h.maintainedAssignment(second)).account_id, 'b');
  assert.equal(h.provider.count('usage'), 2);
  h.provider.quotas.set('a', { five_hour: 98, seven_day: 10 });
  await h.advance(121);
  const switched = await h.maintainedAssignment(first);
  assert.equal(switched.account_id, 'b');
  assert.equal(switched.state, 'fresh');
  assert.equal(Object.hasOwn(switched, 'refresh_token'), false);
  assert.deepEqual(Object.keys(switched.account).sort(), Object.keys(credentials('b', 1).account).sort());
});

test('admin account diagnostics expose cached actual usage and a safe label without credentials or provider calls', async () => {
  const value = await h.add('measured');
  const before = (await h.admin('accounts/list')).accounts[0];
  assert.equal(before.usage, null);
  assert.deepEqual(before.account, { emailAddress: 'measured@example.test', subscriptionType: 'max' });
  assert.equal(h.provider.calls.length, 0, 'listing imported accounts must not contact the provider');
  h.provider.rawUsage = {
    five_hour: { utilization: 40, resets_at: '2026-10-27T02:00:00Z' },
    seven_day: { utilization: 78, resets_at: '2026-10-30T02:00:00Z' },
    seven_day_breakdown: { as_of: '2026-10-26T20:00:00Z', window_started_at: '2026-10-23T02:00:00Z', rows: [] },
    limits: [{ kind: 'weekly_scoped', group: 'weekly', percent: 7.8,
      is_active: false, scope: { model: { display_name: 'Fable' } } }],
  };
  const device = await h.enroll();
  assert.equal((await h.maintainedAssignment(device)).account_id, 'measured');
  const calls = h.provider.calls.length;
  const response = await h.admin('accounts/list');
  const account = response.accounts[0];
  assert.deepEqual(account.usage, { five_hour: 40, seven_day: 78, 'weekly_scoped:fable': 7.8 });
  assert.deepEqual(account.account, { emailAddress: 'measured@example.test', subscriptionType: 'max' });
  assert.equal(account.verified, 1);
  assert.equal(account.state, 'ready');
  assert.equal(account.fetched, h.now);
  assert.deepEqual(Object.keys(account).sort(), [
    'account', 'error', 'expires_at', 'fetched', 'generation', 'id', 'next_poll', 'refresh_diagnostic', 'state', 'usage', 'verified',
  ]);
  assert.equal(h.provider.calls.length, calls, 'admin diagnostics must use cached observations');
  const raw = JSON.stringify(response);
  const encrypted = (await h.sql('SELECT secret FROM accounts WHERE id=?', 'measured'))[0].secret;
  for (const forbidden of [value.access_token, value.refresh_token, encrypted, 'access_token', 'refresh_token',
    'accountUuid', 'organizationUuid', 'rateLimitTier', 'scopes', 'secret']) {
    assert.equal(raw.includes(forbidden), false, 'admin diagnostics must not return credential material or additional identity fields');
  }
  await h.request('/admin/accounts/list', {}, device.device_token, { expected: 401 });
  const health = await h.mf.dispatchFetch('https://pool.example.test/health');
  assert.deepEqual(await health.json(), { ok: true, mode: 'native-subscription', version: '0.1.0a18' });
  assert.equal(h.provider.calls.length, calls);
});

test('usage diagnostics require admin authentication and an exact validated account identifier', async () => {
  await h.add();
  const device = await h.enroll();
  for (const token of [undefined, device.device_token, 'unknown-bearer-which-is-more-than-thirty-two-bytes']) {
    await h.request('/admin/accounts/usage-diagnostic', { account_id: 'a' }, token, { expected: 401 });
  }
  for (const body of [{}, { account_id: 'a', refresh: true }, { account_id: null }, { account_id: 3 },
    { account_id: {} }, { account_id: '' }, { account_id: 'a\n' }, { account_id: 'a'.repeat(65) }]) {
    await h.admin('accounts/usage-diagnostic', body, { expected: 400 });
  }
  assert.deepEqual(await h.admin('accounts/usage-diagnostic', { account_id: 'missing' }, { expected: 404 }),
    { error: 'unknown-account' });
  assert.equal(h.provider.calls.length, 0, 'authorization and input failures must not query the provider');
});

test('usage diagnostics inspect only selected usage without refreshing or changing any persistent state', async () => {
  const value = await h.add('selected', h.now - 1);
  await h.add('untouched', h.now - 1);
  await h.enroll();
  await h.sql("UPDATE accounts SET state='quarantined',usage=?,fetched=?,next_poll=?,error='refresh-uncertain-reimport-fresh-lineage' WHERE id=?",
    JSON.stringify({ five_hour: 100, seven_day: 100 }), h.now - 86400, h.now + 3600, 'selected');
  h.provider.rawUsage = {
    five_hour: { utilization: 12, resets_at: '2026-11-03T02:00:00Z', access_token: value.access_token },
    seven_day: { utilization: 21, resets_at: '2026-11-06T02:00:00Z' },
    private_unrelated_field: { credentials: value.refresh_token },
  };
  const before = {};
  for (const table of ['accounts', 'devices', 'audit']) before[table] = await h.sql(`SELECT * FROM ${table}`);
  const result = await h.admin('accounts/usage-diagnostic', { account_id: 'selected' });
  assert.deepEqual(Object.keys(result).sort(), ['account_id', 'diagnostic']);
  assert.equal(result.account_id, 'selected');
  assert.equal(typeof result.diagnostic, 'object');
  assert.notEqual(result.diagnostic, null);
  assert.equal(Array.isArray(result.diagnostic), false);
  assert.equal(h.provider.count('usage'), 1);
  assert.equal(h.provider.count('refresh'), 0);
  assert.equal(h.provider.count('profile'), 0);
  for (const table of ['accounts', 'devices', 'audit']) {
    assert.deepEqual(await h.sql(`SELECT * FROM ${table}`), before[table], `${table} must remain unchanged`);
  }
  const raw = JSON.stringify(result);
  for (const forbidden of [value.access_token, value.refresh_token, 'access_token', 'refresh_token',
    'private_unrelated_field', 'credentials', before.accounts[0].secret]) {
    assert.equal(raw.includes(forbidden), false, 'diagnostics must not expose credential material or unrelated raw fields');
  }
});

test('usage diagnostic provider failures return a fixed error without quarantining or touching quota state', async () => {
  await h.add();
  const before = await h.sql('SELECT * FROM accounts');
  const audit = await h.sql('SELECT * FROM audit');
  for (const failure of [401, 429, 500]) {
    h.provider.usageFailure = failure;
    assert.deepEqual(await h.admin('accounts/usage-diagnostic', { account_id: 'a' }, { expected: 502 }),
      { error: 'usage-diagnostic-unavailable' });
    assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
    assert.deepEqual(await h.sql('SELECT * FROM audit'), audit);
  }
  assert.equal(h.provider.count('usage'), 3);
  assert.equal(h.provider.count('refresh'), 0);
});

test('member pool listing reads maintained quota, returns only safe fields, and never assigns or touches a device', async () => {
  const value = await h.add('measured');
  await h.add('spent', undefined, 100);
  const device = await h.shareEnroll();
  const before = (await h.admin('devices/list')).devices;
  await h.advance(30);
  const result = await h.maintainedCatalog({}, device.device_token);
  assert.equal(result.account_id, null);
  assert.equal(result.threshold, 98);
  assert.equal(h.provider.count('usage'), 2);
  assert.deepEqual((await h.admin('devices/list')).devices, before);
  assert.deepEqual(Object.keys(result).sort(), ['account_id', 'accounts', 'threshold']);
  assert.deepEqual(result.accounts[0], {
    id: 'measured', account: { emailAddress: 'measured@example.test', subscriptionType: 'max' },
    usage: { five_hour: 10, seven_day: 10 }, fetched: h.now, expires_at: value.expires_at,
    state: 'ready', eligible: true, reason: null,
  });
  assert.equal(result.accounts[1].eligible, false);
  assert.equal(result.accounts[1].reason, 'quota-exhausted');
  const raw = JSON.stringify(result);
  const encrypted = (await h.sql('SELECT secret FROM accounts WHERE id=?', 'measured'))[0].secret;
  for (const forbidden of [value.access_token, value.refresh_token, encrypted, device.device_token,
    'access_token', 'refresh_token', 'accountUuid', 'organizationUuid', 'rateLimitTier', 'scopes',
    'secret', 'generation', 'token_hash', 'share_account_id', 'share_team_id']) {
    assert.equal(raw.includes(forbidden), false, `member listing must not expose ${forbidden}`);
  }
  await h.maintainedCatalog({}, device.device_token);
  assert.equal(h.provider.count('usage'), 2, 'fresh listing must reuse quota instead of polling every menu open');
  await h.maintainedAssignment(device);
  const assigned = (await h.admin('devices/list')).devices;
  assert.equal((await h.maintainedCatalog({}, device.device_token)).account_id, 'measured');
  assert.deepEqual((await h.admin('devices/list')).devices, assigned);
});

test('member menu endpoints reject absent, admin, revoked, and removed-member credentials before provider calls', async () => {
  await h.add();
  for (const [path, body] of [['/v1/accounts/list', {}], ['/v1/assignment', { account_id: 'a' }]]) {
    for (const token of [undefined, ADMIN, 'unknown-bearer-which-is-more-than-thirty-two-bytes']) {
      await h.request(path, body, token, { expected: 401 });
    }
  }
  const revoked = await h.enroll();
  await h.admin('devices/revoke', { device_id: revoked.device_id });
  await h.request('/v1/accounts/list', {}, revoked.device_token, { expected: 401 });
  await h.request('/v1/assignment', { account_id: 'a' }, revoked.device_token, { expected: 401 });
  const removed = await h.shareEnroll();
  await h.shareMember(false);
  assert.deepEqual(await h.request('/v1/accounts/list', {}, removed.device_token, { expected: 401 }),
    { error: 'share-membership-required' });
  await h.request('/v1/assignment', { account_id: 'a' }, removed.device_token, { expected: 401 });
  assert.equal(h.provider.calls.length, 0);
});

test('member menu schemas reject extra fields and malformed requested account IDs without polling', async () => {
  const device = await h.shareEnroll();
  await h.add();
  await h.request('/v1/accounts/list', { account_id: 'a' }, device.device_token, { expected: 400 });
  for (const account_id of [null, 0, {}, '', 'a b', 'a\n', 'a'.repeat(65)]) {
    assert.deepEqual(await h.request('/v1/assignment', { account_id }, device.device_token, { expected: 400 }),
      { error: 'invalid-account-id' });
  }
  await h.request('/v1/assignment', { account_id: 'a', force: true }, device.device_token, { expected: 400 });
  for (const usage_schema of [null, false, 1, 5, '2', '3', '4', {}]) {
    await h.request('/v1/accounts/list', { usage_schema }, device.device_token, { expected: 400 });
  }
  for (const body of [
    { allow_model_limited: true },
    ...[null, false, 1, 'true', {}].map(allow_model_limited => ({ account_id: 'a', allow_model_limited })),
  ]) {
    assert.deepEqual(await h.request('/v1/assignment', body, device.device_token, { expected: 400 }),
      { error: 'invalid-body' });
  }
  assert.equal(h.provider.calls.length, 0);
});

test('schema3 distinguishes manual selection from automatic eligibility without changing prior catalog contracts', async () => {
  const value = await h.add('limited');
  h.provider.rawUsage = {
    five_hour: null, seven_day: { utilization: 49 },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 49 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 100, scope: { model: { display_name: 'Fable' } } },
    ],
  };
  const device = await h.shareEnroll();
  const before = (await h.admin('devices/list')).devices;
  const legacy = await h.maintainedCatalog({}, device.device_token);
  const current = await h.maintainedCatalog({ usage_schema: 2 }, device.device_token);
  const manual = await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  const priorKeys = ['account', 'eligible', 'expires_at', 'fetched', 'id', 'reason', 'state', 'usage'];
  assert.deepEqual(Object.keys(legacy.accounts[0]).sort(), priorKeys);
  assert.deepEqual(Object.keys(current.accounts[0]).sort(), priorKeys);
  assert.equal(legacy.accounts[0].usage, null);
  assert.equal(legacy.accounts[0].eligible, false);
  assert.equal(legacy.accounts[0].reason, 'quota-exhausted');
  assert.deepEqual(current.accounts[0].usage, { five_hour: null, seven_day: 49, 'weekly_scoped:fable': 100 });
  assert.equal(current.accounts[0].eligible, false);
  assert.equal(current.accounts[0].reason, 'quota-exhausted');
  assert.deepEqual(manual.accounts[0], { ...current.accounts[0], selectable: true, selection_reason: null });
  assert.deepEqual(Object.keys(manual).sort(), ['account_id', 'accounts', 'threshold']);
  assert.equal(h.provider.count('usage'), 1, 'all catalog versions reuse the same complete observation');
  assert.deepEqual((await h.admin('devices/list')).devices, before, 'selection hints must not assign an account');
  for (const secret of [value.access_token, value.refresh_token, device.device_token]) {
    assert.equal(JSON.stringify(manual).includes(secret), false);
  }
  const selected = await h.maintainedRequest('/v1/assignment', { account_id: 'limited', allow_model_limited: true }, device.device_token);
  assert.equal(selected.account_id, 'limited');
  assert.equal(selected.state, 'quota_exhausted');
});

test('schema4 adds matching reset metadata without changing older schemas or eligibility', async () => {
  const credential = await h.add('limited');
  const weekly = new Date((h.now + 3600) * 1000).toISOString();
  const scoped = new Date((h.now + 7200) * 1000).toISOString();
  h.provider.rawUsage = {
    five_hour: null, seven_day: { utilization: 49, resets_at: weekly },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 49, resets_at: weekly },
      { kind: 'weekly_scoped', group: 'weekly', percent: 100, resets_at: scoped,
        scope: { model: { display_name: 'Fable' } } },
    ],
  };
  const device = await h.shareEnroll();
  const prior = await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  const result = await h.maintainedCatalog({ usage_schema: 4 }, device.device_token);
  assert.deepEqual(result.accounts[0], { ...prior.accounts[0], reset_at: {
    five_hour: null, seven_day: h.now + 3600, 'weekly_scoped:fable': h.now + 7200,
  } });
  assert.equal(result.accounts[0].eligible, false);
  assert.equal(result.accounts[0].selectable, true);
  assert.equal(h.provider.count('usage'), 1, 'one observation populates every catalog version');
  for (const usage_schema of [undefined, 2, 3]) {
    const old = await h.maintainedCatalog(usage_schema ? { usage_schema } : {}, device.device_token);
    assert.equal(Object.hasOwn(old.accounts[0], 'reset_at'), false);
  }
  for (const forbidden of [credential.access_token, credential.refresh_token, device.device_token]) {
    assert.equal(JSON.stringify(result).includes(forbidden), false);
  }
  const stored = (await h.sql('SELECT usage,usage_reset_at,fetched FROM accounts WHERE id=?', 'limited'))[0];
  assert.deepEqual(JSON.parse(stored.usage), result.accounts[0].usage);
  assert.deepEqual(JSON.parse(stored.usage_reset_at), result.accounts[0].reset_at);
  assert.equal(stored.fetched, result.accounts[0].fetched);
});

test('old stored usage gains unknown reset metadata without repolling or changing enrollment', async () => {
  await h.add('old');
  const device = await h.shareEnroll();
  await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  const before = await h.sql('SELECT secret,generation,usage,fetched,next_poll FROM accounts');
  const devices = (await h.admin('devices/list')).devices;
  await h.sql('ALTER TABLE accounts DROP COLUMN usage_reset_at');
  const calls = h.provider.calls.length;
  await h.restart();
  const result = await h.maintainedCatalog({ usage_schema: 4 }, device.device_token);
  assert.deepEqual(result.accounts[0].reset_at, { five_hour: null, seven_day: null });
  assert.equal(h.provider.calls.length, calls);
  assert.deepEqual(await h.sql('SELECT secret,generation,usage,fetched,next_poll FROM accounts'), before);
  assert.deepEqual((await h.admin('devices/list')).devices, devices);
});

test('stale and quarantined reset dates retain their observation across restart', async () => {
  await h.add('limited');
  const date = new Date((h.now + 60) * 1000).toISOString();
  h.provider.rawUsage = { five_hour: { utilization: 20, resets_at: date },
    seven_day: { utilization: 40, resets_at: date } };
  const device = await h.shareEnroll();
  const first = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  h.provider.usageFailure = 429;
  await h.advance(301);
  const stale = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  assert.equal(stale.reason, 'quota-stale');
  assert.deepEqual(stale.reset_at, first.reset_at);
  assert.equal(stale.fetched, first.fetched);
  await h.restart();
  const persisted = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  assert.deepEqual(persisted, stale);
  await h.sql("UPDATE accounts SET state='quarantined',error='http-401' WHERE id=?", 'limited');
  const calls = h.provider.calls.length;
  const quarantined = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  assert.equal(quarantined.reason, 'quarantined');
  assert.deepEqual(quarantined.reset_at, first.reset_at);
  assert.equal(quarantined.fetched, first.fetched);
  assert.equal(h.provider.calls.length, calls, 'displaying reset metadata must not recover authentication');
});

test('unknown reset metadata does not reject otherwise fresh quota and absent usage returns no dates', async () => {
  await h.add('known');
  h.provider.rawUsage = { five_hour: { utilization: 20, resets_at: 'invalid' },
    seven_day: { utilization: 40, resets_at: null } };
  const device = await h.shareEnroll();
  const measured = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  assert.equal(measured.eligible, true);
  assert.deepEqual(measured.reset_at, { five_hour: null, seven_day: null });
  await h.sql("UPDATE accounts SET state='quarantined',usage=NULL WHERE id=?", 'known');
  const absent = (await h.maintainedCatalog({ usage_schema: 4 }, device.device_token)).accounts[0];
  assert.equal(absent.usage, null);
  assert.deepEqual(absent.reset_at, {});
});

test('admin replacement clears cached reset dates along with the old quota observation', async () => {
  const old = await h.add('replace');
  const device = await h.enroll();
  h.provider.rawUsage = { five_hour: { utilization: 20, resets_at: '2026-11-27T01:00:00Z' },
    seven_day: { utilization: 40, resets_at: '2026-11-28T01:00:00Z' } };
  await h.maintainedAssignment(device);
  await h.sql("UPDATE accounts SET state='quarantined' WHERE id=?", 'replace');
  const replacement = { ...old, access_token: 'fresh-replacement-access', refresh_token: 'fresh-replacement-refresh' };
  h.provider.register(replacement);
  await h.admin('accounts/import', { account_id: 'replace', credentials: replacement,
    exclusive_owner: true, replace_quarantined: true });
  const row = (await h.sql('SELECT usage,usage_reset_at,fetched,next_poll FROM accounts WHERE id=?', 'replace'))[0];
  assert.deepEqual(row, { usage: null, usage_reset_at: null, fetched: null, next_poll: 0 });
});

test('nullable session quota is explicit for schema2 menus while legacy menus and automatic clients remain compatible', async () => {
  await h.add('nullable');
  h.provider.rawUsage = {
    five_hour: null, seven_day: { utilization: 11 },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 11 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 8, scope: { model: { display_name: 'Sonnet' } } },
    ],
  };
  const device = await h.shareEnroll();
  const before = (await h.admin('devices/list')).devices;
  const legacy = await h.maintainedCatalog({}, device.device_token);
  assert.equal(legacy.accounts[0].usage, null);
  assert.equal(legacy.accounts[0].eligible, false);
  assert.equal(legacy.accounts[0].reason, 'quota-unavailable');
  assert.deepEqual(Object.keys(legacy.accounts[0]).sort(),
    ['account', 'eligible', 'expires_at', 'fetched', 'id', 'reason', 'state', 'usage']);
  const current = await h.maintainedCatalog({ usage_schema: 2 }, device.device_token);
  assert.deepEqual(current.accounts[0].usage, { five_hour: null, seven_day: 11, 'weekly_scoped:sonnet': 8 });
  assert.equal(current.accounts[0].eligible, true);
  assert.equal(current.accounts[0].reason, null);
  assert.equal(h.provider.count('usage'), 1, 'catalog versions must reuse the same observation');
  assert.deepEqual((await h.admin('devices/list')).devices, before, 'neither menu version assigns an account');
  assert.equal(JSON.parse((await h.sql('SELECT usage FROM accounts WHERE id=?', 'nullable'))[0].usage).five_hour, null);
  const automatic = await h.maintainedAssignment(device);
  assert.equal(automatic.account_id, 'nullable');
  assert.equal(automatic.state, 'fresh');
  assert.equal(Object.hasOwn(automatic, 'usage'), false, 'automatic clients retain their existing response contract');
  assert.equal((await h.maintainedRequest('/v1/assignment', { account_id: 'nullable' }, device.device_token)).account_id, 'nullable');
});

test('nullable session quota still enforces known weekly and model quotas and preserves legacy failure reasons', async () => {
  await h.add('nullable');
  h.provider.rawUsage = {
    five_hour: null, seven_day: { utilization: 11 },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 11 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 98, scope: { model: { display_name: 'Sonnet' } } },
    ],
  };
  const device = await h.shareEnroll();
  const current = await h.maintainedCatalog({ usage_schema: 2 }, device.device_token);
  assert.equal(current.accounts[0].eligible, false);
  assert.equal(current.accounts[0].reason, 'quota-exhausted');
  const legacy = await h.maintainedCatalog({}, device.device_token);
  assert.equal(legacy.accounts[0].usage, null);
  assert.equal(legacy.accounts[0].reason, 'quota-exhausted');
  await h.maintainedRequest('/v1/assignment', { account_id: 'nullable' }, device.device_token, { expected: 409 });
  assert.equal((await h.admin('devices/list')).devices[0].account_id, null);
  h.provider.usageFailure = 429;
  await h.advance(301);
  const stale = await h.maintainedCatalog({}, device.device_token);
  assert.equal(stale.accounts[0].reason, 'quota-stale');
  assert.equal(stale.accounts[0].usage, null);
});

test('unknown session quota without canonical weekly evidence remains unavailable and preserves prior observations', async () => {
  await h.add();
  const device = await h.shareEnroll();
  await h.maintainedAssignment(device);
  h.provider.rawUsage = { five_hour: null, seven_day: { utilization: 11 }, limits: [] };
  await h.advance(301);
  const result = await h.maintainedCatalog({ usage_schema: 2 }, device.device_token);
  assert.equal(result.accounts[0].reason, 'quota-stale');
  assert.equal(result.accounts[0].eligible, false);
  assert.deepEqual(result.accounts[0].usage, { five_hour: 10, seven_day: 10 });
  assert.equal((await h.admin('accounts/list')).accounts[0].error, 'bad-usage');
  await h.maintainedRequest('/v1/assignment', { account_id: 'a' }, device.device_token, { expected: 409 });
});

test('nullable quota schema migration retries parser failures once without waiving rate limits or quarantine', async () => {
  for (const id of ['parser-failure', 'rate-limited', 'quarantined']) await h.add(id);
  await h.sql('DELETE FROM pool_metadata WHERE key=?', 'nullable-session-usage-v2');
  const oldUsage = JSON.stringify({ five_hour: 100, seven_day: 100 });
  await h.sql("UPDATE accounts SET usage=?,fetched=?,next_poll=?,failures=8,error='bad-usage'", oldUsage, h.now - 172800, h.now + 3600);
  await h.sql("UPDATE accounts SET error='http-429' WHERE id='rate-limited'");
  await h.sql("UPDATE accounts SET state='quarantined' WHERE id='quarantined'");
  const before = await h.sql('SELECT * FROM accounts ORDER BY id');
  const audit = await h.sql('SELECT * FROM audit');
  await h.restart();
  const after = await h.sql('SELECT * FROM accounts ORDER BY id');
  const parser = after.find(row => row.id === 'parser-failure');
  assert.deepEqual(parser, { ...before.find(row => row.id === 'parser-failure'), next_poll: 0, failures: 0 });
  for (const id of ['rate-limited', 'quarantined']) {
    assert.deepEqual(after.find(row => row.id === id), before.find(row => row.id === id));
  }
  assert.deepEqual(await h.sql('SELECT * FROM audit'), audit);
  assert.equal(h.provider.calls.length, 0, 'schema migration must not make provider requests');
  h.provider.rawUsage = { five_hour: null, seven_day: { utilization: 11 },
    limits: [{ kind: 'weekly_all', group: 'weekly', percent: 11 }] };
  const device = await h.enroll();
  const recovered = await h.maintainedCatalog({ usage_schema: 2 }, device.device_token);
  const recoveredAccount = recovered.accounts.find(row => row.id === 'parser-failure');
  assert.deepEqual(recoveredAccount.usage, { five_hour: null, seven_day: 11 });
  assert.equal(recoveredAccount.eligible, true);
  assert.equal(h.provider.count('usage'), 1, 'rate-limited and quarantined rows must not be queried');
  assert.equal((await h.admin('accounts/list')).accounts.find(row => row.id === 'parser-failure').error, null);
  await h.sql("UPDATE accounts SET next_poll=?,failures=8,error='bad-usage' WHERE id='parser-failure'", h.now + 3600);
  const recurring = await h.sql('SELECT * FROM accounts ORDER BY id');
  await h.restart();
  assert.deepEqual(await h.sql('SELECT * FROM accounts ORDER BY id'), recurring, 'restart must not bypass backoff after the migration was recorded');
});

test('concurrent menu listing and selection share the single refresh owner', async () => {
  await h.add('a', h.now + 1);
  const device = await h.shareEnroll();
  const responses = await Promise.all([
    h.maintainedCatalog({}, device.device_token),
    h.maintainedRequest('/v1/assignment', { account_id: 'a' }, device.device_token),
    h.maintainedCatalog({}, device.device_token),
  ]);
  assert.equal(h.provider.count('refresh'), 1);
  assert.equal(h.provider.count('usage'), 1);
  assert.equal(responses[1].generation, 2);
  assert.equal(responses[1].access_token, 'renewed-access-secret-a');
  assert.equal(responses[0].accounts[0].eligible, true);
  assert.equal(responses[2].accounts[0].eligible, true);
  await h.restart();
  assert.equal((await h.maintainedAssignment(device)).generation, 2);
  assert.equal(h.provider.count('refresh'), 1);
});

test('manual account selection overrides balancing, stays sticky, and resumes normal quota failover', async () => {
  await h.add('a', undefined, 10);
  await h.add('b', undefined, 20);
  const device = await h.shareEnroll();
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
  const selected = await h.maintainedRequest('/v1/assignment', { account_id: 'b' }, device.device_token);
  assert.equal(selected.account_id, 'b');
  assert.equal(selected.state, 'fresh');
  assert.equal(selected.access_token, 'access-secret-b');
  assert.equal(Object.hasOwn(selected, 'refresh_token'), false);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'b');
  assert.equal((await h.maintainedRequest('/v1/assignment', { account_id: 'b' }, device.device_token)).account_id, 'b');
  assert.equal((await h.sql("SELECT * FROM audit WHERE event='assignment-changed'")).length, 2);
  h.provider.quotas.set('b', { five_hour: 98, seven_day: 20 });
  await h.advance(121);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});

test('explicit model-limited selection persists with no automatic alternative while automatic routing stays conservative', async () => {
  await h.add('a');
  await h.add('b');
  h.provider.rawUsage = {
    five_hour: { utilization: 66 }, seven_day: { utilization: 49 },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 49 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 98, scope: { model: { display_name: 'Fable' } } },
    ],
  };
  const device = await h.shareEnroll();
  await h.maintainedAssignment(device, { expected: 503 });
  await h.maintainedRequest('/v1/assignment', { account_id: 'b' }, device.device_token, { expected: 409 });
  assert.equal((await h.admin('devices/list')).devices[0].account_id, null,
    'legacy selection and new automatic assignment must not use the scoped-limited row');
  const selected = await h.maintainedRequest('/v1/assignment', { account_id: 'b', allow_model_limited: true }, device.device_token);
  assert.equal(selected.account_id, 'b');
  assert.equal(selected.state, 'quota_exhausted', 'the model restriction must remain visible');
  assert.equal(selected.access_token, 'access-secret-b');
  assert.equal(Object.hasOwn(selected, 'refresh_token'), false);
  assert.deepEqual((await h.maintainedAssignment(device)), selected);
  await h.restart();
  assert.deepEqual((await h.maintainedAssignment(device)), selected, 'a new coordinator instance preserves the explicit assignment');
  await h.maintainedAssignment(await h.enroll('New Mac'), { expected: 503 });
  assert.equal((await h.sql("SELECT * FROM audit WHERE event='assignment-changed'")).length, 1);

  h.provider.rawUsage = undefined;
  await h.add('healthy');
  const automatic = await h.maintainedAssignment(device);
  assert.equal(automatic.account_id, 'healthy');
  assert.equal(automatic.state, 'fresh', 'a fully eligible alternative still wins normal automatic failover');
  const requested = await h.maintainedRequest('/v1/assignment', { account_id: 'healthy', allow_model_limited: true }, device.device_token);
  assert.equal(requested.state, 'fresh', 'opt-in does not mark an unrestricted account exhausted');
  const catalog = await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  assert.equal(catalog.accounts.find(row => row.id === 'healthy').selectable, true);
  assert.equal(catalog.accounts.find(row => row.id === 'healthy').eligible, true);
  assert.equal(catalog.accounts.find(row => row.id === 'b').eligible, false);
});

test('manual model-limit opt-in cannot bypass base quota, unknown usage, freshness, or account readiness', async () => {
  const device = await h.shareEnroll();
  const goodUsage = { five_hour: 49, seven_day: 66, 'weekly_scoped:fable': 100 };
  const cases = [
    { id: 'session-spent', usage: { ...goodUsage, five_hour: 98 }, reason: 'quota-exhausted' },
    { id: 'weekly-spent', usage: { ...goodUsage, five_hour: null, seven_day: 98 }, reason: 'quota-exhausted' },
    { id: 'stale', fetched: h.now - 301, reason: 'quota-stale' },
    { id: 'future', fetched: h.now + 1, reason: 'quota-stale' },
    { id: 'missing', fetched: null, reason: 'quota-unavailable' },
    { id: 'invalid', usage: { five_hour: 49 }, reason: 'quota-unavailable' },
    { id: 'unverified', verified: 0, reason: 'unverified' },
    { id: 'quarantined', state: 'quarantined', reason: 'quarantined' },
  ];
  for (const entry of cases) {
    await h.add(entry.id);
    await h.sql('UPDATE accounts SET state=?,verified=?,usage=?,fetched=?,next_poll=? WHERE id=?',
      entry.state ?? 'ready', entry.verified ?? 1, JSON.stringify(entry.usage ?? goodUsage),
      Object.hasOwn(entry, 'fetched') ? entry.fetched : h.now, h.now + 600, entry.id);
  }
  const before = (await h.admin('devices/list')).devices;
  const catalog = await h.request('/v1/accounts/list', { usage_schema: 3 }, device.device_token);
  for (const entry of cases) {
    const row = catalog.accounts.find(row => row.id === entry.id);
    assert.equal(row.selectable, false, entry.id);
    assert.equal(row.selection_reason, entry.reason, entry.id);
    assert.equal(row.eligible, false, entry.id);
    assert.equal(row.reason, entry.reason, entry.id);
    assert.deepEqual(await h.request('/v1/assignment', { account_id: entry.id, allow_model_limited: true },
      device.device_token, { expected: 409 }), { error: 'account-unavailable' });
  }
  assert.deepEqual((await h.admin('devices/list')).devices, before);
  assert.equal((await h.sql("SELECT * FROM audit WHERE event='assignment-changed'")).length, 0);
  assert.equal(h.provider.calls.length, 0, 'manual override must respect readiness and polling backoff');
});

test('manual model-limit opt-in cannot reuse a rejected sign-in or failed expired-token refresh', async () => {
  await h.add('rejected');
  h.provider.quotas.set('rejected', { five_hour: 49, seven_day: 66, seven_day_fable: 100 });
  const device = await h.shareEnroll();
  const first = await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  assert.equal(first.accounts[0].selectable, true);
  h.provider.usageFailure = 401;
  await h.advance(121);
  const rejected = await h.maintainedCatalog({ usage_schema: 3 }, device.device_token);
  assert.equal(rejected.accounts[0].selectable, false);
  assert.equal(rejected.accounts[0].selection_reason, 'quarantined');
  assert.deepEqual(rejected.accounts[0].usage, { five_hour: 49, seven_day: 66, seven_day_fable: 100 },
    'old quota does not authorize reuse after an authentication failure');
  await h.maintainedRequest('/v1/assignment', { account_id: 'rejected', allow_model_limited: true }, device.device_token, { expected: 409 });

  await h.add('expired', h.now - 1);
  h.provider.refreshFailure = 401;
  await h.maintainedRequest('/v1/assignment', { account_id: 'expired', allow_model_limited: true }, device.device_token, { expected: 409 });
  assert.equal((await h.admin('devices/list')).devices[0].account_id, null);
  assert.equal((await h.sql("SELECT * FROM audit WHERE event='assignment-changed'")).length, 0);
  assert.equal(h.provider.count('refresh'), 1);
});

test('unknown and exhausted manual selections refuse without changing assignment, liveness, or its audit', async () => {
  await h.add('a', undefined, 10);
  await h.add('spent', undefined, 98);
  const device = await h.shareEnroll();
  await h.maintainedAssignment(device);
  const before = (await h.admin('devices/list')).devices;
  const audit = await h.sql("SELECT * FROM audit WHERE event='assignment-changed'");
  await h.advance(30);
  for (const account_id of ['missing', 'spent']) {
    assert.deepEqual(await h.maintainedRequest('/v1/assignment', { account_id }, device.device_token, { expected: 409 }),
      { error: 'account-unavailable' });
    assert.deepEqual(await h.maintainedRequest('/v1/assignment', { account_id, allow_model_limited: true }, device.device_token, { expected: 409 }),
      { error: 'account-unavailable' });
  }
  assert.deepEqual((await h.admin('devices/list')).devices, before);
  assert.deepEqual(await h.sql("SELECT * FROM audit WHERE event='assignment-changed'"), audit);
  const newcomer = await h.enroll('New Mac');
  await h.maintainedRequest('/v1/assignment', { account_id: 'spent' }, newcomer.device_token, { expected: 409 });
  assert.equal((await h.admin('devices/list')).devices.find(row => row.id === newcomer.device_id).account_id, null);
});

test('stale manual selection fails even for the current account while automatic renewal remains compatible', async () => {
  await h.add();
  const device = await h.shareEnroll();
  await h.maintainedAssignment(device);
  h.provider.usageFailure = 429;
  await h.advance(301);
  const before = (await h.admin('devices/list')).devices;
  const listed = await h.maintainedCatalog({}, device.device_token);
  assert.equal(listed.accounts[0].reason, 'quota-stale');
  assert.equal(listed.accounts[0].eligible, false);
  assert.deepEqual(await h.maintainedRequest('/v1/assignment', { account_id: 'a' }, device.device_token, { expected: 409 }),
    { error: 'account-unavailable' });
  assert.deepEqual((await h.admin('devices/list')).devices, before);
  assert.equal((await h.maintainedAssignment(device)).state, 'quota_stale');
});

test('member listing labels quarantined and unverified accounts unavailable and cannot select them', async () => {
  await h.add('broken', h.now + 1);
  await h.add('unknown');
  await h.sql('UPDATE accounts SET next_poll=? WHERE id=?', h.now + 600, 'unknown');
  h.provider.refreshFailure = 500;
  const device = await h.shareEnroll();
  const result = await h.maintainedCatalog({}, device.device_token);
  assert.deepEqual(result.accounts.map(({ id, state, reason, eligible }) => ({ id, state, reason, eligible })), [
    { id: 'broken', state: 'quarantined', reason: 'quarantined', eligible: false },
    { id: 'unknown', state: 'ready', reason: 'unverified', eligible: false },
  ]);
  for (const account_id of ['broken', 'unknown']) {
    await h.maintainedRequest('/v1/assignment', { account_id }, device.device_token, { expected: 409 });
  }
  assert.equal((await h.admin('devices/list')).devices[0].account_id, null);
});

test('membership removal during background quota refresh prevents pool disclosure and manual selection', async () => {
  await h.add();
  const first = await h.shareEnroll();
  h.provider.beforeUsage = () => h.shareMember(false);
  assert.deepEqual(await h.maintainedCatalog({}, first.device_token, { expected: 401 }),
    { error: 'share-membership-required' });
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 1);
  await h.shareMember(true);
  const second = await h.shareEnroll();
  await h.advance(121);
  assert.deepEqual(await h.maintainedRequest('/v1/assignment', { account_id: 'a' }, second.device_token, { expected: 401 }),
    { error: 'share-membership-required' });
  assert.equal((await h.admin('devices/list')).devices.find(row => row.id === second.device_id).account_id, null);
});

test('directory outage during background quota refresh withholds labels and preserves the recoverable device', async () => {
  await h.add();
  const device = await h.shareEnroll();
  h.provider.beforeUsage = () => h.shareOutage(true);
  assert.deepEqual(await h.maintainedCatalog({}, device.device_token, { expected: 503 }),
    { error: 'share-directory-unavailable' });
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  h.provider.beforeUsage = undefined;
  await h.shareOutage(false);
  assert.equal((await h.maintainedCatalog({}, device.device_token)).accounts.length, 1);
});

test('stale quota preserves an existing assignment and refuses new device assignment', async () => {
  await h.add(); const first = await h.enroll(); await h.maintainedAssignment(first);
  h.provider.usageFailure = 429; await h.advance(301);
  assert.equal((await h.maintainedAssignment(first)).state, 'quota_stale');
  const calls = h.provider.count('usage'); await h.advance(10);
  await h.maintainedAssignment(first);
  assert.equal(h.provider.count('usage'), calls, 'retry-after should prevent another usage request');
  await h.maintainedAssignment(await h.enroll(), { expected: 503 });
});

test('exhausted quota is explicit and prevents a new assignment, including model windows', async () => {
  await h.add(); const first = await h.enroll(); await h.maintainedAssignment(first);
  h.provider.quotas.set('a', { five_hour: 10, seven_day: 10, seven_day_sonnet: 100 });
  await h.advance(121);
  assert.equal((await h.maintainedAssignment(first)).state, 'quota_exhausted');
  await h.maintainedAssignment(await h.enroll(), { expected: 503 });
});

test('concurrent assignments refresh once and the successor survives real SQLite restart', async () => {
  await h.add('a', h.now + 200);
  const first = await h.enroll(); const second = await h.enroll();
  const assignments = await Promise.all(Array.from({ length: 12 }, (_, i) => h.maintainedAssignment(i % 2 ? first : second)));
  assert.equal(h.provider.count('refresh'), 1);
  for (const assignment of assignments) {
    assert.equal(assignment.access_token, 'renewed-access-secret-a');
    assert.equal(assignment.generation, 2);
  }
  await h.restart();
  assert.equal((await h.maintainedAssignment(first)).generation, 2);
  assert.equal(h.provider.count('refresh'), 1);
});

test('an ambiguous refresh quarantines its lineage and is never replayed after restart', async () => {
  await h.add('a', h.now + 200); const first = await h.enroll();
  h.provider.refreshFailure = 500;
  await h.maintainedAssignment(first, { expected: 503 });
  assert.equal(h.provider.count('refresh'), 1);
  const account = (await h.admin('accounts/list')).accounts[0];
  assert.equal(account.state, 'quarantined');
  assert.equal(account.error, 'refresh-uncertain-reimport-fresh-lineage');
  assert.deepEqual(account.refresh_diagnostic, { stage: 'provider', reason: 'http-500', at: h.now });
  const catalog = await h.maintainedCatalog({}, first.device_token);
  assert.equal(Object.hasOwn(catalog.accounts[0], 'refresh_diagnostic'), false);
  await h.restart(); h.provider.refreshFailure = null;
  await h.maintainedAssignment(first, { expected: 503 });
  assert.equal(h.provider.count('refresh'), 1);
  assert.doesNotMatch(JSON.stringify(await h.sql('SELECT * FROM accounts')), /sensitive-provider-error/);
});

for (const [stage, reason, expected] of [
  ['provider', 'transport-or-response-error', 'transport-or-response-error'],
  ['provider', 'incomplete-refresh', 'incomplete-refresh'],
  ['provider', 'bad-response', 'bad-response'],
  ['provider', 'sensitive-code-with-secret', 'provider-error'],
  ['successor-validation', null, 'invalid-credential-schema'],
  ['encryption', null, 'encryption-error'],
  ['persistence', null, 'persistence-error'],
]) {
  test(`refresh diagnostics classify ${stage}/${expected} without storing exception contents or replaying`, async () => {
    await h.add('a', h.now + 200); const device = await h.enroll();
    await h.request('/__test/fail-refresh', { stage, reason });
    await h.maintainedAssignment(device, { expected: 503 });
    const account = (await h.admin('accounts/list')).accounts[0];
    assert.equal(account.state, 'quarantined');
    assert.equal(account.error, 'refresh-uncertain-reimport-fresh-lineage');
    assert.deepEqual(account.refresh_diagnostic, { stage, reason: expected, at: h.now });
    assert.doesNotMatch(JSON.stringify(await h.sql('SELECT * FROM accounts')), /sensitive-/);
    const calls = h.provider.count('refresh');
    await h.restart();
    await h.maintainedAssignment(device, { expected: 503 });
    assert.equal(h.provider.count('refresh'), calls);
    assert.deepEqual((await h.admin('accounts/list')).accounts[0].refresh_diagnostic, account.refresh_diagnostic);
  });
}

test('diagnostic schema migration preserves quarantined history as unknown instead of fabricating a cause', async () => {
  await h.add('historical');
  await h.sql("UPDATE accounts SET state='quarantined',error='refresh-uncertain-reimport-fresh-lineage'");
  await h.sql('ALTER TABLE accounts DROP COLUMN refresh_diagnostic');
  await h.restart();
  const account = (await h.admin('accounts/list')).accounts[0];
  assert.equal(account.state, 'quarantined');
  assert.equal(account.refresh_diagnostic, null);
  assert.equal(h.provider.count('refresh'), 0);
});

test('constructor recovery quarantines an interrupted durable refresh before another grant', async () => {
  await h.add(); const first = await h.enroll();
  await h.sql("UPDATE accounts SET state='refreshing'");
  await h.restart();
  await h.assignment(first, { expected: 503 });
  assert.equal((await h.admin('accounts/list')).accounts[0].state, 'quarantined');
  assert.equal(h.provider.count('refresh'), 0);
});

test('identity mismatch quarantines before access token delivery', async () => {
  await h.add(); h.provider.identityOverride = 'wrong-account';
  await h.maintainedAssignment(await h.enroll(), { expected: 503 });
  assert.equal((await h.admin('accounts/list')).accounts[0].state, 'quarantined');
});

test('authentication and revocation reject malformed request bodies before provider work', async () => {
  const paths = ['/v1/assignment', '/v1/contributions/start', '/v1/contributions/complete', '/v1/contributions/status', '/v1/contributions/cancel'];
  for (const path of paths) await h.request(path, {}, 'unknown-token', { raw: '{ invalid JSON', expected: 401 });
  await h.request('/admin/accounts/import', {}, 'unknown-token', { raw: 'x'.repeat(9000), expected: 401 });
  const device = await h.enroll();
  await h.admin('devices/revoke', { device_id: device.device_id });
  for (const path of paths) await h.request(path, {}, device.device_token, { raw: '{ invalid JSON', expected: 401 });
  assert.deepEqual(h.provider.calls, []);
});

test('contributed account is available to both Macs with idempotent replay and status after restart', async () => {
  const first = await h.enroll('First Mac'); const second = await h.enroll('Second Mac');
  h.provider.grants.set('valid-manual-code', 'donated');
  const operation = await h.startContribution(first);
  assert.equal(operation.state, 'pending');
  assert.equal(operation.expires_at, h.now + 600);
  assert.equal(new URL(operation.authorization_url).origin, 'https://claude.com');
  assert.deepEqual(await h.startContribution(first), operation);
  const receipts = await Promise.all(Array.from({ length: 12 }, () => h.complete(first, operation)));
  assert.equal(receipts[0].state, 'added');
  for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
  assert.equal(h.provider.count('exchange'), 1);
  assert.deepEqual(Object.keys(receipts[0]).sort(), ['account_id', 'contribution_id', 'expires_at', 'state']);
  for (const device of [first, second]) {
    const assignment = await h.maintainedAssignment(device);
    assert.equal(assignment.account.accountUuid, 'donated');
    assert.equal(assignment.account_id, receipts[0].account_id);
    assert.equal(Object.hasOwn(assignment, 'refresh_token'), false);
  }
  await h.restart();
  assert.deepEqual(await h.receipt('status', first, operation), receipts[0]);
  assert.deepEqual(await h.complete(first, operation), receipts[0]);
  assert.equal(h.provider.count('exchange'), 1);
  assert.equal((await h.sql('SELECT secret FROM contributions'))[0].secret, null);
});

test('contribution ownership, cancellation, expiry and revoked credentials cannot consume a grant', async () => {
  const first = await h.enroll(); const second = await h.enroll();
  const operation = await h.startContribution(first);
  for (const action of ['status', 'cancel']) await h.receipt(action, second, operation, { expected: 404 });
  await h.complete(second, operation, h.code(operation), { expected: 404 });
  const cancelled = await h.receipt('cancel', first, operation);
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(await h.complete(first, operation), cancelled);
  const expired = await h.startContribution(first); await h.advance(601);
  assert.equal((await h.complete(first, expired)).state, 'expired');
  const revoked = await h.startContribution(first);
  await h.admin('devices/revoke', { device_id: first.device_id });
  await h.complete(first, revoked, h.code(revoked), { expected: 401 });
  assert.equal(h.provider.count('exchange'), 0);
});

test('wrong callback state has a durable attempt limit and never reaches provider exchange', async () => {
  const first = await h.enroll(); const operation = await h.startContribution(first);
  const badCode = `valid-manual-code#${'x'.repeat(43)}`;
  await h.complete(first, operation, badCode, { expected: 400 });
  await h.restart();
  await h.complete(first, operation, badCode, { expected: 400 });
  const failed = await h.complete(first, operation, badCode);
  assert.equal(failed.state, 'failed');
  assert.deepEqual(await h.complete(first, operation), failed);
  assert.equal(h.provider.count('exchange'), 0);
  assert.equal((await h.sql('SELECT secret FROM contributions'))[0].secret, null);
});

test('contribution start limits persist across restarts and are per device', async () => {
  const first = await h.enroll(); const second = await h.enroll();
  for (let i = 0; i < 5; i++) await h.receipt('cancel', first, await h.startContribution(first));
  await h.restart();
  await h.request('/v1/contributions/start', {}, first.device_token, { expected: 429 });
  assert.equal((await h.startContribution(second)).state, 'pending');
});

test('duplicate contribution does not replace existing rotating credential lineage', async () => {
  await h.add('donated'); const first = await h.enroll();
  const before = await h.sql('SELECT secret,generation FROM accounts WHERE id=?', 'donated');
  h.provider.grants.set('valid-manual-code', 'donated');
  const operation = await h.startContribution(first);
  const receipt = await h.complete(first, operation);
  assert.equal(receipt.state, 'duplicate'); assert.equal(receipt.account_id, 'donated');
  assert.deepEqual(await h.sql('SELECT secret,generation FROM accounts WHERE id=?', 'donated'), before);
  assert.equal((await h.admin('accounts/list')).accounts.length, 1);
  assert.deepEqual(await h.complete(first, operation), receipt);
  assert.equal(h.provider.count('exchange'), 1);
});

async function quarantinedAccount(name = 'recover') {
  const value = await h.add(name);
  await h.sql("UPDATE accounts SET state='quarantined',verified=1,usage=?,fetched=?,next_poll=?,failures=4,error='refresh-uncertain-reimport-fresh-lineage',refresh_diagnostic=? WHERE id=?",
    JSON.stringify({ five_hour: 100, seven_day: 100 }), h.now - 3600, h.now + 3600,
    JSON.stringify({ stage: 'provider', reason: 'http-500', at: h.now - 3600 }), name);
  h.provider.grants.set('valid-manual-code', name);
  return value;
}

test('targeted recovery atomically replaces the same quarantined account with fresh quota and durable idempotent receipt', async () => {
  await quarantinedAccount();
  await h.sql('UPDATE accounts SET usage_reset_at=? WHERE id=?',
    JSON.stringify({ five_hour: h.now + 100, seven_day: h.now + 1000 }), 'recover');
  const first = await h.enroll(); const second = await h.enroll();
  const operation = await h.startContribution(first, 'recover');
  assert.equal(operation.account_id, 'recover');
  assert.deepEqual(await h.startContribution(first, 'recover'), operation);
  const pending = (await h.sql('SELECT * FROM contributions'))[0];
  assert.match(pending.secret, /^v1:/);
  assert.equal(pending.account_id, 'recover');
  const receipts = await Promise.all(Array.from({ length: 8 }, () => h.complete(first, operation)));
  assert.equal(receipts[0].state, 'recovered');
  assert.equal(receipts[0].account_id, 'recover');
  for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
  assert.equal(h.provider.count('exchange'), 1);
  const row = (await h.sql('SELECT id,generation,state,verified,usage,usage_reset_at,fetched,next_poll,failures,error,refresh_diagnostic FROM accounts'))[0];
  assert.deepEqual(row, { id: 'recover', generation: 2, state: 'ready', verified: 1,
    usage: null, usage_reset_at: null, fetched: null, next_poll: 0, failures: 0, error: null, refresh_diagnostic: null });
  h.provider.quotas.set('recover', { five_hour: 3, seven_day: 17 });
  for (const device of [first, second]) {
    const assignment = await h.maintainedAssignment(device);
    assert.equal(assignment.account_id, 'recover');
    assert.equal(assignment.generation, 2);
    assert.equal(assignment.access_token, 'contributed-access-secret-recover');
    assert.equal(Object.hasOwn(assignment, 'refresh_token'), false);
  }
  assert.deepEqual((await h.admin('accounts/list')).accounts[0].usage, { five_hour: 3, seven_day: 17 });
  await h.restart();
  assert.deepEqual(await h.receipt('status', first, operation), receipts[0]);
  assert.deepEqual(await h.complete(first, operation), receipts[0]);
  assert.equal(h.provider.count('exchange'), 1);
  assert.equal((await h.sql('SELECT secret FROM contributions'))[0].secret, null);
});

test('ordinary contribution preserves quarantined accounts for old clients', async () => {
  await quarantinedAccount();
  const first = await h.enroll();
  const before = await h.sql('SELECT * FROM accounts');
  const receipt = await h.complete(first, await h.startContribution(first));
  assert.equal(receipt.state, 'duplicate');
  assert.equal(receipt.account_id, 'recover');
  assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
});

test('recovery start accepts only a quarantined target and never reuses an unrelated pending browser sign-in', async () => {
  await h.add('healthy'); await quarantinedAccount('recover'); await quarantinedAccount('another');
  const device = await h.enroll();
  for (const body of [{ account_id: null }, { account_id: 3 }, { account_id: '' }, { account_id: 'bad/id' }, { account_id: 'recover', extra: true }]) {
    await h.request('/v1/contributions/start', body, device.device_token, { expected: 400 });
  }
  for (const accountId of ['healthy', 'missing']) {
    assert.deepEqual(await h.request('/v1/contributions/start', { account_id: accountId }, device.device_token, { expected: 409 }), { error: 'account-not-recoverable' });
  }
  const ordinary = await h.startContribution(device);
  assert.deepEqual(await h.request('/v1/contributions/start', { account_id: 'recover' }, device.device_token, { expected: 409 }), { error: 'contribution-target-conflict' });
  await h.receipt('cancel', device, ordinary);
  const targeted = await h.startContribution(device, 'recover');
  for (const body of [{}, { account_id: 'another' }]) {
    assert.deepEqual(await h.request('/v1/contributions/start', body, device.device_token, { expected: 409 }), { error: 'contribution-target-conflict' });
  }
  assert.deepEqual(await h.receipt('status', device, targeted), {
    contribution_id: targeted.contribution_id, state: 'pending', account_id: 'recover', expires_at: targeted.expires_at,
  });
  assert.equal(h.provider.count('exchange'), 0);
});

for (const mismatch of ['account', 'organization', 'refresh-lineage']) {
  test(`targeted recovery rejects ${mismatch} mismatch without replacing or inserting any account`, async () => {
    const old = await quarantinedAccount();
    const device = await h.enroll(); const operation = await h.startContribution(device, 'recover');
    const before = await h.sql('SELECT * FROM accounts');
    if (mismatch === 'account') h.provider.grants.set('valid-manual-code', 'unrelated');
    if (mismatch === 'organization') h.provider.organizationOverride = 'unrelated-organization';
    if (mismatch === 'refresh-lineage') h.provider.refreshOverride = old.refresh_token;
    const receipt = await h.complete(device, operation);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.account_id, 'recover');
    assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
    assert.deepEqual(await h.complete(device, operation), receipt);
    assert.equal(h.provider.count('exchange'), 1);
    assert.equal((await h.sql('SELECT secret FROM contributions'))[0].secret, null);
  });
}

for (const timing of ['before', 'during']) {
  test(`targeted recovery rejects a generation change ${timing} OAuth exchange`, async () => {
    await quarantinedAccount(); const device = await h.enroll();
    const operation = await h.startContribution(device, 'recover');
    const mutate = () => h.sql("UPDATE accounts SET generation=generation+1 WHERE id='recover'");
    if (timing === 'before') await mutate();
    else h.provider.beforeGrant = mutate;
    const receipt = await h.complete(device, operation);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.account_id, 'recover');
    const account = (await h.admin('accounts/list')).accounts[0];
    assert.equal(account.state, 'quarantined'); assert.equal(account.generation, 2);
    assert.equal(h.provider.count('exchange'), timing === 'before' ? 0 : 1);
    assert.deepEqual(await h.complete(device, operation), receipt);
  });
}

test('recovery target persists on cancellation, expiry and interrupted exchange without consuming codes', async () => {
  await quarantinedAccount(); const device = await h.enroll();
  for (const state of ['cancelled', 'expired', 'uncertain']) {
    const operation = await h.startContribution(device, 'recover');
    if (state === 'cancelled') await h.receipt('cancel', device, operation);
    if (state === 'expired') await h.advance(601);
    if (state === 'uncertain') {
      await h.sql("UPDATE contributions SET state='exchanging' WHERE id=?", operation.contribution_id);
      await h.restart();
    }
    const receipt = await h.complete(device, operation);
    assert.equal(receipt.state, state);
    assert.equal(receipt.account_id, 'recover');
  }
  assert.equal(h.provider.count('exchange'), 0);
  assert.equal((await h.admin('accounts/list')).accounts[0].generation, 1);
});

test('recovery cannot commit if a cancellation becomes durable during OAuth exchange', async () => {
  await quarantinedAccount(); const device = await h.enroll();
  const operation = await h.startContribution(device, 'recover');
  const before = await h.sql('SELECT * FROM accounts');
  h.provider.beforeGrant = () => h.sql("UPDATE contributions SET state='cancelled',secret=NULL WHERE id=?", operation.contribution_id);
  const receipt = await h.complete(device, operation);
  assert.equal(receipt.state, 'cancelled');
  assert.equal(receipt.account_id, 'recover');
  assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
  assert.equal(h.provider.count('exchange'), 1);
});

test('membership removal during recovery leaves old account unchanged and code unreplayable', async () => {
  await quarantinedAccount(); const device = await h.shareEnroll();
  const operation = await h.startContribution(device, 'recover');
  const before = await h.sql('SELECT * FROM accounts');
  h.provider.beforeGrant = () => h.shareMember(false);
  await h.complete(device, operation, h.code(operation), { expected: 401 });
  assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
  assert.deepEqual((await h.sql('SELECT state,secret,account_id FROM contributions'))[0], { state: 'uncertain', secret: null, account_id: 'recover' });
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 1);
  assert.equal(h.provider.count('exchange'), 1);
});

test('failed recovery receipt persistence rolls back the credential replacement and does not replay its code', async () => {
  await quarantinedAccount(); const device = await h.enroll();
  const operation = await h.startContribution(device, 'recover');
  const before = await h.sql('SELECT * FROM accounts');
  await h.request('/__test/fail-receipt');
  const receipt = await h.complete(device, operation);
  assert.equal(receipt.state, 'uncertain');
  assert.equal(receipt.account_id, 'recover');
  assert.deepEqual(await h.sql('SELECT * FROM accounts'), before);
  await h.restart();
  assert.deepEqual(await h.complete(device, operation), receipt);
  assert.equal(h.provider.count('exchange'), 1);
});

test('interrupted exchange becomes uncertain after restart and cannot be replayed or cancelled', async () => {
  const first = await h.enroll(); const operation = await h.startContribution(first);
  await h.sql("UPDATE contributions SET state='exchanging' WHERE id=?", operation.contribution_id);
  await h.restart();
  const receipt = await h.complete(first, operation);
  assert.equal(receipt.state, 'uncertain');
  assert.deepEqual(await h.receipt('cancel', first, operation), receipt);
  assert.equal(h.provider.count('exchange'), 0);
  assert.equal((await h.sql('SELECT secret FROM contributions'))[0].secret, null);
});

test('an OAuth exchange failure produces a secret-free terminal receipt with no replay', async () => {
  const first = await h.enroll(); const operation = await h.startContribution(first);
  const receipt = await h.complete(first, operation);
  assert.equal(receipt.state, 'uncertain');
  assert.equal(h.provider.count('exchange'), 1);
  await h.restart();
  assert.deepEqual(await h.complete(first, operation), receipt);
  assert.equal(h.provider.count('exchange'), 1);
  assert.equal((await h.admin('accounts/list')).accounts.length, 0);
});

async function persistedPoolQuery(path, sql) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) {
      const value = await persistedPoolQuery(file, sql);
      if (value !== undefined) return value;
    } else if (entry.name.endsWith('.sqlite')) {
      const database = new DatabaseSync(file, { readOnly: true });
      try {
        if (database.prepare("SELECT 1 FROM sqlite_master WHERE name='accounts'").get()) {
          return database.prepare(sql).all();
        }
      } finally { database.close(); }
    }
  }
  return undefined;
}

test('grant ownership markers are committed on disk before either provider grant request', async () => {
  await h.add('a', h.now + 200); const first = await h.enroll();
  h.provider.beforeGrant = async (body) => {
    const table = body.grant_type === 'refresh_token' ? 'accounts' : 'contributions';
    const expected = body.grant_type === 'refresh_token' ? 'refreshing' : 'exchanging';
    // Read through a separate native SQLite connection while the worker is
    // awaiting its HTTP response. No fixture SQL call can flush the marker.
    const rows = await persistedPoolQuery(h.path, `SELECT state FROM ${table}`);
    assert.ok(rows?.some((row) => row.state === expected));
  };
  await h.maintainedAssignment(first);
  h.provider.grants.set('valid-manual-code', 'donated');
  assert.equal((await h.complete(first, await h.startContribution(first))).state, 'added');
  assert.equal(h.provider.count('refresh'), 1);
  assert.equal(h.provider.count('exchange'), 1);
});

test('failed receipt persistence rolls back the account insertion atomically and never replays the grant', async () => {
  const first = await h.enroll(); const operation = await h.startContribution(first);
  h.provider.grants.set('valid-manual-code', 'donated');
  await h.request('/__test/fail-receipt');
  const receipt = await h.complete(first, operation);
  assert.equal(receipt.state, 'uncertain');
  assert.equal((await h.admin('accounts/list')).accounts.length, 0);
  assert.equal(h.provider.count('exchange'), 1);
  await h.restart();
  assert.deepEqual(await h.complete(first, operation), receipt);
  assert.equal(h.provider.count('exchange'), 1);
});

async function fileContents(path) {
  const result = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) result.push(...await fileContents(file));
    else result.push(await readFile(file));
  }
  return result;
}

test('SQLite persistence contains ciphertext and hashes, never credentials, PKCE or enrollment tokens', async () => {
  const value = await h.add(); const invitation = await h.invite();
  const first = await h.request('/v1/enroll', { invitation, device_name: 'Private Mac' });
  await h.maintainedAssignment(first);
  const operation = await h.startContribution(first);
  const state = new URL(operation.authorization_url).searchParams.get('state');
  const accounts = await h.sql('SELECT * FROM accounts');
  const contributions = await h.sql('SELECT * FROM contributions');
  assert.match(accounts[0].secret, /^v1:/);
  assert.match(contributions[0].secret, /^v1:/);
  await h.restart();
  const persisted = Buffer.concat(await fileContents(h.path));
  for (const secret of [value.access_token, value.refresh_token, value.account.emailAddress, invitation, first.device_token, state, MASTER]) {
    assert.equal(persisted.includes(Buffer.from(secret)), false, 'secret must not appear in durable SQLite files');
  }
});

test('production entry enforces HTTPS, configuration and enrollment throttling through the actual Durable Object', async () => {
  h.production = true; await h.restart();
  const health = await h.mf.dispatchFetch('https://pool.example.test/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: 'native-subscription', version: '0.1.0a18' });
  assert.equal(health.headers.get('cache-control'), 'no-store');
  const insecure = await h.mf.dispatchFetch('http://pool.example.test/health');
  assert.equal(insecure.status, 400); assert.equal((await insecure.json()).error, 'https-required');
  const query = await h.mf.dispatchFetch('https://pool.example.test/health?token=bad');
  assert.equal(query.status, 400); assert.equal((await query.json()).error, 'query-not-supported');
  const testRoute = await h.mf.dispatchFetch('https://pool.example.test/__test/sql', { method: 'POST', body: '{}' });
  assert.equal(testRoute.status, 404); await testRoute.arrayBuffer();
  const first = await h.enroll('Production entry Mac');
  assert.ok(first.device_token);
  await h.request('/v1/enroll', { invitation: 'invalid-invitation', device_name: 'Unknown' }, undefined, { expected: 401 });
  await h.request('/v1/enroll', { invitation: 'invalid-invitation', device_name: 'Throttled' }, undefined, { expected: 429 });
  assert.equal((await h.admin('devices/list')).devices.length, 1);
  h.bindingOverrides = { POOL_ADMIN_TOKEN: '' }; await h.restart();
  const missing = await h.mf.dispatchFetch('https://pool.example.test/health');
  assert.equal(missing.status, 503); assert.equal((await missing.json()).error, 'coordinator-not-configured');
  assert.deepEqual(h.provider.calls, []);
});


test('Share enrollment returns a bound native device and persists only a grant hash', async () => {
  const grant = await h.shareGrant();
  const device = await h.request('/v1/enroll/share', grant);
  assert.match(device.device_token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(device.share_account_id, 'share-account');
  assert.equal(device.share_team_id, 'paradigm-team');
  const rows = (await h.admin('devices/list')).devices;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Share Mac');
  assert.equal(rows[0].share_account_id, device.share_account_id);
  assert.equal(rows[0].share_team_id, device.share_team_id);
  const consumed = await h.sql('SELECT * FROM consumed_share_grants');
  assert.equal(consumed[0].grant_hash, createHash('sha256').update(grant.grant).digest('hex'));
  assert.equal(consumed[0].device_id, device.device_id);
  assert.doesNotMatch(JSON.stringify(consumed), new RegExp(`${grant.grant}|${grant.verifier}`));
  await h.add();
  const assignment = await h.maintainedAssignment(device);
  assert.equal(assignment.account_id, 'a');
  assert.equal(Object.hasOwn(assignment, 'refresh_token'), false);
});

test('Share enrollment refuses nonmembers and challenge failures without creating a device', async () => {
  const grant = await h.shareGrant();
  await h.shareMember(false);
  await h.request('/v1/enroll/share', grant, undefined, { expected: 401 });
  await h.shareMember(true);
  await h.request('/v1/enroll/share', { ...grant, verifier: 'x'.repeat(48) }, undefined, { expected: 401 });
  assert.equal((await h.admin('devices/list')).devices.length, 0);
  assert.equal((await h.sql('SELECT * FROM consumed_share_grants')).length, 0);
  const device = await h.request('/v1/enroll/share', grant);
  assert.ok(device.device_token, 'a failed proof must not consume a valid grant');
});

test('Share response must match the configured team, name and bounded future expiry', async () => {
  for (const [options, name] of [
    [{ team_id: 'another-team' }, undefined],
    [{ device_name: 'Bound Name' }, 'Changed Name'],
    [{ expires_at: h.now - 1 }, undefined],
    [{ expires_at: h.now + 601 }, undefined],
  ]) {
    const grant = await h.shareGrant(options);
    if (name) grant.device_name = name;
    await h.request('/v1/enroll/share', grant, undefined, { expected: 401 });
  }
  assert.equal((await h.admin('devices/list')).devices.length, 0);
});

test('malformed Share credentials and unconfigured bridge fail before private consume', async () => {
  const grant = await h.shareGrant();
  for (const body of [{ ...grant, grant: 'x'.repeat(32) }, { ...grant, verifier: 'x'.repeat(31) }, { ...grant, verifier: 'x'.repeat(129) }, { ...grant, grant: grant.grant + '\n' }, { ...grant, verifier: grant.verifier + '\n' }]) {
    await h.request('/v1/enroll/share', body, undefined, { expected: 401 });
  }
  await h.request('/v1/enroll/share', { ...grant, device_name: 'Bad\nName' }, undefined, { expected: 400 });
  assert.equal((await h.request('/__test/share/stats')).calls, 0);
  h.bindingOverrides = { POOL_PUBLIC_URL: 'https://pool.example.test/path' };
  await h.restart();
  await h.request('/v1/enroll/share', grant, undefined, { expected: 503 });
  assert.equal((await h.admin('devices/list')).devices.length, 0);
});

test('concurrent Share grants enroll once and pool replay protection survives restart', async () => {
  const grant = await h.shareGrant({ replay: true });
  const responses = await Promise.all(Array.from({ length: 10 }, () => h.mf.dispatchFetch('https://pool.example.test/v1/enroll/share', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(grant),
  })));
  assert.equal(responses.filter(response => response.status === 200).length, 1);
  assert.ok(responses.every(response => [200, 401].includes(response.status)));
  await Promise.all(responses.map(response => response.arrayBuffer()));
  assert.equal((await h.request('/__test/share/stats')).calls, 1);
  await h.restart();
  await h.request('/v1/enroll/share', grant, undefined, { expected: 401 });
  assert.equal((await h.request('/__test/share/stats')).calls, 1);
  assert.equal((await h.admin('devices/list')).devices.length, 1);
});

test('membership removal revokes a Share device and blocks assignment and all contribution routes', async () => {
  await h.add();
  const device = await h.shareEnroll();
  const operation = await h.startContribution(device);
  await h.maintainedAssignment(device);
  const calls = h.provider.calls.length;
  await h.shareMember(false);
  await h.maintainedAssignment(device, { expected: 401 });
  for (const path of ['start', 'complete', 'status', 'cancel']) {
    await h.request(`/v1/contributions/${path}`, {}, device.device_token, { expected: 401 });
  }
  assert.equal(h.provider.calls.length, calls);
  const row = (await h.admin('devices/list')).devices[0];
  assert.equal(row.revoked, 1);
  const contribution = (await h.sql('SELECT state,secret FROM contributions WHERE id=?', operation.contribution_id))[0];
  assert.deepEqual(contribution, { state: 'cancelled', secret: null });
  await h.shareMember(true);
  await h.restart();
  await h.maintainedAssignment(device, { expected: 401 });
});

test('Share outage fails closed for enrollment and existing members without permanent revocation', async () => {
  await h.add();
  const device = await h.shareEnroll();
  const grant = await h.shareGrant();
  await h.shareOutage(true);
  await h.request('/v1/enroll/share', grant, undefined, { expected: 503 });
  for (const path of ['/v1/assignment', '/v1/contributions/start', '/v1/contributions/complete', '/v1/contributions/status', '/v1/contributions/cancel']) {
    await h.request(path, {}, device.device_token, { expected: 503 });
  }
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  assert.equal(h.provider.calls.length, 0);
  await h.shareOutage(false);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
  assert.ok((await h.request('/v1/enroll/share', grant)).device_token);
});

test('linking an existing device keeps its bearer and assignment while binding exact Share identity', async () => {
  await h.add();
  const device = await h.enroll('Existing Mac');
  const before = await h.maintainedAssignment(device);
  const result = await h.request('/v1/link/share', await h.shareGrant({ device_name: 'Existing Mac' }), device.device_token);
  assert.deepEqual(result, { device_id: device.device_id, share_account_id: 'share-account', share_team_id: 'paradigm-team' });
  const after = await h.maintainedAssignment(device);
  assert.equal(after.access_token, before.access_token);
  assert.equal(after.account_id, before.account_id);
  assert.equal((await h.admin('devices/list')).devices.length, 1);
  await h.request('/v1/link/share', await h.shareGrant({ account_id: 'other-person' }), device.device_token, { expected: 409 });
  assert.equal((await h.admin('devices/list')).devices[0].share_account_id, 'share-account');
  await h.shareMember(false);
  await h.maintainedAssignment(device, { expected: 401 });
});

test('legacy invitation devices retain access during a directory outage and additive schema migration', async () => {
  await h.add();
  const device = await h.enroll();
  await h.sql('ALTER TABLE devices DROP COLUMN share_account_id');
  await h.sql('ALTER TABLE devices DROP COLUMN share_team_id');
  await h.restart();
  await h.shareOutage(true);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
  assert.equal((await h.startContribution(device)).state, 'pending');
  const row = (await h.admin('devices/list')).devices[0];
  assert.equal(row.share_account_id, null);
  assert.equal(row.share_team_id, null);
});

test('removal during a background quota update prevents an assignment from leaving the pool', async () => {
  await h.add();
  const device = await h.shareEnroll();
  h.provider.beforeUsage = () => h.shareMember(false);
  const response = await h.maintainedAssignment(device, { expected: 401 });
  assert.deepEqual(response, { error: 'share-membership-required' });
  assert.equal((await h.admin('devices/list')).devices[0].account_id, null);
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 1);
});

test('removal during OAuth exchange consumes the code once but cannot commit the contribution', async () => {
  const device = await h.shareEnroll();
  const operation = await h.startContribution(device);
  h.provider.grants.set('valid-manual-code', 'donated');
  h.provider.beforeGrant = () => h.shareMember(false);
  await h.complete(device, operation, h.code(operation), { expected: 401 });
  assert.equal(h.provider.count('exchange'), 1);
  assert.equal((await h.admin('accounts/list')).accounts.length, 0);
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 1);
  assert.deepEqual((await h.sql('SELECT state,secret FROM contributions'))[0], { state: 'uncertain', secret: null });
});

test('outage during OAuth exchange leaves a terminal uncertain receipt without revoking the member', async () => {
  const device = await h.shareEnroll();
  const operation = await h.startContribution(device);
  h.provider.grants.set('valid-manual-code', 'donated');
  h.provider.beforeGrant = () => h.shareOutage(true);
  await h.complete(device, operation, h.code(operation), { expected: 503 });
  assert.equal((await h.admin('accounts/list')).accounts.length, 0);
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  await h.shareOutage(false);
  assert.equal((await h.complete(device, operation)).state, 'uncertain');
  assert.equal(h.provider.count('exchange'), 1);
});

test('production entry rate-limits Share enrollment together with invitation redemption', async () => {
  const grant = await h.shareGrant();
  h.production = true;
  await h.restart();
  const member = await h.request('/v1/enroll/share', grant);
  assert.equal(member.share_team_id, 'paradigm-team');
  await h.request('/v1/enroll/share', grant, undefined, { expected: 401 });
  await h.request('/v1/enroll', { invitation: 'x'.repeat(43), device_name: 'Throttled' }, undefined, { expected: 429 });
});


test('malformed and streaming directory responses fail closed within the timeout without revoking', async () => {
  await h.add();
  const device = await h.shareEnroll();
  await h.shareOutage('malformed');
  await h.maintainedAssignment(device, { expected: 503 });
  await h.shareOutage('timeout');
  const start = Date.now();
  await h.maintainedAssignment(device, { expected: 503 });
  assert.ok(Date.now() - start < 7000, 'the RPC timer must include reading the response body');
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  await h.shareOutage(false);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});

test('directory failure after background quota update withholds credentials without revoking membership', async () => {
  await h.add();
  const device = await h.shareEnroll();
  h.provider.beforeUsage = () => h.shareOutage(true);
  assert.deepEqual(await h.maintainedAssignment(device, { expected: 503 }), { error: 'share-directory-unavailable' });
  const row = (await h.admin('devices/list')).devices[0];
  assert.equal(row.revoked, 0);
  assert.equal(row.account_id, null);
  await h.shareOutage(false);
  h.provider.beforeUsage = undefined;
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});


test('pool team configuration drift fails closed without permanently revoking a linked device', async () => {
  await h.add();
  const device = await h.shareEnroll();
  h.bindingOverrides = { POOL_SHARE_TEAM_ID: 'wrong-configured-team' };
  await h.restart();
  assert.deepEqual(await h.assignment(device, { expected: 503 }), { error: 'share-not-configured' });
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  assert.equal(h.provider.calls.length, 0);
  h.bindingOverrides = {};
  await h.restart();
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});

test('missing or corrupt linked identity fails closed without revocation or legacy downgrade', async () => {
  await h.add();
  const device = await h.shareEnroll();
  for (const [account, team] of [
    [null, 'paradigm-team'], ['share-account', null], [null, null],
    ['bad account', 'paradigm-team'], ['share-account', 'wrong-recorded-team'],
  ]) {
    await h.sql('UPDATE devices SET share_account_id=?,share_team_id=? WHERE id=?', account, team, device.device_id);
    assert.deepEqual(await h.assignment(device, { expected: 503 }), { error: 'share-not-configured' });
    assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  }
  assert.equal(h.provider.calls.length, 0);
  await h.sql('UPDATE devices SET share_account_id=?,share_team_id=? WHERE id=?', 'share-account', 'paradigm-team', device.device_id);
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});

test('Share structured configuration disagreement preserves membership and recovers after repair', async () => {
  await h.add();
  const device = await h.shareEnroll();
  await h.shareOutage('config-mismatch');
  assert.deepEqual(await h.assignment(device, { expected: 503 }), { error: 'share-directory-unavailable' });
  assert.equal((await h.admin('devices/list')).devices[0].revoked, 0);
  assert.equal(h.provider.calls.length, 0);
  await h.shareOutage(false);
  await h.restart();
  assert.equal((await h.maintainedAssignment(device)).account_id, 'a');
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function within(promise, milliseconds = 1000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Operation exceeded its independent deadline')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function waitForGate(name) {
  for (let attempts = 0; attempts < 100; attempts++) {
    if ((await h.request('/__test/gate', { name, action: 'status' })).entered) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Fixture gate was not reached');
}

test('new enrollment observes unavailable quota until independent maintenance populates the cache', async () => {
  await h.add();
  const device = await h.enroll();
  const before = await h.request('/v1/accounts/list', { usage_schema: 4 }, device.device_token);
  assert.equal(before.accounts[0].usage, null);
  assert.equal(before.accounts[0].eligible, false);
  assert.equal(h.provider.calls.length, 0);
  await h.assignment(device, { expected: 503 });
  assert.equal(h.provider.calls.length, 0, 'assignment must never start synchronous provider polling');
  const scheduled = await h.admin('maintenance/status');
  assert.ok(scheduled.alarm_at > h.now && scheduled.alarm_at <= h.now + 1);
  await h.request('/__test/maintenance');
  const after = await h.request('/v1/accounts/list', { usage_schema: 4 }, device.device_token);
  assert.equal(after.accounts[0].eligible, true);
  assert.equal((await h.assignment(device)).account_id, 'a');
  assert.equal(h.provider.count('usage'), 1);
});

test('slow provider maintenance cannot block cached catalog, health, or admin reads', async t => {
  await h.add('a'); await h.add('b'); await h.add('c');
  const device = await h.shareEnroll();
  await h.maintain();
  await h.assignment(device);
  await h.advance(121);
  const entered = deferred(), release = deferred();
  h.provider.beforeUsage = async () => { entered.resolve(); await release.promise; };
  const count = h.provider.count('usage');
  const maintenance = h.request('/__test/maintenance');
  try {
    await within(entered.promise);
    const started = performance.now();
    const results = await within(Promise.all([
      h.request('/v1/accounts/list', { usage_schema: 4 }, device.device_token),
      h.admin('accounts/list'), h.admin('maintenance/status'),
      h.mf.dispatchFetch('https://pool.example.test/health').then(response => response.json()),
    ]));
    const elapsed = performance.now() - started;
    t.diagnostic(`Cached reads completed in ${Math.round(elapsed)}ms while provider maintenance remained blocked.`);
    assert.equal(results[0].accounts.length, 3);
    assert.equal(results[1].accounts.length, 3);
    assert.equal(results[2].ready_count, 3);
    assert.equal(results[3].ok, true);
    assert.equal(h.provider.count('usage'), count + 1);
    let assigned = false;
    const assignment = h.assignment(device).then(value => { assigned = true; return value; });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(assigned, false, 'credential decisions share the one-account mutation turn');
    release.resolve();
    await within(maintenance);
    assert.equal((await within(assignment)).account_id, 'a');
    assert.equal(h.provider.count('usage'), count + 1, 'one alarm must not process the entire pool');
    assert.equal((await h.request('/__test/maintenance-state')).due, 2);
  } finally { release.resolve(); await maintenance; }
});

test('real Durable Object alarm fetches usage without any member traffic', async () => {
  h.production = true;
  await h.restart();
  const observed = deferred();
  h.provider.beforeUsage = () => { observed.resolve(); };
  await h.add('autonomous');
  assert.equal(h.provider.count('usage'), 0);
  // There are deliberately no client/list/assignment/fixture calls during this
  // wait. Miniflare/workerd invokes the production native alarm handler itself.
  await within(observed.promise, 5000);
  assert.equal(h.provider.count('usage'), 1);
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await h.admin('accounts/list');
    if (result.accounts[0].fetched !== null) {
      assert.deepEqual(result.accounts[0].usage, { five_hour: 10, seven_day: 10 });
      assert.equal(result.accounts[0].verified, 1);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Autonomous alarm failed to persist its observation');
});

test('maintenance preserves the durable deadline across restart and processes the oldest due account first', async () => {
  await h.add('a'); await h.add('z');
  await h.maintain();
  await h.sql('UPDATE accounts SET next_poll=?,fetched=? WHERE id=?', h.now - 10, h.now - 121, 'a');
  await h.sql('UPDATE accounts SET next_poll=?,fetched=? WHERE id=?', h.now - 20, h.now - 121, 'z');
  const deadline = (await h.request('/__test/maintenance-state')).alarm_at;
  await h.restart();
  assert.equal((await h.request('/__test/maintenance-state')).alarm_at, deadline);
  await h.request('/__test/maintenance');
  const rows = (await h.admin('accounts/list')).accounts;
  assert.equal(rows.find(row => row.id === 'z').fetched, h.now);
  assert.equal(rows.find(row => row.id === 'a').fetched, h.now - 121);
  assert.equal((await h.request('/__test/maintenance-state')).due, 1);
  await h.request('/__test/maintenance');
  assert.equal((await h.request('/__test/maintenance-state')).due, 0);
});

test('background maintenance respects usage backoff and quarantine while renewing expiring tokens', async () => {
  await h.add('backoff'); await h.add('quarantined');
  await h.maintain();
  await h.sql("UPDATE accounts SET state='quarantined',error='http-401' WHERE id='quarantined'");
  await h.sql("UPDATE accounts SET next_poll=?,error='http-429' WHERE id='backoff'", h.now + 600);
  const calls = h.provider.calls.length;
  await h.request('/__test/maintenance');
  assert.equal(h.provider.calls.length, calls);
  assert.equal((await h.admin('maintenance/status')).alarm_at, h.now + 600);
  await h.add('expiring', h.now + 200);
  await h.sql("UPDATE accounts SET next_poll=? WHERE id='expiring'", h.now + 1200);
  await h.request('/__test/maintenance');
  const result = (await h.admin('accounts/list')).accounts.find(row => row.id === 'expiring');
  assert.equal(result.generation, 2);
  assert.equal(result.verified, 1);
  assert.equal(h.provider.count('refresh'), 1);
  await h.request('/__test/maintenance');
  assert.equal(h.provider.count('refresh'), 1, 'duplicate alarm delivery must not reuse a predecessor');
});

test('a scheduled refresh remains single-owner under concurrent alarm delivery and assignments', async () => {
  await h.add('a', h.now + 200);
  const device = await h.enroll();
  const entered = deferred(), release = deferred();
  h.provider.beforeGrant = async () => { entered.resolve(); await release.promise; };
  const first = h.request('/__test/maintenance');
  try {
    await within(entered.promise);
    const retry = h.request('/__test/maintenance');
    const assignment = h.assignment(device);
    const catalog = await within(h.request('/v1/accounts/list', {}, device.device_token));
    assert.equal(catalog.accounts[0].state, 'refreshing');
    release.resolve();
    await Promise.all([first, retry]);
    assert.equal((await assignment).generation, 2);
    assert.equal(h.provider.count('refresh'), 1);
    await h.restart();
    await h.request('/__test/maintenance');
    assert.equal(h.provider.count('refresh'), 1);
  } finally { release.resolve(); await first; }
});

for (const gate of ['decrypt', 'sync']) {
  for (const change of ['revoke', 'link']) {
    test(`cached catalog rechecks ${change} after final ${gate} await`, async () => {
      await h.add(); await h.maintain();
      const device = await h.enroll();
      await h.request('/__test/gate', { name: gate, action: 'arm' });
      const response = h.request('/v1/accounts/list', { usage_schema: 4 }, device.device_token,
        { expected: change === 'revoke' ? 401 : 409 });
      try {
        await waitForGate(gate);
        if (change === 'revoke') await h.sql('UPDATE devices SET revoked=1 WHERE id=?', device.device_id);
        else await h.sql('UPDATE devices SET share_account_id=?,share_team_id=? WHERE id=?', 'new-share', 'paradigm-team', device.device_id);
      } finally { await h.request('/__test/gate', { name: gate, action: 'release' }); }
      const result = await response;
      assert.deepEqual(result, { error: change === 'revoke' ? 'unauthorized' : 'device-context-changed' });
      assert.equal(h.provider.count('usage'), 1);
    });
  }
}

test('assignment rechecks local revocation after its final storage wait', async () => {
  await h.add(); await h.maintain();
  const device = await h.enroll();
  await h.request('/__test/gate', { name: 'sync', action: 'arm' });
  const response = h.assignment(device, { expected: 401 });
  try {
    await waitForGate('sync');
    await h.sql('UPDATE devices SET revoked=1 WHERE id=?', device.device_id);
  } finally { await h.request('/__test/gate', { name: 'sync', action: 'release' }); }
  assert.deepEqual(await response, { error: 'unauthorized' });
});

test('scheduling failure after a committed refresh retains the successor and watchdog without grant replay', async () => {
  await h.add('a', h.now + 200);
  h.provider.beforeGrant = () => h.request('/__test/fail-alarm');
  await h.request('/__test/maintenance', {}, undefined, { expected: 500 });
  const row = (await h.admin('accounts/list')).accounts[0];
  assert.equal(row.state, 'ready');
  assert.equal(row.generation, 2);
  assert.equal(row.error, null);
  const status = await h.admin('maintenance/status');
  assert.equal(status.alarm_at, h.now + 60);
  assert.equal(status.last_error, 'maintenance-failed');
  assert.equal(h.provider.count('refresh'), 1);
  h.provider.beforeGrant = undefined;
  await h.request('/__test/maintenance');
  await h.restart();
  await h.request('/__test/maintenance');
  assert.equal(h.provider.count('refresh'), 1);
});

test('maintenance diagnostics expose only bounded metadata and require the admin bearer', async () => {
  await h.add();
  const device = await h.enroll();
  for (const token of [undefined, device.device_token]) {
    await h.request('/admin/maintenance/status', {}, token, { expected: 401 });
  }
  await h.admin('maintenance/status', { unexpected: true }, { expected: 400 });
  const before = await h.admin('maintenance/status');
  assert.deepEqual(Object.keys(before).sort(), ['alarm_at', 'finished_at', 'last_error', 'now',
    'quarantined_count', 'ready_count', 'refreshing_count', 'stale_count', 'started_at']);
  assert.equal(before.ready_count, 1);
  assert.equal(before.stale_count, 1);
  assert.equal(h.provider.calls.length, 0);
  await h.maintain();
  const after = await h.admin('maintenance/status');
  assert.equal(after.stale_count, 0);
  assert.equal(after.started_at, h.now);
  assert.equal(after.finished_at, h.now);
  assert.equal(after.last_error, null);
  assert.ok(after.alarm_at > h.now);
});


test('failed durable refresh ownership write quarantines without sending or retrying a grant', async () => {
  await h.add('a', h.now + 200);
  await h.request('/__test/fail-refresh', { stage: 'ownership-persistence' });
  await h.request('/__test/maintenance');
  const row = (await h.admin('accounts/list')).accounts[0];
  assert.equal(row.state, 'quarantined');
  assert.equal(row.generation, 1);
  assert.deepEqual(row.refresh_diagnostic, { stage: 'ownership-persistence', reason: 'ownership-persistence-error', at: h.now });
  assert.equal(h.provider.count('refresh'), 0);
  assert.equal((await h.admin('maintenance/status')).alarm_at, null);
  await h.restart();
  await h.request('/__test/maintenance');
  assert.equal(h.provider.count('refresh'), 0);
});
