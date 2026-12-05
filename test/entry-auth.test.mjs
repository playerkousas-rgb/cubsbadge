// ============================================================
// 直連 GAS /exec 入口認證（fail-closed）回歸測試（GS 2026.12.06）
// 執行：node --test test/entry-auth.test.mjs
//
// 背景（修補前已用真 Code.gs + mock-gas 重現）：
//   (a) doGet?action=load 零憑證回全旅 members + flatProgress + 活動履歷
//   (b) doPost save（含 uncomplete:true 刪除已核實紀錄）／saveOtherBadge 零憑證可寫可刪
//   (c) doGet health/diagnose/checkSheets 零憑證回 spreadsheetId／spreadsheetUrl／各表列數
//   (d) 同類：doPost exportAll（includeHash=false）喺 ALLOW_LOCAL_LOGIN 開啟時零憑證倒全旅名單＋Email
//
// 1–13 對應驗收清單；14 喺記憶體還原三處閘門，證明 #1／#5／#10 喺未修補版一定 fail；
// 15–17 覆蓋關聯防線（exportAll、proxy 代注入 key 借票、/api/health 公開反射、前端 allowFail 契約）。
// 全程零真實網絡：所有成員／金鑰／Sheet 皆為本地假資料。
// ============================================================
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { buildBackend, sha256Hex, USERS_HEADER } from './mock-gas.mjs';

const require = createRequire(import.meta.url);

const APIKEY = 'sc_entry_auth_test_key_82';
const BACKEND_URL = 'https://script.google.com/macros/s/AKfycbENTRYAUTHTEST/exec';
const MEMBER = { ymis: '0000000001', name: '陳小明', pwd: 'pw1234', email: 'cub@example.org' };
const OTHER = { ymis: '0000000002', name: '黃大文', pwd: 'pw1234', email: 'other@example.org' };
const LEADER = { ymis: 'L0001', name: '李領袖', pwd: 'pw1234', email: 'leader@example.org' };

const GAS_PATH = new URL('../apps-script/Code.gs', import.meta.url);

function seedUser(b, o) {
  const row = new Array(USERS_HEADER.length).fill('');
  row[0] = o.ymis; row[1] = o.name; row[2] = o.email || ''; row[3] = o.role || 'member';
  row[4] = sha256Hex(o.pwd); row[11] = 'active'; row[15] = false;
  b.__ss.sheets.Users.rows.push(row);
}

function makeSeededBackend(source) {
  const b = source === undefined ? buildBackend() : buildBackend({ source });
  b.PropertiesService.getScriptProperties().setProperty('API_KEY', APIKEY);
  seedUser(b, { ...MEMBER, role: 'member', canTick: false });
  seedUser(b, { ...OTHER, role: 'member' });
  seedUser(b, { ...LEADER, role: 'branch_leader' });
  b.__ss.sheets['成員名單'].rows.push([MEMBER.ymis, MEMBER.name, '2026-01-01', 'A', '', '紅隊']);
  b.__ss.sheets['成員名單'].rows.push([OTHER.ymis, OTHER.name, '2026-01-01', 'A', '', '黃隊']);
  // 他人已核實進度：用嚟驗證匿名 uncomplete:true 唔可以刪走
  b.__ss.sheets['進度追蹤'].rows.push([OTHER.ymis, '1.1.1', '2026-02-01', '2026-02-01', LEADER.ymis, '已核實']);
  return b;
}

function getJson(b, parameter) {
  return JSON.parse(b.doGet({ parameter }).getContent());
}
function postJson(b, body) {
  return JSON.parse(b.doPost({ parameter: {}, postData: { contents: JSON.stringify(body) } }).getContent());
}
function progressRows(b) { return b.__ss.sheets['進度追蹤'].rows; }
function otherBadgeRows(b) { return b.__ss.sheets['其他獎章'].rows; }

function leaderToken(b) {
  const r = postJson(b, { action: 'login', login_id: LEADER.ymis, password: LEADER.pwd });
  assert.equal(r.success, true, JSON.stringify(r));
  return r.token;
}

function assertAuthRequiredLoad(res) {
  assert.equal(res.success, false, JSON.stringify(res));
  assert.equal(res.code, 'AUTH_REQUIRED');
  assert.equal(res.errorCode, 'AUTH_REQUIRED');
  assert.equal(res.legacyCode, 401);
  assert.equal(res.error, '未授權：缺少有效登入憑證');
  assert.ok(!Array.isArray(res.members) || res.members.length === 0, '被拒絕嘅 load 唔可以回任何成員');
  assert.doesNotMatch(JSON.stringify(res), /陳小明|黃大文|cub@example\.org/);
}

