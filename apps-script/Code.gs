// ============================================================
// 幼童軍支部進度及行政平台 — Apps Script 後端（一個 leaf = 一張 SHEET + 一支 /exec）
// 合約（邊個做啲乜）：
// 旅團只做 3 樣：① 部署本檔 ② 跑 initializeSheets 拎 API Key ③ 交「旅團編號 + 部署 URL + API Key」俾 APP ADMIN
// APP ADMIN 喺 Vercel 設定全部功能變數：TROOP_<編號>_BACKEND / _APIKEY / _NAME
// 保留帳號：本檔只有帳號名，冇密碼。登入只認 APP 送落嚟嘅 action=superLogin（apikey 由 server 端注入）；
// 本檔唔會比對密碼，只發 token。
// 本檔永不生成、永不顯示、永不回傳任何密碼；initializeSheets／showApiKey 只顯示旅團自己嗰隻 API Key。
// 版本同改動紀錄一律寫喺 docs/CHANGE_LOG_*.md；呢度只保留最新 GS 發佈識別供前端核對，不設逐級升級表。
// ============================================================
const CUB_GS_VERSION = '2026.12.06';
const CUB_GS_RELEASE_DATE = '2026-12-06';
const CUB_GS_INIT_REQUIRED = false;
const CUB_GS_INITIALIZED_PROP = 'CUB_GS_INITIALIZED_VERSION';
function getCubGsReleaseStatus(){
  let initialized='';
  try{ initialized=String(PropertiesService.getScriptProperties().getProperty(CUB_GS_INITIALIZED_PROP)||''); }catch(e){}
  return {
    gsVersion:CUB_GS_VERSION,
    gsReleaseDate:CUB_GS_RELEASE_DATE,
    initRequired:CUB_GS_INIT_REQUIRED,
    initializedGsVersion:initialized,
    gsInitializationCurrent:initialized===CUB_GS_VERSION
  };
}
function gsVersionInfo_(){ return getCubGsReleaseStatus(); }
const ADMIN_YMIS = '1111111111';
// 保留帳號：程式碼只有帳號名，冇密碼
// Reserved account: only the NAME lives in code, never a password.
// - 只存在於後端（getUser 虛擬帳號），不寫入 Users 表、不出現在用戶管理／成員名單
// - 本檔冇密碼可比對，只認 APP（Vercel）送落嚟嘅 action=superLogin
const SUPER_ADMIN_LOGIN = 'sheep';
// 內部電郵由帳號名衍生（唯一用途：保留帳號檢查／電郵登入兼容），唔涉及任何憑證
const SUPER_ADMIN_EMAIL = SUPER_ADMIN_LOGIN + '@cubbadge.local';
// 中央登入票據只向本應用程式的固定受信端點驗證；不接受請求自帶 URL。
const SUPER_VERIFY_URL = 'https://cubsbadge.vercel.app/api/super';
// 表內儲存用嘅中性代號：Sheet 儲存格永遠唔會寫保留帳號識別字（驗收：SHEET 搜帳號名／電郵零儲存格命中）
const SUPER_STORAGE_ID = 'APP_ADMIN';
// 保留帳號顯示名稱（只用於登入回應／角色顯示，唔會寫入任何工作表）
const SUPER_ADMIN_NAME = '系統管理員';
// 舊版寫入過嘅 actor 標籤：只供舊資料正規化（見 sheetActor），不再寫入
const LEGACY_SUPER_ADMIN_LABEL = 'SHEEP 系統管理員';
// 保留帳號 session token 前綴：無狀態 token（前綴＋HMAC(用途字串, 本節點 API_KEY)），
// 唔寫 Tokens 表 —— 旅團 Sheet 完全冇保留帳號嘅登入紀錄；偽造前綴一律無效。
const SUPER_TOKEN_PREFIX = 'cbs-super-v1-';
// 保留帳號檢查：任何申請／開戶／改角色都不可佔用保留帳號或其內部電郵
// Reserved-account guard: no apply / addUser / bulk / role-edit may take over the reserved account or its email.
function isSuperAdminId(id){
  const v=String(id||'').trim().toLowerCase();
  return v===SUPER_ADMIN_LOGIN || v===SUPER_ADMIN_EMAIL || v===SUPER_STORAGE_ID.toLowerCase();
}
function isSuperAdminReserved(ymis,email){
  const y=String(ymis||'').trim().toLowerCase();
  return y===SUPER_ADMIN_LOGIN || y===SUPER_STORAGE_ID.toLowerCase() ||
         (String(email||'').trim()!=='' && String(email).trim().toLowerCase()===SUPER_ADMIN_EMAIL);
}
const ADMIN_NAME = '管理員';
const ADMIN_EMAIL = 'admin@example.com';
const ADMIN_PASS = 'changeme';
// 申請批核後初始臨時密碼統一預設 1234；
// 首次登入強制改密後才可使用。
// 密碼規定 4-8 位（用家唔係專業，越複雜越唔會用）。
const MIN_PASSWORD_LEN = 4;
const MAX_PASSWORD_LEN = 8;
const DEFAULT_TEMP_PASSWORD = '1234';
// 密碼規則（全系統一致）：4-8 位。回傳空字串 = 合格。
function passwordRuleError(pw){
  const s=String(pw||'');
  if(s.length<MIN_PASSWORD_LEN || s.length>MAX_PASSWORD_LEN) return '密碼需 '+MIN_PASSWORD_LEN+'-'+MAX_PASSWORD_LEN+' 位';
  return '';
}

// ===== 領袖登入「忘記密碼」：電郵一次性重設碼（自助，不經管理員）=====
// 只認 Users 表內「啟用中＋領袖或以上角色＋已登記電郵＋已設密碼」嘅帳戶。
// 重設碼只以 SHA-256 雜湊存表、15 分鐘到期、最多 5 次嘗試、一次性；
// 不論帳戶是否存在都回同一句（唔俾人用呢個入口探測邊個電郵有帳號）；
// 兩個 action 都唔讀 token／apikey／呼叫者自稱嘅 YMIS，唔存在特權捷徑。
const PWD_RESET_SHEET = '密碼重設';
const PWD_RESET_HEADERS = ['reset_id','ymis','email','code_hash','created_ms','expires_ms','attempts','status','used_at'];
const PWD_RESET_DEFAULT_COLS = {reset_id:0,ymis:1,email:2,code_hash:3,created_ms:4,expires_ms:5,attempts:6,status:7,used_at:8};
const PWD_RESET_TTL_MS = 15*60*1000;
const PWD_RESET_MAX_ATTEMPTS = 5;
const PWD_RESET_EMAIL_WINDOW_MS = 30*60*1000;
const PWD_RESET_MAX_PER_EMAIL = 3;
const PWD_RESET_GLOBAL_WINDOW_MS = 60*60*1000;
const PWD_RESET_MAX_GLOBAL = 30;
const PWD_RESET_KEEP_MS = 24*60*60*1000;
// 發信失敗（例如未重新授權 MailApp 範圍）記一個全團旗標：所有請求一律回同一個 delivery 狀態，
// 等前端可以老實提示「請聯絡團長」，同時唔會洩漏邊個電郵先係有效帳戶。
const PWD_RESET_MAIL_FLAG = 'PWD_RESET_MAIL_ERROR';

const USER_HEADERS = ['ymis','name','email','role','password_hash','branch','can_tick','auth_by','auth_date','created_at','last_login','status','allowed_badges','squad','squad_role','force_change_password'];
const INIT_DONE_LINES = 'Sheets：進度追蹤、成員名單、Users、Applications、Tokens、密碼重設、SystemConfig、待批完成、其他獎章、服務紀錄、操作紀錄、活動履歷、待批履歷\n\n' +
  '👤 預設管理員 YMIS: ' + ADMIN_YMIS + '（首次登入密碼：' + ADMIN_PASS + '，首次登入強制改密）\n\n' +
  '🔑 旅團 API Key 資料（交 APP ADMIN，請妥善保管）：';
// 系統設定預設值（缺就補，唔會覆蓋現有設定）
function setConfigDefaults(cfgSheet) {
  if (!cfgSheet) return;
  const rows = cfgSheet.getDataRange().getValues();
  const have = {};
  for (let i = 1; i < rows.length; i++) have[String(rows[i][0])] = true;
  const defaults = [
    ['allow_member_requests', 'false'],
    ['allow_member_view_others', 'false'],
    ['member_progress_scope', 'private'],
    ['allow_squad_comparison', 'false']
  ];
  defaults.forEach(function (kv) {
    if (!have[kv[0]]) cfgSheet.appendRow([kv[0], kv[1], now(), 'system']);
  });
}

// 表快取（只限同一次執行）：同一個 action 內重複查同一張表唔會再叫 API —— 讀取快啲
const _sheetCache = {};
function tbl(name) {
  if (_sheetCache[name] === undefined) {
    _sheetCache[name] = getSheet().getSheetByName(name) || null;   // 查唔到都記住，唔會再問多次
  }
  return _sheetCache[name];
}

// 一次過拎齊現有工作表（{名稱: sheet}）—— 減少 API 來回
function sheetMap(ss) {
  const map = {};
  if (!ss) return map;
  ss.getSheets().forEach(function (sh) { map[sh.getName()] = sh; });
  return map;
}

// 建立缺咗嘅工作表（有就唔郁，唔會洗走資料）
function ensureTable(ss, name, headers, color, existing) {
  let sh = (existing && existing[name]) || ss.getSheetByName(name);
  if (sh) {
    // 只補空白欄頭，不覆蓋現有名稱或任何資料。
    const current=sh.getRange(1,1,1,Math.max(sh.getLastColumn(),headers.length)).getValues()[0];
    for (let i=0; i<headers.length; i++) {
      if (!current[i] && current.indexOf(headers[i])<0) { sh.getRange(1,i+1).setValue(headers[i]); current[i]=headers[i]; }
    }
    return sh;
  }
  sh = ss.insertSheet(name);
  if (existing) existing[name] = sh;
  _sheetCache[name] = sh;
  sh.appendRow(headers);
  styleHeader(sh, headers.length, color || '#8B0000');
  return sh;
}

// 表頭格式（全檔共用）：粗體白字 + 底色 + 凍結首行
function styleHeader(sh, cols, color, freeze) {
  sh.getRange(1, 1, 1, cols).setFontWeight('bold').setBackground(color || '#8B0000').setFontColor('#FFFFFF');
  if (freeze !== false) sh.setFrozenRows(1);
}

// ===== 工具 =====
function getSheet() { return SpreadsheetApp.getActiveSpreadsheet(); }
function getApiKey() {
  const props = PropertiesService.getScriptProperties();
  let apiKey = props.getProperty('API_KEY');
  if (!apiKey) {
    apiKey = 'sc_' + Utilities.getUuid().replace(/-/g, '').substring(0, 24);
    props.setProperty('API_KEY', apiKey);
  }
  return apiKey;
}

// ===== 功能變數契約（後端GS ↔ Vercel 環境變數）=====
// 後端GS 嘅 Script Properties 同 Vercel 環境變數一一對應（兩邊同一隻值）：
// 保留帳號密碼 ↔ SUPER_KEY（**只喺 APP ADMIN 嘅 Vercel 功能變數**；leaf 永不讀寫、永不顯示）
// 保留帳號登入靠：Vercel 比對 SUPER_KEY → action=superLogin（apikey 由 registry 注入）→ 本檔驗 apikey 發 token
// TROOP_<id>_BACKEND ↔ Google「部署 → 管理部署」提供的部署 URL；GS 彈窗不自動提供網址
// TROOP_<id>_APIKEY ↔ getApiKey Script Property 'API_KEY'（旅團 initializeSheets 生成，交 APP ADMIN）
// TROOP_<id>_NAME ↔ getTroopName Script Property 'TROOP_NAME'（APP ADMIN 層）
// 一切設定指向功能變數（唔再寫死、唔再指向 JSON），而保留帳號密碼一律唔會出現喺 leaf。
const TROOP_NAME_PROP = 'TROOP_NAME';
const TROOP_ID_PROP = 'TROOP_ID';
const SUPER_KEY_PROP = 'SUPER_KEY';
// 本檔冇「保留帳號密碼」呢個概念（只認 APP 送落嚟嘅 action=superLogin）。
/**
 * leaf 永不持有 SUPER_KEY —— 永遠回 false（值只存在 APP ADMIN 嘅 Vercel 功能變數）。
 * 保留呢個函數只為舊呼叫點／診斷顯示用：它**永遠唔會**讀取或回傳任何值。
 */
function superKeyConfigured() { return false; }
/** leaf 永不寫入 SUPER_KEY（保留帳號改密碼請喺 Vercel 改）。回 false 表示「唔關 leaf 事」。 */
function setSuperKey() { return false; }
/**
 * 清走舊部署遺留喺 Script Properties 嘅 SUPER_KEY（值只應該存在 Vercel）。
 * 由 initializeSheets 自動叫；清完只回 boolean，永不顯示值。
 */
function purgeLegacySuperKeyProperty() {
  try {
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(SUPER_KEY_PROP) === null) return false;
    props.deleteProperty(SUPER_KEY_PROP);
    return true;
  } catch (e) { return false; }
}
function getTroopId() {
  return PropertiesService.getScriptProperties().getProperty(TROOP_ID_PROP) || '';
}
function setTroopId(v) {
  const s = String(v || '').trim();
  PropertiesService.getScriptProperties().setProperty(TROOP_ID_PROP, s);
  return s;
}
function getTroopName() {
  return PropertiesService.getScriptProperties().getProperty(TROOP_NAME_PROP) || '';
}
function setTroopName(v) {
  const s = String(v || '').trim();
  PropertiesService.getScriptProperties().setProperty(TROOP_NAME_PROP, s);
  return s;
}
// ===== 領袖登記資料：只提供 API Key，不要求預先設定旅團編號或 BACKEND URL =====
// Google 自動回報的網址可能不是部署視窗選定的入口。寧願不顯示 URL，
// 也不把推算值／舊 WEBAPP_URL 快取當作部署網址；不新增人手貼網址的設定流程。
const DEPLOYMENT_URL_NOTICE = '部署網址由 Google「部署 → 管理部署」視窗提供；本功能不顯示自動取得或推算的網址。';
const REGISTRATION_FORM_NOTICE = '請在 ADMIN FORM 填寫旅團編號、部署 URL 及 API Key；旅團編號毋須在 Sheet／Apps Script 預先設定。';

function canonicalServiceUrl_(u){
  return String(u||'')
    .replace(/^https:\/\/script\.google\.com\/a\/macros\/[^/]+(\/s\/)/, 'https://script.google.com/macros$1')
    .replace(/^https:\/\/script\.google\.com\/a\/[^/]+(\/macros\/)/, 'https://script.google.com$1');
}
// 未完成（或未更新到本版本）的初始化時，任何 API Key 都未可用；要講在最前，
// 唔好令用戶以為「抄咗 Key 就搞完」。單一更新入口就係 initializeSheets()。
function initStatusWarningLines_(){
  const info = getCubGsReleaseStatus();
  if (info.initRequired && info.initializedGsVersion !== info.gsVersion) {
    return ['⚠️ 尚未完成初始化／更新（此 API Key 暫時未可用）',
            '請先執行選單「🔧 初始化／更新」一次（等同 initializeSheets()）；',
            '只會補建缺少的工作表及預設管理員，不會刪改任何既有資料。', ''];
  }
  return [];
}
/** 只回傳現有 API Key；不依賴旅團編號。保留舊函式名稱供既有選單／腳本使用。 */
function vercelEnvLines() {
  return ['API Key = ' + getApiKey()];
}
function showVercelEnv() {
  const lines = vercelEnvLines();
  const msg = initStatusWarningLines_().join('\n') + '旅團 API Key 資料（交 APP ADMIN）：\n\n' + lines.join('\n') +
    '\n\n' + DEPLOYMENT_URL_NOTICE + '\n\n' + REGISTRATION_FORM_NOTICE +
    '\n\n功能變數全部由 APP ADMIN 設定，旅團毋須設定任何功能變數。';
  const ui = SpreadsheetApp.getUi();
  if (ui) ui.alert('旅團 API Key（交 APP ADMIN）', msg, ui.ButtonSet.OK);
  Logger.log(msg);
  return lines;
}
// 相容尚未重新載入的舊 Sheet 選單：不再自動猜 URL、發請求或顯示「已核實」。
function verifyBackendUrl() {
  return { success: false, code: 'AUTO_BACKEND_URL_DISABLED', error: DEPLOYMENT_URL_NOTICE };
}
function menuVerifyBackendUrl() {
  return linkAlert('部署網址說明', DEPLOYMENT_URL_NOTICE);
}
// ===== 下游入口開關（上游控、下游寫；BUILD.md §1 入口開關）=====
const ALLOW_LOCAL_LOGIN_PROP = 'ALLOW_LOCAL_LOGIN';
function localLoginFlagValue(){
  try { return String(PropertiesService.getScriptProperties().getProperty(ALLOW_LOCAL_LOGIN_PROP)||'').trim().toLowerCase(); }
  catch(e) { return ''; }
}
function getAllowLocalLogin(){ return localLoginAllowed(); }
function setAllowLocalLogin(allow){
  PropertiesService.getScriptProperties().setProperty(ALLOW_LOCAL_LOGIN_PROP,allow?'true':'false');
  return !!allow;
}
function showDownstreamAccess() {
  const v = getAllowLocalLogin();
  const msg = '下游本地入口（ALLOW_LOCAL_LOGIN）：\\n\\n' + (v ? '✅ 開啟（允許本地登入/開戶）' : '⛔ 已關閉（只接受 sig / server-to-server）') + '\\n\\n上游控、下游寫：此旗只可由上游經 sig 調用 setLocalLogin 修改。\\n單用時保持開啟，唔會誤閂。';
  const ui = SpreadsheetApp.getUi();
  if (ui) ui.alert('下游入口狀態', msg, ui.ButtonSet.OK);
  Logger.log(msg);
  return v;
}
function showApiKey() {
  const ss = getSheet();
  const existing = sheetMap(ss);   // 一次拎齊，減少 API 來回
  if(!ss){
    const apiKey = getApiKey();
    Logger.log('API Key: ' + apiKey + ' (no sheet)');
    return apiKey;
  }
  ensureTable(ss, '服務紀錄', ['record_id','YMIS','姓名','活動名稱','日期','時數','機構／地點','內容','核實領袖','狀態','備註'], '#2E7D32', existing);
  ensureTable(ss, '操作紀錄', ['時間','操作者','操作','對象','詳情'], null, existing);

  // 活動履歷（服務／活動／訓練班紀錄，統一用 type 欄位區分）
  ensureTable(ss, LOG_SHEET_NAME, LOG_HEADERS, '#8B0000', existing);
  // 待批履歷（團員自行申報 → 領袖審批）
  ensureTable(ss, LOG_REQ_SHEET_NAME, LOG_REQ_HEADERS, '#8B0000', existing);

  // 確保系統設定包含 allow_member_requests（默認 true）
  let cfgSheet = tbl('SystemConfig');
  if(cfgSheet){
    const cfgData=cfgSheet.getDataRange().getValues();
    let hasRequests=false;
    for(let i=1;i<cfgData.length;i++){ if(cfgData[i][0]==='allow_member_requests'){ hasRequests=true; break; } }
    if(!hasRequests){ cfgSheet.appendRow(['allow_member_requests','true',now(),'system']); }
  }

  const apiKey = getApiKey();
  const ui = SpreadsheetApp.getUi();
  if (ui) ui.alert('旅團 API Key（交 APP ADMIN）',
    initStatusWarningLines_().join('\n') + vercelEnvLines().join('\n') + '\n\n' + DEPLOYMENT_URL_NOTICE + '\n\n' + REGISTRATION_FORM_NOTICE +
    '\n\nVercel 功能變數全部由 APP ADMIN 設定，旅團毋須設定任何功能變數。',
    ui.ButtonSet.OK);
  Logger.log('API Key: ' + apiKey);
  return apiKey;
}

// 活動履歷（服務／活動／訓練班紀錄）—— 幼童軍活動履歷
const LOG_SHEET_NAME = '活動履歷';
const LOG_HEADERS = ['record_id','type','ymis','name','date','title','role','hours','cert_no','detail','recorder','recorded_at','updated_at'];
const LOG_TYPES = ['service','activity','training'];
// 待批履歷（團員自行申報 → 領袖審批）/ Pending log claims (member self-declare → leader approves)
const LOG_REQ_SHEET_NAME = '待批履歷';
const LOG_REQ_HEADERS = ['request_id','kind','target_record_id','type','ymis','name','date','title','role','hours','cert_no','detail','status','created_at','reviewed_by','reviewed_at','review_note'];

// ===== 新增：診斷 82 旅 SHEET 健康狀態 =====
const REQUIRED_SHEETS = [
  {name:'進度追蹤', headers:['YMIS','項目 ID','完成日期','更新時間','確認者','備註']},
  {name:'成員名單', headers:['YMIS','姓名','加入日期','支部','聯絡','小隊']},
  {name:'Users', headers:['ymis','name','email','role','password_hash','branch','can_tick','auth_by','auth_date','created_at','last_login','status','allowed_badges','squad','squad_role','force_change_password']},
  {name:'Applications', headers:['app_id','ymis','name','email','role','branch','status','applied_at','reviewed_by','reviewed_at','note']},
  {name:'Tokens', headers:['token','ymis','created_at','expires_at']},
  {name:'SystemConfig', headers:['key','value','updated_at','updated_by']},
  {name:'待批完成', headers:['request_id','ymis','name','item_id','item_name','requested_date','evidence','status','created_at','reviewed_by','reviewed_at','review_note','confirmed_date','級別']},
  {name:'其他獎章', headers:['YMIS','獎章 ID','獎章名稱','完成日期','證書編號','備註','更新時間','級別']},
  {name:'服務紀錄', headers:['record_id','YMIS','姓名','活動名稱','日期','時數','機構／地點','內容','核實領袖','狀態','備註']},
  {name:'操作紀錄', headers:['時間','操作者','操作','對象','詳情']},
  {name:'活動履歷', headers: LOG_HEADERS},
  {name:'待批履歷', headers: LOG_REQ_HEADERS}
];

function diagnoseSheets() {
  const ss = getSheet();
  if(!ss) return {success:false, error:'找不到試算表，請在 Google Sheet 內開啟 Apps Script 再執行'};
  const sheets = ss.getSheets();
  const existing = sheets.map(s=>s.getName());
  const missing = [];
  const present = [];
  const counts = {};
  sheets.forEach(s=>{
    try{
      counts[s.getName()] = {rows: s.getLastRow(), cols: s.getLastColumn()};
    }catch(e){
      counts[s.getName()] = {error: e.toString()};
    }
  });
  REQUIRED_SHEETS.forEach(req=>{
    if(existing.indexOf(req.name)>=0) present.push(req.name);
    else missing.push(req.name);
  });
  // 特別檢查 Users 成員數量
  let usersCount = 0;
  let membersCount = 0;
  try{
    const u = tbl('Users');
    if(u) usersCount = Math.max(0, u.getLastRow()-1);
  }catch(e){}
  try{
    const m = tbl('成員名單');
    if(m) membersCount = Math.max(0, m.getLastRow()-1);
  }catch(e){}
  return {
    success: true,
    spreadsheetName: ss.getName(),
    spreadsheetId: ss.getId(),
    spreadsheetUrl: ss.getUrl(),
    existing,
    missing,
    present,
    counts,
    usersCount,
    membersCount,
    allOk: missing.length===0,
    isEmpty: usersCount<=1 && membersCount<=1,
    message: missing.length===0 ? ( (usersCount<=1 ? '⚠️ 工作表齊全但 Users 只有 '+usersCount+' 人，可能是空表/被重置，請檢查是否連錯試算表' : '✅ 所有必要工作表齊全，82 系統正常') ) : '⚠️ 缺少工作表：' + missing.join('、') + '，請執行 initializeSheets() 修復'
  };
}

function getSpreadsheetInfo(){
  const ss = getSheet();
  if(!ss) return {error:'No spreadsheet'};
  return {
    name: ss.getName(),
    id: ss.getId(),
    url: ss.getUrl(),
    sheets: ss.getSheets().map(s=>({name:s.getName(), rows:s.getLastRow()}))
  };
}


function repairSheets() {
  const diag = diagnoseSheets();
  if(diag.allOk) return jsonResponse({success:true, message:'所有工作表已齊全，無需修復', diagnose:diag});
  const result = initializeSheets();
  const after = diagnoseSheets();
  return jsonResponse({success:true, before:diag, after:after, apiKey: result.apiKey, repaired: true});
}

