import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../index.html', import.meta.url),'utf8');
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]).filter(s=>s.trim());
const inline = scripts.sort((a,b)=>b.length-a.length)[0];
const data = JSON.parse(fs.readFileSync(new URL('../data/items.json', import.meta.url),'utf8'));

const elements = new Map();
function element(id='') {
  if (elements.has(id)) return elements.get(id);
  const classes = new Set();
  const el = {
    id, style:{}, dataset:{}, value:'', innerHTML:'', textContent:'', disabled:false, checked:false,
    className:'', open:false,
    classList:{add:(...xs)=>xs.forEach(x=>classes.add(x)),remove:(...xs)=>xs.forEach(x=>classes.delete(x)),toggle:(x,force)=>{if(force===undefined?classes.has(x):!force){classes.delete(x);return false;}classes.add(x);return true;},contains:x=>classes.has(x)},
    addEventListener(){}, removeEventListener(){}, setAttribute(){}, getAttribute(){return null;},
    querySelector(selector){return element(`${id} ${selector}`);}, querySelectorAll(){return [];},
    closest(){return null;}, scrollIntoView(){}, focus(){}, click(){},
  };
  elements.set(id,el); return el;
}
const store = new Map();
const document = {
  documentElement:{lang:'zh-Hant'},
  getElementById:id=>element(id), querySelectorAll:()=>[],
  querySelector:selector=>selector==='title'?element('title'):null,
  addEventListener(){}, createElement:tag=>element(`created-${tag}-${Math.random()}`),
};
const context = vm.createContext({
  console, document, navigator:{}, location:{search:'',hostname:'localhost',href:'http://localhost/'},
  localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,String(v)),removeItem:k=>store.delete(k)},
  fetch:async()=>{throw new Error('Unexpected fetch in render harness');},
  confirm:()=>true, alert(){}, setTimeout:()=>0, clearTimeout(){}, setInterval:()=>0, clearInterval(){},
  URL, URLSearchParams, AbortController, Blob, Date, Math, JSON, Object, Array, Set, Map, RegExp, String, Number, Boolean, Promise,
  __data:data,
});
context.window=context; context.globalThis=context;
vm.runInContext(fs.readFileSync(new URL('../assets/cub-progress.js',import.meta.url),'utf8'),context,{filename:'cub-progress.js'});
vm.runInContext(fs.readFileSync(new URL('../assets/form-generator.js',import.meta.url),'utf8'),context,{filename:'form-generator.js'});
vm.runInContext(inline,context,{filename:'index-inline.js'});
vm.runInContext(`
  itemsData=__data; currentLang='zh'; currentTroopId='DEMO'; currentTroopName='第82旅 DEMO';
  currentUser={ymis:'DEMO_LEADER',name:'示範領袖',role:'group_leader',can_tick:true,allowed_badges:'*'};
  members=[{ymis:'9000000001',name:'陳小明',squad:'紅隊'}]; selectedProgressYmis='9000000001';
  progressFlat={'9000000001':{'1.1.1':'2026-08-20','L1-01':'2026-01-10'}};
  progressRich={'9000000001':{}}; otherBadgesMap={'9000000001':{'ACT-07':{date:'2024-01-01'},'A12':{date:'2026-09-10'},'A22':{date:'2026-09-20'},'A17':{date:'2026-10-01'},'A25-SOLAR':{date:'2026-10-02'},'A18':{date:'2026-09-01',note:'[CUB_LEVEL=2]'}}};
  pendingChanges=[]; pendingRequestsQueue=[];
`,context);

function run(code){ return vm.runInContext(code,context); }
run('renderHomeBadgeList()');
assert.match(element('homeBadgeList').innerHTML,/幼童軍體驗章/);
assert.match(element('homeBadgeList').innerHTML,/金紫荊獎章/);

run('renderProgressTab()');
const progressHtml=element('tab-progress').innerHTML;
for (const text of ['1.1.1','4.4.2','A42','舊版紀錄／不計完成度','ACT-07','指定徽章（由 items.json 產生）','媒體製作章','本階段不重複計算']) assert.ok(progressHtml.includes(text), `progress output missing ${text}`);
// 7 枚三級制活動徽章在「進度」頁同樣顯示三個子行（A18 舊資料以 [CUB_LEVEL=2] 標記 → 中級）
for(const code of ['E','I','A']) assert.ok(progressHtml.includes(`data-item-id="A18-${code}"`), `progress output missing A18-${code} sub-row`);