function assertAuthRequiredWrite(res) {
  assert.equal(res.success, false, JSON.stringify(res));
  assert.equal(res.code, 'AUTH_REQUIRED');
  assert.equal(res.errorCode, 'AUTH_REQUIRED');
  assert.equal(res.legacyCode, 401);
  assert.equal(res.error, '未授權 - 需 API Key 或有效 Token');
}

function assertAuthRequiredDiagnose(res) {
  assert.equal(res.success, false, JSON.stringify(res));
  assert.equal(res.code, 'AUTH_REQUIRED');
  assert.equal(res.legacyCode, 401);
  assert.equal(res.error, '此檢查不可公開使用');
  assert.doesNotMatch(JSON.stringify(res), /spreadsheetId|spreadsheetUrl|mock-spreadsheet-id|docs\.google\.com|counts|usersCount|membersCount/);
}

// 1. 零憑證 doGet load 拒絕
test('1. 直連 doGet load：零憑證 fail-closed（AUTH_REQUIRED，members 0）', () => {
  const b = makeSeededBackend();
  assertAuthRequiredLoad(getJson(b, { action: 'load' }));
});

// 2. 空 apikey / 無效 token doGet load 拒絕
test("2. 直連 doGet load：apikey:'' 視同無憑證；無效 token 回 Token 無效或過期", () => {
  const b = makeSeededBackend();
  assertAuthRequiredLoad(getJson(b, { action: 'load', apikey: '' }));
  assertAuthRequiredLoad(getJson(b, { action: 'load', apikey: '', token: '' }));
  const badTok = getJson(b, { action: 'load', token: 'portal-fake-token' });
  assert.equal(badTok.success, false);
  assert.equal(badTok.error, 'Token 無效或過期');
});

// 3. 錯 API Key doGet load 保留 Invalid API Key
test('3. 直連 doGet load：錯 API Key 保留 Invalid API Key', () => {
  const b = makeSeededBackend();
  const res = getJson(b, { action: 'load', apikey: 'sc_wrong_key' });
  assert.equal(res.success, false);
  assert.equal(res.error, 'Invalid API Key');
  assert.ok(!Array.isArray(res.members) || res.members.length === 0);
});

// 4. 正確 API Key doGet load 放行
test('4. 直連 doGet load：正確 API Key 放行，回全旅名單及進度', () => {
  const b = makeSeededBackend();
  const res = getJson(b, { action: 'load', apikey: APIKEY });
  assert.equal(res.success, true, JSON.stringify(res).slice(0, 200));
  assert.ok(res.members.some(m => String(m.ymis) === OTHER.ymis));
  assert.ok(res.flatProgress && res.flatProgress[OTHER.ymis]);
});

// 5. 零憑證 doPost save 拒絕且列數不變（含空 key／錯 key）
test('5. 直連 doPost save：零憑證／空 key 拒絕（AUTH_REQUIRED），錯 key 回 Invalid API Key，列數不變', () => {
  const b = makeSeededBackend();
  const before = JSON.stringify(progressRows(b));
  const change = { changes: [{ ymis: MEMBER.ymis, itemId: '9.9.9', date: '2026-12-06' }] };
  assertAuthRequiredWrite(postJson(b, { action: 'save', ...change }));
  assertAuthRequiredWrite(postJson(b, { action: 'save', apikey: '', ...change }));
  const wrong = postJson(b, { action: 'save', apikey: 'sc_wrong_key', ...change });
  assert.equal(wrong.success, false);
  assert.equal(wrong.error, 'Invalid API Key');
  assert.equal(JSON.stringify(progressRows(b)), before, '進度追蹤一列都唔可以多或少');
});

// 6. 零憑證 save uncomplete:true 唔可以刪除他人已核實進度
test('6. 直連 doPost save：零憑證 uncomplete:true 拒絕，他人已核實紀錄原封不動', () => {
  const b = makeSeededBackend();
  const before = JSON.stringify(progressRows(b));
  const res = postJson(b, { action: 'save', changes: [{ ymis: OTHER.ymis, itemId: '1.1.1', uncomplete: true }] });
  assertAuthRequiredWrite(res);
  assert.equal(JSON.stringify(progressRows(b)), before);
  assert.ok(progressRows(b).some(r => r[0] === OTHER.ymis && r[1] === '1.1.1'), '他人 1.1.1 已核實列必須仍在');
});