function hashPassword(p) {
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, p, Utilities.Charset.UTF_8);
  return raw.map(function(b){return ('0' + (b & 0xFF).toString(16)).slice(-2);}).join('');
}
/*
 * PBKDF2/SHA-256: bundled @noble/hashes 1.8.0 (MIT), https://github.com/paulmillr/noble-hashes
 * Bundled to avoid a Google Apps Script service call for every KDF iteration.
 * The complete upstream licence is included below.
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
var CubPbkdf2=(()=>{var F=(t,e)=>()=>(e||t((e={exports:{}}).exports,e),e.exports);var At=F(Y=>{"use strict";Object.defineProperty(Y,"__esModule",{value:!0});Y.crypto=void 0;Y.crypto=typeof globalThis=="object"&&"crypto"in globalThis?globalThis.crypto:void 0});var N=F(f=>{"use strict";Object.defineProperty(f,"__esModule",{value:!0});f.wrapXOFConstructorWithOpts=f.wrapConstructorWithOpts=f.wrapConstructor=f.Hash=f.nextTick=f.swap32IfBE=f.byteSwapIfBE=f.swap8IfBE=f.isLE=void 0;f.isBytes=_t;f.anumber=ft;f.abytes=R;f.ahash=oe;f.aexists=ie;f.aoutput=ce;f.u8=ae;f.u32=he;f.clean=fe;f.createView=de;f.rotr=ue;f.rotl=le;f.byteSwap=ut;f.byteSwap32=St;f.bytesToHex=be;f.hexToBytes=He;f.asyncLoop=Ae;f.utf8ToBytes=lt;f.bytesToUtf8=ye;f.toBytes=Z;f.kdfInputToBytes=_e;f.concatBytes=Se;f.checkOpts=ge;f.createHasher=It;f.createOptHasher=wt;f.createXOFer=Lt;f.randomBytes=Ie;var q=At();function _t(t){return t instanceof Uint8Array||ArrayBuffer.isView(t)&&t.constructor.name==="Uint8Array"}function ft(t){if(!Number.isSafeInteger(t)||t<0)throw new Error("positive integer expected, got "+t)}function R(t,...e){if(!_t(t))throw new Error("Uint8Array expected");if(e.length>0&&!e.includes(t.length))throw new Error("Uint8Array expected of length "+e+", got length="+t.length)}function oe(t){if(typeof t!="function"||typeof t.create!="function")throw new Error("Hash should be wrapped by utils.createHasher");ft(t.outputLen),ft(t.blockLen)}function ie(t,e=!0){if(t.destroyed)throw new Error("Hash instance has been destroyed");if(e&&t.finished)throw new Error("Hash#digest() has already been called")}function ce(t,e){R(t);let s=e.outputLen;if(t.length<s)throw new Error("digestInto() expects output buffer of length at least "+s)}function ae(t){return new Uint8Array(t.buffer,t.byteOffset,t.byteLength)}function he(t){return new Uint32Array(t.buffer,t.byteOffset,Math.floor(t.byteLength/4))}function fe(...t){for(let e=0;e<t.length;e++)t[e].fill(0)}function de(t){return new DataView(t.buffer,t.byteOffset,t.byteLength)}function ue(t,e){return t<<32-e|t>>>e}function le(t,e){return t<<e|t>>>32-e>>>0}f.isLE=new Uint8Array(new Uint32Array([287454020]).buffer)[0]===68;function ut(t){return t<<24&4278190080|t<<8&16711680|t>>>8&65280|t>>>24&255}f.swap8IfBE=f.isLE?t=>t:t=>ut(t);f.byteSwapIfBE=f.swap8IfBE;function St(t){for(let e=0;e<t.length;e++)t[e]=ut(t[e]);return t}f.swap32IfBE=f.isLE?t=>t:St;var gt=typeof Uint8Array.from([]).toHex=="function"&&typeof Uint8Array.fromHex=="function",xe=Array.from({length:256},(t,e)=>e.toString(16).padStart(2,"0"));function be(t){if(R(t),gt)return t.toHex();let e="";for(let s=0;s<t.length;s++)e+=xe[t[s]];return e}var T={_0:48,_9:57,A:65,F:70,a:97,f:102};function yt(t){if(t>=T._0&&t<=T._9)return t-T._0;if(t>=T.A&&t<=T.F)return t-(T.A-10);if(t>=T.a&&t<=T.f)return t-(T.a-10)}function He(t){if(typeof t!="string")throw new Error("hex string expected, got "+typeof t);if(gt)return Uint8Array.fromHex(t);let e=t.length,s=e/2;if(e%2)throw new Error("hex string expected, got unpadded hex of length "+e);let r=new Uint8Array(s);for(let n=0,o=0;n<s;n++,o+=2){let i=yt(t.charCodeAt(o)),c=yt(t.charCodeAt(o+1));if(i===void 0||c===void 0){let u=t[o]+t[o+1];throw new Error('hex string expected, got non-hex character "'+u+'" at index '+o)}r[n]=i*16+c}return r}var pe=async()=>{};f.nextTick=pe;async function Ae(t,e,s){let r=Date.now();for(let n=0;n<t;n++){s(n);let o=Date.now()-r;o>=0&&o<e||(await(0,f.nextTick)(),r+=o)}}function lt(t){if(typeof t!="string")throw new Error("string expected");return new Uint8Array(new TextEncoder().encode(t))}function ye(t){return new TextDecoder().decode(t)}function Z(t){return typeof t=="string"&&(t=lt(t)),R(t),t}function _e(t){return typeof t=="string"&&(t=lt(t)),R(t),t}function Se(...t){let e=0;for(let r=0;r<t.length;r++){let n=t[r];R(n),e+=n.length}let s=new Uint8Array(e);for(let r=0,n=0;r<t.length;r++){let o=t[r];s.set(o,n),n+=o.length}return s}function ge(t,e){if(e!==void 0&&{}.toString.call(e)!=="[object Object]")throw new Error("options should be object or undefined");return Object.assign(t,e)}var dt=class{};f.Hash=dt;function It(t){let e=r=>t().update(Z(r)).digest(),s=t();return e.outputLen=s.outputLen,e.blockLen=s.blockLen,e.create=()=>t(),e}function wt(t){let e=(r,n)=>t(n).update(Z(r)).digest(),s=t({});return e.outputLen=s.outputLen,e.blockLen=s.blockLen,e.create=r=>t(r),e}function Lt(t){let e=(r,n)=>t(n).update(Z(r)).digest(),s=t({});return e.outputLen=s.outputLen,e.blockLen=s.blockLen,e.create=r=>t(r),e}f.wrapConstructor=It;f.wrapConstructorWithOpts=wt;f.wrapXOFConstructorWithOpts=Lt;function Ie(t=32){if(q.crypto&&typeof q.crypto.getRandomValues=="function")return q.crypto.getRandomValues(new Uint8Array(t));if(q.crypto&&typeof q.crypto.randomBytes=="function")return Uint8Array.from(q.crypto.randomBytes(t));throw new Error("crypto.getRandomValues must be defined")}});var Bt=F(P=>{"use strict";Object.defineProperty(P,"__esModule",{value:!0});P.hmac=P.HMAC=void 0;var v=N(),X=class extends v.Hash{constructor(e,s){super(),this.finished=!1,this.destroyed=!1,(0,v.ahash)(e);let r=(0,v.toBytes)(s);if(this.iHash=e.create(),typeof this.iHash.update!="function")throw new Error("Expected instance of class which extends utils.Hash");this.blockLen=this.iHash.blockLen,this.outputLen=this.iHash.outputLen;let n=this.blockLen,o=new Uint8Array(n);o.set(r.length>n?e.create().update(r).digest():r);for(let i=0;i<o.length;i++)o[i]^=54;this.iHash.update(o),this.oHash=e.create();for(let i=0;i<o.length;i++)o[i]^=106;this.oHash.update(o),(0,v.clean)(o)}update(e){return(0,v.aexists)(this),this.iHash.update(e),this}digestInto(e){(0,v.aexists)(this),(0,v.abytes)(e,this.outputLen),this.finished=!0,this.iHash.digestInto(e),this.oHash.update(e),this.oHash.digestInto(e),this.destroy()}digest(){let e=new Uint8Array(this.oHash.outputLen);return this.digestInto(e),e}_cloneInto(e){e||(e=Object.create(Object.getPrototypeOf(this),{}));let{oHash:s,iHash:r,finished:n,destroyed:o,blockLen:i,outputLen:c}=this;return e=e,e.finished=n,e.destroyed=o,e.blockLen=i,e.outputLen=c,e.oHash=s._cloneInto(e.oHash),e.iHash=r._cloneInto(e.iHash),e}clone(){return this._cloneInto()}destroy(){this.destroyed=!0,this.oHash.destroy(),this.iHash.destroy()}};P.HMAC=X;var we=(t,e,s)=>new X(t,e).update(s).digest();P.hmac=we;P.hmac.create=(t,e)=>new X(t,e)});var Ut=F($=>{"use strict";Object.defineProperty($,"__esModule",{value:!0});$.pbkdf2=Be;$.pbkdf2Async=Ve;var Le=Bt(),m=N();function Vt(t,e,s,r){(0,m.ahash)(t);let n=(0,m.checkOpts)({dkLen:32,asyncTick:10},r),{c:o,dkLen:i,asyncTick:c}=n;if((0,m.anumber)(o),(0,m.anumber)(i),(0,m.anumber)(c),o<1)throw new Error("iterations (c) should be >= 1");let u=(0,m.kdfInputToBytes)(e),b=(0,m.kdfInputToBytes)(s),H=new Uint8Array(i),h=Le.hmac.create(t,u),x=h._cloneInto().update(b);return{c:o,dkLen:i,asyncTick:c,DK:H,PRF:h,PRFSalt:x}}function mt(t,e,s,r,n){return t.destroy(),e.destroy(),r&&r.destroy(),(0,m.clean)(n),s}function Be(t,e,s,r){let{c:n,dkLen:o,DK:i,PRF:c,PRFSalt:u}=Vt(t,e,s,r),b,H=new Uint8Array(4),h=(0,m.createView)(H),x=new Uint8Array(c.outputLen);for(let p=1,S=0;S<o;p++,S+=c.outputLen){let y=i.subarray(S,S+c.outputLen);h.setInt32(0,p,!1),(b=u._cloneInto(b)).update(H).digestInto(x),y.set(x.subarray(0,y.length));for(let I=1;I<n;I++){c._cloneInto(b).update(x).digestInto(x);for(let B=0;B<y.length;B++)y[B]^=x[B]}}return mt(c,u,i,b,x)}async function Ve(t,e,s,r){let{c:n,dkLen:o,asyncTick:i,DK:c,PRF:u,PRFSalt:b}=Vt(t,e,s,r),H,h=new Uint8Array(4),x=(0,m.createView)(h),p=new Uint8Array(u.outputLen);for(let S=1,y=0;y<o;S++,y+=u.outputLen){let I=c.subarray(y,y+u.outputLen);x.setInt32(0,S,!1),(H=b._cloneInto(H)).update(h).digestInto(p),I.set(p.subarray(0,I.length)),await(0,m.asyncLoop)(n-1,i,()=>{u._cloneInto(H).update(p).digestInto(p);for(let B=0;B<I.length;B++)I[B]^=p[B]})}return mt(u,b,c,H,p)}});var kt=F(V=>{"use strict";Object.defineProperty(V,"__esModule",{value:!0});V.SHA512_IV=V.SHA384_IV=V.SHA224_IV=V.SHA256_IV=V.HashMD=void 0;V.setBigUint64=Et;V.Chi=me;V.Maj=Ue;var U=N();function Et(t,e,s,r){if(typeof t.setBigUint64=="function")return t.setBigUint64(e,s,r);let n=BigInt(32),o=BigInt(4294967295),i=Number(s>>n&o),c=Number(s&o),u=r?4:0,b=r?0:4;t.setUint32(e+u,i,r),t.setUint32(e+b,c,r)}function me(t,e,s){return t&e^~t&s}function Ue(t,e,s){return t&e^t&s^e&s}var xt=class extends U.Hash{constructor(e,s,r,n){super(),this.finished=!1,this.length=0,this.pos=0,this.destroyed=!1,this.blockLen=e,this.outputLen=s,this.padOffset=r,this.isLE=n,this.buffer=new Uint8Array(e),this.view=(0,U.createView)(this.buffer)}update(e){(0,U.aexists)(this),e=(0,U.toBytes)(e),(0,U.abytes)(e);let{view:s,buffer:r,blockLen:n}=this,o=e.length;for(let i=0;i<o;){let c=Math.min(n-this.pos,o-i);if(c===n){let u=(0,U.createView)(e);for(;n<=o-i;i+=n)this.process(u,i);continue}r.set(e.subarray(i,i+c),this.pos),this.pos+=c,i+=c,this.pos===n&&(this.process(s,0),this.pos=0)}return this.length+=e.length,this.roundClean(),this}digestInto(e){(0,U.aexists)(this),(0,U.aoutput)(e,this),this.finished=!0;let{buffer:s,view:r,blockLen:n,isLE:o}=this,{pos:i}=this;s[i++]=128,(0,U.clean)(this.buffer.subarray(i)),this.padOffset>n-i&&(this.process(r,0),i=0);for(let h=i;h<n;h++)s[h]=0;Et(r,n-8,BigInt(this.length*8),o),this.process(r,0);let c=(0,U.createView)(e),u=this.outputLen;if(u%4)throw new Error("_sha2: outputLen should be aligned to 32bit");let b=u/4,H=this.get();if(b>H.length)throw new Error("_sha2: outputLen bigger than state");for(let h=0;h<b;h++)c.setUint32(4*h,H[h],o)}digest(){let{buffer:e,outputLen:s}=this;this.digestInto(e);let r=e.slice(0,s);return this.destroy(),r}_cloneInto(e){e||(e=new this.constructor),e.set(...this.get());let{blockLen:s,buffer:r,length:n,finished:o,destroyed:i,pos:c}=this;return e.destroyed=i,e.finished=o,e.length=n,e.pos=c,n%s&&e.buffer.set(r),e}clone(){return this._cloneInto()}};V.HashMD=xt;V.SHA256_IV=Uint32Array.from([1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225]);V.SHA224_IV=Uint32Array.from([3238371032,914150663,812702999,4144912697,4290775857,1750603025,1694076839,3204075428]);V.SHA384_IV=Uint32Array.from([3418070365,3238371032,1654270250,914150663,2438529370,812702999,355462360,4144912697,1731405415,4290775857,2394180231,1750603025,3675008525,1694076839,1203062813,3204075428]);V.SHA512_IV=Uint32Array.from([1779033703,4089235720,3144134277,2227873595,1013904242,4271175723,2773480762,1595750129,1359893119,2917565137,2600822924,725511199,528734635,4215389547,1541459225,327033209])});var $t=F(d=>{"use strict";Object.defineProperty(d,"__esModule",{value:!0});d.toBig=d.shrSL=d.shrSH=d.rotrSL=d.rotrSH=d.rotrBL=d.rotrBH=d.rotr32L=d.rotr32H=d.rotlSL=d.rotlSH=d.rotlBL=d.rotlBH=d.add5L=d.add5H=d.add4L=d.add4H=d.add3L=d.add3H=void 0;d.add=Nt;d.fromBig=Ht;d.split=Ct;var tt=BigInt(2**32-1),bt=BigInt(32);function Ht(t,e=!1){return e?{h:Number(t&tt),l:Number(t>>bt&tt)}:{h:Number(t>>bt&tt)|0,l:Number(t&tt)|0}}function Ct(t,e=!1){let s=t.length,r=new Uint32Array(s),n=new Uint32Array(s);for(let o=0;o<s;o++){let{h:i,l:c}=Ht(t[o],e);[r[o],n[o]]=[i,c]}return[r,n]}var Ft=(t,e)=>BigInt(t>>>0)<<bt|BigInt(e>>>0);d.toBig=Ft;var Tt=(t,e,s)=>t>>>s;d.shrSH=Tt;var Dt=(t,e,s)=>t<<32-s|e>>>s;d.shrSL=Dt;var Ot=(t,e,s)=>t>>>s|e<<32-s;d.rotrSH=Ot;var Gt=(t,e,s)=>t<<32-s|e>>>s;d.rotrSL=Gt;var Mt=(t,e,s)=>t<<64-s|e>>>s-32;d.rotrBH=Mt;var jt=(t,e,s)=>t>>>s-32|e<<64-s;d.rotrBL=jt;var vt=(t,e)=>e;d.rotr32H=vt;var Pt=(t,e)=>t;d.rotr32L=Pt;var Wt=(t,e,s)=>t<<s|e>>>32-s;d.rotlSH=Wt;var qt=(t,e,s)=>e<<s|t>>>32-s;d.rotlSL=qt;var Rt=(t,e,s)=>e<<s-32|t>>>64-s;d.rotlBH=Rt;var Kt=(t,e,s)=>t<<s-32|e>>>64-s;d.rotlBL=Kt;function Nt(t,e,s,r){let n=(e>>>0)+(r>>>0);return{h:t+s+(n/2**32|0)|0,l:n|0}}var Xt=(t,e,s)=>(t>>>0)+(e>>>0)+(s>>>0);d.add3L=Xt;var Jt=(t,e,s,r)=>e+s+r+(t/2**32|0)|0;d.add3H=Jt;var zt=(t,e,s,r)=>(t>>>0)+(e>>>0)+(s>>>0)+(r>>>0);d.add4L=zt;var Qt=(t,e,s,r,n)=>e+s+r+n+(t/2**32|0)|0;d.add4H=Qt;var Yt=(t,e,s,r,n)=>(t>>>0)+(e>>>0)+(s>>>0)+(r>>>0)+(n>>>0);d.add5L=Yt;var Zt=(t,e,s,r,n,o)=>e+s+r+n+o+(t/2**32|0)|0;d.add5H=Zt;var Ee={fromBig:Ht,split:Ct,toBig:Ft,shrSH:Tt,shrSL:Dt,rotrSH:Ot,rotrSL:Gt,rotrBH:Mt,rotrBL:jt,rotr32H:vt,rotr32L:Pt,rotlSH:Wt,rotlSL:qt,rotlBH:Rt,rotlBL:Kt,add:Nt,add3L:Xt,add3H:Jt,add4L:zt,add4H:Qt,add5H:Zt,add5L:Yt};d.default=Ee});var ee=F(A=>{"use strict";Object.defineProperty(A,"__esModule",{value:!0});A.sha512_224=A.sha512_256=A.sha384=A.sha512=A.sha224=A.sha256=A.SHA512_256=A.SHA512_224=A.SHA384=A.SHA512=A.SHA224=A.SHA256=void 0;var a=kt(),l=$t(),g=N(),ke=Uint32Array.from([1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298]),G=new Uint32Array(64),J=class extends a.HashMD{constructor(e=32){super(64,e,8,!1),this.A=a.SHA256_IV[0]|0,this.B=a.SHA256_IV[1]|0,this.C=a.SHA256_IV[2]|0,this.D=a.SHA256_IV[3]|0,this.E=a.SHA256_IV[4]|0,this.F=a.SHA256_IV[5]|0,this.G=a.SHA256_IV[6]|0,this.H=a.SHA256_IV[7]|0}get(){let{A:e,B:s,C:r,D:n,E:o,F:i,G:c,H:u}=this;return[e,s,r,n,o,i,c,u]}set(e,s,r,n,o,i,c,u){this.A=e|0,this.B=s|0,this.C=r|0,this.D=n|0,this.E=o|0,this.F=i|0,this.G=c|0,this.H=u|0}process(e,s){for(let h=0;h<16;h++,s+=4)G[h]=e.getUint32(s,!1);for(let h=16;h<64;h++){let x=G[h-15],p=G[h-2],S=(0,g.rotr)(x,7)^(0,g.rotr)(x,18)^x>>>3,y=(0,g.rotr)(p,17)^(0,g.rotr)(p,19)^p>>>10;G[h]=y+G[h-7]+S+G[h-16]|0}let{A:r,B:n,C:o,D:i,E:c,F:u,G:b,H}=this;for(let h=0;h<64;h++){let x=(0,g.rotr)(c,6)^(0,g.rotr)(c,11)^(0,g.rotr)(c,25),p=H+x+(0,a.Chi)(c,u,b)+ke[h]+G[h]|0,y=((0,g.rotr)(r,2)^(0,g.rotr)(r,13)^(0,g.rotr)(r,22))+(0,a.Maj)(r,n,o)|0;H=b,b=u,u=c,c=i+p|0,i=o,o=n,n=r,r=p+y|0}r=r+this.A|0,n=n+this.B|0,o=o+this.C|0,i=i+this.D|0,c=c+this.E|0,u=u+this.F|0,b=b+this.G|0,H=H+this.H|0,this.set(r,n,o,i,c,u,b,H)}roundClean(){(0,g.clean)(G)}destroy(){this.set(0,0,0,0,0,0,0,0),(0,g.clean)(this.buffer)}};A.SHA256=J;var et=class extends J{constructor(){super(28),this.A=a.SHA224_IV[0]|0,this.B=a.SHA224_IV[1]|0,this.C=a.SHA224_IV[2]|0,this.D=a.SHA224_IV[3]|0,this.E=a.SHA224_IV[4]|0,this.F=a.SHA224_IV[5]|0,this.G=a.SHA224_IV[6]|0,this.H=a.SHA224_IV[7]|0}};A.SHA224=et;var te=l.split(["0x428a2f98d728ae22","0x7137449123ef65cd","0xb5c0fbcfec4d3b2f","0xe9b5dba58189dbbc","0x3956c25bf348b538","0x59f111f1b605d019","0x923f82a4af194f9b","0xab1c5ed5da6d8118","0xd807aa98a3030242","0x12835b0145706fbe","0x243185be4ee4b28c","0x550c7dc3d5ffb4e2","0x72be5d74f27b896f","0x80deb1fe3b1696b1","0x9bdc06a725c71235","0xc19bf174cf692694","0xe49b69c19ef14ad2","0xefbe4786384f25e3","0x0fc19dc68b8cd5b5","0x240ca1cc77ac9c65","0x2de92c6f592b0275","0x4a7484aa6ea6e483","0x5cb0a9dcbd41fbd4","0x76f988da831153b5","0x983e5152ee66dfab","0xa831c66d2db43210","0xb00327c898fb213f","0xbf597fc7beef0ee4","0xc6e00bf33da88fc2","0xd5a79147930aa725","0x06ca6351e003826f","0x142929670a0e6e70","0x27b70a8546d22ffc","0x2e1b21385c26c926","0x4d2c6dfc5ac42aed","0x53380d139d95b3df","0x650a73548baf63de","0x766a0abb3c77b2a8","0x81c2c92e47edaee6","0x92722c851482353b","0xa2bfe8a14cf10364","0xa81a664bbc423001","0xc24b8b70d0f89791","0xc76c51a30654be30","0xd192e819d6ef5218","0xd69906245565a910","0xf40e35855771202a","0x106aa07032bbd1b8","0x19a4c116b8d2d0c8","0x1e376c085141ab53","0x2748774cdf8eeb99","0x34b0bcb5e19b48a8","0x391c0cb3c5c95a63","0x4ed8aa4ae3418acb","0x5b9cca4f7763e373","0x682e6ff3d6b2b8a3","0x748f82ee5defb2fc","0x78a5636f43172f60","0x84c87814a1f0ab72","0x8cc702081a6439ec","0x90befffa23631e28","0xa4506cebde82bde9","0xbef9a3f7b2c67915","0xc67178f2e372532b","0xca273eceea26619c","0xd186b8c721c0c207","0xeada7dd6cde0eb1e","0xf57d4f7fee6ed178","0x06f067aa72176fba","0x0a637dc5a2c898a6","0x113f9804bef90dae","0x1b710b35131c471b","0x28db77f523047d84","0x32caab7b40c72493","0x3c9ebe0a15c9bebc","0x431d67c49c100d4c","0x4cc5d4becb3e42b6","0x597f299cfc657e2a","0x5fcb6fab3ad6faec","0x6c44198c4a475817"].map(t=>BigInt(t))),Ce=te[0],Fe=te[1],M=new Uint32Array(80),j=new Uint32Array(80),W=class extends a.HashMD{constructor(e=64){super(128,e,16,!1),this.Ah=a.SHA512_IV[0]|0,this.Al=a.SHA512_IV[1]|0,this.Bh=a.SHA512_IV[2]|0,this.Bl=a.SHA512_IV[3]|0,this.Ch=a.SHA512_IV[4]|0,this.Cl=a.SHA512_IV[5]|0,this.Dh=a.SHA512_IV[6]|0,this.Dl=a.SHA512_IV[7]|0,this.Eh=a.SHA512_IV[8]|0,this.El=a.SHA512_IV[9]|0,this.Fh=a.SHA512_IV[10]|0,this.Fl=a.SHA512_IV[11]|0,this.Gh=a.SHA512_IV[12]|0,this.Gl=a.SHA512_IV[13]|0,this.Hh=a.SHA512_IV[14]|0,this.Hl=a.SHA512_IV[15]|0}get(){let{Ah:e,Al:s,Bh:r,Bl:n,Ch:o,Cl:i,Dh:c,Dl:u,Eh:b,El:H,Fh:h,Fl:x,Gh:p,Gl:S,Hh:y,Hl:I}=this;return[e,s,r,n,o,i,c,u,b,H,h,x,p,S,y,I]}set(e,s,r,n,o,i,c,u,b,H,h,x,p,S,y,I){this.Ah=e|0,this.Al=s|0,this.Bh=r|0,this.Bl=n|0,this.Ch=o|0,this.Cl=i|0,this.Dh=c|0,this.Dl=u|0,this.Eh=b|0,this.El=H|0,this.Fh=h|0,this.Fl=x|0,this.Gh=p|0,this.Gl=S|0,this.Hh=y|0,this.Hl=I|0}process(e,s){for(let _=0;_<16;_++,s+=4)M[_]=e.getUint32(s),j[_]=e.getUint32(s+=4);for(let _=16;_<80;_++){let D=M[_-15]|0,O=j[_-15]|0,it=l.rotrSH(D,O,1)^l.rotrSH(D,O,8)^l.shrSH(D,O,7),ct=l.rotrSL(D,O,1)^l.rotrSL(D,O,8)^l.shrSL(D,O,7),k=M[_-2]|0,C=j[_-2]|0,z=l.rotrSH(k,C,19)^l.rotrBH(k,C,61)^l.shrSH(k,C,6),at=l.rotrSL(k,C,19)^l.rotrBL(k,C,61)^l.shrSL(k,C,6),Q=l.add4L(ct,at,j[_-7],j[_-16]),ht=l.add4H(Q,it,z,M[_-7],M[_-16]);M[_]=ht|0,j[_]=Q|0}let{Ah:r,Al:n,Bh:o,Bl:i,Ch:c,Cl:u,Dh:b,Dl:H,Eh:h,El:x,Fh:p,Fl:S,Gh:y,Gl:I,Hh:B,Hl:K}=this;for(let _=0;_<80;_++){let D=l.rotrSH(h,x,14)^l.rotrSH(h,x,18)^l.rotrBH(h,x,41),O=l.rotrSL(h,x,14)^l.rotrSL(h,x,18)^l.rotrBL(h,x,41),it=h&p^~h&y,ct=x&S^~x&I,k=l.add5L(K,O,ct,Fe[_],j[_]),C=l.add5H(k,B,D,it,Ce[_],M[_]),z=k|0,at=l.rotrSH(r,n,28)^l.rotrBH(r,n,34)^l.rotrBH(r,n,39),Q=l.rotrSL(r,n,28)^l.rotrBL(r,n,34)^l.rotrBL(r,n,39),ht=r&o^r&c^o&c,ne=n&i^n&u^i&u;B=y|0,K=I|0,y=p|0,I=S|0,p=h|0,S=x|0,{h,l:x}=l.add(b|0,H|0,C|0,z|0),b=c|0,H=u|0,c=o|0,u=i|0,o=r|0,i=n|0;let pt=l.add3L(z,Q,ne);r=l.add3H(pt,C,at,ht),n=pt|0}({h:r,l:n}=l.add(this.Ah|0,this.Al|0,r|0,n|0)),{h:o,l:i}=l.add(this.Bh|0,this.Bl|0,o|0,i|0),{h:c,l:u}=l.add(this.Ch|0,this.Cl|0,c|0,u|0),{h:b,l:H}=l.add(this.Dh|0,this.Dl|0,b|0,H|0),{h,l:x}=l.add(this.Eh|0,this.El|0,h|0,x|0),{h:p,l:S}=l.add(this.Fh|0,this.Fl|0,p|0,S|0),{h:y,l:I}=l.add(this.Gh|0,this.Gl|0,y|0,I|0),{h:B,l:K}=l.add(this.Hh|0,this.Hl|0,B|0,K|0),this.set(r,n,o,i,c,u,b,H,h,x,p,S,y,I,B,K)}roundClean(){(0,g.clean)(M,j)}destroy(){(0,g.clean)(this.buffer),this.set(0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)}};A.SHA512=W;var st=class extends W{constructor(){super(48),this.Ah=a.SHA384_IV[0]|0,this.Al=a.SHA384_IV[1]|0,this.Bh=a.SHA384_IV[2]|0,this.Bl=a.SHA384_IV[3]|0,this.Ch=a.SHA384_IV[4]|0,this.Cl=a.SHA384_IV[5]|0,this.Dh=a.SHA384_IV[6]|0,this.Dl=a.SHA384_IV[7]|0,this.Eh=a.SHA384_IV[8]|0,this.El=a.SHA384_IV[9]|0,this.Fh=a.SHA384_IV[10]|0,this.Fl=a.SHA384_IV[11]|0,this.Gh=a.SHA384_IV[12]|0,this.Gl=a.SHA384_IV[13]|0,this.Hh=a.SHA384_IV[14]|0,this.Hl=a.SHA384_IV[15]|0}};A.SHA384=st;var w=Uint32Array.from([2352822216,424955298,1944164710,2312950998,502970286,855612546,1738396948,1479516111,258812777,2077511080,2011393907,79989058,1067287976,1780299464,286451373,2446758561]),L=Uint32Array.from([573645204,4230739756,2673172387,3360449730,596883563,1867755857,2520282905,1497426621,2519219938,2827943907,3193839141,1401305490,721525244,746961066,246885852,2177182882]),rt=class extends W{constructor(){super(28),this.Ah=w[0]|0,this.Al=w[1]|0,this.Bh=w[2]|0,this.Bl=w[3]|0,this.Ch=w[4]|0,this.Cl=w[5]|0,this.Dh=w[6]|0,this.Dl=w[7]|0,this.Eh=w[8]|0,this.El=w[9]|0,this.Fh=w[10]|0,this.Fl=w[11]|0,this.Gh=w[12]|0,this.Gl=w[13]|0,this.Hh=w[14]|0,this.Hl=w[15]|0}};A.SHA512_224=rt;var nt=class extends W{constructor(){super(32),this.Ah=L[0]|0,this.Al=L[1]|0,this.Bh=L[2]|0,this.Bl=L[3]|0,this.Ch=L[4]|0,this.Cl=L[5]|0,this.Dh=L[6]|0,this.Dl=L[7]|0,this.Eh=L[8]|0,this.El=L[9]|0,this.Fh=L[10]|0,this.Fl=L[11]|0,this.Gh=L[12]|0,this.Gl=L[13]|0,this.Hh=L[14]|0,this.Hl=L[15]|0}};A.SHA512_256=nt;A.sha256=(0,g.createHasher)(()=>new J);A.sha224=(0,g.createHasher)(()=>new et);A.sha512=(0,g.createHasher)(()=>new W);A.sha384=(0,g.createHasher)(()=>new st);A.sha512_256=(0,g.createHasher)(()=>new nt);A.sha512_224=(0,g.createHasher)(()=>new rt)});var se=F(E=>{"use strict";Object.defineProperty(E,"__esModule",{value:!0});E.sha224=E.SHA224=E.sha256=E.SHA256=void 0;var ot=ee();E.SHA256=ot.SHA256;E.sha256=ot.sha256;E.SHA224=ot.SHA224;E.sha224=ot.sha224});var Oe=F(re=>{var{pbkdf2:Te}=Ut(),{sha256:De}=se();re.derive=(t,e,s)=>Te(De,Uint8Array.from(t,r=>r&255),Uint8Array.from(e,r=>r&255),{c:s,dkLen:32})});return Oe();})();
/*! Bundled license information:

@noble/hashes/utils.js:
  (*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) *)
*/

// PBKDF2-HMAC-SHA256, one 32-byte block; hashes are stored in the existing column.
// 迭代次數刻意維持在低水平：本系統只保護旅團進度（無敏感個人資料），而密碼政策本身是 4–8 位，
// 再高的迭代次數既擋不到離線爆破，卻會令 Apps Script 登入長時間佔用執行配額（曾出現登入逾時）。
// 雜湊字串內記錄了建立時的次數，所以舊的 120000 次雜湊照樣可以驗證，用戶毋須重設密碼。
const PBKDF2_ITERATIONS=10000;
// 帳號不存在／未設密碼時仍跑一次同等成本的 KDF（避免以回應時間探測帳號）；此值不對應任何密碼。
const DUMMY_PASSWORD_HASH='pbkdf2$10000$00000000000000000000000000000000$2dd555d0a6332d090565bfd00b1de43947d66e4efbdd1bde8fed3856983d1966';
function hexBytes_(hex){ const out=[]; for(let i=0;i<hex.length;i+=2) out.push(parseInt(hex.slice(i,i+2),16)); return out; }
function pbkdf2HmacSha256_(password,salt,iterations){
  const key=Utilities.newBlob(String(password)).getBytes();
  return toHex(CubPbkdf2.derive(key,salt,iterations));
}
function isLegacyPasswordHash_(hash){return /^[0-9a-f]{64}$/i.test(String(hash||''));}
// 讀出雜湊字串內記錄的迭代次數（非 PBKDF2 格式回 0）。
function passwordHashIterations_(hash){
  const m=/^pbkdf2\$(\d{3,7})\$[0-9a-f]{32}\$[0-9a-f]{64}$/i.exec(String(hash||''));
  return m?Number(m[1]):0;
}
function isPasswordHash_(hash){
  if(isLegacyPasswordHash_(hash)) return true;
  // 接受任何由本程式寫出的迭代次數（現行 10000，舊版 120000），下限 1000 只為擋走垃圾值。
  // 驗證時一律採用字串內記錄的次數，所以下調預設值不會令既有密碼失效。
  const iterations=passwordHashIterations_(hash);
  return iterations>=1000 && iterations<=1000000;
}
function hashPasswordV2(password){
  // Two UUIDs provide independent random bits; hash to remove fixed UUID version bits.
  const salt=sha256Hex(Utilities.getUuid()+Utilities.getUuid()).slice(0,32);
  return 'pbkdf2$'+PBKDF2_ITERATIONS+'$'+salt+'$'+pbkdf2HmacSha256_(password,hexBytes_(salt),PBKDF2_ITERATIONS);
}
function verifyPassword(password,stored){
  stored=String(stored||'');
  if(isLegacyPasswordHash_(stored)) return safeEqualText(hashPassword(String(password||'')),stored.toLowerCase());
  if(!isPasswordHash_(stored)) return false;
  const parts=stored.split('$');
  return safeEqualText(pbkdf2HmacSha256_(String(password||''),hexBytes_(parts[2]),Number(parts[1])),parts[3].toLowerCase());
}
function generateToken(){ return Utilities.getUuid().replace(/-/g,'') + Date.now().toString(36); }
function now(){ return Utilities.formatDate(new Date(), 'Asia/Hong_Kong', 'yyyy-MM-dd HH:mm:ss'); }
function formatDate(d){ if(!d) return ''; if(d instanceof Date) return Utilities.formatDate(d,'Asia/Hong_Kong','yyyy-MM-dd'); return d.toString().split(' ')[0]; }
function jsonResponse(obj){ return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

// 活動履歷（服務／活動／訓練班紀錄）—— 幼童軍活動履歷
// 活動履歷／待批履歷常數已移至檔首（REQUIRED_SHEETS 需要引用）
function safeSheetText(v,maxLen){
  let text=String(v||'').trim().substring(0,maxLen||200);
  if(/^[=+\-@]/.test(text)) text="'"+text;
  return text;
}

const ROLE_HIERARCHY = { 'super_admin':100,'admin':80,'group_leader':60,'branch_leader':40,'member':0 };
const CAN_TICK_ROLES = ['admin','group_leader','branch_leader','super_admin'];
const CAN_MANAGE_ROLES = {
  'super_admin': ['admin','group_leader','branch_leader','member'],
  'admin': ['group_leader','branch_leader','member'],
  'group_leader': ['branch_leader','member'],
  'branch_leader': ['member']
};
// 勾選權限：角色本身可勾選，或該帳戶在 Users 表「can_tick」欄被個別授權
// （管理員在「用戶管理」按「授權勾選」）。
// - 傳入字串＝角色（舊呼叫相容，只睇角色）
// - 傳入用戶物件（getUser／login 回傳）＝角色 或 can_tick===true
// 之前所有寫入閘門都只睇角色，令「授權勾選」對 member 帳戶完全無效（用戶回報：
// 「權限已設定為可勾選但仍不能更新進度」）。
function canUserTick(r){
  if(r && typeof r==='object') return CAN_TICK_ROLES.indexOf(String(r.role||''))>=0 || r.can_tick===true;
  return CAN_TICK_ROLES.indexOf(String(r||''))>=0;
}
function getRoleLevel(r){ return ROLE_HIERARCHY[r]||0; }
function canManageRole(m,t){ return (CAN_MANAGE_ROLES[m]||[]).indexOf(t)>=0; }
function canManageUser(manager,targetRole){ return manager && (manager.role==='super_admin' || canManageRole(manager.role,targetRole)); }
// 領袖免 YMIS（用電郵登入）—— 為領袖帳戶自動編配內部唯一 L 編號（只做 Users 表鍵值，不會向領袖展示為 YMIS）
// 改為順序編配（L0001、L0002…），掃描 Users 與 Applications 取最大編號 +1，避免重覆／跳號。
function generateLeaderId(){ return getNextLeaderId(); }
function getNextLeaderId(){
  let maxNum=0;
  const t=getUsersTable(); // 全表掃描（包括已停用），L 編號永不重用
  if(t){
    for(let i=0;i<t.list.length;i++){
      const m=t.list[i].ymis.match(/^L(\d+)$/i);
      if(m){ const n=parseInt(m[1],10); if(n>maxNum) maxNum=n; }
    }
  }
  const aSheet=tbl('Applications');
  if(aSheet){
    const data=aSheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      const y=String(data[i][1]||'').trim();
      const m=y.match(/^L(\d+)$/i);
      if(m){ const n=parseInt(m[1],10); if(n>maxNum) maxNum=n; }
    }
  }
  return 'L'+String(maxNum+1).padStart(4,'0');
}
// 旅長鎖死一位的統一提示（顯示現任旅長姓名，不外洩內部 L 編號）
function gslLockMsg(name){
  return '旅長只能有一位，全團已有現任旅長（'+(name||'現任旅長')+'）。如需更換，請先將現任旅長轉為其他角色。';
}
// 旅長全團只可有一位 —— 取現任在職旅長（可排除指定 YMIS；換人流程：先將現任轉為其他角色，再升新人）
// 改用 getUsersTable（表頭解析＋status 空白視為 active）
function findActiveGroupLeader(excludeYmis){
  const t=getUsersTable();
  if(!t) return null;
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.ymis!==String(excludeYmis||'') && r.role==='group_leader' && isActiveStatus(r.status)){
      return {ymis:r.ymis, name:r.name};
    }
  }
  return null;
}
// 檢測全團是否有狀態為 active 的旅長 —— 無指定排除（等同現任旅長查詢）
function getActiveGroupLeader(){ return findActiveGroupLeader(''); }

// ：公開申請入口只接受 member / branch_leader（按幼童軍角色權限）
// 旅長／管理員必須由現任管理層在「用戶管理」直接開立，不可自行申請。
const VALID_ROLES = ['admin','group_leader','branch_leader','member'];
const VALID_SQUAD_ROLES = ['member','sixer','vice_captain'];
const APPLY_ROLES = ['member','branch_leader'];
function normalizeSquadRole(value){
  const raw=String(value===undefined||value===null?'':value).trim();
  if(!raw) return 'member';
  const role=raw.toLowerCase();
  if(role==='member'||raw==='隊員') return 'member';
  if(role==='sixer'||raw==='隊長') return 'sixer';
  if(role==='vice_captain'||raw==='副隊長') return 'vice_captain';
  return role;
}
// 申請批核後初始臨時密碼統一預設 1234（首次登入強制更改）。
function generateTemporaryPassword(){ return DEFAULT_TEMP_PASSWORD; }

// ===== 初始化 =====
function initializeSheets() {
  const ss = getSheet();
  const X = sheetMap(ss);                       // 一次拎齊現有工作表：唔再逐個查（省 API 來回）

  // 進度追蹤（舊表缺欄就補）
  const pSheet = ensureTable(ss, '進度追蹤', ['YMIS','項目 ID','完成日期','更新時間','確認者','備註'], null, X);
  if (pSheet.getLastColumn() < 6) {
    if (!pSheet.getRange(1,5).getValue()) pSheet.getRange(1,5).setValue('確認者');
    if (!pSheet.getRange(1,6).getValue()) pSheet.getRange(1,6).setValue('備註');
  }

  ensureTable(ss, '成員名單', ['YMIS','姓名','加入日期','支部','聯絡','小隊'], null, X);

  // Users：第一次建表時順手開預設管理員；舊表缺欄就補上
  const usersNew = !X['Users'];
  const uSheet = ensureTable(ss, 'Users', USER_HEADERS, null, X);
  if (usersNew) {
    uSheet.getRange(2,1,1,13).setValues([[ADMIN_YMIS, ADMIN_NAME, ADMIN_EMAIL, 'admin', hashPasswordV2(ADMIN_PASS),
      'b4', true, 'system', now(), now(), '', 'active', '*']]);
    uSheet.getRange(1,16).setValue('force_change_password');
    uSheet.getRange(2,16).setValue(true);       // 首次登入強制改密
  } else {
    const lack = 16 - uSheet.getLastColumn();
    if (lack > 0) uSheet.getRange(1, uSheet.getLastColumn() + 1, 1, lack)
      .setValues([['allowed_badges','squad','squad_role','force_change_password'].slice(4 - lack)]);
  }
  ensureTable(ss, 'Applications', ['app_id','ymis','name','email','role','branch','status','applied_at','reviewed_by','reviewed_at','note'], null, X);
  ensureTable(ss, 'Tokens', ['token','ymis','created_at','expires_at'], null, X);
  // 領袖忘記密碼：新建 Sheet 一併建立「密碼重設」表；舊 Sheet 由 getPasswordResetSheet() 即用即補，
  // 所以今次更新毋須重跑 initializeSheets()。
  ensureTable(ss, PWD_RESET_SHEET, PWD_RESET_HEADERS, null, X);

  const cfgNew = !X['SystemConfig'];
  const cfgSheet = ensureTable(ss, 'SystemConfig', ['key','value','updated_at','updated_by'], null, X);
  if (cfgNew) {                                 // 只有第一次建表才寫入預設值
    cfgSheet.appendRow(['login_mode','standalone',now(),'system']);
    cfgSheet.appendRow(['admin_email',ADMIN_EMAIL,now(),'system']);
  }
  ensureTable(ss, '待批完成', ['request_id','ymis','name','item_id','item_name','requested_date','evidence','status','created_at','reviewed_by','reviewed_at','review_note','confirmed_date','級別'], null, X);
  // 其他獎章：col8「級別」= E／I／A（初／中／高級）；舊列留空 = 整枚徽章。
  // 同一成員同一徽章可有多列（每級一列），upsert 鍵為 (YMIS, 獎章 ID, 級別)。
  ensureTable(ss, '其他獎章', ['YMIS','獎章 ID','獎章名稱','完成日期','證書編號','備註','更新時間','級別'], null, X);
  ensureTable(ss, '服務紀錄', ['record_id','YMIS','姓名','活動名稱','日期','時數','機構／地點','內容','核實領袖','狀態','備註'], '#2E7D32', X);
  ensureTable(ss, '操作紀錄', ['時間','操作者','操作','對象','詳情'], null, X);
  ensureTable(ss, LOG_SHEET_NAME, LOG_HEADERS, null, X);
  ensureTable(ss, LOG_REQ_SHEET_NAME, LOG_REQ_HEADERS, null, X);   // 待批履歷

  const apiKey = getApiKey();
  setConfigDefaults(cfgSheet);                  // allow_member_requests／view_others／progress_scope 等預設值
  // 只有所有補表及預設值步驟完成後，才記錄最新初始化版本；只貼新 Code.gs 不會被誤當完成。
  PropertiesService.getScriptProperties().setProperty(CUB_GS_INITIALIZED_PROP,CUB_GS_VERSION);
  // ALLOW_LOCAL_LOGIN 故意不在初始化時寫入；未設定本身就代表開啟。
  try{
    const ui=SpreadsheetApp.getUi();
    if(ui){
      // 生成 API Key 不需要旅團編號；由用戶在 ADMIN FORM 填寫，不新增 GS 設定步驟。
      ui.alert('✅ 初始化完成（GS ' + CUB_GS_VERSION + '）！\n\n' + INIT_DONE_LINES + '\n\n' +
        'ℹ️ 這個動作就是唯一的「更新」步驟：重跑只會補建缺少的表／欄，不會刪改既有資料，亦不會更換 API Key。\n\n' +
        '🔑 旅團 API Key 資料（交 APP ADMIN，請妥善保管）：\n' + vercelEnvLines().join('\n') + '\n\n' + DEPLOYMENT_URL_NOTICE + '\n\n' + REGISTRATION_FORM_NOTICE + '\n\nAPI Key 隨時再睇：選單「🔗 旅系統 → 🔑 顯示 API KEY（交 ADMIN）」');
    }
  }catch(e){}
  return {success:true,apiKey:apiKey,troopId:getTroopId(),troopName:getTroopName(),gsVersion:CUB_GS_VERSION,initializedGsVersion:CUB_GS_VERSION,gsInitializationCurrent:true};
}

