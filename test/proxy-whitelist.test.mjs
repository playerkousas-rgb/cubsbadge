// © SCOUT SYSTEM — cubsbadge / api/proxy.js 資安修復配套測試
// ============================================================
// test/proxy-whitelist.test.mjs — /api/proxy 公開 action 白名單迴歸測試
//
// 背景（2026-12-05 實測資料外洩）：
//   GET https://cubsbadge.vercel.app/api/proxy?action=load&troopId=0042
//   → success:true，回傳全體成員姓名／YMIS／小隊＋活動履歷＋進度；
//   但同一條 proxy 的 getLoginMode 有閘。根因：proxy 用黑名單
//   （SENSITIVE_ACTIONS）擋匿名請求，load／getConfig 唔在黑名單內，
//   proxy 於是代匿名請求注入 server-side apikey。
//
// 修法：改成白名單制 —— PUBLIC_ACTIONS 以外嘅 action 一定要有 token。
// 本檔以「真 api/proxy.js + 真 apps-script/Code.gs（記憶體 Sheet mock）」
// 覆蓋 8 條必須保住的行為＋2026-12-05 跟進（ecSigLogin 換票／假 sig 拒絕／
// getOtherBadges／getServiceRecords 本人或領袖閘），見 docs/PROXY_WHITELIST_FOLLOWUP_2026-12-05.md。
//
// 唔會發任何真實網絡請求：global.fetch 被換成「把請求餵落本地 GAS mock」，
// 所以測試入面嘅成員全部係假資料。
//
// 執行：node --test test/proxy-whitelist.test.mjs
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildBackend, sha256Hex, USERS_HEADER } from './mock-gas.mjs';

const require = createRequire(import.meta.url);

const BACKEND_URL = 'https://script.google.com/macros/s/AKfycbWHITELISTTEST/exec';
const APIKEY = 'sc_whitelist_test_key';
const MEMBER = { ymis: '0000000001', name: '陳小明', pwd: 'pw1234', email: 'cub@example.org' };
const LEADER = { ymis: 'L0001', name: '李領袖', pwd: 'pw1234', email: 'leader@example.org' };

// ---------- 測試環境：真 Code.gs + 假 Sheet ----------
function seedUser(b, o) {
  const row = new Array(USERS_HEADER.length).fill('');
  row[0] = o.ymis; row[1] = o.name; row[2] = o.email || ''; row[3] = o.role || 'member';
  row[4] = sha256Hex(o.pwd); row[11] = 'active'; row[15] = false;   // force_change_password=false
  b.__ss.sheets.Users.rows.push(row);
}

function makeBackend() {
  const b = buildBackend();
  seedUser(b, { ...MEMBER, role: 'member' });
  seedUser(b, { ...LEADER, role: 'branch_leader' });
  b.__ss.sheets['成員名單'].rows.push([MEMBER.ymis, MEMBER.name, '2026-01-01', 'A', 'x', '紅隊']);
  b.__ss.sheets['成員名單'].rows.push([LEADER.ymis, LEADER.name, '2026-01-01', 'A', 'x', '']);
  // 活動履歷＝敏感資料（PII）；匿名 load 唔可以回傳
  b.__ss.sheets['活動履歷'].rows.push(['r1', 'activity', MEMBER.ymis, MEMBER.name, '2026-03-01',
    '露營 CAMP', '成員', '8', '', 'detail', LEADER.ymis, '2026-03-02']);
  // 進度
  b.__ss.sheets['進度追蹤'].rows.push([MEMBER.ymis, 'A01', '2026-02-01', '2026-02-01', LEADER.ymis, '備註']);
  b.PropertiesService.getScriptProperties().setProperty('API_KEY', APIKEY);
  return b;
}

function setEnv({ withKey = true } = {}) {
  for (const k of Object.keys(process.env)) {
    if (/^TROOP_|^SUPER_KEY$/.test(k)) delete process.env[k];
  }
  process.env.TROOP_0082_BACKEND = BACKEND_URL;
  if (withKey) process.env.TROOP_0082_APIKEY = APIKEY;
}

// ---------- 假 req/res + 本地上游接駁 ----------
function mockRes() {
  return {
    statusCode: 200, headers: {}, body: null, ended: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; this.ended = true; return this; },
    end(s) { if (s && !this.body) { try { this.body = JSON.parse(s); } catch (e) { this.body = s; } } this.ended = true; return this; }
  };
}

