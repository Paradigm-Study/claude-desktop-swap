// This worker is only loaded by Miniflare tests. Production exports no SQL or
// clock control routes: the fixture inspects the actual Durable Object store.
import { DurableObject } from 'cloudflare:workers';
import { PoolObject } from '../../src/pool.mjs';
import { ProviderError } from '../../src/provider.mjs';

export class FixturePool extends PoolObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.fixtureContext = ctx;
    this.fixtureTime = Number(env.FIXTURE_TIME);
    this.provider.clock = () => this.now();
    // Persist logical alarms but fire them explicitly in unit tests. This keeps
    // fake-clock tests deterministic while exercising the real alarm handler.
    const storage = ctx.storage;
    const pool = this;
    this.ctx = { storage: new Proxy(storage, { get(target, key) {
      if (key === 'getAlarm') return async () => await storage.get('fixture-alarm') ?? null;
      if (key === 'setAlarm') return value => {
        if (pool.failAlarmOnce) { pool.failAlarmOnce = false; throw new Error('fixture-scheduling-failure'); }
        return storage.put('fixture-alarm', value);
      };
      if (key === 'sync') return async () => {
        await pool.waitGate('sync');
        if (pool.failOwnershipSyncOnce && storage.sql.exec("SELECT id FROM accounts WHERE state='refreshing'").toArray().length) {
          pool.failOwnershipSyncOnce = false;
          throw new Error('fixture-ownership-persistence-failure');
        }
        return storage.sync();
      };
      if (key === 'deleteAlarm') return () => storage.delete('fixture-alarm');
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) };
  }

  now() {
    return this.fixtureTime ?? Date.now() / 1000;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/__test/')) {
      const body = await request.json();
      if (path === '/__test/maintenance') {
        await this.ready;
        await this.ctx.storage.deleteAlarm();
        try { await super.alarm(); return Response.json({ ok: true }); }
        catch { return Response.json({ error: 'fixture-maintenance-failed' }, { status: 500 }); }
      }
      if (path === '/__test/maintenance-state') {
        await this.ready;
        return Response.json({ alarm_at: await this.ctx.storage.getAlarm(),
          due: (await this.dueAccounts()).filter(item => item.at <= this.now()).length });
      }
      if (path === '/__test/gate') {
        this.gates ??= new Map();
        if (body.action === 'arm') {
          let release;
          const promise = new Promise(resolve => { release = resolve; });
          this.gates.set(body.name, { entered: false, promise, release });
        } else if (body.action === 'release') {
          this.gates.get(body.name)?.release();
          this.gates.delete(body.name);
        }
        return Response.json({ entered: this.gates.get(body.name)?.entered ?? false });
      }
      if (path === '/__test/fail-alarm') {
        this.failAlarmOnce = true;
        return Response.json({ ok: true });
      }
      if (path === '/__test/sql') {
        const rows = [...this.fixtureContext.storage.sql.exec(body.sql, ...(body.args ?? []))];
        await this.fixtureContext.storage.sync();
        return Response.json({ rows });
      }
      if (path === '/__test/clock') {
        this.fixtureTime = body.now;
        return Response.json({ now: this.now() });
      }
      if (path === '/__test/fail-receipt') {
        this.failReceiptOnce = true;
        return Response.json({ ok: true });
      }
      if (path === '/__test/fail-refresh') {
        this.failRefresh = body.stage;
        if (body.stage === 'ownership-persistence') this.failOwnershipSyncOnce = true;
        else if (body.stage === 'provider') {
          this.provider.refresh = async () => { throw new ProviderError(body.reason); };
        } else if (body.stage === 'successor-validation') {
          const refresh = this.provider.refresh.bind(this.provider);
          this.provider.refresh = async credentials => ({ ...await refresh(credentials), access_token: '' });
        }
        return Response.json({ ok: true });
      }
      return new Response('Unknown fixture route', { status: 404 });
    }
    return super.fetch(request);
  }

  async waitGate(name) {
    const gate = this.gates?.get(name);
    if (gate && !gate.entered) { gate.entered = true; await gate.promise; }
  }

  async decrypt(value) {
    await this.waitGate('decrypt');
    return super.decrypt(value);
  }

  finishContribution(row, state, accountId) {
    if (['added', 'recovered'].includes(state) && this.failReceiptOnce) {
      this.failReceiptOnce = false;
      throw new Error('Fixture receipt persistence failure');
    }
    return super.finishContribution(row, state, accountId);
  }

  async encrypt(value) {
    if (this.failRefresh === 'encryption' && value.access_token?.startsWith('renewed-')) {
      this.failRefresh = null;
      throw new Error('sensitive-encryption-error');
    }
    return super.encrypt(value);
  }

  query(statement, ...args) {
    if (this.failRefresh === 'persistence' && statement.startsWith('UPDATE accounts SET secret=?,generation=')) {
      this.failRefresh = null;
      throw new Error('sensitive-storage-error');
    }
    return super.query(statement, ...args);
  }
}