// 前端寫入契約：級別以 (badgeId, level) 送交，本地 map 用後綴鍵，不可再寫單一 A26 鍵蓋過其他級別
{
  const calls=[]; context.__otherCalls=calls;
  context.__origApiRequest=run('apiRequest'); const origToast=run('showToast');
  run("apiRequest=async (payload)=>{ __otherCalls.push(payload); return {success:true}; }; showToast=()=>{}; currentToken='tok';");
  await run("handleOtherBadgeToggle('A26-E','射箭章','9000000001',true)");
  assert.equal(calls.length,1);
  assert.equal(calls[0].action,'saveOtherBadge');
  assert.equal(calls[0].records[0].badgeId,'A26','官方徽章編號不可帶級別後綴寫入');
  assert.equal(calls[0].records[0].level,'E','級別要走獨立欄位');
  assert.equal(run("otherBadgesMap['9000000001']['A26-E'].level"),'E');
  assert.equal(run("!!otherBadgesMap['9000000001']['A26']"),false,'不可同時建立單一 A26 鍵');
  context.__origToast=origToast;
  run("apiRequest=__origApiRequest; showToast=__origToast; delete otherBadgesMap['9000000001']['A26-E'];");
}

run('renderOverviewTab()');
element('overviewBadgeSelect').value='P4'; element('overviewSegmentSelect').value='';
run('renderOverviewTable()');
assert.match(element('overviewTableContainer').innerHTML,/4\.2\.3/);
element('byitemBadgeFilterInner').value='P4'; run('renderByItemListInner()');
assert.match(element('byitemListInner').innerHTML,/4\.2\.3/);
run("checkCascading('9000000001')");
run("handleCheckboxToggle('1.1.2',true,'9000000001')");
assert.equal(run("progressFlat['9000000001']['1.1.2']"),run('todayISO()'));
assert.ok(run("pendingChanges.some(c=>c.itemId==='1.1.2')"));

const transferId=run("itemsData.legacyTransition.quickTransfers.find(r=>r.permissionItemId==='P1').id");
element('legacyEligibility_9000000001').checked=true;
run(`document.querySelectorAll=selector=>selector==='#legacyTransferList input[data-transfer-id]:checked'?[{dataset:{transferId:'${transferId}'}}]:[]`);
run("currentUser.role='branch_leader'; currentUser.allowed_badges='P2'");
const beforeDenied=run('pendingChanges.length'); run("queueLegacyTransfers('9000000001')");
assert.equal(run('pendingChanges.length'),beforeDenied,'quick transfer must enforce its own permissionItemId');
run("currentUser.allowed_badges='P1'"); run("queueLegacyTransfers('9000000001')");
assert.equal(run('pendingChanges.length'),beforeDenied+1,'authorised quick transfer should be staged');
assert.equal(run("CubProgress.getOverallProgress(itemsData,progressFlat['9000000001'],otherBadgesMap['9000000001']).done"),run("CubProgress.getOverallProgress(itemsData,{'1.1.1':'2026-08-20','1.1.2':todayISO()},otherBadgesMap['9000000001']).done"),'transition records must not alter current completion');
run("document.querySelectorAll=()=>[]; currentUser.role='member'; currentUser.allowed_badges='*'; currentUser.can_tick=false");
assert.equal(run("canCurrentUserTickItem('1.1.1')"),false,'member role without a tick grant must not gain write permission from a crafted allowed_badges value');
// 個別「授權勾選」（Users 表 can_tick，由伺服器回傳、前端不能自製）＝可勾進度
run("currentUser.can_tick=true; currentUser.allowed_badges=''");
assert.equal(run("canTickProgress()"),true,'an explicit per-account tick grant must enable progress ticking');
assert.equal(run("canCurrentUserTickItem('1.1.1')"),true,'a tick-granted member defaults to all progress items');
run("currentUser.can_tick=false; currentUser.role='group_leader'; currentUser.allowed_badges='*'");