const realFetch = global.fetch;
/** 把 proxy 的出站 fetch 直接餵落真 Code.gs（doGet／doPost），記錄有冇打過上游。 */
function wireUpstream(b) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    calls.push({ url: String(url), method, body: opts.body ? String(opts.body) : null });
    const u = new URL(String(url));
    const params = Object.fromEntries(u.searchParams.entries());
    const out = method === 'GET'
      ? b.doGet({ parameter: params })
      : b.doPost({ postData: { contents: String(opts.body || '{}') }, parameter: params });
    const text = out.getContent();
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
  return calls;
}
function restoreFetch() { global.fetch = realFetch; }

function proxyHandler() {
  delete require.cache[require.resolve('../api/proxy.js')];
  for (const m of ['../api/_lib/registry.js', '../api/_lib/scoutAdmin.js']) {
    delete require.cache[require.resolve(m)];
  }
  return require('../api/proxy.js');
}

async function call({ method = 'GET', query = {}, body = undefined } = {}) {
  const handler = proxyHandler();
  const res = mockRes();
  const req = { method, query: { ...query }, body, headers: { host: 'cubsbadge.vercel.app' } };
  await handler(req, res);
  return res;
}

/** 直接向真 Code.gs 拿一個有效 token（等同用戶正常登入後拿到嘅 token）。 */
function issueToken(b, login_id, password) {
  const out = JSON.parse(b.doPost({
    postData: { contents: JSON.stringify({ action: 'login', login_id, password }) },
    parameter: {}
  }).getContent());
  assert.equal(out.success, true, '測試前置：後端登入要成功：' + JSON.stringify(out));
  assert.ok(out.token, '測試前置：後端要發 token');
  return out.token;
}

const PII = /陳小明|李領袖|露營 CAMP|cub@example\.org|leader@example\.org|0000000001/;

// ============================================================
// 6／7／8：匿名必須 401，而且完全唔可以碰到上游（更唔可以借到 server key）
// ============================================================
test('6. 匿名 action=load → HTTP 401，零成員資料', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    for (const method of ['GET', 'POST']) {
      const res = method === 'GET'
        ? await call({ method: 'GET', query: { action: 'load', troopId: '0082' } })
        : await call({ method: 'POST', body: { action: 'load', troopId: '0082' } });
      assert.equal(res.statusCode, 401, `${method} 匿名 load 必須 401，實際 ${res.statusCode}`);
      assert.equal(res.body.code, 'no_credentials');
      assert.equal(res.body.success, false);
      assert.ok(!res.body.members && !res.body.logs && !res.body.progress && !res.body.me,
        'HTTP 401 回應唔可以帶任何資料欄位');
      assert.doesNotMatch(JSON.stringify(res.body), PII, '401 回應唔可以出現任何成員資料');
    }
    assert.equal(calls.length, 0, '匿名 load 唔應該打上游（否則等於代注入 apikey）');
  } finally { restoreFetch(); }
});

test('7. 匿名 action=getConfig → HTTP 401', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    for (const method of ['GET', 'POST']) {
      const res = method === 'GET'
        ? await call({ method: 'GET', query: { action: 'getConfig', troopId: '0082' } })
        : await call({ method: 'POST', body: { action: 'getConfig', troopId: '0082' } });
      assert.equal(res.statusCode, 401, `${method} 匿名 getConfig 必須 401`);
      assert.equal(res.body.code, 'no_credentials');
      assert.ok(!res.body.config, '唔可以回傳任何設定內容');
    }
    assert.equal(calls.length, 0, '匿名 getConfig 唔應該打上游');
  } finally { restoreFetch(); }
});

test('8. 匿名 action=getAllUsers → HTTP 401', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'POST', body: { action: 'getAllUsers', troopId: '0082' } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'no_credentials');
    assert.ok(!res.body.users, '唔可以回傳用戶清單');
    assert.doesNotMatch(JSON.stringify(res.body), PII);
    assert.equal(calls.length, 0, '匿名 getAllUsers 唔應該打上游');
  } finally { restoreFetch(); }
});

