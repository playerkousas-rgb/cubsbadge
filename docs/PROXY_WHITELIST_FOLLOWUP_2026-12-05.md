# Proxy 白名單跟進、`ecSigLogin` 換票與讀取越權修補核實報告（2026-12-05）

> 對象：`playerkousas-rgb/cubsbadge`（基線 `73d55c0`，PR #44）
> 前置文件：`readme` PR #38 嘅 `docs/65-cubsbadge-proxy-whitelist-fix.md`、`docs/66-proxy-anonymous-audit-2026-12-05.md`、`docs/68-book-authorization-audit.md`
> 方法：本地以**真 `api/proxy.js` ＋ 真 `apps-script/Code.gs`**（`test/mock-gas.mjs` 記憶體 Sheet）重現，**零真實網絡請求、零真實旅團資料**。
> 硬性界線：沿用 PR #38 嘅白名單認證閘設計，閘邏輯零改動（只按決策將 `ecSigLogin` 加入 `PUBLIC_ACTIONS`）；`index.html` Portal 假 token 另案處理。

---

## 0. 核實結論總表

| 項目 | 是否成立 | 本地重現／查證結果 |
|---|---|---|
| 前置：白名單修復已完成？ | **未落入 cubsbadge** | `readme` PR #38 仍係 **OPEN**（放在 `readme` repo 而非 `cubsbadge`）。`cubsbadge` `main`（`73d55c0`）仲係黑名單 `SENSITIVE_ACTIONS`，冇 `PUBLIC_ACTIONS` |
| 匿名 `load` 外洩全旅資料 | **成立（嚴重）** | 修補前 `GET /api/proxy?action=load&troopId=82` → `200 success:true`，回傳全部成員姓名／YMIS／小隊／進度／活動履歷 |
| ① `test/api.test.mjs` 兩個舊 test 依賴漏洞行為 | **成立** | 原 :329 用匿名 `getConfig` 期望 200；原 :440 用匿名 `load`。落入白名單後兩者會 401 |
| ② `ecSigLogin` 唔喺 `PUBLIC_ACTIONS` 會斷上游換票 | **成立，而且 GAS 層仲有 3 個阻斷** | 見 §2：除咗 proxy 401 之外，`doPost` 原本會喺到達 `ecSigLogin` 之前回 `BAD_SIG`；闂本地入口時亦會擋；領袖 `L` 編號被 `signSig` 轉小寫後查唔到 |
| ③ `getOtherBadges`／`getServiceRecords` 任何已登入者可讀他人 | **成立（真實 IDOR）** | 成員甲（`member`）用自己 token ＋ `target_ymis=成員乙` → `success:true`，讀到乙嘅獎章（含證書編號、備註）同服務紀錄（含機構、時數、內容、備註） |
| ④ `index.html:1367` Portal 假 token | **存在（本輪唔處理）** | `if(from==='portal' && ymis && role){ ... currentToken='portal-'+Date.now(); ... }`；前端自報 role 同假 token，屬另開任務 |

---

## 1. 前置落差：PR #38 仲未入 `cubsbadge`

`readme` PR #38（`arena/22bc29a8-readme`）將「交付用嘅完整 `api/proxy.js`、測試同報告」放咗喺 `readme` repo，狀態仍係 OPEN；`cubsbadge` `origin/main` 同本分支基線都係 `73d55c0`。

因此，如果只改寫兩個舊 test（加 token）而唔落白名單，測試照樣會綠，但匿名 `load` 漏洞仍然存在，`PUBLIC_ACTIONS` 亦根本唔存在。本輪做法：

1. 將 `readme` PR #38 對 `api/proxy.js` 嘅兩段改動**原封搬入** `cubsbadge/api/proxy.js`：
   - 新增 `PUBLIC_ACTIONS`；
   - 喺注入 `apikey` 之前加 `if (!PUBLIC_ACTIONS.has(action) && !payload.token)` → `401 {success:false, code:'no_credentials', error:'需要登入'}`；
   - `SENSITIVE_ACTIONS` 及其檢查、`superLogin` 閘、`setPw`／`verifyPw` 403、忘記密碼剝欄位、feedback、`load` GET 轉發全部原封不動。
2. 將 `readme` PR #38 嘅 `test/proxy-whitelist.test.mjs`（14 條）搬入並擴充至 19 條。

### 對 `docs/65` 嘅兩點更正（以現行 `73d55c0` `Code.gs` 為準）