// 7. 零憑證 saveOtherBadge 拒絕且列數不變
test('7. 直連 doPost saveOtherBadge：零憑證拒絕，其他獎章列數不變', () => {
  const b = makeSeededBackend();
  const before = JSON.stringify(otherBadgeRows(b));
  const record = { records: [{ ymis: OTHER.ymis, badgeId: 'A26', level: 'E', name: '射箭章', date: '2026-12-06' }] };
  assertAuthRequiredWrite(postJson(b, { action: 'saveOtherBadge', ...record }));
  assertAuthRequiredWrite(postJson(b, { action: 'saveOtherBadge', apikey: '', ...record }));
  const wrong = postJson(b, { action: 'saveOtherBadge', apikey: 'sc_wrong_key', ...record });
  assert.equal(wrong.success, false);
  assert.equal(wrong.error, 'Invalid API Key');
  assert.equal(JSON.stringify(otherBadgeRows(b)), before);
});

// 8. 正確 API Key doPost save 放行
test('8. 直連 doPost save：正確 API Key 放行並寫入', () => {
  const b = makeSeededBackend();
  const beforeCount = progressRows(b).length;
  const res = postJson(b, { action: 'save', apikey: APIKEY, changes: [{ ymis: MEMBER.ymis, itemId: '1.1.2', date: '2026-12-06' }] });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(progressRows(b).length, beforeCount + 1);
  assert.ok(progressRows(b).some(r => r[0] === MEMBER.ymis && r[1] === '1.1.2'));
});

// 9. 有效領袖 token doPost save 放行（模擬未設 TROOP_<id>_APIKEY 旅團）；成員無勾選權照舊拒絕
test('9. 直連 doPost save：有效領袖 token（無 apikey）放行；無勾選權成員 token 沿用原權限文案拒絕', () => {
  const b = makeSeededBackend();
  const beforeCount = progressRows(b).length;
  const res = postJson(b, { action: 'save', token: leaderToken(b), changes: [{ ymis: MEMBER.ymis, itemId: '1.1.3', date: '2026-12-06' }] });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(progressRows(b).length, beforeCount + 1);

  const memberLogin = postJson(b, { action: 'login', login_id: MEMBER.ymis, password: MEMBER.pwd });
  assert.equal(memberLogin.success, true);
  const denied = postJson(b, { action: 'save', token: memberLogin.token, changes: [{ ymis: MEMBER.ymis, itemId: '1.1.4', date: '2026-12-06' }] });
  assert.equal(denied.success, false);
  assert.equal(denied.error, '此帳號未有勾選進度權限，請聯絡旅長／管理員在「用戶管理」按「授權勾選」');
  const badToken = postJson(b, { action: 'save', token: 'portal-fake', changes: [{ ymis: MEMBER.ymis, itemId: '1.1.4', date: '2026-12-06' }] });
  assert.equal(badToken.success, false);
  assert.equal(badToken.error, 'Token 無效或過期');
  assert.equal(progressRows(b).length, beforeCount + 1);
});

// 10. 零憑證 diagnose / health / checkSheets 拒絕，回應不含 spreadsheetId
test('10. 直連 doGet diagnose／health／checkSheets：零憑證及空 key 拒絕，字串不含 spreadsheetId／URL／列數', () => {
  const b = makeSeededBackend();
  for (const action of ['diagnose', 'health', 'checkSheets']) {
    assertAuthRequiredDiagnose(getJson(b, { action }));
    assertAuthRequiredDiagnose(getJson(b, { action, apikey: '' }));
    assertAuthRequiredDiagnose(getJson(b, { action, apikey: 'sc_wrong_key' }));
  }
});

// 11. 正確 API Key diagnose / health / checkSheets 放行
test('11. 直連 doGet diagnose／health／checkSheets：正確 API Key 放行', () => {
  const b = makeSeededBackend();
  for (const action of ['diagnose', 'health', 'checkSheets']) {
    const res = getJson(b, { action, apikey: APIKEY });
    assert.equal(res.success, true, `${action}: ${JSON.stringify(res)}`);
    assert.equal(res.diagnose.allOk, true);
    assert.equal(res.diagnose.spreadsheetId, 'mock-spreadsheet-id');
  }
});

// 12. ecStatus / ecGetModules 維持公開（前端版本核對靠佢）
test('12. 直連 doGet ecStatus／ecGetModules：零憑證維持公開 success:true，只回版本及模組', () => {
  const b = makeSeededBackend();
  const st = getJson(b, { action: 'ecStatus', unit: '0082' });
  assert.equal(st.success, true, JSON.stringify(st));
  assert.equal(st.gsVersion, '2026.12.06');
  assert.doesNotMatch(JSON.stringify(st), /陳小明|spreadsheetId|sc_entry_auth/);
  const mods = getJson(b, { action: 'ecGetModules', unit: '0082' });
  assert.equal(mods.success, true, JSON.stringify(mods));
});