// ===== 用戶查詢 =====
// 以「表頭名稱」解析 Users 表（人手調動欄位亦不會讀錯欄）；status 空白視為 active（舊資料相容）。
// Read the Users sheet by header names (robust to column re-ordering); blank status counts as active.
const USER_DEFAULT_COLS = {ymis:0,name:1,email:2,role:3,password_hash:4,branch:5,can_tick:6,auth_by:7,auth_date:8,created_at:9,last_login:10,status:11,allowed_badges:12,squad:13,squad_role:14,force_change_password:15};
function isActiveStatus(v){ return String(v===undefined||v===null?'':v).trim().toLowerCase()!=='inactive'; }
function getUsersTable(){
  const sheet=tbl('Users');
  if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  if(data.length<2) return {sheet:sheet,data:data,col:Object.assign({},USER_DEFAULT_COLS),list:[]};
  const headers=data[0].map(function(h){return String(h===undefined||h===null?'':h).trim().toLowerCase();});
  const hasSquadRole=headers.indexOf('squad_role')>=0;
  const col={};
  Object.keys(USER_DEFAULT_COLS).forEach(function(k){ const i=headers.indexOf(k); col[k]=i>=0?i:USER_DEFAULT_COLS[k]; });
  const list=[];
  for(let r=1;r<data.length;r++){
    const ymisRaw=data[r][col.ymis];
    if(ymisRaw===undefined||ymisRaw===null||String(ymisRaw).trim()==='') continue;
    const statusRaw=String(data[r][col.status]===undefined||data[r][col.status]===null?'':data[r][col.status]).trim().toLowerCase();
    list.push({
      rowIndex:r+1,
      ymis:String(ymisRaw).trim(),
      name:String(data[r][col.name]||''),
      email:String(data[r][col.email]||'').trim(),
      role:String(data[r][col.role]||'').trim()||'member',
      password_hash:String(data[r][col.password_hash]||''),
      branch:String(data[r][col.branch]||''),
      can_tick:data[r][col.can_tick]===true||String(data[r][col.can_tick]).toUpperCase()==='TRUE',
      allowed_badges:String(data[r][col.allowed_badges]||''),
      squad:String(data[r][col.squad]||''),
      squad_role:hasSquadRole?String(data[r][col.squad_role]||'member'):'member',
      status:statusRaw||'active',
      force_change_password:data[r][col.force_change_password]===true||String(data[r][col.force_change_password]).toUpperCase()==='TRUE'
    });
  }
  return {sheet:sheet,data:data,col:col,list:list};
}
// 全表（任何狀態）尋找 YMIS／Email —— 唯一性檢查不會漏掉已停用帳號。
// 若舊資料存在重複列（一 inactive 一 active），優先回傳 active 列（重設密碼等操作寫入正確的列）。
function findUserRowByYmis(t,ymis){
  if(!t||!ymis) return null;
  const target=String(ymis).trim();
  let firstMatch=null;
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.ymis===target){ if(isActiveStatus(r.status)) return r; if(!firstMatch) firstMatch=r; }
  }
  return firstMatch;
}
function findUserRowByEmail(t,email){
  if(!t||!email) return null;
  const target=String(email).trim().toLowerCase();
  let firstMatch=null;
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.email && r.email.toLowerCase()===target){ if(isActiveStatus(r.status)) return r; if(!firstMatch) firstMatch=r; }
  }
  return firstMatch;
}
// 唯一性檢查共用 —— 回傳錯誤訊息（null = 沒有重複）。同一 YMIS／Email 不可開第二個帳號（包括已停用）。
function findDuplicateAccountError(ymis,email){
  const t=getUsersTable(); if(!t) return null;
  const dupY=findUserRowByYmis(t,ymis);
  if(dupY){
    return isActiveStatus(dupY.status)
      ? 'YMIS 已註冊，不可用同一 YMIS 開另一個帳號'
      : '此 YMIS 曾開立帳號（現已停用）。請在用戶管理按「🔄 重新啟用」該帳號，或改用其他 YMIS';
  }
  const dupE=findUserRowByEmail(t,email);
  if(dupE){
    return isActiveStatus(dupE.status)
      ? 'Email 已註冊，不可用同一 Email 開另一個帳號'
      : '此 Email 曾開立帳號（現已停用）。請在用戶管理按「🔄 重新啟用」該帳號，或改用其他 Email';
  }
  return null;
}
// 確保 Users 表齊備標準表頭（缺的自動補在最右；開戶時 status 等欄位不會寫進不存在的欄）
function ensureUserHeaders(uSheet){
  let headers=uSheet.getRange(1,1,1,Math.max(uSheet.getLastColumn(),1)).getValues()[0].map(function(h){return String(h===undefined||h===null?'':h).trim();});
  Object.keys(USER_DEFAULT_COLS).forEach(function(name){
    if(headers.indexOf(name)<0){ headers.push(name); uSheet.getRange(1,headers.length).setValue(name); }
  });
  return headers;
}
// 在「成員名單」尋找指定 YMIS（回傳 {rowIndex,name,email,squad} 或 null）
function findMemberListRow(ymis){
  const mSheet=tbl('成員名單');
  if(!mSheet||!ymis) return null;
  const md=mSheet.getDataRange().getValues();
  const target=String(ymis).trim();
  for(let i=1;i<md.length;i++){
    if(md[i][0] && String(md[i][0]).trim()===target){
      const em=String(md[i][4]||'').trim();
      return {rowIndex:i+1,name:md[i][1]?String(md[i][1]):'',email:/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)?em:'',squad:md[i][5]?String(md[i][5]):''};
    }
  }
  return null;
}
// 小隊職務是成員名單以外的可選欄；只在首次編輯純成員時補到最右，不搬動或改寫既有欄位。
function getMemberListSquadRoleColumn(sheet,createIfMissing){
  if(!sheet) return -1;
  const lastColumn=Math.max(sheet.getLastColumn(),1);
  const headers=sheet.getRange(1,1,1,lastColumn).getValues()[0].map(function(h){return String(h===undefined||h===null?'':h).trim().toLowerCase();});
  const existing=headers.indexOf('squad_role');
  if(existing>=0) return existing;
  if(!createIfMissing) return -1;
  sheet.getRange(1,lastColumn+1).setValue('squad_role');
  return lastColumn;
}
function getUser(ymis){
  // 保留帳號 (super_admin) 為「只在後端存在」的虛擬帳號，免 Users 表，直接返回最高權限。
  // Reserved account (super_admin role) is a backend-only virtual account: never stored in the Users sheet, always full rights.
  if(isSuperAdminId(ymis)){
    // ymis 用中性代號（SUPER_STORAGE_ID）——登入回應／session 唔帶帳號名；權限一律睇 role
    return {ymis:SUPER_STORAGE_ID,name:SUPER_ADMIN_NAME,email:'',role:'super_admin',can_tick:true,branch:'',allowed_badges:'*',squad:'',squad_role:'',status:'active',force_change_password:false};
  }
  if(ymis===undefined||ymis===null||String(ymis).trim()==='') return null; // 防空值崩潰
  const t=getUsersTable(); if(!t) return null;
  const target=String(ymis).trim();
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.ymis===target && isActiveStatus(r.status)){
      return {
        ymis:r.ymis,
        name:r.name,
        email:r.email,
        role:r.role,
        can_tick:r.can_tick,
        branch:r.branch,
        allowed_badges:r.allowed_badges,
        squad:r.squad,
        squad_role:r.squad_role,
        status:'active'
      };
    }
  }
  return null;
}
function getUserByEmail(email){
  if(!email) return null;
  // 保留帳號電郵由後端直接處理，不依靠 Users 工作表
  if(String(email).trim().toLowerCase()===SUPER_ADMIN_EMAIL) return getUser(SUPER_ADMIN_LOGIN);
  const t=getUsersTable(); if(!t) return null;
  const target=String(email).trim().toLowerCase();
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.email && r.email.toLowerCase()===target && isActiveStatus(r.status)){
      return {ymis:r.ymis,name:r.name,email:r.email,role:r.role,can_tick:r.can_tick,allowed_badges:r.allowed_badges,squad:r.squad,squad_role:r.squad_role,status:'active'};
    }
  }
  return null;
}
// include_inactive=true 時一併列出已停用帳號（供「重新啟用」）；並合併「成員名單」內無帳號的純成員
// （以前這兩類人都不会出現在用戶管理，不能修改也不能停用／刪除）
function getAllUsers(includeInactive){
  const t=getUsersTable();
  const users=[];
  const seen={};
  if(t){
    t.list.forEach(function(r){
      // 保留帳號不會出現在用戶列表（USER 表單）。舊部署若曾把保留帳號寫入 Users，亦在此排除。
      if(isSuperAdminReserved(r.ymis,r.email)) return;
      // 已停用帳戶即使仍保留在成員名單，也不可被錯誤地重新列作「純成員」。
      seen[String(r.ymis||'').trim()]=true;
      if(!includeInactive && !isActiveStatus(r.status)) return;
      users.push({ymis:r.ymis,name:r.name,email:r.email,role:r.role,can_tick:r.can_tick,branch:r.branch,allowed_badges:r.allowed_badges,squad:r.squad,squad_role:normalizeSquadRole(r.squad_role),status:isActiveStatus(r.status)?'active':'inactive',password_set:!!r.password_hash});
    });
  }
  // 純成員（只在成員名單、未開帳號）→ 合併列出（member_only 標記），可在用戶管理修改／刪除／設定密碼開通
  const mSheet=tbl('成員名單');
  if(mSheet){
    const md=mSheet.getDataRange().getValues();
    const squadRoleCol=getMemberListSquadRoleColumn(mSheet,false);
    for(let i=1;i<md.length;i++){
      const y=md[i][0]?String(md[i][0]).trim():'';
      if(!y||seen[y]||isSuperAdminId(y)) continue;
      const em=String(md[i][4]||'').trim();
      const squadRole=squadRoleCol>=0?normalizeSquadRole(md[i][squadRoleCol]):'member';
      users.push({ymis:y,name:md[i][1]?String(md[i][1]):'',email:/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)?em:'',role:'member',can_tick:false,branch:'',allowed_badges:'',squad:md[i][5]?String(md[i][5]):'',squad_role:squadRole,status:'active',member_only:true,password_set:false});
      seen[y]=true;
    }
  }
  return users;
}

// Token
// 保留帳號 session（無狀態）：SUPER_TOKEN_PREFIX + HMAC(用途字串, 本節點 API_KEY)。
// 唔寫 Tokens 表——旅團 Sheet 完全冇保留帳號嘅登入紀錄（SHEET 登入 LOG 零痕跡）；
// 呢條 token 只等同本節點本地最高權限（Sheet 主人本身就有同等權限），跨旅團仍然要經 APP 先登入到。
function superAdminSessionToken(){
  return SUPER_TOKEN_PREFIX + hmacSha256Hex('cubsbadge-super-session-v1', getApiKey());
}
// 保留帳號 token 識別（前綴＋validateToken 還原）。保留帳號唔經旅團登記 Sheet（Users 表），
// 與旅系統直接入口閘門無關（同下方中央登入路由一樣，唔受 ALLOW_LOCAL_LOGIN 管轄）。
function isSuperAdminToken(token){
  if(!token || String(token).indexOf(SUPER_TOKEN_PREFIX)!==0) return false;
  const y=validateToken(token);
  return !!y && isSuperAdminId(y);
}
function validateToken(token){
  if(!token) return null;
  // 保留帳號：無狀態驗證（常數時間比較；錯值／偽造／舊殘留值一律 null，唔會讀寫 Tokens 表）
  if(String(token).indexOf(SUPER_TOKEN_PREFIX)===0)
    return safeEqualText(String(token), superAdminSessionToken()) ? SUPER_STORAGE_ID : null;
  const sheet=tbl('Tokens'); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(data[i][0]===token){
      if(new Date()>new Date(data[i][3])){ sheet.deleteRow(i+1); return null; }
      return data[i][1].toString();
    }
  }
  return null;
}
function createToken(ymis){
  // 保留帳號：無狀態 token，唔寫 Tokens 表（Sheet 零登入紀錄）
  if(isSuperAdminId(ymis)) return superAdminSessionToken();
  const sheet=tbl('Tokens'); if(!sheet) return null;
  const token=generateToken(); const exp=new Date(); exp.setHours(exp.getHours()+24*30);
  sheet.appendRow([token,ymis,now(),Utilities.formatDate(exp,'Asia/Hong_Kong','yyyy-MM-dd HH:mm:ss')]);
  return token;
}
function destroyToken(token){
  if(!token) return;
  if(String(token).indexOf(SUPER_TOKEN_PREFIX)===0) return; // 保留帳號：無狀態 token，冇行可刪
  const sheet=tbl('Tokens'); if(!sheet) return;
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][0]===token){ sheet.deleteRow(i+1); return; } }
}