- **`GET getLoginMode` 其實會回 `success:true`**：`Code.gs` `doGet` 而家有 `if(action==='getLoginMode') return jsonResponse({success:true,login_mode:'standalone',...})`。`docs/65` §3.2／§5 寫「改前改後都回 `Token 無效或過期`」同現行碼唔符；現行碼匿名 GET `getLoginMode` 係 `200 success:true` 且不含 PII（已由 `proxy-whitelist` test 9 覆蓋）。
- **舊 `doGet load` 連「無 apikey、無 token」都會回全團資料**：`doGet` 只檢查「若有帶 `apikey` 就必須啱」、「若有帶 `token` 就必須有效」；兩樣都唔帶時直落 `handleLoad(null)`，回傳 `members`／`progress`／`otherBadges`／`logs` 全部。`docs/65` 寫「未設 APIKEY 都一樣漏」係啱嘅，但根因唔止「key 啱當可信」，而係 `doGet load` 本身缺省放行。白名單閘而家喺 proxy 統一擋 401、零上游請求。

---

## 2. `ecSigLogin` 決策：加入 `PUBLIC_ACTIONS`，並修正 GAS 三個阻斷

`Code.gs` `ecSigLogin(payload, sig)` 用**本節點 Script Properties 嘅 `API_KEY`** 重算 `HMAC-SHA256(ecCanonical(payload))`（timing-safe `ecSafeEqual`），檢查 `exp`（60 秒 skew、最多 30 分鐘）、`target` 模組、本地 active 帳戶，先派 `createToken(user.ymis)`；**完全唔讀 `body.apikey`、唔信 `payload.role` 提權**（角色以本地 Users 表為準）。授權嚟自 HMAC sig 而唔係 session token，所以：

- **決策：加入 `PUBLIC_ACTIONS`**（匿名帶 sig 可經 proxy 轉發落 GAS 驗證；proxy 注入嘅 `apikey` 唔能夠代替 `sig`）。
- 本地實測發現，齋加 `PUBLIC_ACTIONS` **仍然換唔到票**，因為 `doPost` 有三個阻斷，今輪一併修正：

| # | 位置（修補前） | 問題 | 修正 |
|---|---|---|---|
| 1 | `doPost` `hasSigEnvelope`（原 :918–920） | 見到任何 `body.sig` 而又唔係旅系統 `sig_ts`／`sig_nonce` 簽章，即刻回 `{code:'BAD_SIG'}`；`ecSigLogin`（有效 sig 都一樣）永遠到唔到 :982 | 只有 `action!=='ecSigLogin'` 先將單一 `body.sig` 當旅系統 envelope；若夾雜 `queryParams.sig/sts/snonce` 或 `body.sig_ts/sig_nonce` 而 `verifyLinkSig` 唔過，仍一律 `BAD_SIG`（防混合格式繞過） |
| 2 | `doPost` `localLoginAllowed()` 閘（原 :931） | `ALLOW_LOCAL_LOGIN=false` 時連上游 `ecSigLogin` 都被 `linkClosedResponse` 擋，違反「直接入口已閂，只收上游 sig」及 `CHANGE_LOG_v5.6`「`ecSigLogin` 放行」 | `ecSigLogin` 豁免呢道本地入口閘（入面仍必須過 HMAC sig 先派 token） |
| 3 | `ecSigLogin` 帳戶查表 | `api/_lib/sig.js` `signSig` 將 `sub` 轉小寫（`L0001` → `l0001`），但 `ecSigLogin` 未跟 `handleLogin` 做內部 L 編號大小寫相容 → 有效 sig 誤報「找不到此帳號」 | 驗完 HMAC 之後，補同 `handleLogin` 相同嘅 `/^L\d+$/i` 大寫查表後備 |

---

## 3. `getOtherBadges`／`getServiceRecords` 越權讀取（同 BOOK 相關）

### 修補前實測（成員甲 token ＋ `target_ymis: '0000000002'`）

```json
getOtherBadges     → {"success":true,"other":[{"id":"A26","name":"乙的獎章","cert":"CERT-B","note":"secret-note","level":"E","key":"A26-E"}], ...}
getServiceRecords  → {"success":true,"records":[{"activity":"乙的服務","hours":"8","place":"某機構","detail":"機密內容","note":"private"}], "totalHours":8}
```

