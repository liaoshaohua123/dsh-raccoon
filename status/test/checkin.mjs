import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

process.env.RACCOON_STATUS_DESKTOP_AUTH = join(tmpdir(), `nonexistent-raccoon-auth-${process.pid}.json`)

import { apply } from '../index.js'
import {
  CheckinError, CheckinService, beijingDayKey, deviceIdFor, findTodayGrant, inspectDailyClaim,
  claimDailyWithCaptcha, parseDailyPointClaim,
} from '../checkin.js'

const NOW = Date.parse('2026-12-23T04:00:00.000Z') // 北京时间 12:00
const TODAY = '2026-12-23'
const BIZ_TS = Date.parse('2026-12-22T16:00:00.000Z') // 北京 2026-12-23 00:00
const TOK_A = 'h.' + Buffer.from(JSON.stringify({ sub: 'user-a', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url') + '.sig'
const TOK_B = 'h2.' + Buffer.from(JSON.stringify({ sub: 'user-b', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url') + '.sig2'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'raccoon-checkin-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function reply(data, { code = 0, status = 200, message = 'success' } = {}) {
  return Response.json({ code, biz_code: code === 0 ? 'OK' : 'ERR', data, message: code === 0 ? message : message }, { status })
}

const SETTING_PATH = '/api/web/office/v3/setting_info'
const PREPARE_PATH = '/api/web/points/v2/daily-claim/prepare'
const CLAIM_PATH = '/api/web/points/v2/daily-claim'
const BALANCE_PATH = '/api/web/points/v1/balance'

test('beijingDayKey uses UTC+8 midnight', () => {
  assert.equal(beijingDayKey(Date.parse('2026-12-23T15:59:59.000Z')), '2026-12-23')
  assert.equal(beijingDayKey(Date.parse('2026-12-23T16:00:00.000Z')), '2026-12-24')
  assert.equal(beijingDayKey(BIZ_TS), TODAY)
})

test('findTodayGrant reads income daily_grant with positive points on the Beijing day', () => {
  const items = [
    { biz_type: 'desktop', points: -50, created_at: '2026-12-23T10:00:00+08:00' },
    { biz_type: 'daily_expire', points: -300, created_at: '2026-12-23T00:01:00+08:00' },
    { biz_type: 'daily_grant', points: 300, grant_at: '2026-12-23T00:00:00+08:00', created_at: '2026-12-23T11:00:00+08:00' },
  ]
  assert.equal(findTodayGrant(items, TODAY)?.points, 300)
  assert.equal(findTodayGrant(items, '2026-12-24'), null)
})

test('parseDailyPointClaim reads status and businessDate', () => {
  const c = parseDailyPointClaim({ data: { daily_point_claim: { enabled: true, status: 'claimable', points: 300, business_date_timestamp: BIZ_TS } } })
  assert.equal(c.claimable, true)
  assert.equal(c.claimed, false)
  assert.equal(c.businessDate, TODAY)
  assert.equal(parseDailyPointClaim({ data: {} }), null)
})

test('deviceIdFor is stable per account identity across token rotations', () => {
  assert.equal(deviceIdFor('sub:user-a'), deviceIdFor('sub:user-a'))
  assert.notEqual(deviceIdFor('sub:user-a'), deviceIdFor('sub:user-b'))
})

test('preflight: already claimed from daily_point_claim never calls prepare or desktop grant', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(String(url));
    const p = new URL(String(url)).pathname;
    if (p === SETTING_PATH) return reply({ available_points: 2528, daily_point_claim: { enabled: true, status: 'claimed', points: 300, business_date_timestamp: BIZ_TS } });
    if (p.endsWith('/bills')) return reply({ items: [{ biz_type: 'daily_grant', points: 300, grant_at: '2026-12-23T00:00:00+08:00' }] });
    if (p === BALANCE_PATH) return reply({ available_points: 2528 });
    throw new Error(`unexpected ${url}`);
  };
  const out = await inspectDailyClaim({ token: TOK_A, identity: 'sub:user-a', fetchImpl, now: () => NOW });
  assert.equal(out.kind, 'already');
  assert.equal(out.points, 300);
  assert.equal(out.balance, 2528);
  assert.equal(urls.some(u => u.includes('/daily-claim') || u.includes('points/grant')), false);
  assert.match(urls.find(u => u.includes('/bills')), /type=income&paging\.limit=100/);
})

test('preflight: income filter failure falls back to limit=100 all bills; balance 403 uses setting_info fallback', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(String(url));
    const u = new URL(String(url));
    if (u.pathname === SETTING_PATH) return reply({ available_points: 1788, daily_point_claim: { enabled: true, status: 'claimed', points: 300, business_date_timestamp: BIZ_TS } });
    if (u.pathname.endsWith('/bills')) {
      if (u.searchParams.get('type') === 'income') return Response.json({ code: 40301, message: 'forbidden filter' }, { status: 403 });
      return reply({ items: [{ biz_type: 'daily_grant', points: 300, created_at: '2026-12-23T08:00:00+08:00' }] });
    }
    if (u.pathname === BALANCE_PATH) return new Response('forbidden', { status: 403 });
    throw new Error(`unexpected ${url}`);
  };
  const out = await inspectDailyClaim({ token: TOK_A, fetchImpl, now: () => NOW });
  assert.equal(out.kind, 'already');
  assert.equal(out.balance, 1788);
  assert.ok(urls.some(u => u.includes('type=all&paging.limit=100')));
})

test('preflight: claimable manual calls prepare; startup mode never mints claim_token', async () => {
  let prepares = 0;
  const fetchImpl = async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === SETTING_PATH) return reply({ available_points: 2228, daily_point_claim: { enabled: true, status: 'claimable', points: 300, business_date_timestamp: BIZ_TS } });
    if (p.endsWith('/bills')) return reply({ items: [{ biz_type: 'desktop', points: -9, created_at: '2026-12-23T03:14:28+08:00' }] });
    if (p === BALANCE_PATH) return reply({ available_points: 2228 });
    if (p === PREPARE_PATH) { prepares += 1; return reply({ claim_token: 'ct-secret-123456', business_date: TODAY, points: 300 }); }
    throw new Error(`unexpected ${init?.method} ${url}`);
  };
  const auto = await inspectDailyClaim({ token: TOK_A, mode: 'startup', fetchImpl, now: () => NOW });
  assert.equal(auto.kind, 'need_captcha');
  assert.equal(prepares, 0);

  const manual = await inspectDailyClaim({ token: TOK_A, mode: 'manual', fetchImpl, now: () => NOW });
  assert.equal(manual.kind, 'captcha_required');
  assert.equal(manual.claimToken, 'ct-secret-123456');
  assert.equal(prepares, 1);
})

