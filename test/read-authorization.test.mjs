// 2026-12-05 PDPO 跟進：apps-script/Code.gs 讀取授權回歸測試
//
// 核實並修補：
//   1. getOtherBadges（原 :1043）／getServiceRecords（原 :1056）直接用 body.target_ymis||ymis，
//      任何已登入成員都可以自報他人 YMIS 讀走他人獎章（含證書編號／備註）同服務紀錄
//      （含機構／時數／內容／備註）—— 屬真實越權讀取（IDOR）。
//      修法：readTargetYmis_（樣板＝scoutbadge handleParentAction canSee／readTargetScoutId_）——
//      缺省＝自己；領袖（role level ≥ 40）可讀任何人；非領袖目標 ≠ 自己 → success:false + code:403。
//   2. ecSigLogin 經 doPost 原本喺 :919 被旅系統簽章閘誤擋（任何 body.sig 一律 BAD_SIG），
//      同埋 ALLOW_LOCAL_LOGIN=false 時喺驗 EC sig 之前被擋；領袖 L 編號被 signSig 轉小寫後查唔到。
//
// 全部用真 Code.gs ＋ mock-gas 記憶體 Sheet 執行 doPost，零真實網絡、零真實資料。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBackend, sha256Hex, USERS_HEADER } from './mock-gas.mjs';

const API_KEY = 'sc_read_auth_test_key';
const A = '0000000001';
const B = '0000000002';
const TICK_MEMBER = '0000000003';

function seedUser(b, { ymis, name, role = 'member', canTick = false, email = '', pwd = 'pw1234' }) {
  const row = new Array(USERS_HEADER.length).fill('');
  row[0] = ymis; row[1] = name; row[2] = email; row[3] = role;
  row[4] = sha256Hex(pwd); row[6] = canTick; row[11] = 'active';
  row[12] = role === 'member' ? '' : '*'; row[15] = false;
  b.__ss.sheets.Users.rows.push(row);
}

function makeBackend() {
  const b = buildBackend();
  b.PropertiesService.getScriptProperties().setProperty('API_KEY', API_KEY);
  seedUser(b, { ymis: A, name: '成員甲' });
  seedUser(b, { ymis: B, name: '成員乙' });
  seedUser(b, { ymis: TICK_MEMBER, name: '授權成員', role: 'member', canTick: true });
  seedUser(b, { ymis: 'L0001', name: '支部領袖', role: 'branch_leader', email: 'branch@example.org' });
  seedUser(b, { ymis: 'L0002', name: '旅長', role: 'group_leader', email: 'group@example.org' });
  seedUser(b, { ymis: 'L0003', name: '管理員', role: 'admin', email: 'admin@example.org' });

  for (const [ymis, name] of [[A, '成員甲'], [B, '成員乙']]) {
    b.__ss.sheets['成員名單'].rows.push([ymis, name, '2026-01-01', 'A', '', '紅隊']);
  }
  b.__ss.sheets['其他獎章'].rows.push([A, 'A26', '甲的射箭章', '2026-01-15', 'CERT-A', '甲備註', '2026-01-15', 'E']);
  b.__ss.sheets['其他獎章'].rows.push([B, 'A26', '乙的射箭章', '2026-02-15', 'CERT-B-PRIVATE', '乙秘密備註', '2026-02-15', 'I']);
  b.__ss.sheets['服務紀錄'].rows.push(['srv-a', A, '成員甲', '甲的服務', '2026-01-20', '2', '甲機構', '甲內容', 'L0001', 'confirmed', '']);
  b.__ss.sheets['服務紀錄'].rows.push(['srv-b', B, '成員乙', '乙的服務', '2026-02-20', '6', '乙秘密機構', '乙秘密內容', 'L0001', 'confirmed', '乙私密']);
  return b;
}

function post(b, body) {
  return JSON.parse(b.doPost({ postData: { contents: JSON.stringify(body) }, parameter: {} }).getContent());
}