// 13. 連續 50 次零憑證 save 全拒且列數不變
test('13. 直連 doPost save：連續 50 次零憑證寫入全部拒絕，進度及其他獎章列數完全不變', () => {
  const b = makeSeededBackend();
  const beforeProgress = JSON.stringify(progressRows(b));
  const beforeBadges = JSON.stringify(otherBadgeRows(b));
  for (let i = 0; i < 50; i++) {
    assertAuthRequiredWrite(postJson(b, {
      action: 'save',
      changes: [{ ymis: i % 2 ? MEMBER.ymis : OTHER.ymis, itemId: `9.9.${i}`, date: '2026-12-06' }]
    }));
  }
  assert.equal(JSON.stringify(progressRows(b)), beforeProgress);
  assert.equal(JSON.stringify(otherBadgeRows(b)), beforeBadges);
});

// ---------- 反向驗證：精準還原三處閘門 ----------
const GATE_LOAD = `    if(!keyOk && !tokId) return jsonResponse({success:false,error:'未授權：缺少有效登入憑證',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401});\n`;
const GATE_DIAG = `    if(!params.apikey || params.apikey!==getApiKey()) return jsonResponse({success:false,error:'此檢查不可公開使用',code:'AUTH_REQUIRED',legacyCode:401});\n`;
const GATE_SAVE = `      if((action==='save'||action==='saveOtherBadge') && !body.token && reqKey!==getApiKey()){\n        return jsonResponse({success:false,error:'未授權 - 需 API Key 或有效 Token',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401});\n      }\n`;

function revertThreeGates(source) {
  for (const [name, gate] of [['load', GATE_LOAD], ['diagnose', GATE_DIAG], ['save', GATE_SAVE]]) {
    assert.equal(source.split(gate).length - 1, 1, `Code.gs 必須剛好有一處 ${name} 閘門可供反向驗證`);
  }
  return source.replace(GATE_LOAD, '').replace(GATE_DIAG, '').replace(GATE_SAVE, '');
}

// 14. 反向驗證：還原三處後 #1／#5／#10 必須 fail（證明測試真係捉到漏洞）
test('14. 反向驗證：記憶體還原三處閘門後，#1（匿名 load）、#5（匿名 save）、#10（匿名 diagnose）斷言全部必須 fail', () => {
  const src = fs.readFileSync(GAS_PATH, 'utf8');
  const unpatched = revertThreeGates(src);

  const b1 = makeSeededBackend(unpatched);
  assert.throws(() => assertAuthRequiredLoad(getJson(b1, { action: 'load' })), undefined, '#1 喺未修補版必須 fail');
  assert.equal(getJson(b1, { action: 'load' }).success, true, '未修補版匿名 load 確實可讀（漏洞重現）');

  const b5 = makeSeededBackend(unpatched);
  const before5 = progressRows(b5).length;
  const r5 = postJson(b5, { action: 'save', changes: [{ ymis: MEMBER.ymis, itemId: '9.9.9', date: '2026-12-06' }] });
  assert.throws(() => assertAuthRequiredWrite(r5), undefined, '#5 喺未修補版必須 fail');
  assert.equal(progressRows(b5).length, before5 + 1, '未修補版匿名 save 確實寫入（漏洞重現）');

  const b10 = makeSeededBackend(unpatched);
  const r10 = getJson(b10, { action: 'diagnose' });
  assert.throws(() => assertAuthRequiredDiagnose(r10), undefined, '#10 喺未修補版必須 fail');
  assert.match(JSON.stringify(r10), /spreadsheetId/, '未修補版匿名 diagnose 確實洩漏 spreadsheetId（漏洞重現）');
});

// 15. 同類直連漏洞：exportAll（不含 hash）零憑證一律拒絕，領袖 token／API Key 放行
test('15. 直連 doPost exportAll：開口旅團零憑證（不含 hash）亦拒絕，唔再匿名倒全旅 Email', () => {
  const b = makeSeededBackend();
  assert.equal(b.localLoginAllowed(), true);
  const anon = postJson(b, { action: 'exportAll' });
  assert.equal(anon.success, false);
  assert.equal(anon.code, 'NEED_AUTH');
  assert.doesNotMatch(JSON.stringify(anon), /cub@example\.org|陳小明/);
  assert.equal(postJson(b, { action: 'exportAll', apikey: APIKEY }).success, true);
  assert.equal(postJson(b, { action: 'exportAll', token: leaderToken(b) }).success, true);
});