// 白名單制的本質：白名單以外「任何」action 都一樣 401（唔靠逐個記黑名單）
test('6b. 白名單以外嘅其他資料 action 一樣 401（白名單制，非黑名單）', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    for (const action of ['getMembers', 'getOtherBadges', 'getLogRecords', 'getPendingRequests',
      'getApplications', 'getLinkState', 'getAuditLog', 'exportAll', 'save', 'upsertUser']) {
      const res = await call({ method: 'POST', body: { action, troopId: '0082' } });
      assert.equal(res.statusCode, 401, `匿名 ${action} 必須 401，實際 ${res.statusCode}`);
      assert.equal(res.body.code, 'no_credentials', `匿名 ${action} 錯誤碼`);
    }
    assert.equal(calls.length, 0, '全部匿名請求都唔應該打上游');
  } finally { restoreFetch(); }
});

test('6c. 未設 TROOP_<id>_APIKEY 都一樣擋匿名 load（唔靠 key 有冇設定）', async () => {
  setEnv({ withKey: false });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'GET', query: { action: 'load', troopId: '0082' } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'no_credentials');
    assert.doesNotMatch(JSON.stringify(res.body), PII);
    assert.equal(calls.length, 0);
  } finally { restoreFetch(); }
});

// ============================================================
// 1：已登入用戶（30 日內 session）→ 帶 token 嘅 load 照常，me 不為 null
// ============================================================
test('1. 已登入用戶（checkSavedSession → action:load 帶 token）→ 正常回傳，me 不為 null', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const token = issueToken(b, MEMBER.ymis, MEMBER.pwd);

  // 模擬 localStorage 'cubbadge_session_v2'（30 日內、含真 token）
  const saved = JSON.parse(JSON.stringify({
    troopId: '0082', troopName: '第0082旅', troopConnected: true, token,
    user: { ymis: MEMBER.ymis, name: MEMBER.name, role: 'member' },
    savedAt: Date.now() - 5 * 24 * 3600 * 1000
  }));
  assert.ok(Date.now() - saved.savedAt < 30 * 24 * 3600 * 1000, '測試前置：session 未過期');

  const calls = wireUpstream(b);
  try {
    // 前端 loadItemsAndProgress() 用 GET + token
    const res = await call({ method: 'GET', query: { action: 'load', troopId: '0082', token: saved.token } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 200));
    assert.equal(res.body.success, true);
    assert.ok(res.body.me, 'me 唔可以係 null');
    assert.equal(res.body.me.ymis, MEMBER.ymis);
    assert.equal(res.body.me.role, 'member');
    assert.ok(Array.isArray(res.body.members) && res.body.members.length >= 2, '要回傳成員名單');
    assert.ok(calls[0].url.includes('apikey='), '登入後由 proxy 注入 server key（唔會回前端）');
    assert.ok(!JSON.stringify(res.body).includes(APIKEY), 'apikey 永遠唔可以回前端');
  } finally { restoreFetch(); }
});

test('1b. 團員只見到自己嘅活動履歷（帶 token 嘅 load 唔會變成全團視角）', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const token = issueToken(b, MEMBER.ymis, MEMBER.pwd);
  wireUpstream(b);
  try {
    const res = await call({ method: 'GET', query: { action: 'load', troopId: '0082', token } });
    assert.equal(res.body.success, true);
    const logs = res.body.logs || [];
    assert.ok(logs.every((l) => l.ymis === MEMBER.ymis), '團員唔應該見到其他人嘅履歷');
  } finally { restoreFetch(); }
});

// ============================================================
// 2：登入（無 token）→ 取得 token
// ============================================================
test('2. action=login（無 token）→ 成功取得 token', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'POST', body: { action: 'login', troopId: '0082', login_id: MEMBER.ymis, password: MEMBER.pwd } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 200));
    assert.equal(res.body.success, true);
    assert.ok(res.body.token, 'login 要回 token');
    assert.equal(res.body.user.ymis, MEMBER.ymis);
    assert.equal(calls.length, 1, 'login 要照樣打上游');
    // 拿到嘅 token 之後真係用得
    const r2 = await call({ method: 'GET', query: { action: 'load', troopId: '0082', token: res.body.token } });
    assert.equal(r2.body.success, true);
    assert.ok(r2.body.me);
  } finally { restoreFetch(); }
});

