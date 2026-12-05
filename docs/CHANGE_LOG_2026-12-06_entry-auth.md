# CubBadge 更新紀錄：直連 GAS `/exec` 入口認證 fail-closed（GS 2026.12.06）

日期：2026-12-06
前端 build：`2026.12.06.1`　GS：`2026.12.06`　`initializeRequired`：`false`

## 1. 問題核實（修補前以 `test/mock-gas.mjs` 執行真 `Code.gs` 重現）

Vercel `/api/proxy` 白名單（PR #45）只擋「經 proxy」嘅匿名請求；知道旅團 GAS `/exec` 網址嘅人，直接呼叫 Google 後端可繞過 proxy：

| 項目 | 修補前直連 `/exec` 實測（零憑證） | 影響 |
| --- | --- | --- |
| (a) `doGet?action=load` | `success:true`，回全旅 `members`、`progress`、`flatProgress`、活動履歷 | 全旅名單、YMIS、小隊及進度外洩 |
| (b1) `doPost action=save` | `{"success":true,"processed":1}`，「進度追蹤」列數 +1 | 任意偽造任何人已核實進度 |
| (b2) `doPost action=save`（`uncomplete:true`） | `{"success":true,"processed":1}`，原有 `1.1.1` 已核實列被刪除 | 任意刪除他人已核實進度 |
| (b3) `doPost action=saveOtherBadge` | `{"success":true,"processed":1,"failed":0}`（`handleSaveOtherBadge(records)` 忽略第二參數 `apikey`） | 任意寫入／覆蓋其他獎章 |
| (c) `doGet action=health/diagnose/checkSheets` | 三者皆 `success:true`，回 `spreadsheetId`、`spreadsheetUrl`、`spreadsheetName`、`counts`、`usersCount`、`membersCount` | 試算表識別、網址及各表列數外洩 |
| (d) 同類：`doPost action=exportAll`（`includeHash:false`） | `ALLOW_LOCAL_LOGIN` 開啟（預設）時 `needsAuth=false`，`success:true` 回全旅 YMIS／姓名／Email／角色／小隊 | 匿名匯出全旅帳號及電郵 |

## 2. 修補內容

### `apps-script/Code.gs`
1. **`doGet action=load`（fail-closed）**
   - 有帶錯 `apikey` → 照舊 `Invalid API Key`；有帶無效 `token` → 照舊 `Token 無效或過期`。
   - `keyOk = !!reqKey && reqKey === getApiKey()`、`tokId = reqToken ? validateToken(reqToken) : null`。
   - `!keyOk && !tokId`（包括零憑證、`apikey:''`）→ `{success:false,error:'未授權：缺少有效登入憑證',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401}`。
   - 其後 `mustChangePassword_`、`loadUser`、`handleLoad(loadUser)` 邏輯不變。
2. **`doGet action=health/diagnose/checkSheets`**
   - `!params.apikey || params.apikey !== getApiKey()` → `{success:false,error:'此檢查不可公開使用',code:'AUTH_REQUIRED',legacyCode:401}`。
   - 持正確 API Key 時回應格式不變。
3. **`doPost action=save / saveOtherBadge`**
   - 有 `body.token`：沿用原本 `getUser(validateToken(body.token))` 及 `canUserTick(actor)` 兩句錯誤文案；有帶錯 `apikey` 照舊 `Invalid API Key`。
   - 無 `body.token`：必須 `body.apikey === getApiKey()`，否則 `{success:false,error:'未授權 - 需 API Key 或有效 Token',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401}`。
4. **`doPost action=exportAll`**
   - 無論是否含 hash、是否開啟 `ALLOW_LOCAL_LOGIN`，一律要求 API Key／上游 sig／領袖 token（角色等級 ≥ 40），不再因開口旅團而匿名放行不含 hash 匯出。
5. **維持不變（刻意保留）**
   - `ecStatus`／`ecGetModules`／`getLoginMode`／`getDownstreamAccess` 維持公開（前端版本核對及登入狀態顯示依賴）。
   - `addMember` 嘅 `action!=='addMember'` 例外及 API Key 路徑不變（本身已有領袖角色檢查）。
   - `requestComplete` 不變（本身已要求 token 或 API Key）。

### `api/proxy.js`（防止 proxy 代注入 key 繞過 GAS 診斷閘）
- 將 `health`／`diagnose`／`checkSheets` 移出 `PUBLIC_ACTIONS`（匿名 → `401 no_credentials`）。
- 呢三個診斷 action 喺 GAS 只驗 API Key、唔驗領袖 token；若只移出白名單，帶任意假 token（例如 `portal-*`）都會過到「有 token」檢查並被 proxy 代注入真 key。因此 proxy 對呢三個 action 一律回 `403 UNSUPPORTED_ACTION`（同 `setPw`／`verifyPw` 一致），不轉發上游。前端原本無經 proxy 呼叫呢三個 action，正常用戶零影響。
- **冇**一刀切攔「未設 `TROOP_<id>_APIKEY` 靠 session token 運作嘅旅團」：`save`／`load` 等帶有效 token 照舊轉發。