test('preflight: 401 on setting_info throws AUTH and redacts token', async () => {
  const fetchImpl = async url => {
    const p = new URL(String(url)).pathname;
    if (p === SETTING_PATH) return Response.json({ code: 200003, message: `invalid token ${TOK_A}` }, { status: 401 });
    if (p.endsWith('/bills')) return new Response('unauthorized', { status: 401 });
    return new Response('unauthorized', { status: 401 });
  };
  await assert.rejects(inspectDailyClaim({ token: TOK_A, fetchImpl, now: () => NOW }), err => {
    assert.ok(err instanceof CheckinError);
    assert.equal(err.code, 'AUTH');
    assert.equal(err.message.includes(TOK_A), false);
    return true;
  });
})

test('claimDailyWithCaptcha posts claim_token + captcha_param and returns claimed points/balance', async () => {
  let bodySeen = null;
  const fetchImpl = async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === CLAIM_PATH) { bodySeen = JSON.parse(init.body); return reply({ status: 'claimed', granted_points: 300, available_points: 2528, expire_at: '2026-12-29T23:59:59+08:00' }); }
    throw new Error(`unexpected ${p}`);
  };
  const out = await claimDailyWithCaptcha({ token: TOK_A, claimToken: 'ct-1', captchaParam: 'cp-abc', fetchImpl, now: () => NOW });
  assert.equal(out.status, 'claimed');
  assert.equal(out.points, 300);
  assert.equal(out.balance, 2528);
  assert.deepEqual(bodySeen, { claim_token: 'ct-1', captcha_param: 'cp-abc' });
});

test('claimDailyWithCaptcha refreshes expired claim_token via prepare and retries once', async () => {
  const bodies = [];
  let prepares = 0;
  const fetchImpl = async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === PREPARE_PATH) { prepares += 1; return reply({ claim_token: 'ct-new', points: 300 }); }
    if (p === CLAIM_PATH) {
      const b = JSON.parse(init.body); bodies.push(b);
      return b.claim_token === 'ct-old'
        ? reply(null, { code: 1000207, status: 200, message: 'expired' })
        : reply({ status: 'claimed', granted_points: 300, available_points: 2528 });
    }
    throw new Error(`unexpected ${p}`);
  };
  const out = await claimDailyWithCaptcha({ token: TOK_A, claimToken: 'ct-old', captchaParam: 'cp-1', fetchImpl, now: () => NOW });
  assert.equal(out.status, 'claimed');
  assert.equal(prepares, 1);
  assert.deepEqual(bodies, [
    { claim_token: 'ct-old', captcha_param: 'cp-1' },
    { claim_token: 'ct-new', captcha_param: 'cp-1' },
  ]);
})