test('2b. 匿名叫 action=superLogin 仍然 403（白名單唔等於放行超管）', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'POST', body: { action: 'superLogin', troopId: '0082' } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'UNSUPPORTED_ACTION');
    assert.equal(calls.length, 0, '前端直接叫 superLogin 唔應該打上游');
  } finally { restoreFetch(); }
});

// ============================================================
// 3：忘記密碼（無 token）
// ============================================================
test('3. requestPasswordReset／confirmPasswordReset（無 token）→ 正常', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  wireUpstream(b);
  try {
    const r1 = await call({ method: 'POST', body: { action: 'requestPasswordReset', troopId: '0082', email: LEADER.email } });
    assert.equal(r1.statusCode, 200, JSON.stringify(r1.body).slice(0, 200));
    assert.equal(r1.body.success, true);
    assert.equal(b.__mail.length, 1, '要寄出重設碼電郵');
    const m = String(b.__mail[0].body).match(/重設碼 \/ Reset code：([0-9A-F]{4}-[0-9A-F]{4})/);
    assert.ok(m, '電郵要含重設碼');

    const r2 = await call({ method: 'POST', body: {
      action: 'confirmPasswordReset', troopId: '0082', email: LEADER.email,
      code: m[1].replace('-', ''), new_password: 'newpw123'
    } });
    assert.equal(r2.statusCode, 200, JSON.stringify(r2.body).slice(0, 200));
    assert.equal(r2.body.success, true);

    // 新密碼真係登入得到
    const r3 = await call({ method: 'POST', body: { action: 'login', troopId: '0082', login_id: LEADER.ymis, password: 'newpw123' } });
    assert.equal(r3.body.success, true);
  } finally { restoreFetch(); }
});

// ============================================================
// 4：新成員申請（無 token）
// ============================================================
test('4. action=apply（無 token）→ 正常提交申請', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'POST', body: {
      action: 'apply', troopId: '0082', ymis: '1234567890', name: '新成員', requested_role: 'member'
    } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 200));
    assert.equal(res.body.success, true);
    assert.equal(calls.length, 1, 'apply 要照樣打上游');
  } finally { restoreFetch(); }
});

// ============================================================
// 5：未設 TROOP_<id>_APIKEY 的旅團（只靠 token 運作）→ 正常
// ============================================================
test('5. 未設 TROOP_0082_APIKEY：帶 token 嘅 load 照常運作（只靠 token）', async () => {
  setEnv({ withKey: false });
  const b = makeBackend();
  const token = issueToken(b, MEMBER.ymis, MEMBER.pwd);
  const calls = wireUpstream(b);
  try {
    const res = await call({ method: 'GET', query: { action: 'load', troopId: '0082', token } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 300));
    assert.equal(res.body.success, true, '無 key 嘅旅團唔可以被白名單檢查整死');
    assert.ok(res.body.me, 'me 唔可以係 null');
    assert.ok(!calls[0].url.includes('apikey='), '冇設定 key 就唔應該帶 apikey');
  } finally { restoreFetch(); }
});

test('5b. 未設 TROOP_0082_APIKEY：寫入／登入仍然正常（靠 token）', async () => {
  setEnv({ withKey: false });
  const b = makeBackend();
  const token = issueToken(b, LEADER.ymis, LEADER.pwd);
  wireUpstream(b);
  try {
    const res = await call({ method: 'POST', body: {
      action: 'save', troopId: '0082', token, confirmer: LEADER.name,
      changes: [{ ymis: MEMBER.ymis, itemId: 'A02', name: '測試', date: '2026-04-01' }]
    } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 300));
    assert.equal(res.body.success, true, '靠 token 嘅寫入唔可以被整死');
  } finally { restoreFetch(); }
});

// ============================================================
// 白名單本身：公開 action 照樣可用（唔會過度收緊）
// ============================================================
test('9. 白名單內嘅公開 action 匿名仍可用（getLoginMode／ecStatus／ecGetModules／getDownstreamAccess）', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    for (const action of ['getLoginMode', 'ecStatus', 'ecGetModules', 'getDownstreamAccess']) {
      const res = await call({ method: 'GET', query: { action, troopId: '0082' } });
      assert.equal(res.statusCode, 200, `匿名 ${action} 應該照樣可用`);
      assert.notEqual(res.body.code, 'no_credentials', `匿名 ${action} 唔應該被白名單擋`);
      assert.doesNotMatch(JSON.stringify(res.body), PII, `${action} 唔可以回傳成員資料`);
    }
    assert.ok(calls.length >= 4, '公開 action 要照樣打上游');
  } finally { restoreFetch(); }
});