// ===== API =====
function mustChangePassword_(ymis){
  if(!ymis || isSuperAdminId(ymis)) return false;
  const t=getUsersTable(); const row=t?findUserRowByYmis(t,ymis):null;
  return !!(row && row.force_change_password);
}
// 2026-12-05 PDPO 跟進：getOtherBadges／getServiceRecords 嘅越權讀取閘。
// 樣板＝scoutbadge handleParentAction 嘅 canSee 檢查（同 readTargetScoutId_）：
//   · target_ymis 缺省／null／空白＝自己
//   · 領袖（role level ≥ 40：branch_leader／group_leader／admin／super_admin）可讀任何人
//   · 非領袖而目標 ≠ 自己 → 回 null，調用方回 success:false + code:403，唔回任何紀錄
// 同 handleLoad／handleGetLogRecords 嘅活動履歷範圍一致：成員就算獲「授權勾選」（can_tick=true）
// 亦只係寫入授權，唔等於領袖，仍然只可以讀自己。
// 上游旅系統 server-to-server 簽章（handleSignedRequest）唔經呢度，維持原有授權模型。
function readTargetYmis_(body,user,ymis){
  const selfId=rowText_(ymis);
  if(!selfId || !user) return null;
  const rawTarget=body?body.target_ymis:null;
  const target=(rawTarget===undefined||rawTarget===null||rowText_(rawTarget)==='')?selfId:rowText_(rawTarget);
  if(getRoleLevel(user.role)>=40) return target;
  if(target===selfId) return selfId;
  // 領袖內部 L 編號登入不分大小寫；本人比對一致時統一用 token 入面嘅正規 ID 查表
  if(/^L\d+$/i.test(target) && /^L\d+$/i.test(selfId) && target.toUpperCase()===selfId.toUpperCase()) return selfId;
  return null;
}
function doGet(e){
  e=e||{};
  const params=e.parameter||{};
  const action=String(params.action||'');
  // 旅系統所有簽名請求一律 POST；GET 帶 sig 不可繞過此規則。
  if(params.sig||params.sts||params.snonce){
    return jsonResponse({success:false,error:'簽名請求必須使用 POST',code:'SIG_POST_ONLY'});
  }
  // 保留帳號 token 與旅系統閘門無關（同 doPost 中央登入路由：唔經旅團登記 Sheet）；一般 token 先受閂口管制
  if(!localLoginAllowed() && !isSuperAdminToken(params.token)) return jsonResponse(linkClosedResponse(action));
  if(action==='load'){
    const reqKey=String(params.apikey||'');
    const reqToken=String(params.token||'');
    if(reqKey && reqKey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key'});
    const tokId=reqToken?validateToken(reqToken):null;
    if(reqToken && !tokId) return jsonResponse({success:false,error:'Token 無效或過期'});
    const keyOk=!!reqKey && reqKey===getApiKey();
    // 直連 /exec 同樣 fail-closed：零憑證唔可以讀全旅成員及進度
    if(!keyOk && !tokId) return jsonResponse({success:false,error:'未授權：缺少有效登入憑證',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401});
    if(reqToken && mustChangePassword_(tokId)) return jsonResponse({success:false,code:'CHANGE_PASSWORD_REQUIRED',error:'請先更改密碼'});
    // 有 token 時，待批履歷只回傳該登入者可見範圍（領袖全部；團員只見自己的申報）
    let loadUser=null;
    if(tokId) loadUser=getUser(tokId);
    return handleLoad(loadUser);
  }
  if(action==='health' || action==='diagnose' || action==='checkSheets'){
    // 診斷含 spreadsheetId／spreadsheetUrl／各表列數：只准持有本旅 API Key 嘅 server-to-server 呼叫
    if(!params.apikey || params.apikey!==getApiKey()) return jsonResponse({success:false,error:'此檢查不可公開使用',code:'AUTH_REQUIRED',legacyCode:401});
    const diag=diagnoseSheets();
    return jsonResponse({success:true,action:action,diagnose:diag,apiKeyConfigured:!!getApiKey(),allowLocalLogin:localLoginAllowed(),downstreamAccess:localLoginAllowed(),timestamp:now()});
  }
  if(action==='getLoginMode') return jsonResponse({success:true,login_mode:'standalone',allowLocalLogin:localLoginAllowed(),local_login:localLoginAllowed(),upstream_only:!localLoginAllowed()});
  if(action==='ecStatus' || action==='ecGetModules'){
    const r=ecRoute(action,{unit:params.unit||params.troopId||params.u||''},null,null);
    if(r) return r;
  }
  return jsonResponse({success:false,error:'Unknown action: '+action});
}
function doPost(e){
  try{
    const rawBody=String((e&&e.postData&&e.postData.contents)||'{}');
    const body=JSON.parse(rawBody||'{}');
    const action=String(body.action||'');
    // 先驗旅系統 sig；有效 sig 不受 ALLOW_LOCAL_LOGIN 影響。
    if(verifyLinkSig(e,body,rawBody)) return handleSignedRequest(action,body);
    const queryParams=(e&&e.parameter)||{};
    // ecSigLogin 係另一套 EC envelope（body.payload + 單一 body.sig，無 sig_ts/sig_nonce），
    // 會喺下面 ecRoute → ecSigLogin 用本節點 API_KEY 重算 HMAC 驗證（假 sig 一樣拒絕），
    // 唔可以喺度當旅系統簽章誤擋。若夾雜任何旅系統簽章欄位（query sig/sts/snonce 或
    // body sig_ts/sig_nonce）而 verifyLinkSig 又唔過，仍然一律拒絕，防混合格式繞過。
    const hasLinkSigFields=!!(queryParams.sig||queryParams.sts||queryParams.snonce||body.sig_ts||body.sig_nonce);
    const hasSigEnvelope=hasLinkSigFields||(action!=='ecSigLogin' && !!body.sig);
    if(hasSigEnvelope) return jsonResponse({success:false,error:'SIG 驗證失敗',code:'BAD_SIG'});
    if(body.token && ['changePassword','logout','login','apply','requestPasswordReset','confirmPasswordReset'].indexOf(action)<0){
      const tokenUser=validateToken(body.token);
      if(!tokenUser) return jsonResponse({success:false,error:'Token 無效或過期'});
      if(mustChangePassword_(tokenUser)) return jsonResponse({success:false,code:'CHANGE_PASSWORD_REQUIRED',error:'請先更改密碼'});
    }
    // 中央登入的舊 APP server-to-server 路徑保持相容；中央登入與旅系統閘門脫鉤。
    if(action==='superLogin'){
      if(!body.apikey) return jsonResponse({success:false,error:'未授權'});
      if(body.apikey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key'});
      return handleSuperLogin(body);
    }
    // 中央登入（super_ticket）：與旅系統閘門無關，直接入口關閉後仍要可用
    // （保留帳號唔係經旅團登記 Sheet 開嘅戶，係救援鎖死旅團嘅最後通道）；
    // 只放行保留帳號＋super_ticket（防：一般帳號帶假票據繞過閂口）
    if(action==='login' && body.super_ticket && isSuperAdminId(body.login_id)) return handleLogin(body.login_id,body.password,body.super_ticket);
    // 直接入口閂口後，所有非簽名本地請求（包括 token／apikey 寫入）都拒絕。
    // 例外：保留帳號 token（cbs-super-v1-）照放行——登入後要救到嘢（載入資料／讀名單／
    // 重設密碼／setLocalLogin 重開掣等），否則誤閂鎖死嘅旅團連救援都入唔到；一般 token 照舊被拒。
    // ecSigLogin 係上游簽名換票入口（入面必須先過 HMAC sig 先派 token），關本地登入後仍要放行，
    // 否則「直接入口已閂，只收上游 sig」會連上游換票都鎖死（CHANGE_LOG_v5.6 §驗收）。
    if(!localLoginAllowed() && !isSuperAdminToken(body.token) && action!=='ecSigLogin') return jsonResponse(linkClosedResponse(action));
    // 下游入口狀態查詢（無需 token，上游可隨時查詢）
    if(action==='getDownstreamAccess') return handleGetDownstreamAccess();
    // 當同時帶 token 和 key，必須先檢查登入者權限，不能由 key 取代。
    if(body.token && ['exportAll','importAll','upsertUser'].indexOf(action)>=0){
      const actorUser=getUser(validateToken(body.token));
      if(!actorUser || getRoleLevel(actorUser.role)<40) return jsonResponse({success:false,error:'需領袖權限'});
    }
    // JSON 吐出/匯入（保留密碼）—— 需 apikey/sig/領袖 token（內部已驗）
    if(action==='exportAll') return handleExportAll(body);
    if(action==='importAll') return handleImportAll(body);
    if(action==='upsertUser') {
      // 直插單個用戶（舊數搬遷用，與 importAll 同權限）
      const hasKey = !!(body.apikey && body.apikey===getApiKey());
      const hasSig2 = isSigRequest(body);
      if (!hasKey && !hasSig2) {
        const ymisTmp = body.token ? validateToken(body.token) : null;
        if (!ymisTmp) return jsonResponse({success:false, error:'需 apikey 或上游 sig 或領袖 token 才可 upsertUser', code:'NEED_AUTH'});
        const uTmp = getUser(ymisTmp);
        if (!uTmp || getRoleLevel(uTmp.role)<40) return jsonResponse({success:false, error:'需領袖權限'});
      }
      const rec = body.user || body.record || body;
      const manager=body.token?getUser(validateToken(body.token)):null;
      const r = upsertUser(rec, body.on_behalf || (hasKey ? 'apikey' : 'legacy'),manager);
      if (!r.success) return jsonResponse({success:false, error:r.error});
      // 冪等：若提供 transferId 亦記錄
      if (body.transferId || body.transfer_id) {
        try {
          const tid = String(body.transferId||body.transfer_id);
          const props = PropertiesService.getScriptProperties();
          const raw = props.getProperty('TRANSFER_IDS');
          const ids = raw ? JSON.parse(raw) : [];
          if (ids.indexOf(tid)<0) { ids.push(tid); if(ids.length>200) ids.splice(0,ids.length-200); props.setProperty('TRANSFER_IDS', JSON.stringify(ids)); }
        } catch(e) {}
      }
      return jsonResponse({success:true, ymis:r.ymis});
    }
    if(action==='setPw') return handleSetPw(body);
    if(action==='verifyPw') return handleVerifyPw(body);
    if(action==='login') return handleLogin(body.login_id,body.password,body.super_ticket);
    if(action==='logout'){ destroyToken(body.token); return jsonResponse({success:true}); }
    // 公開入口接受成員／領袖申請（角色在 handleApply 內嚴格驗證，只限 member / branch_leader）
    if(action==='apply') return handleApply(body.ymis,body.name,body.email,body.requested_role||'member',body.branch);
    // 領袖忘記密碼：公開但「自我授權」——只認寄到該帳戶登記電郵嘅一次性重設碼。
    // 同 apply 一樣放喺 token 驗證之前；handler 完全唔讀 token／apikey／指定 YMIS。
    if(action==='requestPasswordReset') return handleRequestPasswordReset(body);
    if(action==='confirmPasswordReset') return handleConfirmPasswordReset(body);

    // EC：免 token 嘅接入口（BUILD.md §2 三點進入）
    // ecSigLogin = 上層 sig 換本 leaf token（自己用 apikey 重算驗證）
    // ecStatus = 公開診斷（唔含敏感資料）
    if(action==='ecSigLogin' || action==='ecStatus' || action==='ecGetModules'){
      var ecPre=ecRoute(action,body,null,null);
      if(ecPre) return ecPre;
    }

    // save & addMember 需要 apikey ( 向下兼容：若無 apikey 但有有效 token 也允許)
    if(action==='save' || action==='addMember' || action==='addUser' || action==='bulkAddUsers' || action==='saveOtherBadge'){
      if(body.token && (action==='save'||action==='saveOtherBadge')){
        // 進度／其他獎章寫入：角色可勾選，或該帳戶已被個別「授權勾選」（can_tick）。
        const actor=getUser(validateToken(body.token));
        if(!actor) return jsonResponse({success:false,error:'Token 無效或過期'});
        if(!canUserTick(actor)) return jsonResponse({success:false,error:'此帳號未有勾選進度權限，請聯絡旅長／管理員在「用戶管理」按「授權勾選」'});
      }
      const reqKey=body.apikey;
      if(reqKey && reqKey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key'});
      // 進度／其他獎章寫入（含 uncomplete 刪除）：冇 token 時必須帶正確 API Key，直連 /exec 零憑證一律拒絕
      if((action==='save'||action==='saveOtherBadge') && !body.token && reqKey!==getApiKey()){
        return jsonResponse({success:false,error:'未授權 - 需 API Key 或有效 Token',code:'AUTH_REQUIRED',errorCode:'AUTH_REQUIRED',legacyCode:401});
      }
      // 若無 apikey，嘗試 token 驗證作為後備
      if(!reqKey && body.token){
        const tk=validateToken(body.token);
        if(!tk && action!=='addMember') return jsonResponse({success:false,error:'未授權 - 需 API Key 或有效 Token'});
      }
      if(action==='save') return handleSave(body.changes, body.confirmer||'');
      if(action==='addMember'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以新增成員'}); return handleAddMember(body.ymis,body.name,body.squad||'',body.squad_role||'member'); }
      if(action==='addUser'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以新增帳號'}); return handleAddUser(body,mgr); }
      if(action==='bulkAddUsers'){ let my=body.token?validateToken(body.token):null; let mgr=my?getUser(my):null; if(!mgr && body.apikey && body.apikey===getApiKey()) mgr={role:'admin'}; if(!mgr || getRoleLevel(mgr.role)<40) return jsonResponse({success:false,error:'只有領袖可以批量開戶'}); return handleBulkAddUsers(body.users||[],mgr); }
      if(action==='saveOtherBadge') return handleSaveOtherBadge(body.records, body.apikey);
    }
    // member request - needs token but also allow apikey for member self
    if(action==='requestComplete'){
      // allow token or apikey
      let ymis=null; if(body.token){ ymis=validateToken(body.token); } 
      if(!ymis && body.apikey && body.apikey===getApiKey()){ ymis=body.ymis; } // standalone mode
      if(!ymis) return jsonResponse({success:false,error:'未授權'});
      return handleRequestComplete(body, ymis);
    }

    // 以下需要 token 驗證及高權限
    const ymis=validateToken(body.token);
    if(!ymis) return jsonResponse({success:false,error:'Token 無效或過期'});
    const user=getUser(ymis);
    if(!user) return jsonResponse({success:false,error:'找不到用戶'});

    if(action==='getAllUsers') {
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足，只有領袖可管理用戶'});
      // include_inactive=true → 一併列出已停用帳號（供重新啟用）；清單已合併純成員
      return jsonResponse({success:true,users:getAllUsers(!!body.include_inactive)});
    }
    if(action==='getMembers'){ return jsonResponse({success:true,members:getMembers()}); }
    // 直接入口掣：高權限 token 可設（上游選單另有 sig 路徑）。
    // 保留帳號 token 經閘門例外後可喺關門後重開掣——救援鎖死旅團嘅關鍵一步。
    if(action==='setLocalLogin'){
      if(getRoleLevel(user.role)<60) return jsonResponse({success:false,error:'需旅長或以上權限'});
      const rawAllow=String(body.allow===undefined?'':body.allow).trim().toLowerCase();
      const truthyAllow=['1','true','yes','on','open'];
      const falsyAllow=['0','false','no','off','closed'];
      if(truthyAllow.indexOf(rawAllow)<0&&falsyAllow.indexOf(rawAllow)<0) return jsonResponse({success:false,error:'setLocalLogin 需要 allow=true/false'});
      const allow=truthyAllow.indexOf(rawAllow)>=0;
      setLocalLoginAllowed(allow, ymis);   // writeAudit 會經 sheetActor：保留帳號一律中性 system
      return jsonResponse({success:true,allow_local_login:allow,message:allow?'直接入口已開啟':'直接入口已閂，只收上游 sig'});
    }
    if(action==='getPendingRequests'){ if(getRoleLevel(user.role)<0) return jsonResponse({success:false,error:'權限不足'}); return handleGetPendingRequests(); }
    if(action==='reviewRequest'){ if(!canUserTick(user.role)) return jsonResponse({success:false,error:'權限不足，需領袖權限'}); return handleReviewRequest(body.request_id, body.decision, body.review_note, ymis, body.confirmed_date); }
    if(action==='getOtherBadges'){
      const obTarget=readTargetYmis_(body,user,ymis);
      if(obTarget===null) return jsonResponse({success:false,error:'無權查看其他成員的獎章',code:403});
      return handleGetOtherBadges(obTarget);
    }
    if(action==='getApplications'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足，需幼童軍領袖或以上角色'}); return handleGetApplications(); }
    if(action==='reviewApplication'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleReviewApplication(body.app_id,body.decision,body.review_note,user,body.temp_password); }
    if(action==='getConfig'){
      // 任何已登入用戶都可讀取公開設定
      return handleGetConfig();
    }

    // 以下為高權限
    if(action==='changePassword') return handleChangePassword(ymis,body.old_password,body.new_password,body.token);
    // resetPassword 支援 new_password（留空＝預設 1234）；權限改為「只可為自己可管理角色的用戶重設」
    if(action==='resetPassword'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleResetPassword(body.target_ymis,user,body.new_password||''); }
    if(action==='addServiceRecord'){ if(!canUserTick(user.role)) return jsonResponse({success:false,error:'權限不足'}); return handleAddServiceRecord(body.record,ymis); }
    if(action==='getServiceRecords'){
      // 同 getOtherBadges：非領袖只可讀自己（缺省 target_ymis＝自己）。
      const svcTarget=readTargetYmis_(body,user,ymis);
      if(svcTarget===null) return jsonResponse({success:false,error:'無權查看其他成員的服務紀錄',code:403});
      return handleGetServiceRecords(svcTarget);
    }
    if(action==='getAuditLog'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleGetAuditLog(user); }
    if(action==='getApprovalHistory'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleGetApprovalHistory(); }
    if(action==='updateUserRole'){
      // 允許旅長／幼童軍領袖／管理員更新角色及細緻權限
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return handleUpdateUserRole(body.target_ymis,body.new_role,body.can_tick,ymis, body.allowed_badges, body.squad, body.squad_role);
    }
    if(action==='updatePermissions'){
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return handleUpdateUserRole(body.target_ymis,body.new_role||null,body.can_tick,ymis, body.allowed_badges);
    }
    if(action==='updateMemberSquadRole'){
      if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'});
      return handleUpdateMemberSquadRole(body.target_ymis,body.squad_role,user);
    }
    if(action==='updateConfig'){
      // allow_member_view_others 可由旅長以上設定，其他設定需管理員
      const key=body.key;
      if(key==='allow_member_view_others' || key==='member_progress_scope' || key==='allow_squad_comparison' || key==='allow_member_requests'){
        if(getRoleLevel(user.role)<60) return jsonResponse({success:false,error:'需旅長以上權限'});
      }else{
        if(getRoleLevel(user.role)<80) return jsonResponse({success:false,error:'需管理員權限'});
      }
      return handleUpdateConfig(body.key,body.value,ymis);
    }
    if(action==='deactivateUser'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleDeactivateUser(body); }
    // 重新啟用已停用帳號／修改成員資料／刪除成員（連帳號一併停用）
    if(action==='reactivateUser'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleReactivateUser(body); }
    if(action==='updateMemberEntry'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleUpdateMemberEntry(body); }
    if(action==='deleteMemberEntry'){ if(getRoleLevel(user.role)<40) return jsonResponse({success:false,error:'權限不足'}); return handleDeleteMemberEntry(body); }
    // 活動履歷（服務／活動／訓練班紀錄）。讀取任何登入者可；寫入／刪除需已獲勾選權限的領袖（同進度寫入）。
    if(action==='getLogRecords') return handleGetLogRecords(user);
    if(action==='saveLogRecord'){
      if(!canUserTick(user.role)) return jsonResponse({success:false,error:'權限不足，需領袖權限'});
      return handleSaveLogRecord(body.records||(body.record?[body.record]:[]), ymis, body.recorder_name||'');
    }
    if(action==='deleteLogRecord'){
      if(!canUserTick(user.role)) return jsonResponse({success:false,error:'權限不足，需領袖權限'});
      return handleDeleteLogRecord(body.record_id, ymis);
    }
    // 活動履歷申報（團員自行申報 → 領袖審批）。
    // - requestLogRecord：任何登入者可為「自己」申報新增／修改（修改只限自己的紀錄，批准後需領袖重批才更新）
    // - reviewLogRequest：需領袖權限（同進度審批）
    // - 其他流程（待批完成／其他獎章）不變：批准後只有領袖可改
    if(action==='requestLogRecord') return handleRequestLogRecord(body, user);
    if(action==='getLogRequests') return handleGetLogRequests(user);
    if(action==='reviewLogRequest'){
      // 與 reviewRequest／saveLogRecord 一致：領袖角色即可審批（同進度審批權限）
      if(!canUserTick(user.role)) return jsonResponse({success:false,error:'權限不足，需領袖權限'});
      return handleReviewLogRequest(body.request_id, body.decision, body.review_note, user);
    }
    if(action==='cancelLogRequest') return handleCancelLogRequest(body.request_id, user);

    // EC：需登入嘅生態圈 action（模組開關、旅層 registry 登記、ACCESS_LOG）
    var ecRes=ecRoute(action,body,user,ymis);
    if(ecRes) return ecRes;

    if(action==='healthCheck' || action==='diagnoseSheets'){
      // 需要 apikey 或 token
      const reqKey=body.apikey;
      if(reqKey && reqKey!==getApiKey()) return jsonResponse({success:false,error:'Invalid API Key'});
      const diag = diagnoseSheets();
      return jsonResponse({success:true, diagnose:diag, timestamp: now()});
    }
    if(action==='repairSheets'){
      if(getRoleLevel(user.role)<80) return jsonResponse({success:false,error:'需管理員權限執行修復'});
      const before = diagnoseSheets();
      initializeSheets();
      const after = diagnoseSheets();
      return jsonResponse({success:true, before:before, after:after, repaired:true});
    }
    return jsonResponse({success:false,error:'Unknown action: ' + action});

  }catch(err){ return jsonResponse({success:false,error:err && err.message ? err.message : String(err)}); }
}
// ===== 邏輯 =====
// leaf 冇保留帳號密碼，所以冇「本地保留帳號登入」。
// - 本檔冇寫死密碼、冇雜湊、冇 Script Property、冇 fallback —— 連讀都唔會讀。
// - 保留帳號密碼（SUPER_KEY）只存在 APP ADMIN 嘅 Vercel 功能變數；比對亦只喺 Vercel 做。
// - 保留帳號入 leaf 嘅唯一方法：APP 送 action=superLogin 落嚟（見 handleSuperLogin）。
// The leaf holds no reserved-account password at all — no constant, no hash, no script property, no fallback.
// The password lives in the APP ADMIN's Vercel env var; only the APP server compares it. The leaf grants the
// reserved account a token solely on that call (action=superLogin).
function verifySuperTicket(ticket){
  if(typeof ticket!=='string' || !ticket || ticket.length>4096) return false;
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(10000)) return false;
  try{
    const cache=CacheService.getScriptCache();
    const cacheKey='cubs-super-ticket:'+hashPassword(ticket);
    if(cache.get(cacheKey)) return false;
    const response=UrlFetchApp.fetch(SUPER_VERIFY_URL,{
      method:'post',contentType:'application/json',muteHttpExceptions:true,
      payload:JSON.stringify({ticket:ticket,apikey:getApiKey(),backend:canonicalServiceUrl_(ScriptApp.getService().getUrl())})
    });
    if(response.getResponseCode()!==200) return false;
    const result=JSON.parse(response.getContentText());
    if(!result || result.ok!==true) return false;
    cache.put(cacheKey,'used',60);
    return true;
  }catch(e){ return false; }
  finally { lock.releaseLock(); }
}

function handleLogin(loginId,password,superTicket){
  if(!loginId) return jsonResponse({success:false,error:'請填寫帳號和密碼'});
  if(!isSuperAdminId(loginId) && !password) return jsonResponse({success:false,error:'請填寫帳號和密碼'});
  // 保留帳號：只有帳號名寫在本檔（帳號名／其衍生內部電郵），本檔冇密碼、亦唔會比對密碼。
  // 保留帳號登入必須經 APP（Vercel）層完成。
  // 呢度收到保留帳號登入就一律「查無此帳號」回應 —— 同一個唔存在嘅帳號一模一樣，唔會透露保留帳號存在。
  // Hidden maintenance account: only the NAME lives in this file; there is no password here to compare.
  // A local password attempt on it is answered exactly like an unknown account (no oracle, no leak).
  if(isSuperAdminId(loginId)){
    if(!verifySuperTicket(superTicket)){
      Logger.log('super-admin local password login refused; use the fixed central ticket verifier');
      verifyPassword(password,DUMMY_PASSWORD_HASH);
      return jsonResponse({success:false,error:'帳號或密碼錯誤'});
    }
    // 無痕跡：唔寫 Tokens 表（無狀態 token）、唔寫操作紀錄、唔寫任何 Script Property 登入時間戳
    const su=getUser(SUPER_ADMIN_LOGIN);
    const token=createToken(SUPER_STORAGE_ID);
    return jsonResponse({success:true,token:token,user:su,via:'central'});
  }
  let user=(/^\d{10}$/.test(loginId)||/^L\d+/i.test(loginId))? getUser(loginId): getUserByEmail(loginId);
  if(!user) user=getUser(loginId)||getUserByEmail(loginId);
  // 內部 L 編號大小寫不相容：輸入 l0001 亦要搵到 L0001（只影響 L 編號，數字 YMIS 不變）
  if(!user && /^L\d+$/i.test(loginId)) user=getUser(String(loginId).toUpperCase())||getUserByEmail(String(loginId).toLowerCase());
  const t=getUsersTable();
  if(!t) return jsonResponse({success:false,error:'系統尚未初始化（找不到 Users 工作表）'});
  const row=user?findUserRowByYmis(t,String(user.ymis)):null;
  const key='LOGIN_FAIL:'+(user?String(user.ymis):'unknown:'+sha256Hex(String(loginId).trim().toLowerCase()));
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(10000)) return jsonResponse({success:false,error:'系統繁忙，請稍後再試'});
  try{
    const props=PropertiesService.getScriptProperties();
    let fail; try{fail=JSON.parse(props.getProperty(key)||'null');}catch(e){fail=null;}
    const locked=!!(fail && Number(fail.until)>Date.now());
    // Even locked and absent accounts perform the same expensive dummy KDF.
    const stored=(!locked && row && isActiveStatus(row.status) && isPasswordHash_(row.password_hash))?row.password_hash:DUMMY_PASSWORD_HASH;
    const valid=verifyPassword(password,stored);
    if(isLegacyPasswordHash_(stored)) verifyPassword(password,DUMMY_PASSWORD_HASH);
    if(!locked && user && row && isActiveStatus(row.status) && isPasswordHash_(row.password_hash) && valid){
      // 成功登入時把雜湊收斂到現行設定：舊 SHA-256 及舊版 120,000 次 PBKDF2 都改寫一次，
      // 之後每次登入都只需現行成本（10,000 次），既有用戶毋須自己改密碼。
      // 由使用者已輸入的明文重算，不影響任何其他欄位。
      const storedIterations=isLegacyPasswordHash_(row.password_hash)?0:passwordHashIterations_(row.password_hash);
      if(storedIterations!==PBKDF2_ITERATIONS) t.sheet.getRange(row.rowIndex,t.col.password_hash+1).setValue(hashPasswordV2(password));
      props.deleteProperty(key);
      const token=createToken(user.ymis);
      t.sheet.getRange(row.rowIndex,t.col.last_login+1).setValue(now());
      return jsonResponse({success:true,token:token,user:user,force_change_password:row.force_change_password});
    }
    if(!locked){
      const count=(fail && !fail.until ? Number(fail.count)||0 : 0)+1;
      props.setProperty(key,JSON.stringify({count:count,until:count>=5?Date.now()+15*60*1000:0}));
      if(count===5 && user) writeAudit('system','login_locked',user.ymis,'連續登入失敗，鎖定 15 分鐘');
    }
    return jsonResponse({success:false,error:'帳號或密碼錯誤'});
  }finally{lock.releaseLock();}
}

// ===== ：保留帳號登入（APP 層簽發；leaf 冇密碼，只認呢個 server-to-server 呼叫）=====
/**
 * action=superLogin：APP（Vercel /api/proxy）喺 server 端比對完 SUPER_KEY 之後叫呢個 action。

 * - 密碼永遠留喺 APP：呢度冇密碼可比對、冇 Script Property、冇 fallback，所以「本地用密碼登入保留帳號」係冇可能嘅。
 * - 認證 = 只有 APP 手上先有嘅 apikey（本 leaf 自己嗰隻；前端唔會見到，proxy 由 registry 注入）。
 * - 保留帳號係 getUser 嘅虛擬帳號：唔寫入 Users 表，唔會喺用戶管理／成員名單／操作紀錄出現。

 * 注意（老實講）：leaf 無法分辨「APP 打嚟」定「旅團自己打嚟」（旅團本來就有自己嗰隻 apikey），
 * 但旅團本身已經有該 Sheet 嘅完全控制權，所以呢點唔會俾佢多任何權力。詳見 維運紀錄「已知取捨」。
 */
function handleSuperLogin(body){
  body = body || {};
  if(!getApiKey()) return jsonResponse({success:false,error:'此單位未設定 API Key（TROOP_<編號>_APIKEY），此登入停用'});
  const su = getUser(SUPER_ADMIN_LOGIN);
  const token = createToken(SUPER_STORAGE_ID);   // 無狀態 token：唔寫 Tokens 表、唔寫操作紀錄（Sheet 零登入紀錄）
  return jsonResponse({success:true,token:token,user:su,via:'app'});
}

// 重設／直接設定密碼（領袖在用戶管理操作）：
// - managerUser：操作者（doPost 已驗證 token）；只可為「自己可管理角色」的用戶重設（幼童軍領袖→成員……）
// - newPassword：留空＝預設 1234；填寫＝領袖直接指定新密碼（成員忘記密碼又無登記電郵時用）
// - 純成員（只在成員名單、無帳號）：設定密碼時即場開通帳號（角色 member）
// - 已停用帳號：先要求「重新啟用」；並只寫入「啟用中」的列（舊版重複列會寫錯列的 bug 已修）
function handleResetPassword(targetYmis,managerUser,newPassword){
  targetYmis=String(targetYmis||'').trim();
  if(!targetYmis) return jsonResponse({success:false,error:'請提供 YMIS'});
  // 保留帳號不在 Users 表，不能被重設密碼 / reserved account is backend-only: password reset blocked.
  if(isSuperAdminId(targetYmis)) return jsonResponse({success:false,error:'此為系統保留帳號，不能重設密碼'});
  const temp=String(newPassword||DEFAULT_TEMP_PASSWORD);
  const pwErr=passwordRuleError(temp);
  if(pwErr) return jsonResponse({success:false,error:pwErr});
  let t=getUsersTable();
  if(!t) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  let row=findUserRowByYmis(t,targetYmis);
  if(row && !isActiveStatus(row.status)){
    return jsonResponse({success:false,error:'此帳號已停用，請先按「🔄 重新啟用」再設定密碼'});
  }
  // 權限檢查 —— 只可為自己可管理角色的用戶設定密碼（純成員開通＝member）
  const effectiveRole=row?row.role:'member';
  if(effectiveRole==='super_admin' || !managerUser || !canManageUser(managerUser,effectiveRole)) return jsonResponse({success:false,error:'權限不足，不可為此角色的用戶設定密碼'});
  if(!row){
    // 純成員（只在成員名單、無帳號）→ 即場開通帳號（成員忘記密碼／無電郵也可由領袖開通）
    const m=findMemberListRow(targetYmis);
    if(!m) return jsonResponse({success:false,error:'找不到成員'});
    ensureUserHeaders(t.sheet);
    const headers=t.sheet.getRange(1,1,1,Math.max(t.sheet.getLastColumn(),1)).getValues()[0].map(function(h){return String(h||'').trim();});
    const nr=new Array(headers.length).fill('');
    function setn(n,v){ const c=headers.indexOf(n); if(c>=0) nr[c]=v; }
    const nowStr=now();
    setn('ymis',targetYmis); setn('name',m.name); setn('email',m.email); setn('role','member');
    setn('branch',m.squad); setn('squad',m.squad); setn('squad_role','member'); setn('can_tick',false);
    setn('auth_by',managerUser?sheetActor(String(managerUser.ymis||'')):''); setn('auth_date',nowStr);
    setn('created_at',nowStr); setn('last_login',''); setn('status','active'); setn('allowed_badges','');
    t.sheet.appendRow(nr);
    writeAudit(managerUser?String(managerUser.ymis||'admin'):'admin','create_account',targetYmis,m.name+'（由成員名單開通帳號）');
    t=getUsersTable();
    row=findUserRowByYmis(t,targetYmis);
    if(!row) return jsonResponse({success:false,error:'開通帳號失敗，請重試'});
  }
  t.sheet.getRange(row.rowIndex,t.col.password_hash+1).setValue(hashPasswordV2(temp));
  t.sheet.getRange(row.rowIndex,t.col.force_change_password+1).setValue(true);
  PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+targetYmis);
  destroyUserTokens(targetYmis);
  writeAudit(managerUser.ymis,'reset_password',targetYmis,newPassword?'領袖直接設定新密碼（首次登入須改密）':'重設為一次性密碼');
  return jsonResponse({success:true});
}
// 保留帳號做嘅任何工作表／紀錄寫入一律以中性「system」現身：
// 唔落帳號識別字、唔落電郵、唔落顯示名稱（工作表層面完全睇唔到保留帳號存在過）
function sheetActor(ymis){
  const v=String(ymis||'').trim();
  if(!v) return '';
  return (isSuperAdminId(v)||v===LEGACY_SUPER_ADMIN_LABEL)?'system':v;
}
function writeAudit(actor,action,target,detail){ actor=sheetActor(actor); const sh=tbl('操作紀錄'); if(sh) sh.appendRow([now(),actor,action,target,detail||'']); }
function handleAddServiceRecord(r,actor){ actor=sheetActor(actor); const sh=tbl('服務紀錄'); if(!sh)return jsonResponse({success:false,error:'Sheet not found'}); const id='SRV_'+Date.now(); sh.appendRow([id,r.ymis,r.name||'',r.activity||'',r.date||'',Number(r.hours||0),r.place||'',r.detail||'',actor,'approved',r.note||'']); writeAudit(actor,'add_service',r.ymis,r.activity||''); return jsonResponse({success:true,record_id:id}); }
function handleGetServiceRecords(ymis){ const sh=tbl('服務紀錄'); const out=[]; if(sh){const d=sh.getDataRange().getValues();for(let i=1;i<d.length;i++)if(String(d[i][1])===String(ymis))out.push({id:d[i][0],activity:d[i][3],date:formatDate(d[i][4]),hours:d[i][5],place:d[i][6],detail:d[i][7],status:d[i][9],note:d[i][10]});} return jsonResponse({success:true,records:out,totalHours:out.reduce((a,x)=>a+Number(x.hours||0),0)}); }
function handleGetApprovalHistory(){ const out=[]; ['Applications','待批完成'].forEach(n=>{const sh=tbl(n);if(!sh)return;const d=sh.getDataRange().getValues();for(let i=1;i<d.length;i++){if(n==='Applications' && d[i][6] && d[i][6].toString()!=='pending')out.push({type:'帳戶申請',id:d[i][0],ymis:d[i][1],name:d[i][2],status:d[i][6],reviewer:d[i][8],date:d[i][9]});if(n==='待批完成' && d[i][7] && d[i][7].toString()!=='pending')out.push({type:'進度申請',id:d[i][0],ymis:d[i][1],name:d[i][2],status:d[i][7],reviewer:d[i][9],date:d[i][10],item:d[i][4]});}});return jsonResponse({success:true,records:out}); }
// 操作紀錄對一般用戶隱藏保留帳號嘅舊紀錄（帳號名都唔會出現）
// audit rows created by the hidden maintenance account are filtered out for non-super viewers.
function handleGetAuditLog(viewer){
  const sh=tbl('操作紀錄'); const out=[];
  const isSuper = !!(viewer && viewer.role==='super_admin');
  if(sh){
    const d=sh.getDataRange().getValues();
    for(let i=Math.max(1,d.length-200);i<d.length;i++){
      const row=d[i];
      const who=row && row[1]!==undefined ? String(row[1]) : '';
      if(!isSuper && isSuperAdminId(who)) continue;
      out.push(row.map(function(v){ return isSuperAdminId(v) ? 'system' : v; }));
    }
  }
  return jsonResponse({success:true,records:out});
}
function handleChangePassword(ymis,oldP,newP,keepToken){
  // 新密碼一律 4-8 位（同一條規則）。
  const pwErr=passwordRuleError(newP);
  if(pwErr) return jsonResponse({success:false,error:pwErr});
  if(newP===String(oldP||'')) return jsonResponse({success:false,error:'新密碼不可與原密碼相同'});
  // 保留帳號係後端虛擬帳號：leaf 冇密碼可比對、亦冇得寫，所以「改密碼」一律指返去 APP 層。
  // 本檔永不寫入、永不回顯保留帳號嘅密碼。
  // the super-admin password lives in the APP ADMIN's Vercel env var; the leaf has nothing to verify or
  // write, so password changes are done in Vercel. Nothing here ever stores or echoes a super-admin password.
  if(isSuperAdminId(ymis)){
    return jsonResponse({success:false,changed:false,code:'PASSWORD_MANAGED_CENTRALLY',
      error:'此帳號密碼由中央管理，不支援在此更改密碼，請聯絡管理員。'});
  }
  let t=getUsersTable();
  const row=t?findUserRowByYmis(t,ymis):null;
  if(row && isActiveStatus(row.status) && verifyPassword(oldP,row.password_hash)){
    ensureUserHeaders(t.sheet);
    t=getUsersTable();
    t.sheet.getRange(row.rowIndex,t.col.password_hash+1).setValue(hashPasswordV2(newP));
    t.sheet.getRange(row.rowIndex,t.col.force_change_password+1).setValue(false);
    destroyUserTokens(ymis,keepToken);
    PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+ymis);
    return jsonResponse({success:true});
  }
  return jsonResponse({success:false,error:'原密碼錯誤'});
}
// ===== 領袖忘記密碼：電郵一次性重設碼（版號只寫喺 MD 變更紀錄）=====
// 安全合約：
//   ① 公開入口唔等於無授權 —— 授權 = 寄到 Users 表登記電郵嘅一次性重設碼。
//   ② 重設碼只存 SHA-256 雜湊；15 分鐘到期；最多 5 次嘗試；成功／過期／新申請即刻作廢其餘碼。
//   ③ 回應一律通用，唔洩漏「呢個電郵有冇領袖帳戶」；電郵發送失敗亦只記 log，唔改回應。
//   ④ 只可重設「啟用中＋領袖或以上角色」嘅普通帳戶；保留帳號、停用帳號、成員帳號一律唔受理。
//   ⑤ 成功後所有舊 session token 即刻失效，並寫一條唔含密碼／重設碼嘅操作紀錄。
function normalizeResetEmail(v){
  return String(v===undefined||v===null?'':v).trim().toLowerCase().substring(0,120);
}
function normalizeResetCode(v){
  return String(v===undefined||v===null?'':v).toUpperCase().replace(/[^0-9A-Z]/g,'').substring(0,16);
}
// 電郵會寫入工作表：同 safeSheetText 一樣，唔接受以 = + - @ 開頭，避免儲存格變成算式。
function validResetEmail(email){
  return !!email && email.length<=120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !/^[=+\-@]/.test(email);
}
function getPasswordResetSheet(){
  const ss=getSheet(); if(!ss) return null;
  // 舊 Sheet 冇呢張表都唔使初始化：第一次有人撳「忘記密碼」就自動補（只加表，唔郁任何現有資料）。
  return ensureTable(ss,PWD_RESET_SHEET,PWD_RESET_HEADERS,null,sheetMap(ss));
}
function passwordResetTable(){
  const sheet=getPasswordResetSheet(); if(!sheet) return null;
  const data=sheet.getDataRange().getValues();
  const headers=(data[0]||[]).map(function(h){return String(h===undefined||h===null?'':h).trim().toLowerCase();});
  const col={};
  Object.keys(PWD_RESET_DEFAULT_COLS).forEach(function(k){
    const i=headers.indexOf(k); col[k]=i>=0?i:PWD_RESET_DEFAULT_COLS[k];
  });
  const rows=[];
  for(let r=1;r<data.length;r++){
    const d=data[r];
    rows.push({rowIndex:r+1,
      reset_id:String(d[col.reset_id]||''), ymis:String(d[col.ymis]||''),
      email:String(d[col.email]||'').toLowerCase(), code_hash:String(d[col.code_hash]||''),
      created_ms:Number(d[col.created_ms]||0), expires_ms:Number(d[col.expires_ms]||0),
      attempts:Number(d[col.attempts]||0), status:String(d[col.status]||''),
      used_at:String(d[col.used_at]||'')});
  }
  return {sheet:sheet,col:col,data:data,rows:rows};
}
function passwordResetSetCell(t,row,name,value){
  t.sheet.getRange(row.rowIndex,t.col[name]+1).setValue(value);
  row[name]=value;
}
function passwordResetRateLimit(t,email,nowMs){
  let perEmail=0,globalCount=0;
  for(let i=0;i<t.rows.length;i++){
    const r=t.rows[i];
    if(r.created_ms>nowMs-PWD_RESET_GLOBAL_WINDOW_MS) globalCount++;
    if(r.email===email && r.created_ms>nowMs-PWD_RESET_EMAIL_WINDOW_MS) perEmail++;
  }
  if(perEmail>=PWD_RESET_MAX_PER_EMAIL || globalCount>=PWD_RESET_MAX_GLOBAL)
    return '請求過於頻密，請稍後再試（約 30 分鐘後）';
  return '';
}
function prunePasswordResets(t,nowMs){
  // 公開入口唔可以俾人無限填表：清走 24 小時前嘅列（由底向上刪，索引唔會錯）。
  for(let i=t.data.length-1;i>=1;i--){
    const r=t.rows[i-1]; if(!r) continue;
    if(r.created_ms && r.created_ms<nowMs-PWD_RESET_KEEP_MS) t.sheet.deleteRow(i+1);
  }
}
function generateResetCode(){
  return (Utilities.getUuid()+Utilities.getUuid()).replace(/-/g,'').toUpperCase().substring(0,8);
}
function sendPasswordResetEmail(email,code,troopName){
  const label=String(troopName||'').trim()||'幼童軍旅團';
  const display=code.substring(0,4)+'-'+code.substring(4);
  const subject='【'+label+'】領袖帳戶密碼重設碼 / Password reset code';
  const body=[
    label+' 幼童軍進度追蹤系統',
    '',
    '我們收到「忘記密碼」申請。請回到登入頁，選「👨‍💼 領袖」→「🔑 忘記密碼？」，輸入下面嘅重設碼並設定新密碼（4-8 位）。',
    'We received a password reset request. On the sign-in page choose Leader -> Forgot password?, then enter the code below and set a new password (4-8 characters).',
    '',
    '重設碼 / Reset code：'+display,
    '有效時間 / Valid for：15 分鐘 / 15 minutes',
    '',
    '如非你本人申請，請忽略此電郵，密碼不會改變。請勿把重設碼轉發給任何人。',
    'If you did not request this, ignore this email and never share the code.',
    '',
    '收不到或已過期？可重新申請，或聯絡幼童軍團長／管理員喺「用戶管理」重設密碼。',
    'No email or expired? Request a new code, or ask your leader to reset it in User Management.',
    '',
    '（此電郵由旅團 Google Apps Script 自動發出，請勿回覆 / Do not reply）'
  ].join('\n');
  MailApp.sendEmail({to:email,subject:subject,body:body});
}
function handleRequestPasswordReset(body){
  body=body||{};
  const email=normalizeResetEmail(body.email);
  if(!validResetEmail(email))
    return jsonResponse({success:false,error:'請輸入有效的登記電郵 / Please enter a valid email'});
  const nowMs=Date.now();
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(8000)) return jsonResponse({success:false,error:'系統繁忙，請稍後再試'});
  try{
    const t=passwordResetTable();
    if(!t) return jsonResponse({success:false,error:'系統尚未初始化'});
    const rate=passwordResetRateLimit(t,email,nowMs);
    if(rate) return jsonResponse({success:false,error:rate});
    prunePasswordResets(t,nowMs);
    // 新申請一律取代同一電郵先前未用嘅碼，任何時間一個電郵只得一組有效碼。
    for(let i=0;i<t.rows.length;i++){
      const r=t.rows[i];
      if(r.email===email && (r.status==='pending'||r.status==='no_account')) passwordResetSetCell(t,r,'status','superseded');
    }
    const users=getUsersTable();
    const row=users?findUserRowByEmail(users,email):null;
    const eligible=!!row && isActiveStatus(row.status) && getRoleLevel(row.role)>=40 &&
                   row.role!=='super_admin' && !!String(row.email||'').trim() &&
                   !!String(row.password_hash||'').trim() &&
                   !isSuperAdminId(row.ymis) && !isSuperAdminReserved(row.ymis,email);
    const code=eligible?generateResetCode():'';
    const resetId='PWR_'+nowMs+'_'+Utilities.getUuid().replace(/-/g,'').substring(0,8);
    // 無合資格帳戶照記一列（唔寄信、唔存碼），令限速對所有電郵一致，亦唔透露帳號是否存在。
    t.sheet.appendRow([resetId,eligible?String(row.ymis):'',email,code?hashPassword(code):'',
      nowMs,nowMs+PWD_RESET_TTL_MS,0,eligible?'pending':'no_account','']);
    if(eligible){
      try{
        sendPasswordResetEmail(email,code,getTroopName());
        try{ PropertiesService.getScriptProperties().deleteProperty(PWD_RESET_MAIL_FLAG); }catch(e2){}
      }catch(e){
        Logger.log('password reset email failed');
        try{ PropertiesService.getScriptProperties().setProperty(PWD_RESET_MAIL_FLAG,String(nowMs)); }catch(e2){}
      }
    }
    // 無論有否帳戶或寄信成功與否，公開回應完全一致。
    return jsonResponse({success:true,message:'如果資料符合重設條件，請留意電郵；收不到請檢查垃圾郵件或聯絡領袖。'});
  }finally{ lock.releaseLock(); }
}
// 管理員一次過設定（喺 Apps Script 編輯器執行）：換上新 Code.gs 後執行一次，
// Google 會要求授權「傳送電郵」範圍，並寄一封測試信俾執行者自己，確認日後重設碼寄得出去。
// 唔需要寫任何工作表、唔需要 initializeSheets()、唔會改動任何帳號資料。
function testPasswordResetMail(){
  const me=String(Session.getActiveUser().getEmail()||'').trim();
  if(!me) throw new Error('搵唔到執行者電郵，請喺試算表嘅 Apps Script 執行');
  MailApp.sendEmail({to:me,subject:'幼童軍進度追蹤：忘記密碼發信測試',
    body:'這封測試電郵確認本旅團 Apps Script 已取得傳送電郵授權，領袖「忘記密碼」重設碼可以正常寄出。\n請勿回覆。'});
  try{ PropertiesService.getScriptProperties().deleteProperty(PWD_RESET_MAIL_FLAG); }catch(e){}
  return '測試電郵已寄出至 '+me;
}
function handleConfirmPasswordReset(body){
  body=body||{};
  const email=normalizeResetEmail(body.email);
  const code=normalizeResetCode(body.code);
  const newPw=String(body.new_password===undefined||body.new_password===null?'':body.new_password);
  const generic='重設碼不正確或已過期，請重新申請 / Invalid or expired reset code';
  if(!validResetEmail(email) || code.length!==8)
    return jsonResponse({success:false,error:generic});
  const pwErr=passwordRuleError(newPw);
  if(pwErr) return jsonResponse({success:false,error:pwErr});
  const nowMs=Date.now();
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(8000)) return jsonResponse({success:false,error:'系統繁忙，請稍後再試'});
  try{
    const t=passwordResetTable();
    if(!t) return jsonResponse({success:false,error:'系統尚未初始化'});
    let target=null;
    for(let i=0;i<t.rows.length;i++){
      const r=t.rows[i];
      if(r.email!==email || (r.status!=='pending' && r.status!=='no_account')) continue;
      if(r.expires_ms<=nowMs){ passwordResetSetCell(t,r,'status','expired'); continue; }
      if(!target || r.created_ms>target.created_ms) target=r;
    }
    if(!target) return jsonResponse({success:false,error:generic});
    if(target.attempts>=PWD_RESET_MAX_ATTEMPTS){
      passwordResetSetCell(t,target,'status','locked');
      return jsonResponse({success:false,error:generic});
    }
    if(!target.code_hash || !safeEqualText(hashPassword(code),target.code_hash)){
      const nextAttempts=target.attempts+1;
      passwordResetSetCell(t,target,'attempts',nextAttempts);
      if(nextAttempts>=PWD_RESET_MAX_ATTEMPTS) passwordResetSetCell(t,target,'status','locked');
      return jsonResponse({success:false,code:'INVALID_RESET_CODE',remaining:Math.max(0,PWD_RESET_MAX_ATTEMPTS-nextAttempts),error:'重設碼不正確，請檢查後再試'});
    }
    // 重設碼啱都要再驗一次帳戶狀態：期間被停用／降級／改電郵就唔可以改密碼。
    const users=getUsersTable();
    const row=users?findUserRowByYmis(users,target.ymis):null;
    if(!row || !isActiveStatus(row.status) || getRoleLevel(row.role)<40 || row.role==='super_admin' ||
       normalizeResetEmail(row.email)!==email || isSuperAdminId(row.ymis)){
      passwordResetSetCell(t,target,'status','void');
      return jsonResponse({success:false,error:generic});
    }
    users.sheet.getRange(row.rowIndex,users.col.password_hash+1).setValue(hashPasswordV2(newPw));
    if(users.col.force_change_password!==undefined)
      users.sheet.getRange(row.rowIndex,users.col.force_change_password+1).setValue(false);
    passwordResetSetCell(t,target,'status','used');
    passwordResetSetCell(t,target,'used_at',now());
    for(let i=0;i<t.rows.length;i++){
      const r=t.rows[i];
      if(r!==target && (r.email===email||r.ymis===target.ymis) && r.status==='pending')
        passwordResetSetCell(t,r,'status','superseded');
    }
    destroyUserTokens(target.ymis);
    PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+target.ymis);
    writeAudit('system','password_reset_by_email',target.ymis,'領袖以登記電郵重設碼自助重設密碼（不記錄重設碼／密碼）');
    return jsonResponse({success:true,message:'密碼已重設，請用新密碼登入'});
  }finally{ lock.releaseLock(); }
}
// 密碼重設成功後，該用戶所有舊 session 即刻失效（懷疑密碼外洩時尤其重要）。
function destroyUserTokens(ymis,keepToken){
  const sheet=tbl('Tokens'); if(!sheet||!ymis) return;
  const data=sheet.getDataRange().getValues();
  for(let i=data.length-1;i>=1;i--){ if(String(data[i][1]||'')===String(ymis) && (!keepToken || String(data[i][0])!==String(keepToken))) sheet.deleteRow(i+1); }
}
function handleApply(ymis,name,email,role,branch){
  // ：成員／領袖都可自行申請；角色嚴格驗證，只限 member / branch_leader。
  // 領袖免 YMIS（用電郵登入），領袖申請一律忽略 YMIS。
  ymis=String(ymis||'').trim(); name=safeSheetText(name,100);
  email=String(email||'').trim().substring(0,160); branch=safeSheetText(branch,100);
  role=String(role||'member').trim()||'member';
  if(APPLY_ROLES.indexOf(role)<0) return jsonResponse({success:false,error:'無效的申請角色'});
  if(!name) return jsonResponse({success:false,error:'請填寫姓名'});
  if(role==='member'){
    if(!/^\d{10}$/.test(ymis)) return jsonResponse({success:false,error:'成員需 10位 YMIS'});
  }else{
    // 領袖免 YMIS（用電郵登入）—— 忽略任何傳入的 YMIS，批准時一律自動編配內部 L 編號
    ymis='';
    if(!email) return jsonResponse({success:false,error:'領袖申請必須填寫聯絡電郵'});
  }
  if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonResponse({success:false,error:'Email 格式不正確'});
  if(isSuperAdminReserved(ymis,email)) return jsonResponse({success:false,error:'此帳號已被保留，請使用其他帳號'});
  // YMIS／Email 全表唯一（包括已停用帳號），同一個不可開另一個帳號
  const dupErr=findDuplicateAccountError(ymis,email);
  if(dupErr) return jsonResponse({success:false,error:dupErr});
  const sheet=tbl('Applications');
  if(!sheet) return jsonResponse({success:false,error:'Applications 工作表不存在，請先執行 initializeSheets()'});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(String(data[i][6])==='pending'){
      if(ymis && String(data[i][1])===ymis) return jsonResponse({success:false,error:'此 YMIS 已有待審批申請'});
      if(email && String(data[i][3]).toLowerCase()===email.toLowerCase()) return jsonResponse({success:false,error:'此 Email 已有待審批申請'});
    }
  }
  sheet.appendRow(['APP_'+Date.now(),ymis,name,email,role,branch||'','pending',now(),'','','']);
  return jsonResponse({success:true,message:'申請已提交，請等待領袖在前端審批'});
}
function handleGetApplications(){
  const sheet=tbl('Applications'); const apps=[];
  if(!sheet) return jsonResponse({success:true,applications:apps});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][6].toString()==='pending'){ apps.push({app_id:data[i][0].toString(),ymis:data[i][1]?data[i][1].toString():'',name:data[i][2].toString(),email:data[i][3]?data[i][3].toString():'',requested_role:(data[i][4]||'member').toString()||'member',branch:data[i][5]?data[i][5].toString():'',applied_at:data[i][7]?formatDate(data[i][7]):''}); } }
  return jsonResponse({success:true,applications:apps});
}
function handleReviewApplication(appId,decision,note,manager,tempPassword){
  // ：按申請人要求的角色開戶；若審批者權限層級不能設定該角色則退回 member
  // （批准後旅長仍可在「用戶管理」調整）。回應加 final_role + temp_password，首次登入須更改密碼。
  // 審批只可開出 member／branch_leader（即使有人手改 Sheet 寫入 group_leader／admin 亦會退回 member，配合旅長唯一鎖）
  if(decision!=='approved' && decision!=='rejected') return jsonResponse({success:false,error:'無效決定'});
  const sheet=tbl('Applications');
  if(!sheet) return jsonResponse({success:false,error:'找不到 Applications 工作表'});
  const data=sheet.getDataRange().getValues();
  let rowIndex=-1, appData=null;
  for(let i=1;i<data.length;i++){ if(String(data[i][0])===String(appId)){ rowIndex=i+1; appData=data[i]; break; } }
  if(!appData || String(appData[6])!=='pending') return jsonResponse({success:false,error:'找不到待審批申請'});
  const reviewerYmis=sheetActor((manager && manager.ymis)?String(manager.ymis):String(manager||''));
  if(decision==='rejected'){
    sheet.getRange(rowIndex,7).setValue('rejected');
    sheet.getRange(rowIndex,9).setValue(reviewerYmis);
    sheet.getRange(rowIndex,10).setValue(now());
    sheet.getRange(rowIndex,11).setValue(note||'');
    writeAudit(reviewerYmis,'reject_application',String(appData[1]),String(appId));
    return jsonResponse({success:true,message:'已拒絕申請'});
  }
  const requestedRole=String(appData[4]||'member');
  const finalRole=(APPLY_ROLES.indexOf(requestedRole)>=0 && canManageUser(manager,requestedRole))?requestedRole:'member';
  let ymis=String(appData[1]||'').trim();
  const appName=String(appData[2]||'');
  const appEmail=String(appData[3]||'').trim();
  const branchVal=safeSheetText(appData[5],100);
  // 領袖免 YMIS —— 批准時一律自動編配內部 L 編號（即使因審批者權限不足而退回 member 也一樣，
  // 否則該申請會永遠卡在待批無法批准；一律用 Email 登入）
  if(!ymis){ ymis=generateLeaderId(); }
  if(isSuperAdminReserved(ymis,appEmail)) return jsonResponse({success:false,error:'此帳號已被保留，不能開戶'});
  // YMIS／Email 全表唯一（包括已停用帳號）——審批時若已被佔用則退回，不可重複開戶
  const dupErr=findDuplicateAccountError(ymis,appEmail);
  if(dupErr) return jsonResponse({success:false,error:dupErr});
  const password=String(tempPassword||generateTemporaryPassword());
  const isLeaderFinal=(finalRole!=='member');
  // member：branch 欄沿用小隊（向後兼容舊申請）；leader：squad 留空，branch 存旅團／分支名稱
  const userBranch=branchVal;
  const userSquad=isLeaderFinal?'':branchVal;
  const uSheet=tbl('Users');
  if(!uSheet) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  // 按表頭寫入（兼容 15／16 欄舊表；缺欄自動補上，確保首次登入強制更改密碼生效）
  // 改用 ensureUserHeaders —— 連 status／last_login 等標準欄都齊備，新開帳號不會因缺 status 欄而在用戶管理隐形
  const headers=ensureUserHeaders(uSheet);
  const row=new Array(headers.length).fill('');
  function set(n,v){ const c=headers.indexOf(n); if(c>=0) row[c]=v; }
  const nowStr=now();
  set('ymis',ymis); set('name',appName); set('email',appEmail); set('role',finalRole);
  set('password_hash',hashPasswordV2(password)); set('branch',userBranch);
  set('can_tick',isLeaderFinal); set('auth_by',reviewerYmis); set('auth_date',nowStr);
  set('created_at',nowStr); set('last_login',''); set('status','active');
  set('allowed_badges',isLeaderFinal?'*':''); set('squad',userSquad); set('squad_role','member');
  set('force_change_password',true);
  uSheet.appendRow(row);
  const mSheet=tbl('成員名單');
  if(mSheet) mSheet.appendRow([ymis,appName,new Date(),isLeaderFinal?'':userBranch,appEmail,userSquad]);
  sheet.getRange(rowIndex,7).setValue('approved');
  sheet.getRange(rowIndex,9).setValue(reviewerYmis);
  sheet.getRange(rowIndex,10).setValue(nowStr);
  sheet.getRange(rowIndex,11).setValue(note||'');
  writeAudit(reviewerYmis,'approve_application',ymis,String(appId)+' → '+finalRole);
  return jsonResponse({success:true,message:'已批准並建立帳戶',final_role:finalRole,ymis:ymis});
}
function handleUpdateUserRole(targetYmis,newRole,canTick,managerYmis, allowedBadges, squad, squadRole, managerOverride){
  const normalizedSquadRole=squadRole===undefined?undefined:normalizeSquadRole(squadRole);
  if(normalizedSquadRole!==undefined&&VALID_SQUAD_ROLES.indexOf(normalizedSquadRole)<0) return jsonResponse({success:false,error:'無效的小隊職務'});
  const manager=managerOverride||getUser(managerYmis);
  if(!manager) return jsonResponse({success:false,error:'找不到管理員'});
  // 角色只會喺「明確提供」同「有效」時才寫入：
  //   舊版 updatePermissions／上游同步只送 can_tick／allowed_badges（冇 new_role），
  //   以前會把 new_role=undefined 寫入 role 欄 → 靜靜將領袖／管理員降為 member。
  const rawRole=String(newRole===undefined||newRole===null?'':newRole).trim();
  if(rawRole && VALID_ROLES.indexOf(rawRole)<0) return jsonResponse({success:false,error:'無效角色：'+rawRole});
  const roleProvided=!!rawRole;
  // super_admin 可以改任何人，admin 可改旅長／幼童軍領袖／成員，旅長可改幼童軍領袖／成員，幼童軍領袖可改成員
  if(roleProvided && manager.role!=='super_admin' && !canManageRole(manager.role,rawRole) && manager.role!=='admin') return jsonResponse({success:false,error:'權限不足，你的等級不可設定此角色'});
  // 旅長全團只可有一位（換人流程：先將現任轉為其他角色，再升新人）
  // 拒絕時回傳現任旅長姓名（gslLockMsg）；更新同一人時以 exclude 自己避免自鎖
  if(rawRole==='group_leader'){
    const cur=findActiveGroupLeader(targetYmis);
    if(cur) return jsonResponse({success:false,error:gslLockMsg(cur.name)});
  }
  const t=getUsersTable();
  if(!t) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.ymis===targetYmis && isActiveStatus(r.status)){
      const targetRole=roleProvided?rawRole:String(r.role||'member');
      if(manager.role!=='super_admin' && !canManageRole(manager.role,targetRole) && manager.role!=='admin') return jsonResponse({success:false,error:'權限不足，你的等級不可設定此角色'});
      const sheet=t.sheet;
      let squadRoleCol=-1;
      if(normalizedSquadRole!==undefined){
        squadRoleCol=ensureUserHeaders(sheet).indexOf('squad_role');
        if(squadRoleCol<0) return jsonResponse({success:false,error:'Users 表缺少 squad_role 欄'});
      }
      if(roleProvided) sheet.getRange(r.rowIndex,t.col.role+1).setValue(rawRole);
      // can_tick 同樣只喺有提供時才寫（undefined 以前會清空欄位＝靜靜收回權限）
      if(canTick!==undefined && canTick!==null){
        const tickOn=canTick===true || String(canTick).toUpperCase()==='TRUE' || String(canTick)==='1';
        sheet.getRange(r.rowIndex,t.col.can_tick+1).setValue(tickOn);
      }
      sheet.getRange(r.rowIndex,t.col.auth_by+1).setValue(sheetActor(managerYmis));
      sheet.getRange(r.rowIndex,t.col.auth_date+1).setValue(now());
      if(squad!==undefined) sheet.getRange(r.rowIndex,t.col.squad+1).setValue(squad||'');
      if(normalizedSquadRole!==undefined) sheet.getRange(r.rowIndex,squadRoleCol+1).setValue(normalizedSquadRole);
      // 處理細緻權限：若提供 allowedBadges，寫入 allowed_badges 欄
      if(allowedBadges!==undefined && allowedBadges!==null){
        sheet.getRange(r.rowIndex,t.col.allowed_badges+1).setValue(allowedBadges);
      } else if(roleProvided) {
        // 默認：領袖全部 (*)，成員無（只喺明確改角色時才補預設，唔會蓋走既有權限）
        const def=defaultAllowedBadges(rawRole);
        if(!String(r.allowed_badges||'').trim()) sheet.getRange(r.rowIndex,t.col.allowed_badges+1).setValue(def);
      }
      return jsonResponse({success:true,role:targetRole,can_tick:(canTick===undefined||canTick===null)?!!r.can_tick:(canTick===true||String(canTick).toUpperCase()==='TRUE'||String(canTick)==='1')});
    }
  }
  return jsonResponse({success:false,error:'找不到用戶'});
}
// 更新小隊職務（隊員／隊長／副隊長），不改登入角色或進度權限；純成員首次編輯時只在成員名單最右新增相容欄。
function handleUpdateMemberSquadRole(targetYmis,squadRole,manager){
  targetYmis=String(targetYmis||'').trim();
  squadRole=normalizeSquadRole(squadRole);
  if(!targetYmis) return jsonResponse({success:false,error:'請提供 YMIS'});
  if(VALID_SQUAD_ROLES.indexOf(squadRole)<0) return jsonResponse({success:false,error:'無效的小隊職務'});
  if(!manager || getRoleLevel(manager.role)<40) return jsonResponse({success:false,error:'權限不足'});
  if(String(manager.ymis||'')===targetYmis) return jsonResponse({success:false,error:'不能修改自己的小隊職務'});
  if(!canManageUser(manager,'member')) return jsonResponse({success:false,error:'權限不足，不可修改此成員'});

  const t=getUsersTable();
  if(t){
    const row=findUserRowByYmis(t,targetYmis);
    if(row){
      if(!isActiveStatus(row.status)) return jsonResponse({success:false,error:'帳號已停用，請先重新啟用'});
      if(row.role!=='member') return jsonResponse({success:false,error:'只有幼童軍成員可設定小隊職務'});
      const headers=ensureUserHeaders(t.sheet);
      const squadRoleCol=headers.indexOf('squad_role');
      if(squadRoleCol<0) return jsonResponse({success:false,error:'Users 表缺少 squad_role 欄'});
      t.sheet.getRange(row.rowIndex,squadRoleCol+1).setValue(squadRole);
      writeAudit(manager.ymis,'update_squad_role',targetYmis,squadRole);
      return jsonResponse({success:true});
    }
  }

  // 純成員沒有 Users 列，仍可設定小隊職務；新增欄位只寫在最右，不更動舊欄資料。
  const mSheet=tbl('成員名單');
  const member=findMemberListRow(targetYmis);
  if(!mSheet||!member) return jsonResponse({success:false,error:'找不到成員'});
  const squadRoleCol=getMemberListSquadRoleColumn(mSheet,true);
  if(squadRoleCol<0) return jsonResponse({success:false,error:'無法建立小隊職務欄'});
  mSheet.getRange(member.rowIndex,squadRoleCol+1).setValue(squadRole);
  writeAudit(manager.ymis,'update_squad_role',targetYmis,squadRole);
  return jsonResponse({success:true});
}
function handleUpdateConfig(key,value,ymis){
  ymis=sheetActor(ymis);
  const sheet=tbl('SystemConfig'); const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){ if(data[i][0]===key){ sheet.getRange(i+1,2).setValue(value); sheet.getRange(i+1,3).setValue(now()); sheet.getRange(i+1,4).setValue(ymis); return jsonResponse({success:true}); } }
  sheet.appendRow([key,value,now(),ymis]); return jsonResponse({success:true});
}
function handleGetConfig(){
  const sheet=tbl('SystemConfig');
  const cfg={};
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(data[i][0]) cfg[data[i][0].toString()]=data[i][1]?data[i][1].toString():'';
    }
  }
  // 默認值
  if(!cfg['allow_member_view_others']) cfg['allow_member_view_others']='false';
  if(!cfg['member_progress_scope']) cfg['member_progress_scope']='private';
  if(!cfg['allow_squad_comparison']) cfg['allow_squad_comparison']='false';
  return jsonResponse({success:true,config:cfg});
}
function getMembers(){
  const mSheet=tbl('成員名單'); const members=[];
  if(mSheet){ const data=mSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][0]){ const y=data[i][0].toString().trim(); if(isSuperAdminId(y)) continue; members.push({ymis:y,name:data[i][1]?data[i][1].toString():'',squad:data[i][5]?data[i][5].toString():''}); } } }
  // 改用 getUsersTable（表頭解析＋status 空白視為 active）
  const t=getUsersTable();
  if(t){ t.list.forEach(function(r){ if(isActiveStatus(r.status) && r.ymis && !isSuperAdminReserved(r.ymis,r.email)){ if(!members.some(m=>m.ymis===r.ymis)){ members.push({ymis:r.ymis,name:r.name,squad:r.squad}); } } }); }
  return members;
}
// 移除舊部署可能已寫入 Users／成員名單的保留帳號列（只匹配保留帳號識別字／內部電郵，不會誤刪其他帳號）
// Remove any legacy reserved-account rows (matching reserved-account identifiers only — never touches other accounts).
/**
 * 舊部署可能已經把保留帳號識別字寫過落表（Tokens／操作紀錄／EC_ACCESS_LOG）。
 * 呢度把嗰啲格改成中性代號，令 SHEET 搜帳號名／電郵零命中；只改值，唔刪任何紀錄。
 */