function login(b, id, pwd = 'pw1234') {
  const r = post(b, { action: 'login', login_id: id, password: pwd });
  assert.equal(r.success, true, `測試前置：${id} 登入要成功：${r.error}`);
  return r.token;
}

const B_SECRETS = /成員乙|CERT-B-PRIVATE|乙秘密備註|乙的射箭章|乙秘密機構|乙秘密內容|乙私密|srv-b/;

function assertForbidden(res, action) {
  assert.equal(res.success, false, `${action} 必須失敗`);
  assert.equal(res.code, 403, `${action} 必須回 code:403`);
  assert.ok(res.error && res.error.length > 0, `${action} 要有錯誤說明`);
  assert.equal(res.other, undefined, `${action} 唔可以回 other`);
  assert.equal(res.otherBadges, undefined, `${action} 唔可以回 otherBadges`);
  assert.equal(res.records, undefined, `${action} 唔可以回 records`);
  assert.equal(res.totalHours, undefined, `${action} 唔可以回 totalHours（連時數總和都唔可以漏）`);
  assert.doesNotMatch(JSON.stringify(res), B_SECRETS, `${action} 回包唔可以含任何乙嘅資料`);
}

test('成員讀自己：缺省／null／空白／前後空格 target_ymis 一律當自己，只回自己紀錄', () => {
  const b = makeBackend();
  const token = login(b, A);
  for (const target of [undefined, null, '', '   ', A, `  ${A}  `]) {
    const body = { token };
    if (target !== undefined) body.target_ymis = target;

    const ob = post(b, { action: 'getOtherBadges', ...body });
    assert.equal(ob.success, true, `getOtherBadges target=${JSON.stringify(target)}：${ob.error}`);
    assert.equal(ob.other.length, 1);
    assert.equal(ob.other[0].cert, 'CERT-A');
    assert.deepEqual(Object.keys(ob.otherBadges), [A]);
    assert.doesNotMatch(JSON.stringify(ob), B_SECRETS);

    const srv = post(b, { action: 'getServiceRecords', ...body });
    assert.equal(srv.success, true, `getServiceRecords target=${JSON.stringify(target)}：${srv.error}`);
    assert.equal(srv.records.length, 1);
    assert.equal(srv.records[0].id, 'srv-a');
    assert.equal(srv.totalHours, 2);
    assert.doesNotMatch(JSON.stringify(srv), B_SECRETS);
  }
});

test('越權讀取（修補前 success:true）：成員甲用 target_ymis 讀他人／領袖／超管／不存在帳號 → 全部 403', () => {
  const b = makeBackend();
  const token = login(b, A);
  for (const action of ['getOtherBadges', 'getServiceRecords']) {
    for (const target of [B, ` ${B} `, 'L0001', 'APP_ADMIN', '9999999999']) {
      assertForbidden(post(b, { action, token, target_ymis: target }), `${action} target=${target}`);
    }
  }
});

test('獲個別「授權勾選」（can_tick=true）嘅成員：仍可勾進度，但唔等於領袖，讀他人獎章／服務紀錄照樣 403', () => {
  const b = makeBackend();
  const token = login(b, TICK_MEMBER);
  const saved = post(b, {
    action: 'save', token,
    changes: [{ ymis: A, itemId: '1.1.1', date: '2026-12-05' }]
  });
  assert.equal(saved.success, true, '授權勾選嘅寫入能力唔受影響');

  for (const action of ['getOtherBadges', 'getServiceRecords']) {
    assertForbidden(post(b, { action, token, target_ymis: B }), `can_tick member ${action}`);
    const self = post(b, { action, token });
    assert.equal(self.success, true, '自己嘅紀錄照常可讀（空清單）');
  }
});