`handleGetOtherBadges()` 同 `handleGetServiceRecords()` 內部都冇任何授權判斷；`doPost` 原 :1043／:1056 直接用 `body.target_ymis||ymis`。CUBSBOOK `api/cubbadge.js` 會帶 `{token, target_ymis}` 呼叫 `getServiceRecords`（`docs/68` §2.1），所以 BADGE 端唔擋就會放大 BOOK 自報 ID 嘅問題。

### 修正（樣板：scoutbadge `handleParentAction` `canSee` ／ `readTargetScoutId_`）

新增 `readTargetYmis_(body, user, ymis)`：

- `target_ymis` 缺省、`null`、空字串或純空白 → 視為**自己**；有值先 `trim()`。
- **領袖**（`getRoleLevel(user.role) >= 40`，即 `branch_leader`／`group_leader`／`admin`／`super_admin`）→ 可讀任何目標。
- **非領袖** → 目標必須等於自己（內部 `L` 編號本人比對不分大小寫，命中時用 token 嘅正規 ID 查表）；否則回 `null`，路由回：
  - `getOtherBadges`：`{success:false, error:'無權查看其他成員的獎章', code:403}`
  - `getServiceRecords`：`{success:false, error:'無權查看其他成員的服務紀錄', code:403}`
  - 唔回 `other`／`otherBadges`／`records`／`totalHours` 任何欄位。
- **同 `handleLoad`／`handleGetLogRecords` 一致**：成員即使獲「授權勾選」（`can_tick=true`）仍只係寫入授權，唔係領袖，讀他人照樣 403（寫入進度能力不變）。
- 上游旅系統 server-to-server 有效簽章（`handleSignedRequest`）屬受信通道，維持原樣（`getServiceRecords` 本來就唔喺 `LINK_SIG_READ_ACTIONS`）。

### 對 CUBSBOOK 嘅影響

- 成員喺 BOOK 用自己 token ＋ 自己 `ymis` 同步 → **照舊正常**。
- 領袖用領袖 token 查成員 → **照舊正常**。
- 若 BOOK 前端被竄改自報他人 `ymis`（`docs/68` §2.1）→ 而家 GAS 會回 `success:false, code:403`，BOOK `Promise.all` 入面 `.catch(() => null)` 唔會令 `load` 冧，但亦再讀唔到他人服務紀錄（正係防線目的）。BOOK 自己嘅 token↔ID 對照仍屬 BOOK repo 另案。

---

## 4. 改動檔案

| 檔案 | 改動 |
|---|---|
| `api/proxy.js` | 落入 PR #38 原裝 `PUBLIC_ACTIONS`＋注入 key 前嘅白名單閘（閘邏輯零改動）；`PUBLIC_ACTIONS` 加入 `'ecSigLogin'` |
| `apps-script/Code.gs` | ① `doPost` 純 EC `ecSigLogin` envelope 唔再被旅系統閘誤擋 `BAD_SIG`；② `ALLOW_LOCAL_LOGIN=false` 放行 `ecSigLogin` 去驗 HMAC；③ `ecSigLogin` L 編號大小寫相容；④ 新增 `readTargetYmis_`，`getOtherBadges`／`getServiceRecords` 加「本人或領袖」閘 |
| `test/api.test.mjs` | 「apikey 未設定但唔敏感的 action 照行」改為帶 token 嘅 `getConfig`（並驗唔會憑空注入 key）；新增「匿名 `getConfig` 有冇設 key 都 401 且唔打上游」；「`/a/<domain>/` → 公開格式」改為帶 token 嘅 `load`，並驗 query 帶 `token`＋注入 `apikey`（49 → 50 條） |
| `test/proxy-whitelist.test.mjs` | 搬入 PR #38 14 條，加 5 條：10 真 sig 換票＋用票 `load`（YMIS／L 編號／Email，角色以本地表為準）、10b 假 sig／錯 key／改 sub／改 role／過期 sig 由 GAS 拒絕且零新 token、10c 闂口後真 sig 可換票／假 sig 照拒、10d 混合旅系統欄位仍 `BAD_SIG`、11 經 proxy 嘅 `getOtherBadges`／`getServiceRecords` 本人／領袖／越權 403／匿名 401 |
| `test/read-authorization.test.mjs` | 新增 7 條 GAS `doPost` 測試：自己各種缺省／空白寫法、越權讀成員／領袖／超管／不存在帳號全 403、`can_tick` 成員仍只讀自己、四級領袖可讀、匿名／假 token（含 `portal-*`）拒絕、L 編號比對、非 `ecSigLogin` 假 `sig` 仍 `BAD_SIG`＋有效上游簽章不變 |
| `package.json` | 將 `read-authorization.test.mjs` 同 `proxy-whitelist.test.mjs` 掛入 `npm test` |