test('claimDailyWithCaptcha disambiguates code 1000204 by live upstream status instead of guessing', async () => {
  const makeFetch = claimed => async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === CLAIM_PATH) return reply(null, { code: 1000204, status: 200, message: 'ambiguous' });
    if (p === SETTING_PATH) return reply({ available_points: 2228, daily_point_claim: { enabled: true, status: claimed ? 'claimed' : 'claimable', points: 300, business_date_timestamp: BIZ_TS } });
    if (p === BALANCE_PATH) return reply({ available_points: 2228 });
    if (p.endsWith('/bills')) return reply({ items: claimed ? [{ biz_type: 'daily_grant', points: 300, grant_at: '2026-12-23T00:00:00+08:00' }] : [] });
    throw new Error(`unexpected ${p}`);
  };
  const stillOpen = await claimDailyWithCaptcha({ token: TOK_A, claimToken: 'ct-1', captchaParam: 'bad-cp', fetchImpl: makeFetch(false), now: () => NOW });
  assert.equal(stillOpen.status, 'captcha_retry');
  assert.equal(stillOpen.retryable, true);

  const done = await claimDailyWithCaptcha({ token: TOK_A, claimToken: 'ct-1', captchaParam: 'good-cp', fetchImpl: makeFetch(true), now: () => NOW });
  assert.equal(done.status, 'already');
});

test('service: manual run issues opaque tickets, keeps claim_token out of API/state file, and ticket dies after success', async t => {
  const dir = tempDir(t);
  const CT = 'upstream-claim-token-SECRET';
  let claimCalls = 0;
  const preflight = async ({ mode }) => mode === 'startup'
    ? { kind: 'need_captcha', day: TODAY, points: 300, balance: 2228, message: '待领取' }
    : { kind: 'captcha_required', day: TODAY, points: 300, balance: 2228, claimToken: CT, message: '待安全验证' };
  const claimWithCaptcha = async ({ captchaParam }) => {
    claimCalls += 1;
    if (captchaParam === 'bad') return { status: 'captcha_retry', retryable: true, code: 1000201, points: 0, balance: 2228, message: '安全验证未通过' };
    return { status: 'claimed', day: TODAY, points: 300, balance: 2528, message: '签到成功：本次 +300 积分，当前可用 2528 积分' };
  };
  const book = { activeId: 'acc-a', accounts: [{ id: 'acc-a', label: '甲号', token: TOK_A }] };
  const service = new CheckinService({ listAccounts: async () => book, preflight, claimWithCaptcha, stateDir: dir, now: () => NOW });

  const s1 = await service.run({ scope: 'active', trigger: 'manual' });
  assert.equal(s1.captchaJobs.length, 1);
  const ticket = s1.captchaJobs[0].ticket;
  assert.match(ticket, /^[0-9a-f]{48}$/);
  assert.equal(JSON.stringify(s1).includes(CT), false, 'raw claim_token never leaves service');

  const bad = await service.claimTicket({ ticket, captchaParam: 'bad' });
  assert.equal(bad.ok, false);
  assert.equal(bad.retryable, true);

  const ok = await service.claimTicket({ ticket, captchaParam: 'good-param' });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.status, 'claimed');
  assert.equal(ok.result.balance, 2528);

  // 成功后票据作废，不能重放。
  const replay = await service.claimTicket({ ticket, captchaParam: 'good-param' });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'TICKET_EXPIRED');
  assert.equal(claimCalls, 2);

  const raw = readFileSync(join(dir, 'checkin-state.json'), 'utf8');
  assert.equal(raw.includes(TOK_A), false);
  assert.equal(raw.includes(CT), false);
  const st = await service.status();
  assert.equal(st.accounts['acc-a'].status, 'claimed');
  assert.equal(st.history.length, 1);
});

test('service: startup auto marks claimable as need_captcha and skips only confirmed terminal days', async t => {
  const dir = tempDir(t);
  let clock = NOW;
  let calls = 0;
  const preflight = async ({ mode }) => {
    calls += 1;
    return mode === 'manual'
      ? { kind: 'captcha_required', day: TODAY, points: 300, balance: 100, claimToken: 'ct', message: 'go' }
      : { kind: 'need_captcha', day: beijingDayKey(clock), points: 300, balance: 100, message: '今日待领取' };
  };
  const book = { activeId: 'a', accounts: [{ id: 'a', label: '甲', token: TOK_A }] };
  const make = () => new CheckinService({ listAccounts: async () => book, preflight, stateDir: dir, now: () => clock });
  assert.deepEqual(await make().start(), { ran: false, reason: 'disabled' });
  const s = make();
  await s.setAuto(true);
  const s2 = make();
  const r1 = await s2.start();
  assert.equal(r1.ran, true);
  assert.equal(r1.result.results[0].status, 'need_captcha');
  // 第二天再启动会重试（need_captcha 不是终态）。
  clock += 86400_000;
  const s3 = make();
  const r2 = await s3.start();
  assert.equal(r2.ran, true);
  assert.equal(calls, 2);
});