function purgeSuperAdminLabels(){
  // 舊部署寫過嘅保留帳號識別字（帳號名／內部電郵／中性代號）
  // 一律改成中性「system」（與新 writeAudit 同一套中性代號）
  let fixed=0;
  const names=['Tokens','操作紀錄','EC_ACCESS_LOG'];
  for(let i=0;i<names.length;i++){
    const sh=tbl(names[i]); if(!sh) continue;
    let d; try{ d=sh.getDataRange().getValues(); }catch(e){ continue; }
    for(let r=0;r<d.length;r++){
      for(let c=0;c<d[r].length;c++){
        const v=String(d[r][c]==null?'':d[r][c]);
        if(v && isSuperAdminId(v)){
          try{ sh.getRange(r+1,c+1).setValue('system'); fixed++; }catch(e){}
        }
      }
    }
  }
  return fixed;
}
function removeSuperAdminRows(){
  try{
    // 改用 getUsersTable（表頭解析），欄位調動也不會誤刪其他帳號
    const t=getUsersTable();
    if(t){ for(let i=t.list.length-1;i>=0;i--){ if(isSuperAdminReserved(t.list[i].ymis,t.list[i].email)) t.sheet.deleteRow(t.list[i].rowIndex); } }
  }catch(e){}
  try{
    const m=tbl('成員名單');
    if(m){ const d=m.getDataRange().getValues(); for(let i=d.length-1;i>=1;i--){ if(isSuperAdminId(d[i][0])) m.deleteRow(i+1); } }
  }catch(e){}
}
// removeSuperAdminTokenRows()：清除 Tokens 表內舊版以保留帳號（帳號名／中性代號／cbs-super-v1- 前綴）
// 寫入嘅 session 行（舊版登入紀錄）；新 token 無狀態、唔會再寫入。initializeSheets() 會自動執行。
function removeSuperAdminTokenRows(){
  const sheet=tbl('Tokens'); if(!sheet) return {success:true,removed:0,message:'Tokens 工作表不存在'};
  const data=sheet.getDataRange().getValues();
  let removed=0;
  for(let i=data.length-1;i>=1;i--){
    const y=String(data[i][1]||'').trim();
    if(isSuperAdminId(y) || String(data[i][0]||'').indexOf(SUPER_TOKEN_PREFIX)===0){ sheet.deleteRow(i+1); removed++; }
  }
  return {success:true,removed:removed};
}
function handleLoad(loadUser){
  const ss=getSheet();
  const pSheet=tbl('進度追蹤'); const progress={};
  // 新版：回傳第 6 欄「備註」（活動細項／過渡等同紀錄的來源說明）。
  // 舊後端不回傳 note 時，前端會以空字串補位（向下兼容，見 index.html loadItemsAndProgress）。
  if(pSheet){ const data=pSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ const ymis=data[i][0].toString(); if(!ymis) continue; if(!progress[ymis]) progress[ymis]={}; progress[ymis][data[i][1].toString()]={date:data[i][2]?formatDate(data[i][2]):'',confirmer:data[i][4]?data[i][4].toString():'',note:data[i][5]?data[i][5].toString():''}; } }
  // 簡化版：同時提供 flat
  const flat={}; for(const y in progress){ flat[y]={}; for(const k in progress[y]){ flat[y][k]=progress[y][k].date; } }
  const members=getMembers();
  // pending requests
  const prSheet=tbl('待批完成'); const pending=[];
  if(prSheet){ const data=prSheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][7].toString()==='pending'){ const level=normalizeLevel_(data[i][13]); const rec={request_id:data[i][0].toString(),ymis:data[i][1].toString(),name:data[i][2].toString(),item_id:data[i][3].toString(),item_name:data[i][4].toString(),requested_date:data[i][5]?formatDate(data[i][5]):'',evidence:data[i][6]?data[i][6].toString():'',status:'pending',created_at:data[i][8]?formatDate(data[i][8]):''}; if(level) rec.level=level; pending.push(rec); } } }
  // other badges
  // col1=YMIS, col2=獎章ID, col3=名稱, col4=日期, col5=證書, col6=備註, col7=更新時間, col8=級別。
  // 有級別的列用後綴鍵（'A26-E'），舊列（無級別）仍然用 'A26' —— 同一徽章多級不會互相覆蓋。
  const other=buildOtherBadgesMap_();
  // 活動履歷回包（logsSupported 讓前端分辨後端是否已升級）
  const lSheet=tbl(LOG_SHEET_NAME);
  // 待批履歷（團員自行申報，logRequestsSupported 讓前端分辨後端是否已升級）
  // 領袖（can_tick）可見全部待批；其他登入者只見自己的申報；未登入（apikey 載入）不傳待批。
  const lrSheet=tbl(LOG_REQ_SHEET_NAME);
  const isLogReviewer=!!(loadUser && canUserTick(loadUser.role));
  // 未登入（apikey 載入）→ 不回傳待批申報；領袖 → 全部；團員 → 只見自己
  const logReqList=(lrSheet && loadUser) ? getLogRequestsList(isLogReviewer?null:loadUser.ymis) : [];
  const releaseStatus=getCubGsReleaseStatus();
  // me：每次載入都回傳登入者「最新」角色／勾選授權，令管理員剛改完嘅權限即時生效，
  // 唔需要對方登出再登入（舊前端只用登入嗰刻嘅快照）。
  const me=loadUser?{ymis:loadUser.ymis,name:loadUser.name,role:loadUser.role,can_tick:!!loadUser.can_tick,allowed_badges:loadUser.allowed_badges||'',squad:loadUser.squad||'',squad_role:loadUser.squad_role||''}:null;
  return jsonResponse(Object.assign({success:true,me:me,members:members,progress:progress,flatProgress:flat,pendingRequests:pending,otherBadges:other,logs:getLogRecordsList(loadUser?(canUserTick(loadUser.role)?null:loadUser.ymis):null, !!loadUser&&canUserTick(loadUser.role)),logsSupported:!!lSheet,logRequests:logReqList,logRequestsSupported:!!lrSheet},releaseStatus));
}
function handleSave(changes, confirmer){
  const sheet=tbl('進度追蹤'); if(!sheet) return jsonResponse({success:false,error:'Sheet not found'});
  let processed=0;
  changes.forEach(function(c){
    // 安全網：活動徽章編號（A01–A42、A09-*、A25-*）永不寫入「進度追蹤」，
    // 一律轉寫「其他獎章」，否則活動徽章頁及 getOtherBadges 都讀不到（「批准後消失」）。
    // 舊前端 localStorage 內殘留的此類待存變更亦靠此處修正。
    if(isActivityBadgeId_(c.itemId)){
      const idLevel=splitBadgeIdLevel_(c.itemId, c.level);
      if(c.uncomplete) deleteOtherBadgeRow_(c.ymis,idLevel.id,idLevel.level);
      else upsertOtherBadgeRecord_(c.ymis,idLevel.id,c.name||idLevel.id,c.date||'',undefined,
        Object.prototype.hasOwnProperty.call(c,'note')?safeSheetText(c.note,500):undefined,idLevel.level);
      processed++;
      return;
    }
    const data=sheet.getDataRange().getValues(); let found=false;
    // 新版：只有請求「明確帶有」 note 欄才會改寫備註；
    // 舊前端不送 note 時保留 Sheet 內既有備註，不會被清空。
    const hasNote=Object.prototype.hasOwnProperty.call(c,'note');
    const noteValue=hasNote?safeSheetText(c.note,500):'';
    for(let i=1;i<data.length;i++){
      if(data[i][0].toString()===c.ymis && data[i][1].toString()===c.itemId){
        if(c.uncomplete){ sheet.deleteRow(i+1); } else {
          sheet.getRange(i+1,3).setValue(c.date);
          sheet.getRange(i+1,4).setValue(new Date());
          sheet.getRange(i+1,5).setValue(sheetActor(confirmer||c.confirmer||''));
          if(hasNote) sheet.getRange(i+1,6).setValue(noteValue);
        }
        found=true; processed++; break;
      }
    }
    if(!found && !c.uncomplete){
      sheet.appendRow([c.ymis,c.itemId,c.date,new Date(),sheetActor(confirmer||c.confirmer||''),hasNote?noteValue:'']);
      processed++;
    }
  });
  return jsonResponse({success:true,processed:processed});
}
function handleAddMember(ymis,name,squad,squadRole){
  squadRole=normalizeSquadRole(squadRole);
  if(VALID_SQUAD_ROLES.indexOf(squadRole)<0) return jsonResponse({success:false,error:'無效的小隊職務'});
  let sheet=tbl('成員名單');
  if(!sheet){ sheet=getSheet().insertSheet('成員名單'); _sheetCache['成員名單']=sheet; sheet.appendRow(['YMIS','姓名','加入日期']); }
  ymis=String(ymis||'').trim();
  // YMIS 唯一 —— 已在成員名單或已有帳號（不論狀態）都不可重複新增
  if(ymis){
    if(findMemberListRow(ymis)) return jsonResponse({success:false,error:'此 YMIS 已在成員名單，不可重複新增'});
    const dup=findDuplicateAccountError(ymis,'');
    if(dup) return jsonResponse({success:false,error:dup});
  }
  const squadRoleCol=squadRole==='member'?-1:getMemberListSquadRoleColumn(sheet,true);
  if(squadRole!=='member'&&squadRoleCol<0) return jsonResponse({success:false,error:'無法建立小隊職務欄'});
  sheet.appendRow([ymis,name,new Date(),'','',squad||'']);
  if(squadRoleCol>=0) sheet.getRange(sheet.getLastRow(),squadRoleCol+1).setValue(squadRole);
  return jsonResponse({success:true});
}

// 開單一帳戶的共用核心邏輯（handleAddUser 與 handleBulkAddUsers 共用，保證行為一致）。
// 回傳純物件 {success,error,ymis,message}；success=false 代表該列被拒（不回滾、不寫入）。
function createUserRecord(body,mgr){
  let ymis=(body.ymis||'').toString().trim();
  const name=(body.name||'').toString().trim();
  const role=(body.role||'member').toString().trim();
  const email=(body.email||'').toString().trim();
  const password=(body.password||'').toString();
  const squad=(body.squad||'').toString().trim();
  const squadRole=normalizeSquadRole(body.squad_role);
  const canTick=body.can_tick===true||body.can_tick==='true'||body.can_tick==='TRUE';
  // 角色嚴格驗證＋權限收緊 —— 開戶者只可開立自己等級可管理的角色
  // （保留帳號經 getUser 取回 role==='super_admin'，canManageUser 一律通過，行為不變）
  if(VALID_ROLES.indexOf(role)<0) return {success:false,error:'無效角色：'+role};
  if(VALID_SQUAD_ROLES.indexOf(squadRole)<0) return {success:false,error:'無效的小隊職務：'+squadRole};
  if(!canManageUser(mgr,role)) return {success:false,error:'權限不足，你的等級不可開立此角色'};
  // 領袖免 YMIS（用電郵登入）—— 領袖留空 YMIS 且有 Email 即自動編配內部 L 編號
  if(!ymis && role!=='member'){
    if(!email) return {success:false,error:'領袖開戶必須填寫 Email（用作登入帳號）'};
    ymis=generateLeaderId();
  }
  if(!/^(\d{10}|L\d+)$/.test(ymis)) return {success:false,error:'YMIS 須為 10 位數字（領袖可留空，會自動編配）'};
  if(!name) return {success:false,error:'請填寫姓名'};
  if(password && !role) return {success:false,error:'開立帳號需指定 role'};
  if(password){ const pwErr=passwordRuleError(password); if(pwErr) return {success:false,error:pwErr}; }
  if(isSuperAdminReserved(ymis,body.email)) return {success:false,error:'此帳號已被保留，請使用其他帳號'};
  // YMIS／Email 全表唯一（包括已停用帳號）—— 同一個 YMIS／Email 不可開第二個帳號；
  // 舊帳號已停用時提示改用「重新啟用」，不再產生重複列（重複列曾導致重設密碼寫錯列）
  const dupErr=findDuplicateAccountError(ymis,email);
  if(dupErr) return {success:false,error:dupErr};
  // YMIS 已在成員名單（純成員）→ 允許「開通帳號」（建立 Users 列，成員名單不會重複加入）
  const alreadyInMemberList=!!findMemberListRow(ymis);
  // 旅長全團只可有一位
  // 拒絕時回傳現任旅長姓名（gslLockMsg，不外洩內部 L 編號）；同一批中的多列旅長亦依序被鎖
  if(role==='group_leader'){
    const cur=getActiveGroupLeader();
    if(cur) return {success:false,error:gslLockMsg(cur.name)};
  }
  const nowStr=now();
  const uSheet=tbl('Users');
  if(!uSheet) return {success:false,error:'找不到 Users 工作表'};
  // 先確保標準表頭齊備（status／last_login 等缺欄自動補），開戶不會寫進不存在的欄
  const headers=ensureUserHeaders(uSheet);
  const row=new Array(Math.max(uSheet.getLastColumn(),headers.length)).fill('');
  function set(n,v){ const c=headers.indexOf(n); if(c>=0) row[c]=v; }
  set('ymis',ymis); set('name',name); set('email',(body.email||'').toString().trim());
  set('role',role); set('branch',squad); set('squad',squad); set('squad_role',squadRole);
  set('can_tick',canTick);
  if(password){ set('password_hash',hashPasswordV2(password)); set('auth_by','bulk_onboard'); set('auth_date',nowStr); set('status','active'); set('allowed_badges', role==='member'?'':'*'); set('force_change_password',true); }
  else { set('status','active'); }
  set('created_at',nowStr);
  uSheet.appendRow(row);
  let mSheet=tbl('成員名單');
  if(!mSheet){ mSheet=getSheet().insertSheet('成員名單'); _sheetCache['成員名單']=mSheet; mSheet.appendRow(['YMIS','姓名','加入日期','支部','聯絡','小隊']); }
  if(!alreadyInMemberList) mSheet.appendRow([ymis,name,new Date(),'','',squad]); // 純成員已在此名單 → 不重複加入
  writeAudit(mgr?String(mgr.ymis||'admin'):'admin','add_user',ymis,name+' ('+role+')');
  return {success:true,ymis:ymis,message:'帳號已建立'+(password?'（請提醒首次登入修改密碼）':(alreadyInMemberList?'（純成員已開通帳號）':'（成員，未設密碼）'))};
}
function handleAddUser(body,mgr){ return jsonResponse(createUserRecord(body,mgr)); }
// 批量開戶（CSV／JSON 匯入）。逐列呼叫 createUserRecord：
// - 領袖列留空 ymis 自動編配內部 L 編號（用電郵登入）
// - 若已有活躍旅長，重複開立 group_leader 的列會被拒絕並回傳現任旅長姓名
// - branch_leader 只能開立 member（權限收緊，於 createUserRecord 內執行）
// 回傳 per-row 結果（success 總數 / skipped 總數），前端可即時標紅失敗列。
function handleBulkAddUsers(users,mgr){
  if(!Array.isArray(users)||users.length===0) return jsonResponse({success:false,error:'沒有可匯入的用戶資料'});
  if(users.length>500) return jsonResponse({success:false,error:'一次最多 500 列，請分批匯入'});
  const results=[];
  let ok=0;
  users.forEach(function(u){
    u=u||{};
    const r=createUserRecord({ymis:u.ymis,name:u.name,email:u.email,role:u.role||'member',squad:u.squad,squad_role:u.squad_role,can_tick:u.can_tick,password:u.password},mgr);
    if(r.success) ok++;
    results.push({success:!!r.success,ymis:r.ymis||String(u.ymis||''),name:String(u.name||''),error:r.success?'':r.error,message:r.success?r.message:''});
  });
  return jsonResponse({success:true,ok:ok,skipped:results.length-ok,results:results,message:'批量開戶完成：'+ok+' 成功，'+(results.length-ok)+' 失敗'});
}
// 待批完成
function handleDeactivateUser(body,signedManager){
  const ymis=(body.target_ymis||'').toString().trim();
  if(!ymis) return jsonResponse({success:false,error:'請提供 YMIS'});
  if(isSuperAdminId(ymis)) return jsonResponse({success:false,error:'不能停用此系統帳號'});
  const manager=signedManager||getUser(validateToken(body.token));
  if(!manager) return jsonResponse({success:false,error:'未授權'});
  if(manager.ymis===ymis) return jsonResponse({success:false,error:'不能停用自己'});
  const target=getUser(ymis);
  if(!target) return jsonResponse({success:false,error:'找不到用戶'});
  if(!canManageRole(manager.role, target.role) && manager.role!=='super_admin') return jsonResponse({success:false,error:'權限不足，不能停用該角色'});
  const t=getUsersTable();
  if(!t) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  for(let i=0;i<t.list.length;i++){
    const r=t.list[i];
    if(r.ymis===ymis && isActiveStatus(r.status)){ // status 空白亦視為 active，可正常停用
      t.sheet.getRange(r.rowIndex,t.col.status+1).setValue('inactive');
      try{
        const tSheet=tbl('Tokens');
        if(tSheet){
          const td=tSheet.getDataRange().getValues();
          for(let j=td.length-1;j>=1;j--){ if(td[j][1] && td[j][1].toString()===ymis) tSheet.deleteRow(j+1); }
        }
      }catch(e){}
      try{
        const mSheet=tbl('成員名單');
        if(mSheet){ const md=mSheet.getDataRange().getValues(); for(let k=md.length-1;k>=1;k--){ if(md[k][0] && md[k][0].toString()===ymis) mSheet.deleteRow(k+1); } }
      }catch(e){}
      writeAudit(manager.ymis,'deactivate_user',ymis,'帳號停用');
      return jsonResponse({success:true,message:'已停用'});
    }
  }
  return jsonResponse({success:false,error:'找不到活躍用戶'});
}

// ===== 新增：重新啟用／修改成員資料／刪除成員 =====
// 重新啟用已停用帳號：status 回 active、密碼重設為預設（1234）並強制首次登入改密、
// 成員名單若在停用時被移除則補回。旅長唯一鎖同樣適用（不可啟用第二位旅長）。
function handleReactivateUser(body,signedManager){
  const targetYmis=String(body.target_ymis||'').trim();
  if(!targetYmis) return jsonResponse({success:false,error:'請提供 YMIS'});
  if(isSuperAdminId(targetYmis)) return jsonResponse({success:false,error:'系統保留帳號，無需啟用'});
  const manager=signedManager||getUser(validateToken(body.token));
  if(!manager) return jsonResponse({success:false,error:'未授權'});
  const t=getUsersTable();
  if(!t) return jsonResponse({success:false,error:'找不到 Users 工作表'});
  const row=findUserRowByYmis(t,targetYmis);
  if(!row) return jsonResponse({success:false,error:'找不到帳號'});
  if(isActiveStatus(row.status)) return jsonResponse({success:false,error:'此帳號已是啟用狀態'});
  if(manager.ymis===targetYmis) return jsonResponse({success:false,error:'不能對自己操作'});
  if(!canManageUser(manager,row.role)) return jsonResponse({success:false,error:'權限不足，不可啟用此角色的帳號'});
  // 旅長全團只可有一位 —— 重新啟用旅長亦受鎖
  if(row.role==='group_leader'){
    const cur=findActiveGroupLeader(targetYmis);
    if(cur) return jsonResponse({success:false,error:gslLockMsg(cur.name)});
  }
  t.sheet.getRange(row.rowIndex,t.col.status+1).setValue('active');
  // 密碼一併重設（舊密碼多數已無人記得）；首次登入強制改密
  t.sheet.getRange(row.rowIndex,t.col.password_hash+1).setValue(hashPasswordV2(DEFAULT_TEMP_PASSWORD));
  t.sheet.getRange(row.rowIndex,t.col.force_change_password+1).setValue(true);
  // 成員名單在停用時被移除 → 補回
  try{
    if(!findMemberListRow(targetYmis)){
      const mSheet=tbl('成員名單');
      if(mSheet) mSheet.appendRow([targetYmis,row.name,new Date(),row.role==='member'?(row.branch||''):'',row.email,row.squad||'']);
    }
  }catch(e){}
  // 舊 token 全部失效以外的處理不需要（停用時已清）；保險起見再清一次
  try{
    const tSheet=tbl('Tokens');
    if(tSheet){ const td=tSheet.getDataRange().getValues(); for(let j=td.length-1;j>=1;j--){ if(td[j][1] && td[j][1].toString()===targetYmis) tSheet.deleteRow(j+1); } }
  }catch(e){}
  writeAudit(manager.ymis,'reactivate_user',targetYmis,'帳號重新啟用（密碼重設為預設，首次登入須改密）');
  return jsonResponse({success:true,message:'已重新啟用，首次登入須改密'});
}
// 修改成員資料（姓名／小隊）：同步 Users 及 成員名單。純成員（無帳號）也可改。
function handleUpdateMemberEntry(body,signedManager){
  const targetYmis=String(body.target_ymis||'').trim();
  const name=safeSheetText(body.name,100);
  const squad=body.squad===undefined?undefined:safeSheetText(body.squad,20);
  if(!targetYmis) return jsonResponse({success:false,error:'請提供 YMIS'});
  if(!name) return jsonResponse({success:false,error:'請填寫姓名'});
  const manager=signedManager||getUser(validateToken(body.token));
  if(!manager) return jsonResponse({success:false,error:'未授權'});
  if(getRoleLevel(manager.role)<40) return jsonResponse({success:false,error:'權限不足'});
  let updatedMember=false, updatedUser=false;
  // 成員名單
  const mSheet=tbl('成員名單');
  if(mSheet){
    const md=mSheet.getDataRange().getValues();
    for(let i=1;i<md.length;i++){
      if(md[i][0] && String(md[i][0]).trim()===targetYmis){
        mSheet.getRange(i+1,2).setValue(name);
        if(squad!==undefined) mSheet.getRange(i+1,6).setValue(squad||'');
        updatedMember=true;
        break;
      }
    }
  }
  // Users（如有帳號）
  const t=getUsersTable();
  if(t){
    const row=findUserRowByYmis(t,targetYmis);
    if(row){
      if(!canManageUser(manager,row.role)) return jsonResponse({success:false,error:'權限不足，不可修改此用戶'});
      t.sheet.getRange(row.rowIndex,t.col.name+1).setValue(name);
      if(squad!==undefined) t.sheet.getRange(row.rowIndex,t.col.squad+1).setValue(squad||'');
      updatedUser=true;
    }
  }
  if(!updatedMember&&!updatedUser) return jsonResponse({success:false,error:'找不到成員'});
  writeAudit(manager.ymis,'update_member',targetYmis,name+(squad!==undefined?(' / 小隊:'+squad):''));
  return jsonResponse({success:true,message:'已更新'});
}
// 刪除成員：移出成員名單；如有帳號則一併停用（Users 保留列作紀錄，YMIS 亦不會被重用）。
function handleDeleteMemberEntry(body,signedManager){
  const targetYmis=String(body.target_ymis||'').trim();
  if(!targetYmis) return jsonResponse({success:false,error:'請提供 YMIS'});
  const manager=signedManager||getUser(validateToken(body.token));
  if(!manager) return jsonResponse({success:false,error:'未授權'});
  if(getRoleLevel(manager.role)<40) return jsonResponse({success:false,error:'權限不足'});
  if(manager.ymis===targetYmis) return jsonResponse({success:false,error:'不能刪除自己'});
  const t=getUsersTable();
  const row=t?findUserRowByYmis(t,targetYmis):null;
  if(row && !canManageUser(manager,row.role)) return jsonResponse({success:false,error:'權限不足，不可刪除此用戶'});
  let removed=false;
  const mSheet=tbl('成員名單');
  if(mSheet){
    const md=mSheet.getDataRange().getValues();
    for(let i=md.length-1;i>=1;i--){
      if(md[i][0] && String(md[i][0]).trim()===targetYmis){ mSheet.deleteRow(i+1); removed=true; }
    }
  }
  let deactivated=false;
  if(row && isActiveStatus(row.status)){
    t.sheet.getRange(row.rowIndex,t.col.status+1).setValue('inactive');
    deactivated=true;
    try{
      const tSheet=tbl('Tokens');
      if(tSheet){ const td=tSheet.getDataRange().getValues(); for(let j=td.length-1;j>=1;j--){ if(td[j][1] && td[j][1].toString()===targetYmis) tSheet.deleteRow(j+1); } }
    }catch(e){}
  }
  if(!removed&&!deactivated) return jsonResponse({success:false,error:'找不到成員'});
  writeAudit(manager.ymis,'delete_member',targetYmis,removed&&deactivated?'移出成員名單並停用帳號':(removed?'移出成員名單':'停用帳號'));
  return jsonResponse({success:true,message:removed&&deactivated?'已移出成員名單並停用帳號':(removed?'已移出成員名單':'已停用帳號')});
}