// ============================================================
// 10：ecSigLogin —— 上層 HMAC sig 換本 leaf token（授權嚟自 sig，唔係 session）
//     必須喺 PUBLIC_ACTIONS；proxy 唔可以 401，但假 sig 必須由 GAS 拒絕。
// ============================================================
test('10. ecSigLogin（無 token＋有效 sig）經 proxy 換到真 leaf token，再用票 load 正常', async () => {
  setEnv({ withKey: true });
  const sigLib = require('../api/_lib/sig.js');
  const b = makeBackend();
  b.ecInitSheets();
  const calls = wireUpstream(b);
  try {
    // 三種 sub：10 位 YMIS、領袖 L 編號（signSig 會轉小寫 l0001）、領袖 Email。
    // 刻意將領袖張 sig 嘅 role 寫做 member：派落嚟嘅 user.role 必須以本地 Users 表為準，
    // 證明 sig 入面自稱嘅 role 唔會覆寫本 leaf 角色。
    const cases = [
      { sub: MEMBER.ymis, role: 'member', expectedYmis: MEMBER.ymis, expectedRole: 'member' },
      { sub: LEADER.ymis, role: 'member', expectedYmis: LEADER.ymis, expectedRole: 'branch_leader' },
      { sub: LEADER.email, role: 'admin', expectedYmis: LEADER.ymis, expectedRole: 'branch_leader' }
    ];
    for (const c of cases) {
      const beforeCalls = calls.length;
      const s = sigLib.signSig(APIKEY, { childId: '82', sub: c.sub, role: c.role, target: 'progress', ttlSec: 900 });
      const res = await call({ method: 'POST', body: {
        action: 'ecSigLogin', troopId: '0082', payload: s.payload, sig: s.sig
      } });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 200));
      assert.equal(calls.length, beforeCalls + 1, '有效 sig 要通過白名單閘打到上游一次');
      assert.equal(res.body.success, true, `sub=${c.sub} 應該換票成功：${res.body.error}`);
      assert.equal(res.body.via, 'sig');
      assert.ok(res.body.token, '要派發 leaf token');
      assert.equal(res.body.user.ymis, c.expectedYmis);
      assert.equal(res.body.user.role, c.expectedRole, '角色以本地帳戶為準，唔信 sig 自報 role');
      assert.ok(!JSON.stringify(res.body).includes(APIKEY), 'apikey 永遠唔可以回前端');

      // 換到嘅 token 真係用得（本地入口開啟時）
      const loaded = await call({ method: 'GET', query: { action: 'load', troopId: '0082', token: res.body.token } });
      assert.equal(loaded.body.success, true);
      assert.equal(loaded.body.me.ymis, c.expectedYmis);
    }
    const logRows = b.__ss.sheets.EC_ACCESS_LOG.rows.slice(1);
    assert.equal(logRows.filter(r => r[4] === 'LOGIN_OK').length, 3, '三次成功換票都要記 ACCESS_LOG');
  } finally { restoreFetch(); }
});