test('各級領袖（branch_leader／group_leader／admin／super_admin）可讀任何成員；缺省 target_ymis＝自己', () => {
  const b = makeBackend();
  const leaderTokens = [
    ['branch_leader', login(b, 'branch@example.org')],
    ['group_leader', login(b, 'group@example.org')],
    ['admin', login(b, 'admin@example.org')],
    ['super_admin', b.superAdminSessionToken()]
  ];
  for (const [role, token] of leaderTokens) {
    const ob = post(b, { action: 'getOtherBadges', token, target_ymis: B });
    assert.equal(ob.success, true, `${role} getOtherBadges(B)：${ob.error}`);
    assert.equal(ob.other.length, 1);
    assert.equal(ob.other[0].cert, 'CERT-B-PRIVATE');

    const srv = post(b, { action: 'getServiceRecords', token, target_ymis: B });
    assert.equal(srv.success, true, `${role} getServiceRecords(B)：${srv.error}`);
    assert.equal(srv.records.length, 1);
    assert.equal(srv.records[0].place, '乙秘密機構');
    assert.equal(srv.totalHours, 6);

    for (const action of ['getOtherBadges', 'getServiceRecords']) {
      const self = post(b, { action, token });
      assert.equal(self.success, true, `${role} ${action} 缺省讀自己唔應該 403`);
    }
  }
});

test('匿名或無效 token 叫 getOtherBadges／getServiceRecords → Token 無效或過期', () => {
  const b = makeBackend();
  for (const action of ['getOtherBadges', 'getServiceRecords']) {
    for (const token of [undefined, '', 'portal-1765000000000', 'garbage-token']) {
      const res = post(b, { action, token, target_ymis: B });
      assert.equal(res.success, false);
      assert.match(String(res.error), /Token 無效或過期/);
      assert.doesNotMatch(JSON.stringify(res), B_SECRETS);
    }
  }
});

test('readTargetYmis_：內部 L 編號本人比對不分大小寫，命中時回正規 ID；他人 L 編號回 null', () => {
  const b = makeBackend();
  const fakeMemberObj = { role: 'member' };
  assert.equal(b.readTargetYmis_({ target_ymis: 'l0001' }, fakeMemberObj, 'L0001'), 'L0001');
  assert.equal(b.readTargetYmis_({ target_ymis: ' L0001 ' }, fakeMemberObj, 'L0001'), 'L0001');
  assert.equal(b.readTargetYmis_({ target_ymis: 'l0002' }, fakeMemberObj, 'L0001'), null);
  assert.equal(b.readTargetYmis_({}, fakeMemberObj, 'L0001'), 'L0001');
  assert.equal(b.readTargetYmis_({ target_ymis: B }, { role: 'branch_leader' }, 'L0001'), B);
  assert.equal(b.readTargetYmis_({ target_ymis: {} }, fakeMemberObj, A), null, '物件型 target 唔可以當自己');
});

test('旅系統簽章防線保留：非 ecSigLogin 夾帶假 body.sig → BAD_SIG；有效上游簽章 getOtherBadges 照舊可用', () => {
  const b = makeBackend();
  const token = login(b, 'admin@example.org');
  const forged = post(b, { action: 'getConfig', token, sig: 'deadbeef' });
  assert.equal(forged.success, false);
  assert.equal(forged.code, 'BAD_SIG', '其他 action 帶未驗證 sig 仍須被旅系統簽章閘擋');

  // 上游 server-to-server 有效簽章（body channel）：handleSignedRequest 屬受信上游通道，不受本地成員閘影響
  const signedBody = { action: 'getOtherBadges', target_ymis: B, on_behalf: 'L0001', on_behalf_role: 'branch_leader' };
  const ts = String(Date.now());
  const nonce = 'readauthtestnonce01';
  const digest = b.sha256Hex(JSON.stringify(signedBody));
  const sig = b.hmacSha256Hex(b.linkCanonical('getOtherBadges', ts, nonce, digest), b.linkSigKey());
  const upstream = post(b, { ...signedBody, sig, sig_ts: ts, sig_nonce: nonce });
  assert.equal(upstream.success, true, `有效上游簽章應維持不變：${upstream.error}`);
  assert.equal(upstream.other[0].cert, 'CERT-B-PRIVATE');
});