// ---------- proxy / /api/health 關聯防線（防止代注入 key 繞過） ----------
function mockRes() {
  return {
    statusCode: 200, headers: {}, body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
    end(s) { if (s) this.body = s; return this; }
  };
}
function freshRequire(rel) {
  for (const m of [rel, '../api/_lib/registry.js', '../api/_lib/scoutAdmin.js']) {
    delete require.cache[require.resolve(m)];
  }
  return require(rel);
}

test('16. proxy 唔代瀏覽器轉發診斷（匿名 401／假 portal token 及領袖 token 403、零 upstream）；/api/health 只回非敏感摘要', async () => {
  const savedEnv = {};
  for (const k of ['TROOP_0082_BACKEND', 'TROOP_0082_APIKEY', 'TROOP_0082_NAME']) {
    savedEnv[k] = process.env[k];
  }
  const realFetch = global.fetch;
  process.env.TROOP_0082_BACKEND = BACKEND_URL;
  process.env.TROOP_0082_APIKEY = APIKEY;
  process.env.TROOP_0082_NAME = '測試旅';

  const b = makeSeededBackend();
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const u = new URL(String(url));
    const params = Object.fromEntries(u.searchParams.entries());
    calls.push({ url: String(url), method, params });
    const out = method === 'GET'
      ? b.doGet({ parameter: params })
      : b.doPost({ parameter: params, postData: { contents: String(opts.body || '{}') } });
    const text = out.getContent();
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };

  try {
    const proxy = freshRequire('../api/proxy.js');
    for (const action of ['health', 'diagnose', 'checkSheets']) {
      for (const extra of [{}, { token: 'portal-forged-token' }, { token: leaderToken(b) }]) {
        const res = mockRes();
        await proxy({ method: 'POST', query: {}, headers: {}, body: { action, troopId: '0082', ...extra } }, res);
        if (extra.token) {
          assert.equal(res.statusCode, 403, `${action} with token must not borrow server key`);
          assert.equal(res.body.code, 'UNSUPPORTED_ACTION');
        } else {
          assert.equal(res.statusCode, 401, `anonymous ${action} blocked by whitelist`);
          assert.equal(res.body.code, 'no_credentials');
        }
      }
    }
    assert.equal(calls.length, 0, '瀏覽器經 proxy 叫診斷絕對唔可以打上游（唔會借 server key）');

    const health = freshRequire('../api/health.js');
    const hRes = mockRes();
    await health({ method: 'GET', query: { troopId: '0082' } }, hRes);
    assert.equal(hRes.statusCode, 200);
    assert.ok(calls.length >= 1, 'server-side /api/health 會帶 key 打上游');
    assert.equal(new URL(calls[0].url).searchParams.get('apikey'), APIKEY, '/api/health server-to-server 帶 API Key');
    assert.equal(hRes.body.backendLiveCheck.ok, true);
    assert.deepEqual(hRes.body.backendLiveCheck.diagnosis, { allOk: true, missing: [], isEmpty: false });
    const raw = JSON.stringify(hRes.body);
    assert.doesNotMatch(raw, /mock-spreadsheet-id|spreadsheetId|spreadsheetUrl|docs\.google\.com|sc_entry_auth|membersCount|usersCount|progressCount/,
      '公開 /api/health 絕不反射 Sheet ID／URL／各表列數／API Key');
  } finally {
    global.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// 17. 前端契約：release notice 靠公開 ecStatus；load 失敗由 allowFail:true 包住唔會爆未登入首頁
test('17. 前端契約：checkBackendRelease 用公開 ecStatus；loadItemsAndProgress 對 load 用 allowFail:true', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const releaseFn = html.slice(html.indexOf('async function checkBackendRelease('));
  assert.match(releaseFn.slice(0, 1800), /apiRequest\(\{action:'ecStatus',unit:troopId\},\{method:'POST',allowFail:true/, '版本核對必須用公開 ecStatus，唔係 load');
  assert.match(html, /apiRequest\(\{action:'load',token:currentToken\},\{method:'GET',allowFail:true\}\)/, 'load 必須以 allowFail:true 呼叫，被 401 拒絕唔會彈全局錯誤');
  assert.match(html, /LATEST_RELEASE=Object\.freeze\(\{updated:'2026-12-06',gsVersion:'2026\.12\.06',initializeRequired:false\}\)/);
  assert.match(html, /homeReleaseNotice/);
  assert.match(html, /loginReleaseNotice/);
  assert.match(html, /mainReleaseNotice/);
});