test('10b. ecSigLogin 帶假 sig／錯 key／竄改 payload／過期 sig → 到 GAS 並被 GAS 拒絕，唔派 token', async () => {
  setEnv({ withKey: true });
  const sigLib = require('../api/_lib/sig.js');
  const b = makeBackend();
  b.ecInitSheets();
  const calls = wireUpstream(b);
  try {
    const good = sigLib.signSig(APIKEY, { childId: '82', sub: MEMBER.ymis, role: 'member', target: 'progress', ttlSec: 900 });
    const wrongKey = sigLib.signSig('another_troop_key', { childId: '82', sub: LEADER.ymis, role: 'branch_leader', target: 'progress', ttlSec: 900 });
    const tamperedSub = { ...good.payload, sub: LEADER.ymis.toLowerCase() };
    const tamperedRole = { ...good.payload, role: 'super_admin' };
    const expiredPayload = { ...good.payload, exp: Math.floor(Date.now() / 1000) - 600 };
    const expiredSig = b.ecHmac(APIKEY, b.ecCanonical(expiredPayload));
    const tokensBefore = b.__ss.sheets.Tokens.rows.length;

    const badCases = [
      { name: '假 sig（連自夾 apikey 都冇用）', payload: good.payload, sig: 'forged_sig', apikey: APIKEY },
      { name: '冇 sig', payload: good.payload, sig: '' },
      { name: '另一單位 key 簽嘅 sig', payload: wrongKey.payload, sig: wrongKey.sig },
      { name: '簽完成員再改 sub 做領袖', payload: tamperedSub, sig: good.sig },
      { name: '簽完成員再改 role 做 super_admin', payload: tamperedRole, sig: good.sig },
      { name: '過期 sig', payload: expiredPayload, sig: expiredSig }
    ];
    for (const c of badCases) {
      const beforeCalls = calls.length;
      const res = await call({ method: 'POST', body: {
        action: 'ecSigLogin', troopId: '0082', payload: c.payload, sig: c.sig,
        ...(c.apikey ? { apikey: c.apikey } : {})
      } });
      assert.notEqual(res.statusCode, 401, `${c.name}：唔應該喺 proxy 白名單閘 401`);
      assert.notEqual(res.body.code, 'no_credentials', `${c.name}：應該去到 GAS 驗證`);
      assert.equal(calls.length, beforeCalls + 1, `${c.name}：應該真係轉發咗一次落 GAS`);
      assert.notEqual(res.body.code, 'BAD_SIG', `${c.name}：純 EC envelope 唔應該被旅系統簽章閘誤擋`);
      assert.equal(res.body.success, false, `${c.name}：GAS 必須拒絕`);
      assert.match(String(res.body.error || ''), /SIG/, `${c.name}：錯誤應來自 ecSigLogin 驗證`);
      assert.equal(res.body.token, undefined, `${c.name}：唔可以派 token`);
      assert.equal(res.body.user, undefined, `${c.name}：唔可以回傳用戶資料`);
    }
    assert.equal(b.__ss.sheets.Tokens.rows.length, tokensBefore, '全部失敗個案都唔可以新增 Tokens 列');
    const logRows = b.__ss.sheets.EC_ACCESS_LOG.rows.slice(1);
    assert.ok(logRows.some(r => r[4] === 'FAIL' && r[5] === 'bad_sig'), '假 sig 要記 FAIL bad_sig');
    assert.ok(!logRows.some(r => r[4] === 'LOGIN_OK'), '唔可以有任何 LOGIN_OK');
  } finally { restoreFetch(); }
});

test('10c. 直接入口已閂（ALLOW_LOCAL_LOGIN=false）：本地登入被拒，但真 sig 仍可經 ecSigLogin 換票；假 sig 照拒', async () => {
  setEnv({ withKey: true });
  const sigLib = require('../api/_lib/sig.js');
  const b = makeBackend();
  b.PropertiesService.getScriptProperties().setProperty('ALLOW_LOCAL_LOGIN', 'false');
  wireUpstream(b);
  try {
    const local = await call({ method: 'POST', body: {
      action: 'login', troopId: '0082', login_id: MEMBER.ymis, password: MEMBER.pwd
    } });
    assert.equal(local.body.success, false, '闂咗直接入口後本地密碼登入要被拒');
    assert.equal(local.body.local_login, false);

    const s = sigLib.signSig(APIKEY, { childId: '82', sub: MEMBER.ymis, role: 'member', target: 'progress', ttlSec: 900 });
    const ok = await call({ method: 'POST', body: {
      action: 'ecSigLogin', troopId: '0082', payload: s.payload, sig: s.sig
    } });
    assert.equal(ok.body.success, true, '上游真 sig 係闂口後嘅正當入口，唔可以鎖死：' + JSON.stringify(ok.body));
    assert.equal(b.validateToken(ok.body.token), MEMBER.ymis);

    const bad = await call({ method: 'POST', body: {
      action: 'ecSigLogin', troopId: '0082', payload: s.payload, sig: 'bad'
    } });
    assert.equal(bad.body.success, false);
    assert.equal(bad.body.token, undefined);
    assert.match(String(bad.body.error), /SIG 驗證失敗/);
  } finally { restoreFetch(); }
});