### `api/health.js`（公開端點停止反射後端敏感資料）
- server-to-server 呼叫 GAS `action=health` 時帶上 `config.apikey`。
- 公開回應不再回傳 `preview`／`parsed` 原文，亦不直接回傳整個 `diagnose`（含 `spreadsheetId`／`spreadsheetUrl`／`spreadsheetName`／各表列數）；改為只回白名單摘要：`backendLiveCheck = { reachable, httpStatus, isJson, ok, diagnosis: { allOk, missing, isEmpty } }`。
- 移除公開回應入面嘅 `membersCount`／`progressCount` 精確數字，保留布林 `hasRealMembers`／`logsSupported`／`logRequestsSupported` 供故障提示。

### 前端版號與公告（`index.html`、`data/frontend-release.json`）
- build：`2026.12.06.1`（meta、4 個受管 script URL、manifest 同步）。
- `LATEST_RELEASE = { updated:'2026-12-06', gsVersion:'2026.12.06', initializeRequired:false }`。
- Setup 步驟 1（靜態 fallback、`I18N.zh`、`I18N.en`）及首頁／登入頁／登入後主頁三處 release notice（`homeReleaseNotice`／`loginReleaseNotice`／`mainReleaseNotice`）中英同步。
- 前端 `checkBackendRelease()` 繼續用公開 `ecStatus`（`allowFail:true`）；`loadItemsAndProgress()` 對 `load` 用 `{method:'GET',allowFail:true}` 且有 `try/catch` 及 `if(backendData.success)`，未登入首頁及失效 session 不會彈全局錯誤。

## 3. 旅團升級步驟與「換新網址」正確說明

1. **一般升級（沿用原網址，新 GS 即時擋匿名讀寫）**
   - 下載最新 `Code.gs` → 以純文字編輯器全選複製 → 取代旅團 Apps Script 全部內容 → 儲存。
   - 「部署 → 管理部署作業 → 編輯（鉛筆） → 版本：新版本 → 部署」。
   - 回網站按「重新檢查」，確認回報 `2026.12.06`。
   - **毋須重跑 `initializeSheets()`**；現有紀錄及 API Key 不變（新 Sheet 首次建立仍須執行一次）。
2. **建議：如懷疑舊 `/exec` 網址曾外洩，作廢舊網址**
   - ⚠️ Google Apps Script「管理部署作業 → 編輯 → 新版本」**沿用同一個 deployment ID／`/exec` 網址，舊網址不會失效**。
   - 要令舊網址失效：用「部署 → **新增部署作業**」（類型：網頁應用程式；執行身分：我；存取權：任何人）取得**新** `/exec` 網址，將新網址交 APP ADMIN 更新 Vercel `TROOP_<id>_BACKEND`（API Key 不變）；確認新設定生效後，再喺「管理部署作業」**封存（Archive）**舊部署，舊網址即失效。

## 4. 驗收與反向驗證（`test/entry-auth.test.mjs`）

- 1–13：零憑證／空 key／錯 key `load`；正確 key `load`；零憑證 `save`（含 `uncomplete:true`）／`saveOtherBadge` 列數及他人紀錄不變；正確 key `save`；領袖 token（無 key）`save` 及成員無勾選權拒絕；零憑證 `diagnose/health/checkSheets` 無 `spreadsheetId`；正確 key 放行；`ecStatus`／`ecGetModules` 公開；連續 50 次零憑證 `save` 全拒且列數不變。
- 14：記憶體內還原三處閘門，確認 #1／#5／#10 斷言全部必須 fail（防止假陰性）；另以實體檔案暫時還原三處閘門單獨跑 #1／#5／#10，三者全 fail，事後 `cmp` 確認 `Code.gs` 逐位元還原。
- 15–17：`exportAll` 匿名拒絕；proxy 匿名 401／帶任意 token（含 `portal-*`）403 且零 upstream call、`/api/health` server-to-server 帶 key 且公開回應零 Sheet ID／URL／列數；前端 `ecStatus`＋`allowFail:true` 契約。

## 5. 另案（本次未改）

- Portal 假 token（`index.html` `portal-*`）及 CUBSBOOK 自報 ID：屬獨立任務；本輪已確保診斷 action 唔會因假 token 借到 proxy 注入嘅 key。