export class FixtureDirectory extends DurableObject {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json();
    if (path === '/__test/share/grant') {
      await this.ctx.storage.put(`grant:${body.grant}`, body);
      await this.ctx.storage.put(`member:${body.account_id}:${body.team_id}`, true);
      return Response.json({ ok: true });
    }
    if (path === '/__test/share/member') {
      await this.ctx.storage.put(`member:${body.account_id}:${body.team_id}`, body.member);
      return Response.json({ ok: true });
    }
    if (path === '/__test/share/outage') {
      await this.ctx.storage.put('outage', body.outage);
      return Response.json({ ok: true });
    }
    if (path === '/__test/share/stats') return Response.json({ calls: await this.ctx.storage.get('calls') ?? 0 });
    const outage = await this.ctx.storage.get('outage');
    if (outage === 'timeout') return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }));
    if (outage === 'config-mismatch') return Response.json({ result: { ok: false, status: 503, error: 'native-pool-config-mismatch' } });
    if (outage === 'malformed') return Response.json({ result: { ok: 'false' } });
    if (outage) return Response.json({ result: { ok: false, status: 503, error: 'fixture-unavailable' } });
    if (path === '/rpc/nativePoolMembership') {
      const [account, team, server] = body;
      return Response.json({ result: { ok: server === 'https://pool.example.test' && await this.ctx.storage.get(`member:${account}:${team}`) === true } });
    }
    if (path === '/rpc/consumeNativePoolGrant') {
      await this.ctx.storage.put('calls', (await this.ctx.storage.get('calls') ?? 0) + 1);
      const [value, verifier, server] = body;
      const grant = await this.ctx.storage.get(`grant:${value}`);
      const challenge = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))), byte => byte.toString(16).padStart(2, '0')).join('');
      if (!grant || grant.challenge !== challenge || server !== 'https://pool.example.test'
          || await this.ctx.storage.get(`member:${grant.account_id}:${grant.team_id}`) !== true) {
        return Response.json({ result: { ok: false, status: 401, error: 'invalid-grant' } });
      }
      // Optional replay models a broken/retried bridge; the pool must still
      // enforce its own durable grant consumption across worker restarts.
      if (!grant.replay) await this.ctx.storage.delete(`grant:${value}`);
      return Response.json({ result: { ok: true, account_id: grant.account_id, team_id: grant.team_id,
        device_name: grant.device_name, expires_at: grant.expires_at } });
    }
    return new Response('Unknown fixture directory route', { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/__test/share/')) {
      return env.SHARE_DIRECTORY.get(env.SHARE_DIRECTORY.idFromName('directory')).fetch(request);
    }
    const id = env.POOL.idFromName('team-pool-v1');
    return env.POOL.get(id).fetch(request);
  },
};