run('renderOtherBadgesTab()');
assert.match(element('tab-other').innerHTML,/考驗依據/);
assert.match(element('tab-other').innerHTML,/媒體製作章/);
// 7 枚三級制活動徽章（A18…A39）在「其他獎章」頁顯示初／中／高三個子行
for(const code of ['E','I','A']){ assert.match(element('tab-other').innerHTML,new RegExp(`otherDate_A18-${code}`)); }
assert.match(element('tab-other').innerHTML,/初級/); assert.match(element('tab-other').innerHTML,/中級/); assert.match(element('tab-other').innerHTML,/高級/);
assert.equal(run("CubProgress.recordLevelCode({level:'I'})"),'I');
assert.equal(run("CubProgress.recordLevelCode({note:'[CUB_LEVEL=3] 舊資料'})"),'A','舊備註標記仍要讀得懂');
assert.equal(run("CubProgress.levelKey('A26','E')"),'A26-E');
assert.match(run("renderOtherBadgeRows(itemsData.otherBadges.find(b=>b.id==='A26'),{'A26-E':{date:'2026-03-01'},'A26-I':{date:'2026-05-01'}},'9000000001',true)"),/data-item-id="A26-I"/);
// 逐級紀錄不可互相覆蓋，並要計入完成度（同一徽章只算一次）
assert.equal(run("CubProgress.hasRecord({'A26-E':{date:'2026-03-01'}},'A26')"),true);
assert.equal(run("CubProgress.highestLevel({'A26-E':{date:'2026-03-01'},'A26-I':{date:'2026-05-01'}},'A26')"),2);
// 部署教學必須教識用戶「右鍵純文字開啟 → 全選複製 → 貼上覆蓋範本」（2026-11-05 用户回報）
assert.match(run("t('s1_copy')"),/右鍵/,'部署教學要講清楚右鍵開純文字檔');
assert.match(run("t('s1_copy')"),/Ctrl\+A/,'部署教學要講全選複製');
assert.match(run("t('s2p')"),/myFunction/,'要講明貼上會覆蓋原有 myFunction 範本');
assert.match(run("t('s2p')"),/Ctrl\+A/);
assert.match(run("t('s2p')"),/約 3,000 行|3,000 行/,'要教用戶如何確認貼上完整');
run("currentLang='en'");
assert.match(run("t('s1_copy')"),/plain text editor/,'英文版亦要有相同教學');
assert.match(run("t('s2p')"),/Ctrl\+A/);
run("currentLang='zh'");
assert.ok(html.includes('data-i18n-html="s1_copy"'),'步驟 1 要有獨立提示元素');
run('renderFormsTab()'); element('formMemberSelect').value='9000000001';
for(const key of ['CURRENT_GBA','PT67','PT68','RECORD']){
  run(`generatePrintableForm('${key}')`);
  assert.match(element('printableArea').innerHTML,new RegExp(`data-form="${key}"`));
}
element('certificateBadgeSelect').value='P1'; run("generatePrintableForm('CERTIFICATE')");
assert.match(element('printableArea').innerHTML,/幼童軍體驗章/);

run('renderInfoTab()');
assert.match(element('tab-info').innerHTML,/prog\.scouting\.org\.hk\/cub/);