---

## 5. 測試與反向驗證

| 組合 | `proxy-whitelist`（19 條） | `read-authorization`（7 條） |
|---|---|---|
| 反證 A：舊 `proxy.js` ＋ 舊 `Code.gs`（`73d55c0`） | **9 fail / 10 pass**（匿名外洩 5 條＋`ecSigLogin` 3 條＋IDOR 端到端 1 條全捉到） | **4 fail / 3 pass**（IDOR 同空白 target 處理捉到） |
| 反證 B：新 `proxy.js` ＋ 舊 `Code.gs` | **4 fail / 15 pass**（匿名外洩已封；`ecSigLogin` 同 IDOR 仍紅，證明必須更新 GAS） | **4 fail / 3 pass** |
| 修補後：新 `proxy.js` ＋ 新 `Code.gs` | **19 pass / 0 fail** | **7 pass / 0 fail** |

全套檢查（修補後）：

- `npm run lint` ✅
- `npm run check` ✅（content-audit、generator-harness、frontend-render-harness）
- `npm test` ✅ 全部通過（包括 `api.test.mjs` 50/50、`ecosystem` 55/55、`troop_link` 14/14、`html-integrity` 32/32、`e2e` 87/87、`register_apply.e2e` 5/5 等）
- `npm run test:build` ✅ Vercel source artifact `2,407,695 bytes`（< 5 MiB）

---

## 6. 部署次序與影響

1. **Vercel 部署（即刻封匿名外洩）**：合併後重新部署 Vercel，`api/proxy.js` 白名單閘即生效；匿名 `load`／`getConfig`／`getAllUsers`／`getOtherBadges`／`getServiceRecords` 等一律 `401 no_credentials`，唔使等旅團更新 GAS。未登入首頁停喺登入畫面屬預期。
2. **旅團 GAS 更新（擋已登入越權＋通 `ecSigLogin`）**：各旅團須覆寫 `apps-script/Code.gs` →「部署 → 管理部署 → 編輯 → **新版本**」（URL 不變）。
   - 冇新增工作表或欄位，**毋須**重跑 `initializeSheets()`（照舊可安全執行，只補缺漏）。
   - 唔改寫／遷移任何既有資料，唔更換 API Key、部署 URL 或 Script Properties。
3. **版號說明**：`CUB_GS_VERSION` 同 `index.html` `LATEST_RELEASE` 今輪維持 `2026.11.20`。原因係今輪按指示唔掂 `index.html`，而前端升級提示文案寫死咗 2026-11-20「忘記密碼」內容；若單邊改版號會令旅團見到錯誤提示（或「比網站新」警告）。**注意**：單靠 `ecStatus` 版號未能分辨旅團係咪已換上今次修補嘅 `Code.gs`，部署追蹤要另外記錄；如下一輪做正式 release 公告，應一併更新 GS 版號、前端公告同 `release-version`／`password-reset` 測試。

---

## 7. 另開任務（本輪刻意唔做）

1. **Portal 假 token（`index.html:1366–1367`）**：`?from=portal&ymis=…&role=…` 直接信 URL 參數設 `currentUser` 並自造 `currentToken='portal-'+Date.now()`。方向：Portal 跳轉必須帶上游 HMAC sig 經 `ecSigLogin` 換真 token，或經 `/api/super` 等受信換票通道；**永遠唔可以**將 `portal-*` 放入白名單或靠 proxy 代注入 key。
2. **CUBSBOOK（及其他 BOOK）自報 ID**：`docs/68` §2.1（token ↔ ymis 對照、逐筆歸屬核對）同 §2.2（`LEADER_CODE` 未設 fail-closed、`/api/*` 客戶端認證）。
3. **觀察記錄（未改動）**：`Code.gs` `handleSetDownstreamAccess()` 定義咗但 `doPost` 冇任何路由呼叫（目前改 `ALLOW_LOCAL_LOGIN` 實際行 `setLocalLogin`）；另外 `doGet` 對「有 token 但 GAS 直連冇 apikey」嘅 `load` 仍依賴 proxy 白名單把關（GAS `/exec` URL 本身唔應公開，如需縱深防禦可另案收緊 `doGet load` 必須帶有效 token 或正確 apikey）。