function handleUpdateUserProfile(body,manager){ return handleUpdateMemberEntry(body,manager); }
function handleDeleteUser(targetYmis,manager){ return handleDeleteMemberEntry({target_ymis:targetYmis},manager); }

// ===== 活動徽章／級別（與 CUBBOOK 級別送交協議同步；版本號只記於 docs）=====
// 官方第 21–27 頁有 7 枚活動徽章分初／中／高三級：A18、A26、A27、A29、A33、A35、A39。
// 級別值：'' = 整枚徽章（舊資料）／'E' 初級／'I' 中級／'A' 高級。
const BADGE_LEVEL_CODES_ = ['E','I','A'];

// 活動／專科徽章編號：上游送交時用官方 badgeId，例如 A22、A25-PLASTIC、A09-CHILD-PROTECTION。
// 注意：舊寫法 /^A\d{2}(-[A-Z]+)?$/ 認不到連字符內嵌的官方編號，
// 會令 6 枚 A09-*（A09-ANTI-DECEPTION 等）批准後誤寫入「進度追蹤」而消失。
function isActivityBadgeId_(id){
  return /^A\d{2}(-[A-Z0-9]+)*$/.test(String(id || '').trim());
}

// 接受 'E'/'I'/'A'、1/2/3、初級/中級/高級；其他一律回空字串（= 整枚徽章）。
function normalizeLevel_(level){
  const raw = String(level == null ? '' : level).trim().toUpperCase();
  if (!raw) return '';
  if (BADGE_LEVEL_CODES_.indexOf(raw) >= 0) return raw;
  const map = {
    '1':'E', '2':'I', '3':'A',
    '初':'E', '初級':'E', 'BASIC':'E', 'ELEMENTARY':'E',
    '中':'I', '中級':'I', 'INTERMEDIATE':'I',
    '高':'A', '高級':'A', 'ADVANCED':'A'
  };
  return map[raw] || '';
}

// A26-E 這類後綴只在同步 payload／回應出現，Sheet 內仍然是 A26 + 級別欄。
function splitBadgeIdLevel_(badgeId, level){
  let id = String(badgeId == null ? '' : badgeId).trim();
  let lv = normalizeLevel_(level);
  const m = /^(A\d{2})-(E|I|A)$/.exec(id);
  if (m && !lv) { id = m[1]; lv = m[2]; }
  return { id: id, level: lv };
}

// 舊版把級別藏在備註標記 [CUB_LEVEL=n]（當時未有級別欄）；讀取時照樣辨認。
function levelFromNote_(note){
  const m = /\[CUB_LEVEL=([1-3])\]/.exec(String(note || ''));
  return m ? ['', 'E', 'I', 'A'][Number(m[1])] : '';
}

function rowText_(v){ return String(v == null ? '' : v).trim(); }

// 在「其他獎章」資料內找一列：先配 (ymis, 獎章ID, 級別)，再配舊列的備註級別標記。
function findOtherBadgeRow_(data, ymis, badgeId, level){
  const y = rowText_(ymis), id = rowText_(badgeId), lv = normalizeLevel_(level);
  let legacy = -1;
  for (let i = 1; i < data.length; i++) {
    if (rowText_(data[i][0]) !== y || rowText_(data[i][1]) !== id) continue;
    const rowLevel = normalizeLevel_(data[i][7]);
    if (rowLevel === lv) return i;
    if (lv && !rowLevel && levelFromNote_(data[i][5]) === lv && legacy < 0) legacy = i;
  }
  return legacy;
}

// 其他獎章 upsert（saveOtherBadge／reviewRequest／handleSave 安全網共用）
// 傳 undefined 的 date／cert／note 代表「保留原值」；date='' 亦不會清空既有日期。
function upsertOtherBadgeRecord_(ymis, badgeId, name, date, cert, note, level){
  const sheet = tbl('其他獎章'); if (!sheet) return { success: false, error: 'Sheet missing' };
  const idLevel = splitBadgeIdLevel_(badgeId, level);
  const id = idLevel.id, lv = idLevel.level;
  const data = sheet.getDataRange().getValues();
  const hit = findOtherBadgeRow_(data, ymis, id, lv);
  if (hit > 0) {
    const r = hit + 1;
    sheet.getRange(r, 3).setValue(safeSheetText(name || id, 120));
    if (date !== undefined && date !== null && date !== '') sheet.getRange(r, 4).setValue(date);
    if (cert !== undefined && cert !== null) sheet.getRange(r, 5).setValue(safeSheetText(cert, 60));
    if (note !== undefined && note !== null) sheet.getRange(r, 6).setValue(safeSheetText(note, 500));
    if (lv) sheet.getRange(r, 8).setValue(lv);
    sheet.getRange(r, 7).setValue(new Date());
    return { success: true, updated: true, level: lv };
  }
  sheet.appendRow([
    ymis, id, safeSheetText(name || id, 120), date || '',
    safeSheetText(cert || '', 60), safeSheetText(note || '', 500), new Date(), lv
  ]);
  return { success: true, created: true, level: lv };
}

function deleteOtherBadgeRow_(ymis, badgeId, level){
  const sheet = tbl('其他獎章'); if (!sheet) return false;
  const idLevel = splitBadgeIdLevel_(badgeId, level);
  const data = sheet.getDataRange().getValues();
  const hit = findOtherBadgeRow_(data, ymis, idLevel.id, idLevel.level);
  if (hit > 0) { sheet.deleteRow(hit + 1); return true; }
  return false;
}

// 已核實紀錄（冪等用）：活動徽章 → 其他獎章；進度細項 → 進度追蹤。
// 活動徽章舊列（無級別）視為整枚徽章已核實，可覆蓋任何級別的新送交。
function isCompletionVerified_(ymis, itemId, level){
  const y = rowText_(ymis), id = rowText_(itemId);
  const lv = normalizeLevel_(level);
  if (isActivityBadgeId_(id)) {
    const sheet = tbl('其他獎章'); if (!sheet) return false;
    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      if (rowText_(data[i][0]) !== y || rowText_(data[i][1]) !== id) continue;
      const rowLevel = normalizeLevel_(data[i][7]);
      if (!lv || !rowLevel || rowLevel === lv) return true;
    }
    return false;
  }
  const pSheet = tbl('進度追蹤'); if (!pSheet) return false;
  const pData = pSheet.getDataRange().getValues();
  for (let i = 1; i < pData.length; i++) {
    if (rowText_(pData[i][0]) === y && rowText_(pData[i][1]) === id) return true;
  }
  return false;
}

// 其他獎章 → { 'A26-E': {date,cert,...} }；舊列（無級別）仍然用 'A26' 鍵。
function buildOtherBadgesMap_(onlyYmis){
  const out = {};
  const sheet = tbl('其他獎章'); if (!sheet) return out;
  const data = sheet.getDataRange().getValues();
  const filter = onlyYmis === undefined || onlyYmis === null ? '' : String(onlyYmis);
  for (let i = 1; i < data.length; i++) {
    const y = rowText_(data[i][0]); if (!y) continue;
    if (filter && y !== filter) continue;
    const id = rowText_(data[i][1]); if (!id) continue;
    const lv = normalizeLevel_(data[i][7]);
    const rec = {
      name: data[i][2] ? String(data[i][2]) : '',
      date: data[i][3] ? formatDate(data[i][3]) : '',
      cert: data[i][4] ? String(data[i][4]) : '',
      note: data[i][5] ? String(data[i][5]) : ''
    };
    if (lv) rec.level = lv;
    if (!out[y]) out[y] = {};
    out[y][lv ? id + '-' + lv : id] = rec;
  }
  return out;
}