run('renderReleaseNotices()');
assert.match(element('homeReleaseNotice').innerHTML,/2026-12-06/);
assert.match(element('homeReleaseNotice').innerHTML,/2026\.12\.06/);
assert.match(element('homeReleaseNotice').innerHTML,/毋須登入即可讀取全旅/);
assert.match(element('homeReleaseNotice').innerHTML,/毋須重跑初始化/);
assert.match(element('homeReleaseNotice').innerHTML,/initializeSheets\(\)/);
assert.match(element('homeReleaseNotice').innerHTML,/無須逐級/);
run("currentTroopId='0082'; currentUser.ymis='TEST_LEADER'; resetBackendRelease(); applyBackendRelease({gsVersion:'cub-leaf',backendVersion:'cub-leaf'})");
assert.equal(run('backendReleaseState.status'),'unknown');
assert.match(element('mainReleaseNotice').innerHTML,/無法識別回報的 GS 版本/);
assert.doesNotMatch(element('mainReleaseNotice').innerHTML,/download=/);
run("applyBackendRelease({gsVersion:'2026.12.99.9',initializedGsVersion:'2026.12.99.9'})");
assert.equal(run('backendReleaseState.status'),'ahead');
assert.match(element('mainReleaseNotice').innerHTML,/請勿用此網站的舊下載覆蓋/);
assert.doesNotMatch(element('mainReleaseNotice').innerHTML,/download=/);
run("applyBackendRelease({gsVersion:LATEST_RELEASE.gsVersion,initializedGsVersion:''})");
assert.equal(run('backendReleaseState.status'),'current');
assert.match(element('mainReleaseNotice').innerHTML,/本次更新毋須重跑初始化/);
assert.doesNotMatch(element('mainReleaseNotice').innerHTML,/初始化亦已完成|必須執行 initializeSheets/);
run("applyBackendRelease({gsVersion:LATEST_RELEASE.gsVersion,initializedGsVersion:'2026.10.23'})");
assert.equal(run('backendReleaseState.status'),'current','an older initialization marker does not require running scripts for this release');
assert.equal(run('backendReleaseState.initializedGsVersion'),'2026.10.23','never fabricate a new initialization marker');
run("applyBackendRelease({gsVersion:LATEST_RELEASE.gsVersion,initializedGsVersion:LATEST_RELEASE.gsVersion})");
assert.equal(run('backendReleaseState.status'),'current');
assert.match(element('mainReleaseNotice').innerHTML,/release-current/);
assert.match(element('mainReleaseNotice').innerHTML,/已核對/);
run("currentLang='en'; renderReleaseNotices()");
assert.match(element('homeReleaseNotice').innerHTML,/Latest update/);
assert.match(element('mainReleaseNotice').innerHTML,/Verified/);
run("fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({success:true,gsVersion:LATEST_RELEASE.gsVersion,initializedGsVersion:LATEST_RELEASE.gsVersion})})");
await run('checkBackendRelease()');
assert.equal(run('backendReleaseState.status'),'current',run('backendReleaseState.error'));
run("currentLang='zh'; currentTroopId='DEMO'; currentUser.ymis='DEMO_LEADER'; resetBackendRelease()");