test('HTTP /checkin route: owner + write-token guard, full run -> captcha -> claim flow, no token leakage', async t => {
  const dir = tempDir(t);
  const routes = [];
  // 这条走真实宿主路由（没有假时钟），用当天北京时间生成夹具，避免跨天后过期。
  const today = beijingDayKey(Date.now());
  const bizTs = Date.now();
  const CT = 'route-secret-claim-token';
  const record = {
    kind: 'grant',
    payload: {
      version: 1, active: 'acc-a',
      accounts: [{ id: 'acc-a', label: '甲号', token: TOK_A }],
      desktop: { autoApply: false }, selectionRevision: 1, legacyMigrated: true,
    },
  };
  const credentials = {
    async resolve() { return undefined },
    async readRecord() { return record },
    async modifyRecord(name, mutate) { return mutate(structuredClone(record)) },
  };
  apply({
    get: () => ({ register: route => routes.push(route) }),
    effect: fn => fn(),
    provide() {}, emit() {}, credentials,
    configEditor: { entries: () => [], configuration: () => [] },
  }, { stateDir: dir });

  const prefix = routes.find(route => route.kind === 'prefix');
  const owner = { principal: { kind: 'owner' } };
  async function invoke({ body, method = body ? 'POST' : 'GET', withToken = true, peer = owner } = {}) {
    let writeToken;
    if (method === 'POST' && withToken) {
      const ctxReq = Readable.from([]);
      Object.assign(ctxReq, { method: 'GET', socket: {}, url: `${prefix.path}/write-context`, headers: { host: '127.0.0.1:1' } });
      const ctxRoute = routes.find(route => route.kind === 'exact' && route.path === ctxReq.url);
      await ctxRoute.handler(ctxReq, { setHeader() {}, writeHead(s) { this.status = s }, end(v) { writeToken = JSON.parse(v).writeToken } }, owner);
    }
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, {
      method, socket: {}, url: `${prefix.path}/checkin`,
      headers: { origin: 'http://127.0.0.1:1', host: '127.0.0.1:1', 'content-type': 'application/json', ...(writeToken ? { 'x-raccoon-write-token': writeToken } : {}) },
    });
    let status = 0;
    let data = null;
    const res = { setHeader() {}, writeHead(s) { status = s }, end(v) { data = JSON.parse(v) } };
    await prefix.handler(req, res, peer);
    return { status, data };
  }

  assert.equal((await invoke({ peer: { principal: { kind: 'user' } } })).status, 403);
  assert.equal((await invoke({ body: { action: 'run' }, withToken: false })).status, 403);
  const badScope = await invoke({ body: { action: 'run', scope: 'other' } });
  assert.equal(badScope.status, 400);
  assert.match(badScope.data.error, /不支持的签到范围/);

  t.mock.method(globalThis, 'fetch', async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === SETTING_PATH) return reply({ available_points: 2228, daily_point_claim: { enabled: true, status: 'claimable', points: 300, business_date_timestamp: bizTs } });
    if (p === BALANCE_PATH) return reply({ available_points: 2228 });
    if (p.endsWith('/bills')) return reply({ items: [] });
    if (p === PREPARE_PATH) return reply({ claim_token: CT, points: 300, business_date: today });
    if (p === CLAIM_PATH) return reply({ status: 'claimed', granted_points: 300, available_points: 2528 });
    throw new Error(`unexpected ${url}`);
  });

  const ran = await invoke({ body: { action: 'run', scope: 'active' } });
  assert.equal(ran.status, 200);
  assert.equal(ran.data.summary.captchaJobs.length, 1);
  assert.equal(ran.data.checkin.accounts['acc-a'].status, 'need_captcha');
  assert.equal(JSON.stringify(ran.data).includes(CT), false);
  assert.equal(JSON.stringify(ran.data).includes(TOK_A), false);

  const claimed = await invoke({
    body: { action: 'claim', ticket: ran.data.summary.captchaJobs[0].ticket, captchaParam: 'cp-real' },
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.ok, true);
  assert.equal(claimed.data.result.status, 'claimed');
  assert.equal(claimed.data.checkin.accounts['acc-a'].status, 'claimed');
  assert.equal(claimed.data.checkin.accounts['acc-a'].balance, 2528);

  const auto = await invoke({ body: { action: 'auto', autoCheckin: true } });
  assert.equal(auto.data.checkin.autoCheckin, true);
  const bad = await invoke({ body: { action: 'unknown' } });
  assert.equal(bad.status, 400);
  void TOK_B;
});