// 待批完成 → 冪等鍵 (ymis, item_id, 級別)
function handleRequestComplete(body, requesterYmis){
  body = body || {};
  const sheet = tbl('待批完成'); if (!sheet) return jsonResponse({success:false,error:'Sheet not found'});
  const idLevel = splitBadgeIdLevel_(body.itemId, body.level);
  const itemId = idLevel.id, level = idLevel.level;
  if (!itemId) return jsonResponse({success:false,error:'缺少項目編號'});
  const requestedDate = String(body.requested_date || formatDate(new Date())).slice(0,10);
  const y = rowText_(requesterYmis);

  // 冪等 1：同一 (成員, 項目, 級別) 已有待批 → 回傳原申請，不再新增。
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (rowText_(data[i][1]) !== y) continue;
    if (rowText_(data[i][3]) !== itemId) continue;
    if (normalizeLevel_(data[i][13]) !== level) continue;
    if (rowText_(data[i][7]).toLowerCase() === 'pending') {
      return jsonResponse({success:true,request_id:rowText_(data[i][0]),duplicate:true,level:level});
    }
  }
  // 冪等 2：活動徽章已在「其他獎章」核實過 → 不再產生待批（避免重複批准同一枚）。
  if (isActivityBadgeId_(itemId) && isCompletionVerified_(requesterYmis, itemId, level)) {
    return jsonResponse({success:true,duplicate:true,already_verified:true,level:level});
  }

  const reqId = 'REQ_' + Date.now() + '_' + Math.random().toString(36).substr(2,5);
  const user = getUser(requesterYmis) || { name: body.name || requesterYmis };
  sheet.appendRow([reqId,requesterYmis,user.name||body.name||'',itemId,body.itemName||itemId,requestedDate,body.evidence||'','pending',now(),'','','','',level]);
  return jsonResponse({success:true,request_id:reqId,duplicate:false,level:level});
}
function handleGetPendingRequests(){
  const sheet=tbl('待批完成'); const list=[];
  if(sheet){ const data=sheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(data[i][7].toString()==='pending'){ const level=normalizeLevel_(data[i][13]); const rec={request_id:data[i][0].toString(),ymis:data[i][1].toString(),name:data[i][2].toString(),item_id:data[i][3].toString(),item_name:data[i][4].toString(),requested_date:data[i][5]?formatDate(data[i][5]):'',evidence:data[i][6]?data[i][6].toString():'',status:'pending',created_at:data[i][8]?formatDate(data[i][8]):''}; if(level) rec.level=level; list.push(rec); } } }
  return jsonResponse({success:true,requests:list});
}
function handleReviewRequest(reqId,decision,note,reviewer,confirmed_date){
  const sheet=tbl('待批完成'); if(!sheet) return jsonResponse({success:false,error:'Sheet not found'});
  const data=sheet.getDataRange().getValues(); let row=null;
  for(let i=1;i<data.length;i++){ if(data[i][0].toString()===reqId){ row=data[i]; sheet.getRange(i+1,8).setValue(decision); sheet.getRange(i+1,10).setValue(sheetActor(reviewer)); sheet.getRange(i+1,11).setValue(now()); sheet.getRange(i+1,12).setValue(note||''); sheet.getRange(i+1,13).setValue(confirmed_date||formatDate(new Date())); break; } }
  if(!row) return jsonResponse({success:false,error:'找不到申請'});
  if(decision!=='approved') return jsonResponse({success:true,message:'已拒絕'});

  const ymis=rowText_(row[1]);
  const idLevel=splitBadgeIdLevel_(row[3], row[13]);
  const itemId=idLevel.id, level=idLevel.level;
  const itemName=rowText_(row[4])||itemId;
  const doneDate=formatDate(confirmed_date||row[5]||new Date());

  // 活動／專科徽章 → 「其他獎章」（upsert 鍵：成員 + 徽章 + 級別）。
  // 若不分流，活動徽章會寫入「進度追蹤」，活動徽章頁永遠見不到、getOtherBadges 亦讀不到。
  if(isActivityBadgeId_(itemId)){
    const res=upsertOtherBadgeRecord_(ymis,itemId,itemName,doneDate,'',(note?'由申請轉入：'+note:'由申請轉入'),level);
    if(!res.success) return jsonResponse(res);
    return jsonResponse({success:true,message:'已批准並寫入其他獎章'+(level?'（'+level+'）':''),target:'其他獎章',level:level});
  }

  const pSheet=tbl('進度追蹤'); if(!pSheet) return jsonResponse({success:false,error:'進度追蹤 not found'});
  const pData=pSheet.getDataRange().getValues();
  for(let i=1;i<pData.length;i++){
    if(rowText_(pData[i][0])===ymis && rowText_(pData[i][1])===itemId){
      pSheet.getRange(i+1,3).setValue(doneDate);
      pSheet.getRange(i+1,4).setValue(new Date());
      pSheet.getRange(i+1,5).setValue(sheetActor(reviewer));
      pSheet.getRange(i+1,6).setValue('由申請轉入：'+(note||''));
      return jsonResponse({success:true,message:'已批准並更新進度',target:'進度追蹤'});
    }
  }
  pSheet.appendRow([ymis,itemId,doneDate,new Date(),sheetActor(reviewer),'由申請轉入：'+(note||'')]);
  return jsonResponse({success:true,message:'已批准並寫入進度',target:'進度追蹤'});
}
function handleGetOtherBadges(ymis){
  const sheet=tbl('其他獎章'); const list=[];
  // 新版：連級別一起回傳。id 保持官方徽章編號（A26），另附 key（A26-E）及 level。
  if(sheet){ const data=sheet.getDataRange().getValues(); for(let i=1;i<data.length;i++){ if(rowText_(data[i][0])===String(ymis)){ const level=normalizeLevel_(data[i][7]); const id=rowText_(data[i][1]); const rec={id:id,name:data[i][2].toString(),date:data[i][3]?formatDate(data[i][3]):'',cert:data[i][4]?data[i][4].toString():'',note:data[i][5]?data[i][5].toString():''}; if(level){ rec.level=level; rec.key=id+'-'+level; } list.push(rec); } } }
  // otherBadges：與 load 相同的對照表（'A26-E' 後綴鍵），供上游直接取用。
  return jsonResponse({success:true,other:list,otherBadges:buildOtherBadgesMap_(ymis)});
}
// ===== ：活動履歷（服務／活動／訓練班紀錄） =====
function getLogRecordsList(viewerYmis,isReviewer){
  const sheet=tbl(LOG_SHEET_NAME); const logs=[];
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(!data[i][0]) continue;
      // 非領袖（團員）只可讀自己的履歷；領袖／無登入（apikey 載入）讀全部
      if(!isReviewer && viewerYmis && String(data[i][2]||'')!==String(viewerYmis)) continue;
      logs.push({
        record_id:String(data[i][0]), type:String(data[i][1]||'activity'),
        ymis:String(data[i][2]||''), name:String(data[i][3]||''),
        date:data[i][4]?formatDate(data[i][4]):'', title:String(data[i][5]||''),
        role:String(data[i][6]||''), hours:String(data[i][7]||''),
        cert_no:String(data[i][8]||''), detail:String(data[i][9]||''),
        recorder:String(data[i][10]||''),
        recorded_at:data[i][11]?String(data[i][11]):''
      });
    }
  }
  return logs;
}
function handleGetLogRecords(user){
  // 未升級/未初始化時明確報錯，讓前端顯示升級提示
  if(!tbl(LOG_SHEET_NAME)) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  // 領袖（或無登入的 apikey 載入）可讀全部；團員只讀自己的履歷（私隱與進度一致）
  // reviewers (or no-user apikey loads) see all; members see only their own log records
  const isReviewer=!user || canUserTick(user.role);
  return jsonResponse({success:true,logs:getLogRecordsList(user&&!isReviewer?user.ymis:null, isReviewer)});
}
function sanitizeLogRecord(r){
  r=r||{};
  return {
    type: LOG_TYPES.indexOf(r.type)>=0 ? r.type : 'activity',
    ymis: String(r.ymis||'').trim().substring(0,20),
    name: safeSheetText(r.name,60),
    date: String(r.date||'').substring(0,20),
    title: safeSheetText(r.title,120),
    role: safeSheetText(r.role,60),
    hours: String(r.hours==null?'':r.hours).substring(0,20),
    cert_no: safeSheetText(r.cert_no,60),
    detail: safeSheetText(r.detail,500)
  };
}
function handleSaveLogRecord(records, recorderYmis, recorderName){
  const sheet=tbl(LOG_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  if(!Array.isArray(records)||records.length===0) return jsonResponse({success:false,error:'沒有可儲存的紀錄'});
  if(records.length>200) return jsonResponse({success:false,error:'一次最多 200 筆，請分批'});
  const results=[]; let processed=0;
  records.forEach(function(r){
    const rec=sanitizeLogRecord(r);
    if(!rec.ymis||!rec.title||!rec.date){ results.push({success:false,ymis:rec.ymis,title:rec.title,error:'YMIS、名稱及日期必填'}); return; }
    const rid=String((r&&r.record_id)||'');
    if(rid){
      // 更新既有紀錄（record_id 不變）
      const data=sheet.getDataRange().getValues();
      for(let i=1;i<data.length;i++){
        if(String(data[i][0])===rid){
          // 修復：範圍應為 12 欄（第 2~13 欄），與 setValues 內容欄數相符（原 13 欄會報錯）
          sheet.getRange(i+1,2,1,12).setValues([[rec.type,rec.ymis,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,sheetActor(sheet.getRange(i+1,11).getValue()||recorderName||recorderYmis),String(data[i][11]||''),now()]]);
          results.push({success:true,record_id:rid}); processed++;
          writeAudit(recorderYmis,'update_log',rec.ymis,rec.type+': '+rec.title+' '+rec.date);
          return;
        }
      }
      results.push({success:false,record_id:rid,error:'找不到紀錄'}); return;
    }
    const newId='LOG_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
    sheet.appendRow([newId,rec.type,rec.ymis,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,sheetActor(recorderName||recorderYmis),now(),'']);
    results.push({success:true,record_id:newId}); processed++;
    writeAudit(recorderYmis,'add_log',rec.ymis,rec.type+': '+rec.title+' '+rec.date);
  });
  const failed=results.filter(function(x){return !x.success;}).length;
  return jsonResponse({success:(results.length>0&&failed===0),processed:processed,results:results,message:processed+' 筆已儲存'+(failed?'，'+failed+' 筆失敗':'')});
}
function handleDeleteLogRecord(recordId, recorderYmis){
  const sheet=tbl(LOG_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'\u300c'+LOG_SHEET_NAME+'\u300d工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  recordId=String(recordId||'');
  if(!recordId) return jsonResponse({success:false,error:'缺少 record_id'});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(String(data[i][0])===recordId){
      const label=String(data[i][1]||'')+': '+String(data[i][5]||'')+' '+String(data[i][4]||'');
      const target=String(data[i][2]||'');
      sheet.deleteRow(i+1);
      writeAudit(recorderYmis,'delete_log',target,label);
      return jsonResponse({success:true,message:'已刪除紀錄'});
    }
  }
  return jsonResponse({success:false,error:'找不到紀錄'});
}

function handleSaveOtherBadge(records){
  // 其他獎章表欄位：col1=YMIS, col2=獎章ID, col3=獎章名稱, col4=完成日期, col5=證書編號, col6=備註, col7=更新時間, col8=級別
  // - 級別：E／I／A（初／中／高級）；空白 = 整枚徽章（舊資料）。upsert 鍵 = (YMIS, 獎章ID, 級別)。
  // - uncomplete=true → 刪除該列（取消完成）
  // - 只有請求明確帶有 note 才改寫備註（舊前端不送 note 時保留原有備註）
  // - 全部文字經 safeSheetText 防公式注入
  const sheet=tbl('其他獎章'); if(!sheet) return jsonResponse({success:false,error:'Sheet missing'});
  if(!Array.isArray(records)) return jsonResponse({success:false,error:'沒有可儲存的紀錄'});
  let c=0, failed=0;
  records.forEach(function(r){
    r=r||{};
    const idLevel=splitBadgeIdLevel_(r.badgeId, r.level);
    if(!rowText_(r.ymis)||!idLevel.id){ failed++; return; }
    if(r.uncomplete){
      if(deleteOtherBadgeRow_(r.ymis,idLevel.id,idLevel.level)) c++;
      return;
    }
    const res=upsertOtherBadgeRecord_(
      r.ymis, idLevel.id, r.name||idLevel.id, r.date||'', safeSheetText(r.cert||'',60),
      Object.prototype.hasOwnProperty.call(r,'note')?r.note:undefined, idLevel.level
    );
    if(res.success) c++; else failed++;
  });
  return jsonResponse({success:failed===0,processed:c,failed:failed});
}
// ===== ：活動履歷申報（團員自行申報 → 領袖審批）=====
// Activity-log claims: members self-declare → leaders approve.
// 流程：requestLogRecord（kind=new/edit）→ 待批履歷 sheet → reviewLogRequest 批准後寫入／更新「活動履歷」。
// 修改申報（kind=edit）只限申報人自己的紀錄；批准後以同一 record_id 更新，即「批了要改 → 再申報 → 領袖重批」。
// Flow: requestLogRecord (kind=new/edit) → "待批履歷" sheet → on approval, reviewLogRequest writes/updates "活動履歷".
// Edit-claims target the claimant's OWN records only; approval updates in place with the SAME record_id
// (approved → change needed → claim again → leader re-approves).
function getLogRequestsList(onlyYmis){
  const sheet=tbl(LOG_REQ_SHEET_NAME); const list=[];
  if(sheet){
    const data=sheet.getDataRange().getValues();
    for(let i=1;i<data.length;i++){
      if(!data[i][0] || String(data[i][12])!=='pending') continue;
      // onlyYmis===null：領袖看全部；''：不傳回；否則只看該成員
      if(onlyYmis!==null && onlyYmis!==undefined && onlyYmis!=='' && String(data[i][4])!==String(onlyYmis)) continue;
      list.push({
        request_id:String(data[i][0]), kind:String(data[i][1]||'new'),
        target_record_id:String(data[i][2]||''), type:String(data[i][3]||'activity'),
        ymis:String(data[i][4]||''), name:String(data[i][5]||''),
        date:data[i][6]?formatDate(data[i][6]):'', title:String(data[i][7]||''),
        role:String(data[i][8]||''), hours:String(data[i][9]||''),
        cert_no:String(data[i][10]||''), detail:String(data[i][11]||''),
        status:'pending', created_at:data[i][13]?String(data[i][13]):''
      });
    }
  }
  return list;
}
function handleRequestLogRecord(body, user){
  const sheet=tbl(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const rec=sanitizeLogRecord(body.record||{});
  // 只能為自己申報：ymis／姓名一律以登入者為準，不接受偽冒他人
  // Claim for yourself only: ymis / name are forced from the logged-in user — no impersonation.
  rec.ymis=String(user.ymis); rec.name=safeSheetText(user.name||rec.name,60);
  if(!rec.title||!rec.date) return jsonResponse({success:false,error:'名稱及日期必填'});
  const kind=body.kind==='edit'?'edit':'new';
  let targetId='';
  if(kind==='edit'){
    targetId=String(body.target_record_id||'');
    if(!targetId) return jsonResponse({success:false,error:'缺少 target_record_id'});
    const lSheet=tbl(LOG_SHEET_NAME);
    if(!lSheet) return jsonResponse({success:false,error:'「'+LOG_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
    const ld=lSheet.getDataRange().getValues(); let found=null;
    for(let i=1;i<ld.length;i++){ if(String(ld[i][0])===targetId){ found=ld[i]; break; } }
    if(!found) return jsonResponse({success:false,error:'找不到原紀錄，可能已被刪除，請重新載入'});
    if(String(found[2])!==String(user.ymis)) return jsonResponse({success:false,error:'只可申請修改自己的紀錄'});
    // 類型跟隨原紀錄，不可經修改申報變更 / Type follows the original record and cannot change via an edit-claim.
    if(LOG_TYPES.indexOf(String(found[1]))>=0) rec.type=String(found[1]);
    // 同一紀錄同時只可有一個待批修改申報 / Only one pending edit-claim per record at a time.
    const rd=sheet.getDataRange().getValues();
    for(let i=1;i<rd.length;i++){ if(String(rd[i][2])===targetId && String(rd[i][12])==='pending') return jsonResponse({success:false,error:'此紀錄已有待批修改申報，請等待領袖審批或先取消'}); }
  }
  const reqId='LREQ_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
  sheet.appendRow([reqId,kind,targetId,rec.type,rec.ymis,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,'pending',now(),'','','']);
  writeAudit(user.ymis, kind==='edit'?'request_log_edit':'request_log_new', rec.ymis, rec.type+': '+rec.title+' '+rec.date+(targetId?'（原紀錄 '+targetId+'）':''));
  return jsonResponse({success:true,request_id:reqId,message:'申報已提交，待領袖審批'});
}
function handleGetLogRequests(user){
  if(!tbl(LOG_REQ_SHEET_NAME)) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  // 領袖（can_tick）看全部待批；其他人只看自己的申報 / Reviewers (leaders) see all; others see only their own claims.
  const isReviewer=canUserTick(user.role); // 與進度審批一致：領袖角色即可
  return jsonResponse({success:true,requests:getLogRequestsList(isReviewer?null:user.ymis)});
}
function handleReviewLogRequest(requestId, decision, note, reviewer){
  if(decision!=='approved' && decision!=='rejected') return jsonResponse({success:false,error:'無效決定'});
  const sheet=tbl(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  const data=sheet.getDataRange().getValues(); let rowIndex=-1,row=null;
  for(let i=1;i<data.length;i++){ if(String(data[i][0])===String(requestId)){ rowIndex=i+1; row=data[i]; break; } }
  if(!row || String(row[12])!=='pending') return jsonResponse({success:false,error:'找不到待批申報'});
  const kind=String(row[1]||'new');
  const rec={
    type:String(row[3]||'activity'), ymis:String(row[4]||''), name:String(row[5]||''),
    date:row[6]?formatDate(row[6]):'', title:String(row[7]||''), role:String(row[8]||''),
    hours:String(row[9]||''), cert_no:String(row[10]||''), detail:String(row[11]||'')
  };
  if(decision==='rejected'){
    sheet.getRange(rowIndex,13).setValue('rejected'); sheet.getRange(rowIndex,15).setValue(sheetActor(reviewer.ymis)); sheet.getRange(rowIndex,16).setValue(now()); sheet.getRange(rowIndex,17).setValue(note||'');
    writeAudit(reviewer.ymis, kind==='edit'?'reject_log_edit':'reject_log_new', rec.ymis, rec.type+': '+rec.title+' '+rec.date);
    return jsonResponse({success:true,message:'已拒絕申報'});
  }
  const lSheet=tbl(LOG_SHEET_NAME);
  if(!lSheet) return jsonResponse({success:false,error:'「'+LOG_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  let recordId=''; let recorder='';
  if(kind==='edit'){
    // 批准修改：以同一 record_id 更新原位（需領袖重批才生效）/ Approve edit: update in place, SAME record_id.
    const targetId=String(row[2]||'');
    const ld=lSheet.getDataRange().getValues(); let li=-1;
    for(let i=1;i<ld.length;i++){ if(String(ld[i][0])===targetId){ li=i; break; } }
    if(li<0) return jsonResponse({success:false,error:'找不到原紀錄（可能已被刪除），無法批准修改'});
    recorder=String(ld[li][10]||'');
    lSheet.getRange(li+1,2,1,12).setValues([[rec.type,rec.ymis,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,recorder,String(ld[li][11]||''),now()]]);
    recordId=targetId;
  }else{
    recordId='LOG_'+Date.now()+'_'+Math.random().toString(36).substr(2,5);
    recorder=rec.name+'（自行申報 / self-reported）';
    lSheet.appendRow([recordId,rec.type,rec.ymis,rec.name,rec.date,rec.title,rec.role,rec.hours,rec.cert_no,rec.detail,recorder,now(),'']);
  }
  sheet.getRange(rowIndex,13).setValue('approved'); sheet.getRange(rowIndex,15).setValue(sheetActor(reviewer.ymis)); sheet.getRange(rowIndex,16).setValue(now()); sheet.getRange(rowIndex,17).setValue(note||'');
  writeAudit(reviewer.ymis, kind==='edit'?'approve_log_edit':'approve_log_new', rec.ymis, rec.type+': '+rec.title+' '+rec.date+'（'+recordId+'）');
  return jsonResponse({success:true,message:kind==='edit'?'已批准修改並更新紀錄':'已批准並寫入活動履歷',record_id:recordId,record:{record_id:recordId,type:rec.type,ymis:rec.ymis,name:rec.name,date:rec.date,title:rec.title,role:rec.role,hours:rec.hours,cert_no:rec.cert_no,detail:rec.detail,recorder:recorder}});
}
function handleCancelLogRequest(requestId, user){
  const sheet=tbl(LOG_REQ_SHEET_NAME);
  if(!sheet) return jsonResponse({success:false,error:'「'+LOG_REQ_SHEET_NAME+'」工作表不存在：請在 Apps Script 執行 initializeSheets() 補建'});
  requestId=String(requestId||'');
  if(!requestId) return jsonResponse({success:false,error:'缺少 request_id'});
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    if(String(data[i][0])===requestId){
      if(String(data[i][12])!=='pending') return jsonResponse({success:false,error:'此申報已被審批，不能取消'});
      const isReviewer=canUserTick(user.role); // 與進度審批一致：領袖角色即可
      if(!isReviewer && String(data[i][4])!==String(user.ymis)) return jsonResponse({success:false,error:'只可取消自己的申報'});
      const label=String(data[i][3]||'')+': '+String(data[i][7]||'')+' '+String(data[i][6]||'');
      sheet.deleteRow(i+1);
      writeAudit(user.ymis,'cancel_log_request',String(data[i][4]||''),label);
      return jsonResponse({success:true,message:'已取消申報'});
    }
  }
  return jsonResponse({success:false,error:'找不到申報'});
}

// ============================================================
// ===== EC_ECOSYSTEM — 本 leaf 嘅接入口 (BUILD.md -09-22) =====
// 本系統 = 幼童軍進度追蹤,係生態圈最下游嘅 leaf:
// 一張 SHEET + 一支 Apps Script /exec = 一個 leaf。
// 呢個區段淨係做「收上游接入」:
// - ecSigLogin 上游簽張飛落嚟,本 leaf 認得就俾入（BUILD.md §2 三點進入之一）
// - ecAccessLog 記低邊個經咩途徑入過嚟（BUILD.md §8）
// - ecStatus 俾人偵測本後端版本／能力
// 刻意唔做（唔關 leaf 事,唔好加返落嚟）:
// - 唔會做旅層 registry（EC_REGISTRY）—— 嗰個係旅系統嘅嘢;
// - 唔會做跨支部模組開關 —— 本 leaf 有咩功能自己話事;
// - 唔會主動打去上游攞嘢 —— 要接入係上游打落嚟。
// 本區段為「新增」性質:無改動既有 action。只覆蓋 Code.gs 並重新部署即可;
// 若要記 ACCESS_LOG,執行一次 ecInitSheets 補建。
// ============================================================

// ---------- EC_NORMID：normId 單一實現（與 api/_lib/normid.js 同一套規則）----------
// 82 / 082 / 0082 / 00082 = 同一單位：trim → 大寫 → 數字補零至 4 位 + 字母尾
function ecNormId(id){
  if(id===undefined||id===null) return '';
  var s=String(id).trim().toUpperCase();
  if(!s) return '';
  var m=s.match(/^0*(\d+)([A-Z]*)$/);
  if(!m) return s;
  var digits=m[1];
  while(digits.length<4) digits='0'+digits;
  return digits+(m[2]||'');
}
function ecSameUnit(a,b){ var na=ecNormId(a); return !!na && na===ecNormId(b); }

// ---------- EC 工作表 ----------
var EC_ACCESS_SHEET='EC_ACCESS_LOG';   // BUILD.md §8 ACCESS_LOG
var EC_ACCESS_HEADERS=['ts','sub','role','via','event','detail'];

// 本 leaf 承載嘅模組。旅系統模組（行事曆／物資／財務／通告）唔喺呢度。
var EC_LOCAL_MODULES=['progress','overview','requests','logs','forms','help','info','users'];

/** 補建 EC 工作表；重複執行安全（已存在就唔郁）。 */
function ecInitSheets(){
  var ss=getSheet();
  var name=EC_ACCESS_SHEET, headers=EC_ACCESS_HEADERS;
  var sh=tbl(name);
  if(!sh){
    sh=ss.insertSheet(name); _sheetCache[name]=sh;
    // 新表可能已帶表頭（視乎環境），只在真係空表時先寫，避免重複表頭
    if(sh.getLastRow()<1 || !String(sh.getRange(1,1).getValue()||'').trim()){
      sh.appendRow(headers);
      styleHeader(sh, headers.length, '#6C757D');
    }
  }
  return [name];
}

/** ACCESS_LOG：記低邊個、咩角色、經咩途徑、做過咩（append-only）。 */
function ecAccessLog(sub,role,via,event,detail){
  try{
    var ss=getSheet();
    var sh=tbl(EC_ACCESS_SHEET);
    if(!sh) return false;   // 未 initSheets 就靜靜唔記錄，唔好因為審計失敗而阻塞登入
    sh.appendRow([now(),String(sub||''),String(role||''),String(via||''),String(event||''),String(detail||'')]);
    return true;
  }catch(e){ return false; }
}

/** 本 leaf 有咩模組。唔接受外部覆蓋 —— 自己有咩功能自己最清楚。 */
function ecGetModules(unitId){
  return EC_LOCAL_MODULES.slice();
}
function ecModuleEnabled(moduleId,unitId){
  if(!moduleId) return true;
  return EC_LOCAL_MODULES.indexOf(String(moduleId))>=0;
}

// ---------- 上層 sig 登入（BUILD.md §2 三點進入之一）----------
// 上游（旅系統／地域）用本單位 apikey 簽一張短效飛,本 leaf 驗簽就放行。
// 上游因此毋須知道 leaf 嘅任何密碼,leaf 亦毋須信任上游嘅網絡位置。
function ecCanonical(p){
  var kids=[];
  if(p && Object.prototype.toString.call(p.children)==='[object Array]'){
    kids=p.children.map(function(c){return String(c).trim();}).filter(String).sort();
  }
  return [
    ecNormId(p.childId),
    String(p.sub||'').trim().toLowerCase(),
    String(p.role||'').trim(),
    kids.join(','),
    String(p.target||'').trim(),
    String(p.exp),
    String(p.jti||'')
  ].join('|');
}
function ecBase64Url(bytes){
  var b64=Utilities.base64Encode(bytes);
  return b64.replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function ecHmac(key,msg){
  var raw=Utilities.computeHmacSha256Signature(msg,String(key),Utilities.Charset.UTF_8);
  return ecBase64Url(raw);
}
/** timing-safe 比較（避免逐字元早退洩露資訊）。 */
function ecSafeEqual(a,b){
  a=String(a||''); b=String(b||'');
  if(a.length!==b.length) return false;
  var diff=0;
  for(var i=0;i<a.length;i++) diff|=(a.charCodeAt(i)^b.charCodeAt(i));
  return diff===0;
}
var EC_SIG_MAX_TTL=30*60;   // BUILD.md §2：exp 15-30 分鐘
var EC_SIG_SKEW=60;

/**
 * 驗 sig 並換本 leaf 嘅 token。
 * 唔傳密碼、唔傳 apikey 落嚟；scope 簽死喺 sig 內，唔可以事後加料。
 */
function ecSigLogin(payload,sig){
  payload=payload||{};
  var key=getApiKey();
  if(!key) return jsonResponse({success:false,error:'SIG 未啟用：此單位未設定 API Key'});
  var exp=Number(payload.exp);
  if(!exp) return jsonResponse({success:false,error:'SIG 缺少 exp'});
  var nowSec=Math.floor(new Date().getTime()/1000);
  if(exp < nowSec-EC_SIG_SKEW){ ecAccessLog(payload.sub,payload.role,'sig','FAIL','sig_expired'); return jsonResponse({success:false,error:'SIG 已過期'}); }
  if(exp > nowSec+EC_SIG_MAX_TTL+EC_SIG_SKEW) return jsonResponse({success:false,error:'SIG exp 超出容許範圍（最多 30 分鐘）'});
  var expected=ecHmac(key,ecCanonical(payload));
  if(!ecSafeEqual(expected,sig)){ ecAccessLog(payload.sub,payload.role,'sig','FAIL','bad_sig'); return jsonResponse({success:false,error:'SIG 驗證失敗'}); }

  // scope 內 target 要係本 leaf 真係有嘅模組先放行
  var target=String(payload.target||'progress');
  if(!ecModuleEnabled(target,payload.childId)){
    return jsonResponse({success:false,error:'本系統冇此模組：'+target});
  }

  // sub = EMAIL / YMIS → 對返本 leaf 嘅帳號
  var sub=String(payload.sub||'').trim();
  var user=(/^\d{10}$/.test(sub)||/^L\d+/i.test(sub))? getUser(sub) : getUserByEmail(sub);
  if(!user) user=getUser(sub)||getUserByEmail(sub);
  // 與 handleLogin 一致：上游 signSig 會將 sub 轉小寫（L0001 → l0001），內部 L 編號要大小寫相容
  if(!user && /^L\d+$/i.test(sub)) user=getUser(sub.toUpperCase())||getUserByEmail(sub.toLowerCase());
  if(!user){ ecAccessLog(sub,payload.role,'sig','FAIL','no_such_account'); return jsonResponse({success:false,error:'本單位找不到此帳號（sub='+sub+'）'}); }

  var token=createToken(user.ymis);
  ecAccessLog(sub,user.role,'sig','LOGIN_OK','jti='+String(payload.jti||''));
  writeAudit('SIG:'+sub,'ec_sig_login',user.ymis,'target='+target);
  return jsonResponse({success:true,token:token,user:user,via:'sig',scope:{target:target,exp:exp}});
}

// ---------- EC 狀態（俾上游／前端偵測本後端能力）----------
var EC_BACKEND_VERSION='cub-leaf';
function ecStatus(unitId){
  var ss=getSheet();
  return jsonResponse(Object.assign({
    success:true,
    backendVersion:EC_BACKEND_VERSION,
    role:'leaf',
    system:'cub-progress',
    unit:ecNormId(unitId),
    ecSheets:{ accessLog:!!tbl(EC_ACCESS_SHEET) },
    modules:ecGetModules(unitId),
    sigSupported:true,
    apiKeyConfigured:!!getApiKey(),
    allowLocalLogin: getAllowLocalLogin(),
    downstreamAccess: getAllowLocalLogin(),
    timestamp:now()
  },getCubGsReleaseStatus()));
}

/**
 * ecRoute — 由 doPost／doGet 轉入的接入 action 分派。
 * 回傳 null 表示「唔關我事」，交返原本流程處理（完全向下兼容）。
 */
function ecRoute(action,body,user,ymis){
  body=body||{};
  var unit=body.unit||body.troopId||body.unit_id||'';

  if(action==='ecStatus') return ecStatus(unit);

  if(action==='ecSigLogin') return ecSigLogin(body.payload||{}, body.sig||'');

  if(action==='ecGetModules') return jsonResponse({success:true,unit:ecNormId(unit),modules:ecGetModules(unit)});

  if(action==='ecInitSheets'){
    if(!user || getRoleLevel(user.role)<80) return jsonResponse({success:false,error:'需管理員權限'});
    var r=ecInitSheets();
    writeAudit(ymis,'ec_init_sheets','','補建 EC 工作表');
    return jsonResponse({success:true,sheets:r});
  }

  if(action==='ecAccessLog'){
    if(!user || getRoleLevel(user.role)<60) return jsonResponse({success:false,error:'需旅長以上權限查看'});
    var sh=tbl(EC_ACCESS_SHEET);
    var out=[];
    if(sh){ var d=sh.getDataRange().getValues(); for(var i=Math.max(1,d.length-200);i<d.length;i++) out.push(d[i]); }
    return jsonResponse({success:true,headers:EC_ACCESS_HEADERS,rows:out});
  }

  return null;
}

// ===== 旅系統：上下游接駁（旅 > 團 > 進度）=====
// 同一份 Code.gs 部署在每一層，每層都是一個節點：
//   上游在自己 Script Properties 登記下游的 1) GAS /exec URL  2) 下游 SHEET KEY（下游的 API_KEY），
//   登記後上游可讀可寫下游（進了上游就等於進了下游）。
//   下游 Script Properties 的 ALLOW_LOCAL_LOGIN 係「直接入口」掣：未設定＝開啟（現有旅團零影響）；
//   設成 false＝閂口，之後下游只接受帶有效 sig 的上游請求。
//   例外：保留帳號（superLogin／super_ticket 派發嘅 cbs-super-v1- token）唔經旅團登記 Sheet，
//   與閘門脫鉤——閂口後仍可載入資料、重設密碼、setLocalLogin 重開掣（救援鎖死旅團用）。
// 同步安全：開咗上游之後，用戶可自行決定幾時閂下游入口（搬完舊數先閂）。
// 登記資料、sig、nonce 全部只存 Script Properties / Cache，一律不寫入任何工作表。
const LINK_FLAG='ALLOW_LOCAL_LOGIN';
const LINK_DOWNSTREAM_PREFIX='DOWNSTREAM_';
const LINK_SIG_PURPOSE='cubsbadge-troop-sig-v1';
const LINK_SIG_WINDOW_MS=5*60*1000;
const LINK_SIG_NONCE_TTL=600;
const LINK_MAX_SIGNED_BYTES=900000;
const LINK_EXEC_URL_RE=/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec\/?$/i;
const LINK_SIG_HEX_RE=/^[0-9a-f]{64}$/i;
const LINK_NONCE_RE=/^[0-9A-Za-z_-]{8,64}$/;
const LINK_HASH_RE=/^[0-9a-f]{64}$/i;
const LINK_RESERVED_BODY_KEYS=['sig','sig_ts','sig_nonce'];
// 上游以 sig 可以在下游執行的 action。login／apply／logout／changePassword 等本地憑證操作永不接受。
const LINK_SIG_READ_ACTIONS=['load','getLoginMode','getLinkState','getMembers','getConfig','getAllUsers','getOtherBadges','getPendingRequests','getApplications','getLogRecords','getLogRequests','getAuditLog'];
const LINK_SIG_WRITE_ACTIONS=['save','saveOtherBadge','requestComplete','reviewRequest','addMember','addUser','bulkAddUsers','upsertUser','importUsers','resetPassword','updateUserProfile','deactivateUser','reactivateUser','deleteUser','updateUserRole','updateMemberSquadRole','updatePermissions','saveLogRecord','deleteLogRecord','reviewLogRequest','setLocalLogin'];
const USER_EXPORT_FORMAT='cubsbadge-users-export';

function linkProps(){ return PropertiesService.getScriptProperties(); }
function toHex(bytes){ let out=''; for(let i=0;i<bytes.length;i++) out+=('0'+(bytes[i]&0xFF).toString(16)).slice(-2); return out; }
function sha256Hex(text){ return hashPassword(String(text===undefined||text===null?'':text)); }
function hmacSha256Hex(message,key){ return toHex(Utilities.computeHmacSha256Signature(String(message),String(key))); }
// sig 密鑰以用途分隔方式由「該節點的 SHEET KEY」推導：
//   驗證入站 → 用本機 API_KEY（上游登記的就是這條）；簽署出站 → 用已登記的下游 SHEET KEY。
// 推導結果唔另外儲存、唔寫入工作表。
function linkSigKeyFor(key){ return hmacSha256Hex(LINK_SIG_PURPOSE,String(key||'')); }
function linkSigKey(){ return linkSigKeyFor(getApiKey()); }
function linkNonce(){ return Utilities.getUuid().replace(/-/g,''); }
// 常數時間比較：兩邊先各自 SHA-256 再比對，避免逐字元短路洩漏
function safeEqualText(a,b){
  const left=sha256Hex(String(a||'')),right=sha256Hex(String(b||''));
  let diff=left.length^right.length;
  const n=Math.max(left.length,right.length);
  for(let i=0;i<n;i++) diff|=(left.charCodeAt(i%n)-right.charCodeAt(i%n));
  return diff===0;
}
function linkCanonical(action,ts,nonce,digest){ return [String(action||''),String(ts||''),String(nonce||''),String(digest||'')].join('\n'); }
function maskSecret(v){ v=String(v||''); return v.length<=12?'****':v.substring(0,8)+'…'+v.substring(v.length-4); }
// 上游傳來的操作者標籤：只留安全字元，避免經 auth_by／操作紀錄寫入工作表時變成算式
function linkActorLabel(v){
  const cleaned=String(v||'').trim().replace(/[^0-9A-Za-z_.@-]/g,'').substring(0,40);
  return cleaned||'upstream';
}
function getLinkNodeId(){ try{ return safeSheetText(getSheet().getName()||'node',80)||'node'; }catch(e){ return 'node'; } }

// ---- 直接入口掣（寫在下游 Script Properties）----
function localLoginAllowed(){
  const v=String(linkProps().getProperty(LINK_FLAG)||'').trim().toLowerCase();
  if(!v) return true;
  return ['1','true','yes','on','open'].indexOf(v)>=0;
}
function setLocalLoginAllowed(allow,actor){
  linkProps().setProperty(LINK_FLAG,allow?'true':'false');
  writeAudit(actor||'system',allow?'link_local_login_on':'link_local_login_off',getLinkNodeId(),allow?'直接入口開啟':'直接入口已閂，只收上游 sig');
  return allow?'true':'false';
}
function linkClosedResponse(action){
  return {
    success:false, local_login:false, upstream_only:true,
    error:'此後端的直接入口已閂（'+LINK_FLAG+'=false），只接受上游簽名（sig）請求；請由上游（旅／團）入口登入。'+(action?'（已拒絕：'+action+'）':'')
  };
}
function getLinkState(){
  return {
    success:true, node:getLinkNodeId(),
    allow_local_login:localLoginAllowed(),
    link_flag_set:String(linkProps().getProperty(LINK_FLAG)||'')==='false'?'false':(String(linkProps().getProperty(LINK_FLAG)||'')?'true':'（未設定＝開啟）'),
    downstreams:listDownstreams(),
    api_key_masked:maskSecret(getApiKey()),
    export_format:USER_EXPORT_FORMAT
  };
}

// ---- sig 產生／驗證 ----
function stripLinkSigFields(body){
  const out={};
  for(const k in (body||{})){ if(LINK_RESERVED_BODY_KEYS.indexOf(k)>=0) continue; out[k]=(body||{})[k]; }
  return out;
}
// 兩種傳送方式共用同一套驗證：
//   query：?sig=&sts=&snonce=     digest = SHA-256(原始 body 字串)
//   body ：{...,sig,sig_ts,sig_nonce}  digest = SHA-256(JSON.stringify(去掉三個 sig 欄位後的 body))
// 上游一次送齊兩種，GAS 302 轉址即使遺失其中一種仍可驗證。
function readLinkSig(e,body,rawBody){
  const params=(e&&e.parameter)||{};
  const qSig=String(params.sig||''),qTs=String(params.sts||''),qNonce=String(params.snonce||'');
  if(qSig&&qTs&&qNonce) return {sig:qSig,ts:qTs,nonce:qNonce,digest:sha256Hex(String(rawBody||'')),transport:'query'};
  const bSig=String((body&&body.sig)||''),bTs=String((body&&body.sig_ts)||''),bNonce=String((body&&body.sig_nonce)||'');
  if(bSig&&bTs&&bNonce){
    let canonicalPayload='';
    try{ canonicalPayload=JSON.stringify(stripLinkSigFields(body)); }catch(err){ return null; }
    return {sig:bSig,ts:bTs,nonce:bNonce,digest:sha256Hex(canonicalPayload),transport:'body'};
  }
  return null;
}
function makeLinkSig(action,rawPayload,key){
  const ts=String(Date.now()),nonce=linkNonce();
  return {sig:hmacSha256Hex(linkCanonical(action,ts,nonce,sha256Hex(String(rawPayload||''))),linkSigKeyFor(key)),ts:ts,nonce:nonce};
}
function linkUtf8Bytes(value){
  const text=String(value||'');
  try{ return Utilities.newBlob(text).getBytes().length; }catch(err){
    try{ return unescape(encodeURIComponent(text)).length; }catch(err2){ return text.length; }
  }
}
function verifyLinkSig(e,body,rawBody){
  try{
    const params=(e&&e.parameter)||{};
    const candidates=[];
    const qSig=String(params.sig||''),qTs=String(params.sts||''),qNonce=String(params.snonce||'');
    if(qSig&&qTs&&qNonce) candidates.push({sig:qSig,ts:qTs,nonce:qNonce,digest:sha256Hex(String(rawBody||'')),transport:'query'});
    const bSig=String((body&&body.sig)||''),bTs=String((body&&body.sig_ts)||''),bNonce=String((body&&body.sig_nonce)||'');
    if(bSig&&bTs&&bNonce){
      const canonicalPayload=JSON.stringify(stripLinkSigFields(body));
      candidates.push({sig:bSig,ts:bTs,nonce:bNonce,digest:sha256Hex(canonicalPayload),transport:'body'});
    }
    if(!candidates.length || linkUtf8Bytes(rawBody)>LINK_MAX_SIGNED_BYTES) return false;
    const cache=CacheService.getScriptCache();
    const allNonces=[];
    [qNonce,bNonce].forEach(function(n){ if(LINK_NONCE_RE.test(n)&&allNonces.indexOf(n)<0) allNonces.push(n); });
    const allKeys=allNonces.map(function(n){ return 'link-nonce:'+sha256Hex(n).substring(0,40); });
    for(let c=0;c<candidates.length;c++){
      const candidate=candidates[c];
      if(!LINK_SIG_HEX_RE.test(String(candidate.sig))||!LINK_NONCE_RE.test(String(candidate.nonce))) continue;
      const ts=parseInt(candidate.ts,10);
      if(!isFinite(ts)||Math.abs(Date.now()-ts)>LINK_SIG_WINDOW_MS) continue;
      const action=String((body&&body.action)||'');
      const expected=hmacSha256Hex(linkCanonical(action,candidate.ts,candidate.nonce,candidate.digest),linkSigKey());
      if(!safeEqualText(expected,candidate.sig)) continue;
      // 兩組通道只要其中一組先成功，兩組 nonce 都一併消耗，堵死混合重放。
      for(let i=0;i<allKeys.length;i++) if(cache.get(allKeys[i])) return false;
      for(let i=0;i<allKeys.length;i++) cache.put(allKeys[i],'1',LINK_SIG_NONCE_TTL);
      return true;
    }
    return false;
  }catch(err){ return false; }
}

// ---- 上游：登記下游（只存 Script Properties，不寫入 SHEET）----
function normalizeLinkId(id){ return String(id||'').trim().replace(/[^0-9A-Za-z_-]/g,'').substring(0,32); }
function isTrustedDownstreamUrl(url){ return LINK_EXEC_URL_RE.test(String(url||'').trim()); }
function registerDownstream(id,url,key,name){
  const rawId=String(id||'').trim();
  if(!/^[0-9A-Za-z_-]{1,32}$/.test(rawId)) return {success:false,error:'下游編號只可用英文、數字、底線、連字號，最長 32 字元'};
  id=rawId;
  if(!id) return {success:false,error:'下游編號不可留空（只可用英文、數字、底線、連字號）'};
  if(!isTrustedDownstreamUrl(url)) return {success:false,error:'下游 URL 必須是正式 GAS /exec（https://script.google.com/macros/s/.../exec）'};
  key=String(key||'').trim();
  if(key.length<8) return {success:false,error:'下游 SHEET KEY 太短；請抄下游 Script Properties 的 API_KEY'};
  const props=linkProps();
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_URL',String(url).trim().replace(/\/$/,''));
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_KEY',key);
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_NAME',String(name||'').trim().substring(0,80));
  props.setProperty(LINK_DOWNSTREAM_PREFIX+id+'_AT',now());
  writeAudit('system','link_register_downstream',id,'已登記下游 URL 及 SHEET KEY（只存 Script Properties）');
  return {success:true,id:id,message:'已登記下游 '+id};
}
function getDownstream(id){
  id=normalizeLinkId(id);
  if(!id) return null;
  const props=linkProps();
  const url=String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_URL')||'').trim();
  const key=String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_KEY')||'').trim();
  if(!url||!key) return null;
  return {id:id,url:url,key:key,name:String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_NAME')||''),registered_at:String(props.getProperty(LINK_DOWNSTREAM_PREFIX+id+'_AT')||'')};
}
function listDownstreams(){
  const props=linkProps(),ids={},all=props.getProperties();
  for(const k in all){
    const m=String(k).match(/^DOWNSTREAM_(.+)_URL$/);
    if(m) ids[m[1]]=true;
  }
  const out=[];
  for(const id in ids){
    const d=getDownstream(id);
    if(!d) continue;
    out.push({id:d.id,name:d.name,registered_at:d.registered_at,url_masked:maskSecret(d.url),has_key:true});
  }
  out.sort(function(a,b){ return String(a.id).localeCompare(String(b.id)); });
  return out;
}
function removeDownstream(id){
  id=normalizeLinkId(id);
  if(!id) return {success:false,error:'下游編號不正確'};
  const props=linkProps();
  ['_URL','_KEY','_NAME','_AT'].forEach(function(s){ props.deleteProperty(LINK_DOWNSTREAM_PREFIX+id+s); });
  writeAudit('system','link_remove_downstream',id,'已移除下游登記');
  return {success:true,message:'已移除下游 '+id};
}
// 上游打下游：body 內含 sig（digest 綁 action + 原始 body），query 再帶一組 sig（digest 綁完整 body）
function callDownstream(downstreamId,action,payload){
  const d=getDownstream(downstreamId);
  if(!d) return {success:false,error:'未登記下游 '+downstreamId+'：請先登記下游 URL 及 SHEET KEY'};
  if(String(action||'')==='') return {success:false,error:'缺少 action'};
  let rawOutgoing='';
  try{
    const body=stripLinkSigFields(payload||{});
    body.action=action;
    const rawPayload=JSON.stringify(body);
    const inner=makeLinkSig(action,rawPayload,d.key);
    body.sig=inner.sig; body.sig_ts=inner.ts; body.sig_nonce=inner.nonce;
    rawOutgoing=JSON.stringify(body);
    const outer=makeLinkSig(action,rawOutgoing,d.key);
    const url=d.url+'?sig='+encodeURIComponent(outer.sig)+'&sts='+encodeURIComponent(outer.ts)+'&snonce='+encodeURIComponent(outer.nonce);
    const response=UrlFetchApp.fetch(url,{
      method:'post', contentType:'application/json', payload:rawOutgoing,
      muteHttpExceptions:true, followRedirects:true, validateHttpsCertificates:true
    });
    const code=response.getResponseCode();
    const text=response.getContentText();
    let json=null; try{ json=JSON.parse(text); }catch(err){ json=null; }
    if(!json) return {success:false,error:'下游回應異常（HTTP '+code+'）：請檢查下游部署版本、存取權（任何人）及登記的 SHEET KEY'};
    return json;
  }catch(err){
    return {success:false,error:'無法連接下游：'+(err&&err.message?err.message:String(err))};
  }
}
function pingDownstream(downstreamId){ return callDownstream(downstreamId,'getLinkState',{}); }
// 掣在上游：由上游閂／開下游的直接入口
function setDownstreamLocalLogin(downstreamId,allow){
  const r=callDownstream(downstreamId,'setLocalLogin',{allow:allow?'true':'false'});
  if(r&&r.success) writeAudit('system','link_set_downstream_gate',normalizeLinkId(downstreamId),allow?'下游直接入口開啟':'下游直接入口已閂（只收 sig）');
  return r;
}

// ---- 開戶：上游揀團開戶，經 sig 落下游寫 ----
function linkManager(body){
  const onBehalf=linkActorLabel(body&&body.on_behalf);
  const claimedRole=String((body&&body.on_behalf_role)||'');
  const role=(claimedRole==='super_admin'||VALID_ROLES.indexOf(claimedRole)>=0)?claimedRole:'admin';
  return {ymis:onBehalf,name:'上游同步（'+onBehalf+'）',role:role,can_tick:true};
}
function linkFindUserRecord(ymis){
  const t=getUsersTable();
  if(!t) return null;
  const target=String(ymis||'').trim();
  for(let i=0;i<t.list.length;i++) if(String(t.list[i].ymis)===target){
    return {sheet:t.sheet,row:t.list[i].rowIndex,map:t.col,data:t.data[t.list[i].rowIndex-1],user:t.list[i]};
  }
  return null;
}
// 旅系統用的表頭／身份輔助器，沿用現有 Cubs Users schema，不另建表。
function accountIdKey(v){ return String(v||'').trim().toLowerCase(); }
function emailKey(v){ return String(v||'').trim().toLowerCase(); }
function isEmail(v){ return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v||'').trim()); }
function defaultAllowedBadges(role){ return String(role||'member')==='member'?'':'*'; }
function isTrue(v){ return v===true || String(v).trim().toLowerCase()==='true' || String(v).trim()==='1' || String(v).trim().toLowerCase()==='yes'; }
function identifierConflict(ymis,email,excludeYmis){
  const id=accountIdKey(ymis);
  const em=emailKey(email);
  const excluded=accountIdKey(excludeYmis);
  const t=getUsersTable();
  if(!t) return '';
  for(let i=0;i<t.list.length;i++){
    const row=t.list[i];
    const rowId=accountIdKey(row.ymis);
    if(excluded && rowId===excluded) continue;
    if(id && rowId===id) return isActiveStatus(row.status)?'YMIS 已註冊，不可用同一 YMIS 開另一個帳號':'此 YMIS 曾開立帳號（現已停用），請先重新啟用';
    if(em && emailKey(row.email)===em) return isActiveStatus(row.status)?'Email 已註冊，不可用同一 Email 開另一個帳號':'此 Email 曾開立帳號（現已停用），請先重新啟用';
  }
  return '';
}
function ensureUserColumns(sheet){
  const headers=ensureUserHeaders(sheet);
  const map={};
  headers.forEach(function(h,i){ map[String(h).trim()]=i; });
  return map;
}
function findMemberRecord(ymis){
  const r=findMemberListRow(ymis);
  if(!r) return null;
  const sh=tbl('成員名單');
  return {sheet:sh,row:r.rowIndex,data:sh.getRange(r.rowIndex,1,1,Math.max(sh.getLastColumn(),6)).getValues()[0],member:{ymis:String(ymis),name:r.name,branch:'',contact:r.email}};
}
function syncMemberRow(ymis,name,branch,email,status){
  if(String(status||'active')==='deleted') return;
  let sh=tbl('成員名單');
  if(!sh){ sh=getSheet().insertSheet('成員名單'); _sheetCache['成員名單']=sh; sh.appendRow(['YMIS','姓名','加入日期','支部','聯絡','小隊']); }
  const rec=findMemberListRow(ymis);
  if(rec){
    if(name) sh.getRange(rec.rowIndex,2).setValue(safeSheetText(name,100));
    if(email && sh.getLastColumn()>=5) sh.getRange(rec.rowIndex,5).setValue(email);
    if(branch && sh.getLastColumn()>=4) sh.getRange(rec.rowIndex,4).setValue(safeSheetText(branch,100));
    return;
  }
  sh.appendRow([ymis,safeSheetText(name,100),new Date(),safeSheetText(branch||'',100),email||'','']);
}

function findUserRecord(ymis){ return linkFindUserRecord(ymis); }
function createUsersBatch(users,manager){
  if(!Array.isArray(users)||!users.length) return {success:false,created:0,results:[],error:'沒有可建立的帳戶'};
  const results=[]; let created=0;
  users.forEach(function(raw){
    const r=createUserRecord(raw||{},manager||{ymis:'upstream',role:'admin',can_tick:true});
    if(r&&r.success) created++;
    results.push({success:!!(r&&r.success),ymis:(r&&r.ymis)||String(raw&&raw.ymis||''),error:r&&r.success?'':(r&&r.error)||''});
  });
  return {success:true,created:created,skipped:users.length-created,results:results};
}

function createAccountForDownstream(downstreamId,rawUser,manager){
  const d=getDownstream(downstreamId);
  if(!d) return {success:false,error:'未登記下游 '+downstreamId+'：請先登記下游 URL 及 SHEET KEY'};
  const local=createUserRecord(rawUser||{},manager||{ymis:'upstream',role:'admin',can_tick:true});
  if(!local||!local.success){
    return {success:false,error:(local&&local.error)||'上游開戶失敗'};
  }
  const created=linkFindUserRecord(local.ymis);
  if(!created) return {success:false,error:'上游已開戶但讀不回帳戶，未能同步下游'};
  const map=created.map;
  const mirror={
    ymis:created.user.ymis,name:created.user.name,email:created.user.email,role:created.user.role,
    branch:created.user.branch,can_tick:created.user.can_tick,allowed_badges:created.user.allowed_badges,
    status:'active',force_change_password:true,
    password_hash:String(created.data[map.password_hash]||'')
  };
  const pushed=callDownstream(downstreamId,'upsertUser',{user:mirror,on_behalf:linkActorLabel(manager&&manager.ymis),on_behalf_name:manager&&manager.name||''});
  if(!pushed||pushed.success!==true){
    return {success:false,error:'上游已開戶，但下游寫入失敗：'+((pushed&&pushed.error)||'下游無回應'),ymis:mirror.ymis,downstream:normalizeLinkId(downstreamId)};
  }
  writeAudit(linkActorLabel(manager&&manager.ymis),'link_push_user',safeSheetText(mirror.ymis,40),'帳戶已同步至下游 '+normalizeLinkId(downstreamId));
  return {success:true,ymis:mirror.ymis,name:mirror.name,downstream:normalizeLinkId(downstreamId),message:'上游已開戶並經 sig 同步下游'};
}

// ---- 吐 JSON（搬舊數）：匯出含 hash，只寫去 Drive，绝不寫入工作表 ----
function collectUsersForExport(){
  const sheet=getSheet().getSheetByName('Users');
  const out=[];
  if(!sheet) return out;
  const map=ensureUserColumns(sheet);
  const data=sheet.getDataRange().getValues();
  for(let i=1;i<data.length;i++){
    const ymis=String(data[i][map.ymis]||'').trim();
    if(!ymis) continue;
    out.push({
      ymis:ymis,
      name:String(data[i][map.name]||''),
      email:String(data[i][map.email]||''),
      role:String(data[i][map.role]||'member'),
      branch:String(data[i][map.branch]||''),
      can_tick:isTrue(data[i][map.can_tick]),
      allowed_badges:String(data[i][map.allowed_badges]||''),
      status:String(data[i][map.status]||'active')||'active',
      force_change_password:isTrue(data[i][map.force_change_password]),
      password_hash:String(data[i][map.password_hash]||''),
      auth_by:String(data[i][map.auth_by]||''),
      created_at:data[i][map.created_at]?String(data[i][map.created_at]):'',
      last_login:data[i][map.last_login]?String(data[i][map.last_login]):''
    });
  }
  return out;
}
function buildUsersExport(){
  const users=collectUsersForExport();
  return {format:USER_EXPORT_FORMAT,schema:1,exported_at:now(),node:getLinkNodeId(),count:users.length,users:users};
}
function exportUsersJsonText(){ return JSON.stringify(buildUsersExport(),null,2); }
function exportUsersJson(){
  const payload=buildUsersExport();
  const count=payload.count;
  const stamp=Utilities.formatDate(new Date(),'Asia/Hong_Kong','yyyyMMdd-HHmmss');
  let fileId='',fileUrl='',driveError='';
  try{
    const ssFile=DriveApp.getFileById(getSheet().getId());
    const folder=ssFile.getParents().hasNext()?ssFile.getParents().next():DriveApp.getRootFolder();
    const file=folder.createFile('cubsbadge-users-'+stamp+'.json',JSON.stringify(payload,null,2),'application/json');
    try{ file.setSharingAccess(DriveApp.Access.PRIVATE); file.setSharingPermission(DriveApp.Permission.NONE); }catch(e){}
    fileId=file.getId(); fileUrl=file.getUrl();
  }catch(e){ driveError=(e&&e.message)?e.message:String(e); }
  writeAudit('system','export_users_json',count+' accounts',fileId?('Drive 檔 '+fileId+'（含 hash，匯入後請刪除）'):('Drive 寫入失敗：'+driveError+'；JSON 已輸出到執行紀錄'));
  try{ Logger.log(JSON.stringify(payload,null,2)); }catch(e){}
  return {success:true,count:count,file_id:fileId,file_url:fileUrl,drive_error:driveError,payload:payload};
}

// ---- 匯入：逐個 upsertUser 直插 hash（保留舊密碼）----
function syncMemberRow(ymis,name,branch,email,status){
  if(status==='deleted') return;
  let mSheet=getSheet().getSheetByName('成員名單');
  if(!mSheet){ mSheet=getSheet().insertSheet('成員名單'); mSheet.appendRow(['YMIS','姓名','加入日期','支部','聯絡']); }
  const rec=findMemberRecord(ymis);
  if(rec){
    if(name) rec.sheet.getRange(rec.row,2).setValue(name);
    if(rec.sheet.getLastColumn()>=4&&branch) rec.sheet.getRange(rec.row,4).setValue(branch);
    if(rec.sheet.getLastColumn()>=5&&email) rec.sheet.getRange(rec.row,5).setValue(email);
    return;
  }
  mSheet.appendRow([ymis,name||'',new Date(),branch||'',email||'']);
}
// upsertUser：搬數專用寫入，接受 SHA-256 或 PBKDF2，不接受明文密碼；
// 既有帳戶（同 YMIS，或同 Email 認回同一身份）→ 更新；冇提供 hash 就保留原密碼。
function upsertUser(raw,actor,manager){
  raw=raw||{};
  actor=linkActorLabel(actor);
  const ymis=String(raw.ymis||'').trim();
  const email=String(raw.email||'').trim().substring(0,160);
  const hash=String(raw.password_hash||'').trim().toLowerCase();
  if(!ymis) return {success:false,ymis:'',error:'缺少 YMIS'};
  if(raw.password!==undefined&&raw.password!==null&&String(raw.password)!=='') return {success:false,ymis:ymis,error:'匯入不可帶明文 password；請只用 password_hash'};
  if(hash&&!isPasswordHash_(hash)) return {success:false,ymis:ymis,error:'password_hash 必須是 SHA-256 或 pbkdf2 格式'};
  if(!/^\d{10}$/.test(ymis)&&!/^L\d+$/i.test(ymis)) return {success:false,ymis:ymis,error:'YMIS 須為 10 位數字或 L 編號'};
  if(email&&!isEmail(email)) return {success:false,ymis:ymis,error:'Email 格式不正確'};
  const hasRole=raw.role!==undefined&&raw.role!==null&&String(raw.role)!=='';
  const requestedRole=hasRole?String(raw.role):'member';
  if(VALID_ROLES.indexOf(requestedRole)<0) return {success:false,ymis:ymis,error:'無效角色：'+requestedRole};
  const role=requestedRole;
  if(isSuperAdminReserved(ymis,email)) return {success:false,ymis:ymis,error:'此帳號已被保留'};
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(20000)) return {success:false,ymis:ymis,error:'系統正處理另一項寫入，請稍後重試'};
  try{
    let sheet=getSheet().getSheetByName('Users');
    if(!sheet){ sheet=getSheet().insertSheet('Users'); sheet.appendRow(USER_HEADERS); }
    const map=ensureUserColumns(sheet);
    const data=sheet.getDataRange().getValues();
    let row=-1;
    for(let i=1;i<data.length;i++){ if(accountIdKey(data[i][map.ymis])===accountIdKey(ymis)){ row=i+1; break; } }
    if(row<0&&email){ for(let i=1;i<data.length;i++){ if(emailKey(data[i][map.email])===emailKey(email)){ row=i+1; break; } } }
    if(row<0&&!hash) return {success:false,ymis:ymis,error:'新增帳戶必須帶 password_hash（匯入只接受 hash）'};
    const existingRole=row>0?String(data[row-1][map.role]||'member'):'member';
    const effectiveRole=row>0&&!hasRole?existingRole:role;
    if(VALID_ROLES.indexOf(effectiveRole)<0) return {success:false,ymis:ymis,error:'無效角色：'+effectiveRole};
    // 在同一把寫入鎖下檢查原角色與新角色，包含以電郵匹配的既有列。
    if(manager && ((row>0 && (existingRole==='super_admin' || !canManageUser(manager,existingRole))) || !canManageUser(manager,effectiveRole)))
      return {success:false,ymis:ymis,error:'權限不足，不能匯入或修改該角色'};
    const conflict=identifierConflict(ymis,email,row>0?ymis:'');
    if(conflict) return {success:false,ymis:ymis,error:conflict};
    const existingName=row>0?String(data[row-1][map.name]||''):'';
    const name=safeSheetText(raw.name,100)||existingName;
    const branch=safeSheetText(raw.branch,100);
    const rawStatus=String(raw.status||'');
    const status=['active','inactive','deleted'].indexOf(rawStatus)>=0?rawStatus:(row>0?String(data[row-1][map.status]||'active'):'active');
    const canTick=raw.can_tick===undefined&&row>0?isTrue(data[row-1][map.can_tick]):canUserTick(effectiveRole)&&(raw.can_tick===undefined?effectiveRole!=='member':isTrue(raw.can_tick));
    const allowed=String(raw.allowed_badges===undefined||raw.allowed_badges===null?'':raw.allowed_badges);
    const force=raw.force_change_password===undefined&&row>0?isTrue(data[row-1][map.force_change_password]):isTrue(raw.force_change_password);
    if(!name) return {success:false,ymis:ymis,error:'姓名不可留空'};
    if(row>0){
      function setCol(colName,val){ if(map[colName]!==undefined) sheet.getRange(row,map[colName]+1).setValue(val); }
      setCol('name',name);
      if(email) setCol('email',email);
      setCol('role',effectiveRole);
      if(branch) setCol('branch',branch);   // 冇帶 branch 就唔洗走下游既有支部
      setCol('can_tick',canTick);
      setCol('status',status);
      setCol('force_change_password',force);
      if(hash){
        const hashChanged=!safeEqualText(String(data[row-1][map.password_hash]||''),hash);
        setCol('password_hash',hash);
        if(hashChanged){
          const actualYmis=String(data[row-1][map.ymis]||'');
          PropertiesService.getScriptProperties().deleteProperty('LOGIN_FAIL:'+actualYmis);
          destroyUserTokens(actualYmis);
        }
      }
      if(allowed!=='') setCol('allowed_badges',allowed);
      else if(!String(data[row-1][map.allowed_badges]||'')) setCol('allowed_badges',defaultAllowedBadges(effectiveRole));
      setCol('auth_by',sheetActor(actor));
      setCol('auth_date',now());
      syncMemberRow(ymis,name,branch,email,status);
      writeAudit(actor,'link_upsert_update',ymis,'上游／匯入更新帳戶'+(hash?'（直插 hash）':'（保留原密碼）'));
      return {success:true,ymis:ymis,action:'updated',password_kept:!hash};
    }
    const width=Math.max(sheet.getLastColumn(),USER_HEADERS.length);
    const newRow=new Array(width).fill('');
    newRow[map.ymis]=ymis; newRow[map.name]=name; newRow[map.email]=email; newRow[map.role]=effectiveRole;
    newRow[map.password_hash]=hash; newRow[map.branch]=branch; newRow[map.can_tick]=canTick;
    newRow[map.auth_by]=sheetActor(actor); newRow[map.auth_date]=now();
    newRow[map.created_at]=String(raw.created_at||'')||now();
    newRow[map.last_login]=String(raw.last_login||'');
    newRow[map.status]=status;
    newRow[map.allowed_badges]=allowed!==''?allowed:defaultAllowedBadges(effectiveRole);
    newRow[map.force_change_password]=force;
    sheet.appendRow(newRow);
    syncMemberRow(ymis,name,branch,email,status);
    writeAudit(actor,'link_upsert_create',ymis,'上游／匯入新增帳戶（直插 hash，保留舊密碼）');
    return {success:true,ymis:ymis,action:'created',password_kept:false};
  } finally { lock.releaseLock(); }
}
function handleUpsertUser(raw,actor,manager){ return jsonResponse(upsertUser(raw,actor,manager)); }
function importUsersFromText(text,actor,manager){
  actor=linkActorLabel(actor);
  let parsed=null;
  try{ parsed=JSON.parse(String(text||'')); }catch(e){ return {success:false,error:'JSON 格式不正確：'+((e&&e.message)||e)}; }
  const list=Array.isArray(parsed)?parsed:((parsed&&Array.isArray(parsed.users))?parsed.users:null);
  if(!list) return {success:false,error:'找不到 users 陣列；請使用「匯出 JSON（含 hash）」產生的檔案'};
  if(!list.length) return {success:true,count:0,created:0,updated:0,failed:0,results:[],message:'檔案內沒有帳戶'};
  if(list.length>2000) return {success:false,error:'一次最多匯入 2000 筆，請分批'};
  const results=[];
  let created=0,updated=0,failed=0;
  for(let i=0;i<list.length;i++){
    const r=upsertUser(list[i],actor,manager);
    if(r&&r.success){ if(r.action==='created') created++; else updated++; }
    else failed++;
    results.push({ymis:String((list[i]&&list[i].ymis)||''),success:!!(r&&r.success),action:(r&&r.action)||'',error:(r&&r.error)||''});
  }
  writeAudit(actor,'link_import_users','新增 '+created+'／更新 '+updated,'失敗 '+failed+'（共 '+list.length+' 筆）');
  return {success:failed===0,count:list.length,created:created,updated:updated,failed:failed,results:results,message:'匯入完成：新增 '+created+'、更新 '+updated+'、失敗 '+failed};
}
function importUsersFromDrive(fileIdOrUrl,actor,manager){
  const input=String(fileIdOrUrl||'').trim();
  if(!input) return {success:false,error:'請貼上 Drive 檔案 ID 或連結'};
  const matched=input.match(/\/d\/([A-Za-z0-9_-]{10,})/);
  const fileId=matched?matched[1]:input.replace(/\?.*$/,'');
  let text='';
  try{ text=DriveApp.getFileById(fileId).getBlob().getDataAsString(); }
  catch(e){ return {success:false,error:'讀不到 Drive 檔案：'+((e&&e.message)||e)}; }
  // 匯入不會移除使用者的 Drive 檔案。
  const result=importUsersFromText(text,actor,manager);
  if(result && result.success) result.deleted_file=false;
  return result;
}
function handleSignedImport(body,actor,manager){
  if(Array.isArray(body.users)) return jsonResponse(importUsersFromText(JSON.stringify({users:body.users}),actor,manager));
  if(typeof body.json==='string') return jsonResponse(importUsersFromText(body.json,actor,manager));
  if(typeof body.drive_file_id==='string') return jsonResponse(importUsersFromDrive(body.drive_file_id,actor,manager));
  return jsonResponse({success:false,error:'importUsers 需要 users[]、json 字串或 drive_file_id'});
}

// ---- 下游：簽名請求路由 ----
function handleSignedRequest(action,body){
  if(LINK_SIG_READ_ACTIONS.indexOf(action)<0&&LINK_SIG_WRITE_ACTIONS.indexOf(action)<0){
    return jsonResponse({success:false,error:'上游簽名請求不接受此操作：'+action});
  }
  const manager=linkManager(body);
  const actor=manager.ymis;
  if(LINK_SIG_WRITE_ACTIONS.indexOf(action)>=0){
    writeAudit('upstream','link_signed_'+action,actor,safeSheetText(body.on_behalf_name,80)+'（sig 已驗證）');
  }
  if(action==='getLinkState') return jsonResponse(getLinkState());
  if(action==='setLocalLogin'){
    const rawAllow=String(body.allow===undefined?'':body.allow).trim().toLowerCase();
    const truthy=['1','true','yes','on','open'];
    const falsy=['0','false','no','off','closed'];
    if(truthy.indexOf(rawAllow)<0&&falsy.indexOf(rawAllow)<0) return jsonResponse({success:false,error:'setLocalLogin 需要 allow=true/false'});
    const allow=truthy.indexOf(rawAllow)>=0;
    setLocalLoginAllowed(allow,'upstream:'+actor);
    return jsonResponse({success:true,allow_local_login:allow,message:allow?'直接入口已開啟':'直接入口已閂，只收上游 sig'});
  }
  if(action==='load') return handleLoad();
  if(action==='getLoginMode') return jsonResponse({success:true,login_mode:'standalone',local_login:localLoginAllowed(),upstream_only:!localLoginAllowed()});
  if(action==='getMembers') return jsonResponse({success:true,members:getMembers()});
  if(action==='getConfig') return handleGetConfig();
  if(action==='getAllUsers') return jsonResponse({success:true,users:getAllUsers(!!body.include_inactive)});
  if(action==='getOtherBadges') return handleGetOtherBadges(String(body.target_ymis||''));
  if(action==='getPendingRequests') return handleGetPendingRequests();
  if(action==='getApplications') return handleGetApplications();
  if(action==='getLogRecords') return handleGetLogRecords();
  if(action==='getLogRequests') return jsonResponse({success:true,requests:getLogRequestsList(null)});
  if(action==='getAuditLog') return handleGetAuditLog();
  if(action==='save') return handleSave(body.changes||[],String(body.confirmer||actor));
  if(action==='saveOtherBadge') return handleSaveOtherBadge(body.records||[]);
  if(action==='requestComplete') return handleRequestComplete(body,actor);
  if(action==='reviewRequest') return handleReviewRequest(body.request_id,body.decision,body.review_note,actor,body.confirmed_date);
  if(action==='addMember') return handleAddMember(body.ymis,body.name,body.squad||body.branch||'',body.squad_role||'member');
  if(action==='addUser') return handleAddUser(body,manager);
  if(action==='bulkAddUsers') return handleBulkAddUsers(body.users||[],manager);
  if(action==='upsertUser') return handleUpsertUser(body.user||body,actor,manager);
  if(action==='importUsers') return handleSignedImport(body,actor,manager);
  if(action==='resetPassword') return handleResetPassword(body.target_ymis,manager,body.new_password);
  if(action==='updateUserProfile') return handleUpdateUserProfile(body,manager);
  if(action==='deactivateUser') return handleDeactivateUser(body,manager);
  if(action==='reactivateUser') return handleReactivateUser(body,manager);
  if(action==='deleteUser') return handleDeleteMemberEntry(Object.assign({},body,{token:body.token||''}),manager);
  if(action==='updateUserRole'||action==='updatePermissions') return handleUpdateUserRole(body.target_ymis,body.new_role,body.can_tick,actor,body.allowed_badges,body.squad,body.squad_role,manager);
  if(action==='updateMemberSquadRole') return handleUpdateMemberSquadRole(body.target_ymis,body.squad_role,manager);
  if(action==='saveLogRecord') return handleSaveLogRecord(body.records||(body.record?[body.record]:[]),actor,String(body.recorder_name||''));
  if(action==='deleteLogRecord') return handleDeleteLogRecord(body.record_id,actor);
  if(action==='reviewLogRequest') return handleReviewLogRequest(body.request_id,body.decision,body.review_note,manager);
  return jsonResponse({success:false,error:'上游簽名請求不接受此操作：'+action});
}


// ============================================================
// ===== 下游配套（BUILD.md §1+§2 對應下游要做嘅部分）=====
// 未有上游時多餘、有上游時直接可用；單用時 ALLOW_LOCAL_LOGIN 保持 true 唔會誤閂
// ============================================================

// ---------- 下游 sig 驗證（與 ecSigLogin 同一套 HMAC）----------
function isDownstreamSigValid(payload, sig) {
  try {
    if (!payload || !sig) return false;
    const key = getApiKey();
    if (!key) return false;
    const exp = Number(payload.exp);
    if (!exp) return false;
    const nowSec = Math.floor(new Date().getTime()/1000);
    const skew = 60; const maxTtl = 30*60;
    if (exp < nowSec - skew) return false;
    if (exp > nowSec + maxTtl + skew) return false;
    const expected = ecHmac(key, ecCanonical(payload));
    return ecSafeEqual(expected, sig);
  } catch(e) { return false; }
}
function isSigRequest(body) {
  if (!body || !body.payload || !body.sig) return false;
  return isDownstreamSigValid(body.payload, body.sig);
}

// ---------- 入口開關：只可經上游 sig 修改 ----------
function handleSetDownstreamAccess(body) {
  if (!isSigRequest(body)) return jsonResponse({success:false, error:'需上游 sig 驗證才可修改下游入口（ALLOW_LOCAL_LOGIN）', code:'NEED_SIG'});
  let allow = true;
  if (body.allowLocal === false || body.allowLocal === 'false' || body.allow_local === false || body.allow_local === 'false') allow = false;
  else if (body.allowLocal === true || body.allowLocal === 'true' || body.allow_local === true || body.allow_local === 'true') allow = true;
  else return jsonResponse({success:false, error:'缺 allowLocal（true/false）'});
  setAllowLocalLogin(allow);
  const sub = (body.payload && body.payload.sub) ? String(body.payload.sub) : 'sig';
  const role = (body.payload && body.payload.role) ? String(body.payload.role) : '';
  ecAccessLog(sub, role, 'sig', 'SET_DOWNSTREAM', 'allowLocal='+allow);
  writeAudit(sub, 'set_downstream_access', '', 'ALLOW_LOCAL_LOGIN='+allow+' via=sig');
  return jsonResponse({success:true, allowLocal: allow, allowLocalLogin: allow});
}
function handleGetDownstreamAccess() {
  return jsonResponse({success:true, allowLocal: getAllowLocalLogin(), allowLocalLogin: getAllowLocalLogin()});
}

// ---------- JSON 吐出（含 hash）+ 直插（保留密碼）----------
function handleExportAll(body) {
  const includeHash = !!(body.includeHash || body.include_hash || body.withHash || body.with_hash);
  // 須驗權：匯出含全旅 YMIS／姓名／Email（含 hash 更含密碼雜湊），直連 /exec 同樣永遠需要 apikey/sig/領袖 token；
  // 唔再因 ALLOW_LOCAL_LOGIN 開啟而當不含 hash 係公開（否則知道 /exec 網址即可匿名倒全旅名單）。
  const hasKey = !!(body.apikey && body.apikey===getApiKey());
  const hasSig = isSigRequest(body);
  if (!hasKey && !hasSig) {
    const ymis = body.token ? validateToken(body.token) : null;
    if (!ymis) return jsonResponse({success:false, error:'需領袖 token 或 apikey/sig 才可匯出', code:'NEED_AUTH'});
    const u = getUser(ymis);
    if (!u || getRoleLevel(u.role)<40) return jsonResponse({success:false, error:'需領袖權限才可匯出', code:'NEED_LEADER'});
  }
  const t = getUsersTable();
  const usersData = [];
  if (t) {
    t.list.forEach(function(r){
      if (!isActiveStatus(r.status)) return;
      if (isSuperAdminReserved(r.ymis, r.email)) return;
      const obj = { ymis: r.ymis, name: r.name, email: r.email, role: r.role, branch: r.branch, squad: r.squad, squad_role: r.squad_role, can_tick: r.can_tick, allowed_badges: r.allowed_badges };
      if (includeHash) {
        obj.password_hash = r.password_hash;
        obj.hash_algo = isLegacyPasswordHash_(r.password_hash) ? 'SHA256' : 'PBKDF2-SHA256';
      }
      usersData.push(obj);
    });
  }
  // 純成員（只在成員名單、無帳號）亦可一併導出（無 hash）
  if (!includeHash) {
    const mSheet = tbl('成員名單');
    if (mSheet) {
      const md = mSheet.getDataRange().getValues();
      const seen = {}; usersData.forEach(function(u){ seen[u.ymis]=true; });
      for (let i=1;i<md.length;i++) {
        const y = md[i][0]?String(md[i][0]).trim():'';
        if (!y || seen[y] || isSuperAdminId(y)) continue;
        usersData.push({ ymis: y, name: md[i][1]?String(md[i][1]):'', squad: md[i][5]?String(md[i][5]):'', member_only:true });
      }
    }
  }
  const dataStr = JSON.stringify(usersData);
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, dataStr, Utilities.Charset.UTF_8);
  const sha256 = raw.map(function(b){ return ('0'+(b&0xFF).toString(16)).slice(-2); }).join('');
  const transferId = String(body.transferId || body.transfer_id || Utilities.getUuid());
  const meta = { unit: getTroopId() || '0082', exportedAt: now(), version: EC_BACKEND_VERSION, sha256: sha256, transferId: transferId, includeHash: includeHash, count: usersData.length };
  return jsonResponse({success:true, meta: meta, data: usersData, bundle: {meta: meta, data: usersData}});
}
function handleImportAll(body) {
  // 同時接受 {bundle:{meta,data}} 或 {meta,data} 或 {data: [...] } 扁平
  let bundle = body.bundle || null;
  let meta = null; let data = null;
  if (bundle && bundle.meta && bundle.data) { meta=bundle.meta; data=bundle.data; }
  else if (body.meta && body.data) { meta=body.meta; data=body.data; }
  else if (Array.isArray(body.data)) { meta=body.meta||{}; data=body.data; }
  else if (Array.isArray(body.bundle)) { meta={}; data=body.bundle; }
  else if (Array.isArray(body.users)) { meta=body.meta||{}; data=body.users; }
  else return jsonResponse({success:false, error:'缺 bundle（{meta,data}）或 data 陣列'});
  if (!Array.isArray(data)) return jsonResponse({success:false, error:'data 須為陣列'});
  const transferId = String((meta && meta.transferId) || body.transferId || body.transfer_id || '');
  if (!transferId) return jsonResponse({success:false, error:'缺 transferId（冪等要求）'});
  // 驗證權限：需 apikey 或 sig 或領袖 token
  const hasKey = !!(body.apikey && body.apikey===getApiKey());
  const hasSig = isSigRequest(body);
  let hasLeaderToken = false; let actor='import';
  if (!hasKey && !hasSig) {
    const ymis = body.token ? validateToken(body.token) : null;
    if (ymis) { const u=getUser(ymis); if (u && getRoleLevel(u.role)>=40) { hasLeaderToken=true; actor=ymis; } }
  } else if (hasSig) { actor = body.payload && body.payload.sub ? String(body.payload.sub) : 'sig'; }
  else if (hasKey) { actor='apikey'; }
  if (!hasKey && !hasSig && !hasLeaderToken) return jsonResponse({success:false, error:'需 apikey 或上游 sig 或領袖 token 才可匯入', code:'NEED_AUTH'});
  // 冪等：同一 transferId 不可重複
  try {
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty('TRANSFER_IDS');
    const ids = raw ? JSON.parse(raw) : [];
    if (ids.indexOf(transferId) >= 0) return jsonResponse({success:false, error:'transferId 已處理（冪等）', code:'DUPLICATE_TRANSFER', transferId: transferId});
  } catch(e) {}
  // sha256 驗證（若 meta 有提供）
  if (meta && meta.sha256) {
    const dataStr = JSON.stringify(data);
    const raw2 = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, dataStr, Utilities.Charset.UTF_8);
    const calc = raw2.map(function(b){ return ('0'+(b&0xFF).toString(16)).slice(-2); }).join('');
    if (calc !== String(meta.sha256)) return jsonResponse({success:false, error:'sha256 校驗失敗', code:'BAD_SHA256', expected: String(meta.sha256), got: calc});
  }
  // 逐個直插
  let ok=0; const failed=[];
  const batchCap = 200;
  if (data.length > batchCap) return jsonResponse({success:false, error:'一次最多 '+batchCap+' 筆，請分批匯入'});
  for (let i=0;i<data.length;i++) {
    const rec = data[i]||{};
    // 撞號阻擋：已存在時直接記為失敗（人手處理），不覆蓋
    if (rec.ymis && findUserRowByYmis(getUsersTable(), String(rec.ymis).trim())) {
      failed.push({ymis:String(rec.ymis), error:'YMIS 已存在（撞號阻擋）'});
      continue;
    }
    if (rec.email && String(rec.email).trim() && findUserRowByEmail(getUsersTable(), String(rec.email).trim())) {
      failed.push({ymis:String(rec.ymis||''), error:'Email 已存在（撞號阻擋）'});
      continue;
    }
    const manager=body.token?getUser(validateToken(body.token)):null;
    const r = upsertUser(rec,actor,manager);
    if (r.success) ok++; else failed.push({ymis:String(rec.ymis||''), error:r.error});
  }
  // 記錄 transferId（只要有嘗試就記錄，避免重放；若全部失敗亦記錄防止重試轟炸——改為僅 ok>0 時記錄，失敗可重試不記）
  if (ok > 0) {
    try {
      const props2 = PropertiesService.getScriptProperties();
      const raw2 = props2.getProperty('TRANSFER_IDS');
      const ids2 = raw2 ? JSON.parse(raw2) : [];
      ids2.push(transferId);
      if (ids2.length>200) ids2.splice(0, ids2.length-200);
      props2.setProperty('TRANSFER_IDS', JSON.stringify(ids2));
    } catch(e) {}
    writeAudit(actor, 'import_all', transferId, 'ok='+ok+' failed='+failed.length+' via='+(hasSig?'sig':(hasKey?'apikey':'token')));
    ecAccessLog(actor, '', hasSig?'sig':'apikey', 'IMPORT_ALL', 'transferId='+transferId+' ok='+ok);
  }
  return jsonResponse({success:true, ok: ok, failed: failed, transferId: transferId, meta: meta});
}

// ---------- 密碼同步：setPw / verifyPw（分開 leaf 時支部改密同步落進度）----------
function handleSetPw(body) {
  const ymis = String(body.ymis||body.target_ymis||'').trim();
  const hash = String(body.password_hash||body.hash||body.passwordHash||'').trim();
  if (!ymis) return jsonResponse({success:false, error:'缺 ymis'});
  if (!hash) return jsonResponse({success:false, error:'缺 password_hash'});
  const hasKey = !!(body.apikey && body.apikey===getApiKey());
  const hasSig = isSigRequest(body);
  if (!hasKey && !hasSig) return jsonResponse({success:false, error:'需 apikey 或上游 sig 才可 setPw', code:'NEED_AUTH'});
  // hash 格式校驗：須為 64 hex（SHA256）或已含 hash
  if (!isPasswordHash_(hash)) return jsonResponse({success:false, error:'password_hash 格式無效'});
  const t = getUsersTable();
  if (!t) return jsonResponse({success:false, error:'找不到 Users 工作表'});
  const row = findUserRowByYmis(t, ymis);
  if (!row) return jsonResponse({success:false, error:'找不到用戶：'+ymis});
  t.sheet.getRange(row.rowIndex, t.col.password_hash+1).setValue(hash);
  // 同步後強制改密標記清除（因已同步為最新）
  try{ t.sheet.getRange(row.rowIndex, t.col.force_change_password+1).setValue(false); }catch(e){}
  const actor = hasSig ? (body.payload.sub||'sig') : 'apikey';
  writeAudit(actor, 'set_pw', ymis, 'via='+(hasSig?'sig':'apikey'));
  ecAccessLog(actor, '', hasSig?'sig':'apikey', 'SET_PW', ymis);
  return jsonResponse({success:true, ymis: ymis});
}
function handleVerifyPw(body) {
  const ymis = String(body.ymis||body.target_ymis||'').trim();
  if (!ymis) return jsonResponse({success:false, error:'缺 ymis'});
  const hasKey = !!(body.apikey && body.apikey===getApiKey());
  const hasSig = isSigRequest(body);
  if (!hasKey && !hasSig) return jsonResponse({success:false, error:'需 apikey 或上游 sig 才可 verifyPw', code:'NEED_AUTH'});
  // 限流：每 ymis 每小時最多 5 次（BUILD.md §2）
  try {
    const nowSec = Math.floor(new Date().getTime()/1000);
    const key = 'VERIFY_PW_'+ymis;
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty(key);
    let times = raw ? JSON.parse(raw) : [];
    times = times.filter(function(ts){ return (nowSec - Number(ts)) < 3600; });
    if (times.length >= 5) return jsonResponse({success:false, error:'verifyPw 限流：每小時最多 5 次', code:'RATE_LIMIT'});
    times.push(nowSec);
    props.setProperty(key, JSON.stringify(times));
  } catch(e) {}
  const t = getUsersTable();
  if (!t) return jsonResponse({success:false, error:'找不到 Users 工作表'});
  const row = findUserRowByYmis(t, ymis);
  if (!row) return jsonResponse({success:false, error:'找不到用戶：'+ymis});
  // 提供的 hash 可能是 plain 或 hash；若非 64 hex 則視為 plain 先 hash 再比
  let provided = String(body.password_hash||body.hash||body.password||body.passwordHash||'').trim();
  if (!provided) return jsonResponse({success:false, error:'缺 password_hash / password'});
  const match = isPasswordHash_(provided) ? ecSafeEqual(String(row.password_hash||''), provided) : verifyPassword(provided,row.password_hash);
  return jsonResponse({success:true, ymis: ymis, match: match, via: hasSig?'sig':'apikey'});
}

// ===== 旅系統：Sheet 選單（匯出／匯入／登記下游／直接入口掣）=====
// 選單只在 Sheet 內給擁有者按；匯出的 JSON 含 password_hash，只寫去 Drive（私人），绝不寫入工作表。
function onOpen(){
  try{
    const ui=SpreadsheetApp.getUi();
    ui.createMenu('🔗 旅系統')
      .addItem('📤 匯出 JSON（含 hash）','menuExportUsersJson')
      .addItem('📥 匯入 JSON（upsertUser 直插 hash）','menuImportUsersJson')
      .addSeparator()
      .addItem('🧭 本機接駁狀態','menuShowLinkState')
      .addItem('🔑 顯示 API KEY（交 ADMIN）','menuShowLinkCredentials')
      .addItem('🔧 初始化／更新（執行 initializeSheets）','menuInitializeSheets')
      .addSeparator()
      .addItem('➕ 登記下游（URL + SHEET KEY）','menuRegisterDownstream')
      .addItem('📡 測試下游連線（sig）','menuPingDownstream')
      .addItem('👤 為下游開戶（揀團）','menuCreateDownstreamUser')
      .addSubMenu(ui.createMenu('🚪 下游直接入口')
        .addItem('🔒 閂口（只收 sig）','menuCloseDownstreamGate')
        .addItem('🔓 開啟（容許本地登入）','menuOpenDownstreamGate'))
      .addItem('🗑️ 移除下游登記','menuRemoveDownstream')
      .addSeparator()
      .addSubMenu(ui.createMenu('🚪 本機直接入口')
        .addItem('🔒 閂口（只收 sig）','menuLocalLoginOff')
        .addItem('🔓 開啟（容許本地登入）','menuLocalLoginOn'))
      .addToUi();
  }catch(e){}
}
function linkUi(){ return SpreadsheetApp.getUi(); }
function linkAlert(title,message){
  const text=String(message||'');
  try{ const ui=linkUi(); if(ui) ui.alert(String(title||'旅系統'),text,ui.ButtonSet.OK); }catch(e){}
  try{ Logger.log(String(title||'旅系統')+': '+text); }catch(e){}
  return text;
}
function linkPrompt(title,message){
  const ui=linkUi();
  if(!ui) return null;
  const res=ui.prompt(String(title||'旅系統'),String(message||''),ui.ButtonSet.OK_CANCEL);
  if(res.getSelectedButton()!==ui.Button.OK) return null;
  return String(res.getResponseText()||'').trim();
}
function linkConfirm(title,message){
  const ui=linkUi();
  if(!ui) return false;
  return ui.alert(String(title||'旅系統'),String(message||''),ui.ButtonSet.YES_NO)===ui.Button.YES;
}
function linkSummarizeResults(results,limit){
  const bad=(results||[]).filter(function(r){ return !r.success; });
  if(!bad.length) return '';
  return '\n\n首 '+Math.min(bad.length,limit||8)+' 筆失敗：\n'+bad.slice(0,limit||8).map(function(r){
    return '・'+String(r.ymis||'?')+'：'+String(r.error||'');
  }).join('\n');
}
function menuExportUsersJson(){
  const r=exportUsersJson();
  if(!r.success) return linkAlert('匯出 JSON','匯出失敗：'+String(r.error||''));
  const lines=['已匯出 '+r.count+' 個帳戶（含 password_hash）。'];
  if(r.file_url) lines.push('\nDrive 檔（已設為私人，匯入後請刪除）：\n'+r.file_url+'\n\n檔案 ID：'+r.file_id);
  else lines.push('\nDrive 寫入失敗（'+String(r.drive_error||'')+'）；完整 JSON 已寫入「檢視 → 執行紀錄（Logger）」，可在那裡複製。');
  lines.push('\n⚠️ 檔案含密碼 hash，只用於搬到上游／新支部，切勿公開分享或留在共用資料夾。');
  return linkAlert('匯出 JSON（含 hash）',lines.join(''));
}
function menuImportUsersJson(){
  const input=linkPrompt('匯入 JSON（upsertUser）','貼上「匯出 JSON（含 hash）」檔案的 Drive 連結或檔案 ID：\n\n（匯入會逐個 upsertUser 直插 hash，保留舊密碼；既有帳戶只更新，不會重複開戶）');
  if(input===null) return '';
  const r=importUsersFromDrive(input,'menu-import');
  if(!r.success) return linkAlert('匯入 JSON','匯入失敗：'+String(r.error||''));
  return linkAlert('匯入 JSON','匯入完成：共 '+r.count+' 筆\n新增 '+r.created+'、更新 '+r.updated+'、失敗 '+r.failed+linkSummarizeResults(r.results)+'\n\n確認無誤後，可閂下游直接入口（只收 sig）。');
}
function menuShowLinkState(){
  const s=getLinkState();
  const lines=[
    '節點：'+s.node,
    '本機直接入口（'+LINK_FLAG+'）：'+(s.allow_local_login?'開啟（未閂）':'已閂 — 只收上游 sig'),
    '設定值：'+s.link_flag_set,
    '本機 API KEY（遮罩）：'+s.api_key_masked,
    '已登記下游：'+s.downstreams.length+' 個'
  ];
  s.downstreams.forEach(function(d){ lines.push('・'+d.id+(d.name?'（'+d.name+'）':'')+' '+d.url_masked+' 登記於 '+d.registered_at); });
  lines.push('\n匯出格式：'+s.export_format);
  return linkAlert('本機接駁狀態',lines.join('\n'));
}
function menuInitializeSheets(){
  const r = initializeSheets();
  try {
    Logger.log('initializeSheets 完成：gsVersion=' + CUB_GS_VERSION +
      '／initializedGsVersion=' + String((r && r.initializedGsVersion) || ''));
  } catch (e) {}
  return r;
}
function menuShowLinkCredentials(){
  const lines = initStatusWarningLines_().concat(vercelEnvLines()).concat([
    '',
    'API Key 由本節點產生，只交 APP ADMIN，請勿公開分享。',
    DEPLOYMENT_URL_NOTICE,
    REGISTRATION_FORM_NOTICE
  ]);
  return linkAlert('API KEY（交 ADMIN）', lines.join('\n'));
}
function menuRegisterDownstream(){
  const id=linkPrompt('登記下游 1/4','下游編號（例：團 / 進度節點識別，只可用英文、數字、底線、連字號）：');
  if(id===null) return '';
  const url=linkPrompt('登記下游 2/4','下游 GAS 正式 /exec URL（B）：');
  if(url===null) return '';
  const key=linkPrompt('登記下游 3/4','下游 SHEET KEY（下游 Script Properties 的 API_KEY，即 D）：');
  if(key===null) return '';
  const name=linkPrompt('登記下游 4/4','下游名稱（可留空；按「取消」亦視為留空）：');
  const r=registerDownstream(id,url,key,name||'');
  return linkAlert('登記下游',r.success?('已登記下游 '+r.id+'\n\n（URL 及 SHEET KEY 只存 Script Properties，不寫入工作表）\n下一步：按「📡 測試下游連線（sig）」確認可讀可寫。'):('登記失敗：'+String(r.error||'')));
}
function menuRemoveDownstream(){
  const id=linkPrompt('移除下游登記','要移除的下游編號：\n\n'+listDownstreams().map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  const r=removeDownstream(id);
  return linkAlert('移除下游登記',r.success?String(r.message):('移除失敗：'+String(r.error||'')));
}
function menuPingDownstream(){
  const id=linkPrompt('測試下游連線','下游編號：');
  if(id===null) return '';
  const r=pingDownstream(id);
  if(!r||!r.success) return linkAlert('測試下游連線','連線失敗：'+String((r&&r.error)||'下游無回應'));
  return linkAlert('測試下游連線','✅ sig 驗證通過，可讀可寫。\n\n下游節點：'+String(r.node||'')+'\n下游直接入口：'+(r.allow_local_login?'開啟（未閂）':'已閂 — 只收上游 sig')+'\n下游已登記的再下一層：'+((r.downstreams&&r.downstreams.length)||0)+' 個');
}
function menuCreateDownstreamUser(){
  const list=listDownstreams();
  if(!list.length) return linkAlert('為下游開戶','尚未登記任何下游；請先按「➕ 登記下游（URL + SHEET KEY）」。');
  const id=linkPrompt('為下游開戶 1/6','揀團（下游編號）：\n\n'+list.map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  const ymis=linkPrompt('為下游開戶 2/6','YMIS（10 位數字；領袖可留空自動編 L 號）：');
  if(ymis===null) return '';
  const name=linkPrompt('為下游開戶 3/6','姓名：');
  if(name===null) return '';
  const email=linkPrompt('為下游開戶 4/6','Email（建議領袖填寫以便登入及自助重設；有 YMIS 可留空）：');
  if(email===null) return '';
  const role=linkPrompt('為下游開戶 5/6','角色：member / exec_committee / branch_leader / group_leader / admin');
  if(role===null) return '';
  const password=linkPrompt('為下游開戶 6/6','臨時密碼（最少 '+MIN_PASSWORD_LEN+' 位；預設 '+DEFAULT_TEMP_PASSWORD+'）：');
  const r=createAccountForDownstream(id,{
    ymis:ymis,name:name,email:email,role:String(role||'member').trim(),
    password:(password===null||!password)?DEFAULT_TEMP_PASSWORD:password,
    can_tick:true,branch:''
  },{ymis:ADMIN_YMIS,name:ADMIN_NAME,role:'admin',can_tick:true});
  if(!r.success) return linkAlert('為下游開戶','開戶失敗：'+String(r.error||'')+linkSummarizeResults(r.results));
  return linkAlert('為下游開戶','✅ 已在上游開戶並經 sig 寫入下游 '+r.downstream+'\n\nYMIS：'+r.ymis+'\n姓名：'+r.name+'\n首次登入必須更改密碼');
}
function menuCloseDownstreamGate(){
  const id=linkPrompt('閂下游直接入口','下游編號：\n\n'+listDownstreams().map(function(d){ return '・'+d.id+(d.name?'（'+d.name+'）':''); }).join('\n'));
  if(id===null) return '';
  if(!linkConfirm('閂下游直接入口','確定閂口？\n\n下游 '+id+' 之後只接受本上游的 sig 請求：\n・下游直接登入／申請帳戶會被拒\n・進度、帳戶、履歷一律由上游讀寫\n\n請先確認已完成匯入（upsertUser）及測試連線。')) return '';
  const r=setDownstreamLocalLogin(id,false);
  return linkAlert('閂下游直接入口',(r&&r.success)?('✅ 下游 '+id+' 直接入口已閂，只收 sig。'):('閂口失敗：'+String((r&&r.error)||'下游無回應')));
}
function menuOpenDownstreamGate(){
  const id=linkPrompt('開下游直接入口','下游編號：');
  if(id===null) return '';
  const r=setDownstreamLocalLogin(id,true);
  return linkAlert('開下游直接入口',(r&&r.success)?('下游 '+id+' 直接入口已重開（本地登入恢復）。'):('開啟失敗：'+String((r&&r.error)||'下游無回應')));
}
function menuLocalLoginOff(){
  if(!linkConfirm('閂本機直接入口','確定閂口？\n\n本節點之後只接受上游 sig 請求：\n・前端直接登入／申請帳戶會被拒\n・資料只由上游讀寫\n\n請先確認上游已登記本節點的 URL 及 SHEET KEY，並已通過「測試下游連線」。')) return '';
  setLocalLoginAllowed(false,'menu');
  return linkAlert('閂本機直接入口','✅ '+LINK_FLAG+'=false：本節點只收上游 sig。如需重開，按「🔓 開啟（容許本地登入）」。');
}
function menuLocalLoginOn(){
  setLocalLoginAllowed(true,'menu');
  return linkAlert('開本機直接入口','✅ '+LINK_FLAG+'=true：本節點直接入口已重開。');
}