// Regression coverage for user management's previously unreachable recovery and role-update paths.
{
  const requests=[];
  context.__userApiRequests=requests;
  run(`
    currentTroopId='0082'; currentToken='leader-session'; troopConnected=true;
    currentUser={ymis:'L0001',name:'旅長',role:'group_leader',can_tick:true,allowed_badges:'*'};
    apiRequest=async (payload,opts)=>{ __userApiRequests.push({payload,opts}); return {success:false,error:'expected test response'}; };
  `);
  await run('loadUsers()');
  assert.equal(requests.length,1);
  assert.equal(requests[0].payload.action,'getAllUsers');
  assert.equal(requests[0].payload.include_inactive,true,'user management must fetch inactive accounts so they can be reactivated');

  requests.length=0;
  run(`
    apiRequest=async (payload,opts)=>{ __userApiRequests.push({payload,opts}); return {success:true}; };
    showToast=()=>{};
    loadUsers=()=>Promise.resolve();
  `);
  await run("updateUserRole('1234567890','branch_leader','member',false,false)");
  assert.equal(requests.length,1);
  assert.equal(requests[0].payload.action,'updateUserRole','role changes must pass an action object to apiRequest');
  assert.equal(requests[0].payload.token,'leader-session');
  assert.equal(requests[0].payload.target_ymis,'1234567890');
  assert.equal(requests[0].payload.new_role,'branch_leader');
  assert.equal(requests[0].opts.method,'POST');
  assert.equal(requests[0].opts.allowFail,true);

  requests.length=0;
  await run("updateMemberSquadRole('1234567892','vice_captain')");
  assert.equal(requests[0].payload.action,'updateMemberSquadRole');
  assert.equal(requests[0].payload.squad_role,'vice_captain');
  assert.equal(requests[0].payload.target_ymis,'1234567892');
  const pureMemberRow=run("renderUserRow({ymis:'1234567892',name:'純成員',role:'member',squad_role:'vice_captain',squad:'紅隊',can_tick:false,allowed_badges:'',status:'active',member_only:true,password_set:false},{holder:null,count:0})");
  assert.match(pureMemberRow,/副隊長/);
  assert.match(pureMemberRow,/value="vice_captain" selected/);
  assert.match(pureMemberRow,/updateMemberSquadRole\('1234567892'/);
  const unknownRoleRow=run("renderUserRow({ymis:'1234567895',name:'舊職務',role:'member',squad_role:'legacy-role',squad:'紅隊',can_tick:false,allowed_badges:'',status:'active',member_only:true,password_set:false},{holder:null,count:0})");
  assert.match(unknownRoleRow,/value="" selected disabled/);
  assert.match(unknownRoleRow,/未識別職務/);
  assert.doesNotMatch(unknownRoleRow,/value="member" selected/,'unknown saved roles must not silently appear as member');
  const oldBackendRow=run("renderUserRow({ymis:'1234567896',name:'舊後端成員',role:'member',squad:'紅隊',can_tick:false,allowed_badges:'',status:'active',member_only:false,password_set:true},{holder:null,count:0})");
  assert.doesNotMatch(oldBackendRow,/updateMemberSquadRole/,'do not show an unbacked role editor when an older GS omits squad_role');
  const inactiveRow=run("renderUserRow({ymis:'1234567894',name:'已停用成員',role:'member',squad_role:'member',squad:'紅隊',can_tick:false,allowed_badges:'',status:'inactive',member_only:false,password_set:true},{holder:null,count:0})");
  assert.match(inactiveRow,/reactivateUserAcct\('1234567894'/);
  assert.doesNotMatch(inactiveRow,/updateMemberSquadRole/,'inactive members must be reactivated before changing their squad role');
  requests.length=0;
  await run("reactivateUserAcct('1234567894','已停用成員')");
  assert.equal(requests[0].payload.action,'reactivateUser');
  assert.equal(requests[0].payload.token,'leader-session');
  assert.equal(requests[0].payload.target_ymis,'1234567894');
}

// The backend deliberately returns no plaintext: the modal must use the local
// submitted password (or the documented default), not d.temp_password.
{
  const requests=[], copies=[];
  context.__resetRequests=requests;
  context.navigator.clipboard={writeText:async value=>{copies.push(value);}};
  run(`currentTroopId='0082'; currentToken='super-session'; troopConnected=true;
    currentUser={ymis:'SUPERVISOR',name:'Test',role:'super_admin'};
    apiRequest=async payload=>{__resetRequests.push(payload);return {success:true};};
    showToast=()=>{}; loadUsers=()=>Promise.resolve();`);
  for (const [input,expected] of [['','1234'],['Abc#1234','Abc#1234']]) {
    run("resetMemberPassword('1234567890','Admin',false)");
    element('rpwInput').value=input;
    await run('submitResetPassword()');
    assert.equal(requests.at(-1).action,'resetPassword');
    assert.equal(requests.at(-1).new_password,input||undefined);
    assert.equal(element('tempPwValue').textContent,expected);
    assert.equal(element('tempPwModal').classList.contains('active'),true);
    assert.equal(element('rpwInput').value,'');
    await run('copyTempPw()');
    assert.equal(copies.at(-1),expected);
    run("closeModal('tempPwModal')");
    assert.equal(element('tempPwValue').textContent,'');
    assert.equal(run('_lastTempPw'),'');
  }
  await run("reactivateUserAcct('1234567894','Admin')");
  assert.equal(element('tempPwValue').textContent,'1234');
  await run('copyTempPw()');
  assert.equal(copies.at(-1),'1234');
  run("closeModal('tempPwModal'); apiRequest=async()=>({success:false,error:'denied'});");
  run("resetMemberPassword('1234567890','Admin',false)");
  await run('submitResetPassword()');
  assert.equal(element('tempPwModal').classList.contains('active'),false,'denied reset must not display a password');
}

// Exercise the actual welcome navigation and language switch, including cross-links
// which do not pass a nav button (intro → setup and setup → intro).
{
  const names=['enter','intro','setup','guide'];
  const sections=names.map(name=>element('welcome-'+name));
  const buttons=names.map(name=>element('welcome-nav-'+name));
  const originalQueryAll=document.querySelectorAll, originalQuery=document.querySelector;
  const copyKeys=[...new Set([...html.matchAll(/data-i18n="((?:intro_|setup_intro_)[^"]+)"/g)].map(m=>m[1]))];
  const copies=new Map(copyKeys.map(key=>[key,element('intro-copy-'+key)]));
  copies.set('tab_intro',buttons[1]);
  for(const [key,el] of copies) el.getAttribute=name=>name==='data-i18n'?key:null;
  const image=element('intro-image');
  image.getAttribute=name=>name==='data-i18n-alt'?'intro_image_alt':null;
  document.querySelectorAll=selector=>{
    if(selector==='.welcome-section') return sections;
    if(selector==='.welcome-nav button') return buttons;
    if(selector==='[data-i18n]') return [...copies.values()];
    if(selector==='[data-i18n-alt]') return [image];
    return originalQueryAll(selector);
  };
  document.querySelector=selector=>{
    const tab=selector.match(/^\.welcome-nav button\[data-tab="([^"]+)"\]$/);
    return tab?buttons[names.indexOf(tab[1])]:originalQuery(selector);
  };
  run("showWelcomeTab('enter')");
  for(const name of ['intro','setup','guide','enter','intro']){
    run(`showWelcomeTab('${name}')`);
    assert.deepEqual(sections.map(el=>el.classList.contains('active')),names.map(n=>n===name),'exactly the selected welcome section is visible');
    assert.deepEqual(buttons.map(el=>el.classList.contains('active')),names.map(n=>n===name),'cross-links also select the correct nav pill');
  }
  run("setLang('en')");
  assert.equal(document.documentElement.lang,'en');
  assert.equal(buttons[1].textContent,'🌿 System introduction');
  assert.equal(copies.get('intro_h2').textContent,'Section Progress Tracking System');
  assert.match(copies.get('intro_auth_p').textContent,/Google password/);
  assert.match(copies.get('intro_caution').textContent,/still need strengthening/);
  assert.match(image.alt,/private Google Sheet/);
  assert.equal(sections[1].classList.contains('active'),true,'changing language must not change the selected welcome tab');
  run("setLang('zh')");
  assert.equal(buttons[1].textContent,'🌿 系統介紹');
  assert.equal(copies.get('intro_h2').textContent,'支部進度追蹤系統');
  assert.match(copies.get('intro_caution').textContent,/仍待補強/);
  document.querySelectorAll=originalQueryAll;
  document.querySelector=originalQuery;
}

// Check the real safety hook used by frontend freshness, not a permissive stub.
{
  const query=document.querySelector;
  run('const freshnessSavedPending=pendingChanges; pendingChanges=[]');
  assert.equal(run('canReloadFrontend()'),true);
  run("pendingChanges.push({ymis:'9000000001',itemId:'OLD-01'})");
  assert.equal(run('canReloadFrontend()'),false,'pending writes must block auto-reload');
  run("pendingChanges=[]; _ongoingRequests.add('freshness-test')");
  assert.equal(run('canReloadFrontend()'),false,'in-flight writes must block auto-reload');
  run("_ongoingRequests.delete('freshness-test'); feedbackSubmitState='sending'");
  assert.equal(run('canReloadFrontend()'),false);
  run("feedbackSubmitState='idle'; editingLogRecordId='EDITING'");
  assert.equal(run('canReloadFrontend()'),false);
  run('editingLogRecordId=null');
  document.querySelector=selector=>selector==='.modal.active'?{}:query(selector);
  assert.equal(run('canReloadFrontend()'),false,'open editors must block auto-reload');
  document.querySelector=query;
  for(const active of [{tagName:'INPUT'},{tagName:'TEXTAREA'},{tagName:'SELECT'},{isContentEditable:true}]){
    document.activeElement=active;
    assert.equal(run('canReloadFrontend()'),false,'do not interrupt focused input');
  }
  delete document.activeElement;
  assert.equal(run('canReloadFrontend()'),true);
  run('pendingChanges=freshnessSavedPending');
  const locationBefore={...context.location};
  let replaced='';
  context.location.href='https://cubsbadge.vercel.app/?u=0082&from=portal&r=old#progress';
  context.location.replace=url=>{replaced=url;};
  run('forceReloadPage()');
  const freshUrl=new URL(replaced);
  assert.equal(freshUrl.searchParams.get('u'),'0082');
  assert.equal(freshUrl.searchParams.get('from'),'portal');
  assert.equal(freshUrl.hash,'#progress');
  assert.notEqual(freshUrl.searchParams.get('r'),'old');
  context.location=locationBefore;
}


/* ---------- 用戶回報回歸（GS 2026.11.20）----------
   ① 「權限已設定為可勾選」但勾唔到：授權勾選唔可以改角色，亦要真正開通勾選能力。
   ② 登入分頁把 Email 剪短、管理員冇忘記密碼／更改密碼入口。 */
{
  run("__origApiRequestRpt=apiRequest; __origLoadUsersRpt=loadUsers; __rptCalls=[]; apiRequest=async(p)=>{__rptCalls.push(p);return {success:true};}; loadUsers=()=>{};");
  await run("toggleCanTick('9000000009',true,'branch_leader')");
  assert.equal(run("__rptCalls.filter(c=>c.action==='updateUserRole').length"),1,'授權勾選只發一個 updateUserRole 請求');
  
  assert.equal(run("__rptCalls.filter(c=>c.action==='updateUserRole')[0].target_ymis"),'9000000009');
  assert.equal(run("__rptCalls.filter(c=>c.action==='updateUserRole')[0].new_role"),'branch_leader','授權勾選不可改寫角色（舊版硬送 member 會降級）');
  assert.equal(run("__rptCalls.filter(c=>c.action==='updateUserRole')[0].can_tick"),true);
  await run("toggleCanTick('9000000009',false,'admin')");
  assert.equal(run("__rptCalls.filter(c=>c.action==='updateUserRole')[1].new_role"),'admin','收回勾選亦要保留原角色');
  run("apiRequest=__origApiRequestRpt; loadUsers=__origLoadUsersRpt;");

  // 進度頁：成員獲得「授權勾選」後，勾選框要真正可以操作（唔再被 disabled）
  run("selectedProgressYmis='9000000001'; currentUser={ymis:'M0001',name:'家長',role:'member',can_tick:false,allowed_badges:''}; renderProgressTab();");
  const rowOf=(id)=>run(`(document.getElementById('tab-progress').innerHTML.match(/<div class="item-row[^>]*data-item-id="${id}"[\\s\\S]{0,200}/)||[''])[0]`);
  assert.ok(rowOf('1.1.1').includes('disabled'),'未授權的成員，進度勾選框必須停用');
  run("currentUser={ymis:'M0001',name:'家長',role:'member',can_tick:true,allowed_badges:''}; renderProgressTab();");
  const granted=rowOf('1.1.1');
  assert.ok(granted.includes('onchange="handleCheckboxToggle'),'授權勾選後要可以勾選');
  assert.ok(!granted.includes('disabled'),'授權勾選後勾選框不可再停用');
  assert.match(element('tab-progress').innerHTML,/已獲授權勾選/);

  // 登入分頁：兩邊都接受 Email（唔再 maxLength=10 剪短），忘記密碼入口兩個分頁都有
  run("switchLoginType('member')");
  assert.ok(element('loginId').maxLength>=100,'member 分頁要接受完整 Email');
  assert.match(element('loginIdLabel').textContent,/Email/);
  assert.equal(element('forgotPwWrap').style.display,'block','YMIS 分頁亦要有忘記密碼入口');
  run("switchLoginType('leader')");
  assert.equal(element('forgotPwWrap').style.display,'block');

  // 登入後可自行更改密碼：按鈕 + modal + 走 changePassword（保留本機 session）
  assert.ok(html.includes('id="myPwModal"'),'要有更改密碼 modal');
  assert.ok(html.includes('onclick="openChangePwModal()"'),'要有更改密碼入口');
  run("__origApiRequestPw=apiRequest; __pwCalls=[]; apiRequest=async(p)=>{__pwCalls.push(p);return {success:true};}; currentToken='tok'; currentUser={ymis:'L0009',name:'領袖',role:'branch_leader',can_tick:true,allowed_badges:'*'};");
  run("document.getElementById('myPwOld').value='oldpw'; document.getElementById('myPwNew').value='newpw1'; document.getElementById('myPwNew2').value='newpw1';");
  await run('submitChangePw()');
  assert.equal(run("__pwCalls.filter(c=>c.action==='changePassword').length"),1);
  
  assert.equal(run("__pwCalls.filter(c=>c.action==='changePassword')[0].old_password"),'oldpw');
  assert.equal(run("__pwCalls.filter(c=>c.action==='changePassword')[0].new_password"),'newpw1');
  assert.equal(run("__pwCalls.filter(c=>c.action==='changePassword')[0].token"),'tok','改密碼要帶本機 token，後端會保留這條 session');
  run("apiRequest=__origApiRequestPw");
}

console.log('frontend-render-harness: OK — home, system introduction, welcome cross-links, bilingual copy, progress, legacy partition, interest lists, P4 overview, ticking, other badges, forms, information, latest-GS release notices, tick-grant role preservation and in-app password change rendered with the real inline script.');