test('10d. ecSigLogin 夾雜旅系統簽章欄位而簽章無效 → BAD_SIG（防混合格式繞過保留）', async () => {
  setEnv({ withKey: true });
  const sigLib = require('../api/_lib/sig.js');
  const b = makeBackend();
  const calls = wireUpstream(b);
  try {
    const s = sigLib.signSig(APIKEY, { childId: '82', sub: MEMBER.ymis, role: 'member', target: 'progress', ttlSec: 900 });
    const res = await call({ method: 'POST', body: {
      action: 'ecSigLogin', troopId: '0082', payload: s.payload, sig: s.sig,
      sig_ts: String(Date.now()), sig_nonce: 'mixednonce01'
    } });
    assert.equal(calls.length, 1);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, 'BAD_SIG', '混合 envelope 必須由旅系統簽章驗證把關');
    assert.equal(res.body.token, undefined);
  } finally { restoreFetch(); }
});

// ============================================================
// 11：端到端（BOOK 呼叫形態）—— 成員 A token + target_ymis=B 唔可以讀到 B 嘅獎章／服務紀錄
// ============================================================
test('11. 經 proxy 讀 getOtherBadges／getServiceRecords：成員只限自己（讀他人 403 零外洩），領袖可讀他人', async () => {
  setEnv({ withKey: true });
  const b = makeBackend();
  const MEMBER_B = { ymis: '0000000002', name: '王小強' };
  seedUser(b, { ...MEMBER_B, role: 'member', pwd: 'pw1234' });
  b.__ss.sheets['成員名單'].rows.push([MEMBER_B.ymis, MEMBER_B.name, '2026-01-01', 'A', 'x', '黃隊']);
  b.__ss.sheets['其他獎章'].rows.push([MEMBER_B.ymis, 'A26', '乙的獎章', '2026-02-01', 'CERT-B-SECRET', '乙私人備註', '2026-02-01', 'E']);
  b.__ss.sheets['服務紀錄'].rows.push(['srv-b', MEMBER_B.ymis, MEMBER_B.name, '乙的服務', '2026-03-01', '8', '乙機密機構', '乙機密服務內容', LEADER.ymis, 'confirmed', '私人']);

  const tokenA = issueToken(b, MEMBER.ymis, MEMBER.pwd);
  const tokenLeader = issueToken(b, LEADER.ymis, LEADER.pwd);
  const calls = wireUpstream(b);
  const B_PII = /王小強|CERT-B-SECRET|乙私人備註|乙機密機構|乙機密服務內容|0000000002/;
  try {
    for (const action of ['getOtherBadges', 'getServiceRecords']) {
      // 成員 A 自報 target_ymis=B → GAS 拒絕，回包唔帶任何 B 嘅資料
      const idor = await call({ method: 'POST', body: { action, troopId: '0082', token: tokenA, target_ymis: MEMBER_B.ymis } });
      assert.equal(idor.statusCode, 200);
      assert.equal(idor.body.success, false, `${action}：成員 A 讀 B 必須失敗`);
      assert.equal(idor.body.code, 403, `${action}：要回 code:403`);
      assert.equal(idor.body.other, undefined);
      assert.equal(idor.body.otherBadges, undefined);
      assert.equal(idor.body.records, undefined);
      assert.doesNotMatch(JSON.stringify(idor.body), B_PII, `${action}：403 回包唔可以含 B 嘅資料`);

      // 成員 A 唔帶 target_ymis（缺省＝自己）→ 正常，見唔到 B
      const self = await call({ method: 'POST', body: { action, troopId: '0082', token: tokenA } });
      assert.equal(self.body.success, true, `${action}：成員讀自己要正常`);
      assert.doesNotMatch(JSON.stringify(self.body), B_PII);

      // 領袖讀 B → 正常
      const leader = await call({ method: 'POST', body: { action, troopId: '0082', token: tokenLeader, target_ymis: MEMBER_B.ymis } });
      assert.equal(leader.body.success, true, `${action}：領袖讀成員要正常`);
      assert.match(JSON.stringify(leader.body), B_PII);

      // 完全匿名 → proxy 白名單閘 401，零上游請求
      const beforeCalls = calls.length;
      const anon = await call({ method: 'POST', body: { action, troopId: '0082', target_ymis: MEMBER_B.ymis } });
      assert.equal(anon.statusCode, 401);
      assert.equal(anon.body.code, 'no_credentials');
      assert.equal(calls.length, beforeCalls, `匿名 ${action} 唔可以打上游`);
    }
  } finally { restoreFetch(); }
});
