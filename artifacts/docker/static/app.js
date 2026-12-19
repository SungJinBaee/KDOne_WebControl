"use strict";
const $ = id => document.getElementById(id);
const apiBase = document.querySelector('meta[name="kdone-api-base"]')?.content || "api/";
const esc = value => String(value ?? "—").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const modes = {Normal:"일반", Sleep:"취침", Pleasant:"전열", Auto:"자동"};
const tabs = {overview:["우리 집을 한눈에.","공간의 빛과 온도, 공기의 흐름까지 편안하게 관리하세요.","홈 대시보드"],lights:["빛으로 채우는 공간.","방마다 필요한 조명을 편리하게 관리하세요.","조명"],heating:["우리 집에 맞는 따뜻함.","방별 온도와 외출 모드를 설정하세요.","난방"],ventilation:["매일, 더 신선한 공기.","일반·취침·전열·자동 모드와 풍량을 조절하세요.","환기"],hybrid:["안전하게, 마음 편하게.","가스밸브와 쿡탑을 개별 차단할 수 있습니다.","주방 안전"],schedules:["생활에 맞추는 우리 집.","조명·난방·환기의 켜기, 끄기와 동작 시간을 예약하세요.","예약 관리"],settings:["우리 집과 연결하기.","기기 연결 상태와 월패드 인증을 관리하세요.","연결 설정"]};
let csrf = "", state = {connected:false, devices:{}}, currentTab = "overview", jobs = [], pendingConfirm = null, timer;
let initialized = false, loading = false, externalSettings = {};
const fieldLabels = {OnOffStatus:"조명", PowerStatus:"환기 전원", Heating:"난방 전원", Mode:"모드", WindPower:"풍량", SettingTemp:"설정 온도", GasValveStatus:"가스밸브", InductionStatus:"쿡탑"};
tabs.cooling = ["우리 집에 맞는 시원함.", "에어컨 전원과 온도·바람 설정을 관리하세요.", "냉방"];
tabs.usage = ["우리 집 사용량을 한눈에.", "전기·수도·난방·온수·가스 사용량을 기간별로 확인하세요.", "사용량"];

async function api(path, data) {
  const options = {credentials:"same-origin", headers:{}};
  if (data !== undefined) { options.method = "POST"; options.headers = {"Content-Type":"application/json", "X-CSRF-Token":csrf}; options.body = JSON.stringify(data); }
  const target = apiBase.includes("?path=") ? apiBase+encodeURIComponent(path) : apiBase+path;
  const response = await fetch(target, options);
  let result;
  try { result = await response.json(); } catch { throw new Error("서버 응답을 확인할 수 없습니다."); }
  if (!response.ok) {
    if (response.status === 401 && path !== "login") { initialized=false; await bootstrap(); }
    if (response.status === 403 && (path.startsWith("local/")||path.startsWith("cooling/"))) {
      // An expired session loses its CSRF token before the auth check runs.
      const info = await api("session");
      if (!info.authenticated) { initialized=false; await bootstrap(); }
    }
    throw new Error(result.error || "요청을 처리하지 못했습니다.");
  }
  return result;
}
function toast(message, error=false) { clearTimeout(timer); $("toast").textContent=message; $("toast").classList.toggle("error",error); $("toast").hidden=false; timer=setTimeout(()=>$("toast").hidden=true,6500); }
let pinBusy = false, previousPinLayout = "";
function updatePinSubmit() { $("admin-submit").disabled = pinBusy || !/^[0-9]{6}$/.test($("admin-pin").value); }
$("admin-pin").addEventListener("input", () => {
  const input = $("admin-pin");
  input.value = input.value.replace(/[^0-9]/g, "").slice(0,6);
  $("admin-error").textContent = "";
  updatePinSubmit();
});
function resetPinKeypad() {
  const input = $("admin-pin");
  input.value = "";
  input.readOnly = false;
  input.removeAttribute("tabindex");
  input.inputMode = "numeric";
  const digits = Array.from({length:10}, (_, i) => String(i));
  for (let i=9; i>0; i--) {
    const limit = Math.floor(0x100000000/(i+1))*(i+1);
    let random;
    do { random = crypto.getRandomValues(new Uint32Array(1))[0]; } while (random >= limit);
    const j = random % (i+1);
    [digits[i], digits[j]] = [digits[j], digits[i]];
  }
  if (digits.join("") === previousPinLayout) digits.push(digits.shift());
  previousPinLayout = digits.join("");
  $("pin-keypad").replaceChildren();
  for (const value of [...digits, "지우기", "전체 삭제"]) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "button secondary"; button.textContent = value;
    button.addEventListener("click", () => {
      if (pinBusy) return;
      const input = $("admin-pin");
      if (value === "지우기") input.value = input.value.slice(0,-1);
      else if (value === "전체 삭제") input.value = "";
      else if (input.value.length < 6) input.value += value;
      $("admin-error").textContent = "";
      updatePinSubmit();
    });
    $("pin-keypad").append(button);
  }
  updatePinSubmit();
}
function showDialog(id) {
  const dialog=$(id);
  if(!dialog.open) {
    if(id === "admin-dialog") { window.cooling.setAuthenticated(false); $("jobs-history-dialog").close(); $("jobs-list").replaceChildren(); resetPinKeypad(); $("admin-error").textContent=""; $("usage-result").replaceChildren(); $("usage-status").textContent="로그인 후 조회하세요."; }
    dialog.showModal();
    if(id === "admin-dialog") $("admin-pin").focus();
  }
}
$("admin-dialog").addEventListener("keydown", event => {
  if(pinBusy || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const input = $("admin-pin");
  if(event.target === input) return;
  if(/^[0-9]$/.test(event.key)) {
    event.preventDefault();
    if(input.value.length < 6) input.value += event.key;
  } else if(event.key === "Backspace" || event.key === "Delete") {
    event.preventDefault();input.value = input.value.slice(0,-1);
  } else if(event.key === "Enter" && /^[0-9]{6}$/.test(input.value)) {
    event.preventDefault();$("admin-form").requestSubmit($("admin-submit"));return;
  } else return;
  $("admin-error").textContent = "";updatePinSubmit();
});
function confirmAction(title, description) {
  $("confirm-title").textContent=title; $("confirm-description").textContent=description; showDialog("confirm-dialog");
  return new Promise(resolve=>pendingConfirm=resolve);
}
function finishConfirm(value) { $("confirm-dialog").close(); if(pendingConfirm) pendingConfirm(value); pendingConfirm=null; }
$("confirm-ok").addEventListener("click",()=>finishConfirm(true));
$("confirm-cancel").addEventListener("click",()=>finishConfirm(false));
$("confirm-dialog").addEventListener("cancel",event=>{event.preventDefault();finishConfirm(false);});
$("admin-dialog").addEventListener("cancel",event=>event.preventDefault());
document.querySelectorAll("[data-close]").forEach(button=>button.addEventListener("click",()=>$(button.dataset.close).close()));

function setTab(tab) {
  currentTab=tab;
  const [title,subtitle,label]=tabs[tab];
  $("page-title").textContent=title; $("page-subtitle").textContent=subtitle; $("breadcrumb").textContent=label;
  $("overview-panel").hidden=tab!=="overview";
  document.querySelectorAll("[data-section]").forEach(section=>section.hidden=tab!=="overview" && section.dataset.section!==tab);
  $("schedules-panel").hidden=tab!=="schedules"; $("settings-panel").hidden=tab!=="settings";
  $("usage-panel").hidden=tab!=="usage";
  $("cooling-panel").hidden=tab!=="cooling";
  if(tab==="cooling"&&initialized) window.cooling.activate();
  else window.cooling.hide();
  updateSharedRefresh();
  document.querySelectorAll("[data-tab]").forEach(button=>{const active=button.dataset.tab===tab; button.classList.toggle("active",active); button.setAttribute("aria-current",active?"page":"false");});
  if(tab==="schedules") loadJobs().catch(error=>toast(error.message,true));
  if(tab==="usage") loadUsageMaintenance();
}
document.querySelectorAll("[data-tab]").forEach(button=>button.addEventListener("click",()=>setTab(button.dataset.tab)));

function actionData(family, device, field, value) { return {family,group:device.group,sub:device.sub,field,value:String(value)}; }
function attrs(family,device,field,value) { return `data-family="${family}" data-group="${esc(device.group)}" data-sub="${esc(device.sub)}" data-field="${field}" data-value="${esc(value)}"`; }
const pendingLights=new Map();
let lightRevision=0;
const lightKey=device=>JSON.stringify([device.group,device.sub]);
function visibleLights(){
  return (state.devices.lights||[]).map(device=>{
    const pending=pendingLights.get(lightKey(device));
    return pending?{...device,states:{...device.states,OnOffStatus:pending.value}}:device;
  });
}
async function switchLight(device,value){
  const key=lightKey(device);
  if(pendingLights.has(key)) return;
  const pending={value};
  pendingLights.set(key,pending);
  renderLightPanel();
  try {
    const action=actionData("lights",device,"OnOffStatus",value);
    const result=await api("control",{action,confirm:true});
    if(pendingLights.get(key)!==pending) return;
    // A late response for one light must never replace another light's newer state.
    const actual=result.devices.find(item=>lightKey(item)===key);
    if(!actual || !["On","Off"].includes(actual.states.OnOffStatus))
      throw new Error("상태 미확인. 새로고침해 주세요.");
    state.devices.lights=state.devices.lights.map(item=>lightKey(item)===key?actual:item);
    state.updated=Date.now()/1000;
    if(result.warning) toast(device.name+" · "+result.warning,true);
  } catch(error){
    if(pendingLights.get(key)===pending) toast(device.name+" · "+error.message,true);
  } finally {
    if(pendingLights.get(key)===pending){
      pendingLights.delete(key);
      lightRevision++;
      renderLightPanel();
    }
  }
}
function toggle(family,device,field) {
  const busy=family==="lights"&&pendingLights.has(lightKey(device));
  const on=device.states[field]==="On";
  return `<button class="toggle${on?" on":""}" role="switch" ${busy?'disabled aria-busy="true"':""} aria-checked="${on}" aria-label="${esc(device.name)} ${fieldLabels[field]} ${on?"끄기":"켜기"}" ${attrs(family,device,field,on?"Off":"On")}></button>`;
}
function empty(container,text="기기 연결 후 표시됩니다.") { $(container).innerHTML=`<div class="empty">${esc(text)}</div>`; }
function renderLights() {
  const list=visibleLights();
  if(!list.length) return empty("lights-grid",state.connected?"조회된 조명이 없습니다.":undefined);
  $("lights-grid").innerHTML=list.map(device=>{const on=device.states.OnOffStatus==="On";return `<article class="device-card light-card${on?" on":""}"><span class="device-icon">${icon("light")}</span>${"OnOffStatus" in device.states?toggle("lights",device,"OnOffStatus"):""}<h3>${esc(device.name)}</h3><div class="device-state">${pendingLights.has(lightKey(device))?(on?"켜는 중…":"끄는 중…"):(on?"켜짐":"꺼짐")}</div></article>`;}).join("");
}
const pendingHeat=new Map(), heatDrafts=new Map();
const heatUpdated=new Map();
let heatRevision=0;
const heatKey=(device,field)=>JSON.stringify([device.group,device.sub,field]);
function resetHeating(){
  pendingHeat.clear();
  heatDrafts.clear();
  heatUpdated.clear();
  heatRevision++;
}
function paintHeating(){
  const list=state.devices.heating||[];
  $("heating-grid").querySelectorAll(".heating-card").forEach((card,index)=>{
    const device=list[index];
    if(!device) return;
    const input=card.querySelector("input"), progress=[];
    for(const button of card.querySelectorAll("[data-field]")){
      const field=button.dataset.field, key=heatKey(device,field);
      const pending=pendingHeat.get(key), value=pending?.value??device.states[field];
      button.disabled=!!pending;
      button.setAttribute("aria-busy",String(!!pending));
      if(pending) progress.push(fieldLabels[field]);
      if(field==="SettingTemp"){
        input.disabled=!!pending;
        card.querySelectorAll("[data-step]").forEach(step=>step.disabled=!!pending);
        if(!heatDrafts.has(key)) input.value=value??"";
        else if(document.activeElement!==input) input.value=heatDrafts.get(key);
        button.textContent=pending?"적용 중…":"온도 적용";
      }else{
        const on=value==="On";
        button.dataset.value=on?"Off":"On";
        if(field==="Heating"){
          button.classList.toggle("on",on);
          button.setAttribute("aria-checked",String(on));
          button.setAttribute("aria-label",device.name+" 난방 전원 "+(on?"끄기":"켜기"));
        }else{
          button.classList.toggle("selected",on);
          button.textContent=on?"외출 중 · 해제":"외출 설정";
        }
      }
    }
    card.querySelector("[role=status]").textContent=progress.length?progress.join(" · ")+" 변경 중…":"";
    card.querySelector(".room-temp strong").textContent=device.states.CurrentTemp??"—";
  });
}
$("heating-grid").addEventListener("input",event=>{
  if(event.target.matches("input")){
    const d=event.target.closest(".heating-card").querySelector("[data-temp-input]").dataset;
    heatDrafts.set(heatKey(d,"SettingTemp"),event.target.value);
  }
});
async function switchHeating(device,field,value){
  const key=heatKey(device,field);
  if(pendingHeat.has(key)) return;
  const pending={value};
  pendingHeat.set(key,pending);
  heatDrafts.delete(key);
  paintHeating();
  try {
    const action=actionData("heating",device,field,value);
    const result=await api("control",{action,confirm:true});
    if(pendingHeat.get(key)!==pending) return;
    const actual=result.devices.find(item=>heatKey(item,field)===key);
    if(actual?.states[field]==null) throw new Error("상태 미확인. 새로고침해 주세요.");
    // Each response contains a shared snapshot. Ignore older snapshots arriving late.
    const room=JSON.stringify([device.group,device.sub]);
    if(!result.updated || result.updated>=(heatUpdated.get(room)||0)){
      if(result.updated) heatUpdated.set(room,result.updated);
      state.devices.heating=state.devices.heating.map(item=>heatKey(item,field)===key?actual:item);
      state.updated=Math.max(state.updated||0,result.updated||0);
    }
    if(result.warning) toast(device.name+" · "+fieldLabels[field]+" · "+result.warning,true);
  } catch(error){
    if(pendingHeat.get(key)===pending) toast(device.name+" · "+fieldLabels[field]+" · "+error.message,true);
  } finally {
    if(pendingHeat.get(key)===pending){
      pendingHeat.delete(key);
      heatRevision++;
      paintHeating();
    }
  }
}
function renderHeating() {
  const list=state.devices.heating||[];
  if(!list.length) return empty("heating-grid",state.connected?"조회된 난방 기기가 없습니다.":undefined);
  $("heating-grid").innerHTML=list.map((device,index)=>{const s=device.states,away=s.Mode==="On"; return `<article class="device-card heating-card"><div class="card-top"><h3>${esc(device.name)}</h3>${"Heating" in s?toggle("heating",device,"Heating"):""}</div><div class="room-temp"><strong>${esc(s.CurrentTemp)}</strong><span>℃</span><small>현재 온도</small></div><div class="temperature-control"><button class="step-button" data-step="-1" data-input="temp-${index}" aria-label="설정 온도 1도 낮추기">−</button><div class="temp-value"><input id="temp-${index}" type="number" min="${esc(s.SettingMin)}" max="${esc(s.SettingMax)}" step="1" value="${esc(s.SettingTemp)}" aria-label="${esc(device.name)} 설정 온도">℃</div><button class="step-button" data-step="1" data-input="temp-${index}" aria-label="설정 온도 1도 높이기">+</button></div><div class="room-bottom"><button class="away-button${away?" selected":""}" ${attrs("heating",device,"Mode",away?"Off":"On")}>${away?"외출 중 · 해제":"외출 설정"}</button><button class="small-button" data-temp-input="temp-${index}" ${attrs("heating",device,"SettingTemp",s.SettingTemp)}>온도 적용</button></div><small role="status"></small></article>`;}).join("");
  paintHeating();
}
function renderVentilation() {
  const list=state.devices.ventilation||[];
  if(!list.length) return empty("ventilation-grid",state.connected?"조회된 환기 기기가 없습니다.":undefined);
  $("ventilation-grid").innerHTML=list.map(device=>{const s=device.states; return `<article class="device-card vent-card"><div class="vent-heading"><span class="fan-disc">${icon("fan")}</span><div><h3>${esc(device.name)}</h3><div class="inline-status">${toggle("ventilation",device,"PowerStatus")}<span>${s.PowerStatus==="On"?"환기 작동 중":"환기 꺼짐"}</span></div><p>${esc(modes[s.Mode]||s.Mode)} 모드 · ${esc(s.WindPower)}단</p></div></div><div><span class="control-label">운전 모드</span><div class="segments">${Object.entries(modes).map(([value,label])=>`<button class="segment${s.Mode===value?" selected":""}" aria-pressed="${s.Mode===value}" ${attrs("ventilation",device,"Mode",value)}>${label}</button>`).join("")}</div><p class="muted small">취침에서 전열·자동으로 변경 시 일반 모드를 거칩니다.</p></div><div><span class="control-label">풍량</span><div class="segments">${[1,2,3].map(value=>`<button class="segment${String(s.WindPower)===String(value)?" selected":""}" aria-pressed="${String(s.WindPower)===String(value)}" ${s.Mode==="Auto"?"disabled":""} ${attrs("ventilation",device,"WindPower",value)}>${value}단</button>`).join("")}</div><div class="air-meta"><span>필터 ${s.Filter==="Normal"?"정상":esc(s.Filter)}</span><span>공기 ${s.Pollution==="Good"?"좋음":esc(s.Pollution)}</span></div></div></article>`;}).join("");
}
function renderHybrid() {
  const list=state.devices.hybrid||[];
  if(!list.length) return empty("hybrid-grid",state.connected?"조회된 주방 안전 기기가 없습니다.":undefined);
  $("hybrid-grid").innerHTML=list.map(device=>{const s=device.states;return [["GasValveStatus","가스밸브","Close","가스 차단"],["InductionStatus","쿡탑 전원","Off","전원 차단"]].filter(([field])=>field in s).map(([field,label,value,button])=>{const safe=s[field]===value;const name=device.name!==device.source_name?`${esc(device.name)} · ${label}`:label;return `<article class="device-card safety-card"><span class="summary-icon ${safe?"safe-icon":"coral"}">${icon("shield")}</span><div><h3>${name}</h3><p>${safe?"차단됨":field==="GasValveStatus"?"열림":"전원 켜짐"}</p></div><button class="button ${safe?"secondary":"danger-button"}" ${attrs("hybrid",device,field,value)}>${button}</button></article>`;}).join("");}).join("");
}
function renderLightPanel() {
  const light=visibleLights(),heat=state.devices.heating||[];
  const count=light.filter(d=>d.states.OnOffStatus==="On").length;
  $("stat-lights").innerHTML=`${light.length?count:"—"}<small>개</small>`;
  $("stat-lights-note").textContent=light.length?`전체 ${light.length}개 중 켜짐`:"조회 대기 중";
  $("nav-light-count").textContent=light.length?count:"";
  $("welcome-state").textContent=state.connected?`지금 켜진 조명 ${count}개, ${heat.length}개 공간을 관리하고 있어요.`:"월패드 인증으로 우리 집과 연결하세요.";
  renderLights();
}
function render() {
  const heat=state.devices.heating||[],vent=state.devices.ventilation||[];
  const temps=heat.map(d=>Number(d.states.CurrentTemp)).filter(Number.isFinite);
  $("stat-temp").innerHTML=`${temps.length?(temps.reduce((a,b)=>a+b,0)/temps.length).toFixed(1):"—"}<small>℃</small>`;
  $("stat-temp-note").textContent=heat.length?`${heat.length}개 공간의 현재 온도`:"조회 대기 중";
  const v=vent[0]?.states;
  $("stat-vent").textContent=v?(v.PowerStatus==="On"?"작동 중":"꺼짐"):"—";
  $("stat-vent-note").textContent=v?`${modes[v.Mode]||v.Mode} 모드 · 풍량 ${v.WindPower}단`:"조회 대기 중";
  $("home-name").textContent=state.home_name||state.complex; $("sidebar-complex").textContent=state.complex;
  document.title=`${state.home_name||"우리 집"} · KDOne`;
  $("side-dot").classList.toggle("connected",state.connected);
  $("side-status").innerHTML=`${state.demo?"데모 모드":state.connected?"기기 서버 연결됨":"기기 연결 필요"}<small>NAS HOME SERVER</small>`;
  $("connection-banner").hidden=state.connected;
  $("settings-status").textContent=state.demo?"데모 모드":state.connected?"연결됨":"인증 필요";
  $("settings-complex").textContent=state.complex;
  $("connect-settings").disabled=state.connected;
  $("disconnect-settings").disabled=!state.connected||state.demo;
  $("restore-settings").disabled=state.connected||state.demo||!externalSettings.saved_certification;
  const updated=state.updated?new Date(state.updated*1000).toLocaleString("ko-KR",{timeZone:"Asia/Seoul",hour12:false}):"아직 조회하지 않았습니다";
  $("settings-updated").textContent=updated; $("last-update").textContent=`마지막 조회 · ${updated}`;
  if($("settings-auth-updated"))$("settings-auth-updated").textContent=state.last_auth_refresh?new Date(state.last_auth_refresh*1000).toLocaleString("ko-KR",{timeZone:"Asia/Seoul",hour12:false}):"아직 갱신하지 않았습니다";
  $("elevator").disabled=!state.connected;
  const errors=Object.entries(state.errors||{}).map(([family,message])=>`${({lights:"조명",heating:"난방",ventilation:"환기",hybrid:"주방"})[family]}: ${message}`);
  if(state.connection_message) errors.push(state.connection_message);
  if(state.storage_warning) errors.push(state.storage_warning);
  if(state.auth_warning) errors.push(state.auth_warning);
  $("notice").hidden=!errors.length; $("notice").textContent=errors.join(" / ");
  renderLightPanel();renderHeating();renderVentilation();renderHybrid();setTabVisibility();
}
function setTabVisibility(){ $("overview-panel").hidden=currentTab!=="overview"; document.querySelectorAll("[data-section]").forEach(s=>s.hidden=currentTab!=="overview"&&s.dataset.section!==currentTab); }
async function refresh(remote=true) {
  if(loading) return;
  loading=true;$("refresh").disabled=true;
  try { externalSettings=await api("settings");$("saved-code-request").hidden=!externalSettings.saved_account;
    if(!$("complex-query").value||!$("connect-dialog").open)$("complex-query").value=externalSettings.complex_name||"";
    const revision=lightRevision, heatingRevision=heatRevision;
    const next=await api(`state${remote?"?refresh=1":""}`);
    if(!next.connected || next.complex!==state.complex){
      pendingLights.clear();
      resetHeating();
    }else{
      if(revision!==lightRevision) next.devices.lights=state.devices.lights;
      if(heatingRevision!==heatRevision || pendingHeat.size) next.devices.heating=state.devices.heating;
    }
    state=next;render();await loadJobs(); }
  finally {loading=false;updateSharedRefresh();}
}
function updateSharedRefresh() {
  $("refresh").disabled=loading||(currentTab==="cooling"&&window.cooling.isBusy());
}
$("refresh").addEventListener("click",()=>{
  const action=currentTab==="cooling"?window.cooling.refreshPower():refresh();
  action.catch(error=>toast(error.message,true));
});

document.addEventListener("click",async event=>{
  const step=event.target.closest("[data-step]");
  if(step){const input=$(step.dataset.input);const value=Number(input.value)+Number(step.dataset.step);input.value=String(Math.max(Number(input.min),Math.min(Number(input.max),value)));input.dispatchEvent(new Event("input",{bubbles:true}));return;}
  const button=event.target.closest("[data-family]");
  if(!button || button.disabled) return;
  const d=button.dataset;
  const device=(state.devices[d.family]||[]).find(item=>item.group===d.group&&item.sub===d.sub);
  if(!device) return;
  const value=d.tempInput?$(d.tempInput).value:d.value;
  if(d.family==="lights") return switchLight(device,value);
  if(d.family==="heating"){
    if(d.tempInput && (!value || !$(d.tempInput).reportValidity())){
      toast("허용 범위 안의 정수 온도를 입력하세요.",true);
      return;
    }
    return switchHeating(device,d.field,value);
  }
  button.disabled=true;
  try {const result=await api("control",{action:actionData(d.family,device,d.field,value),confirm:true});state.devices[d.family]=result.devices;if(!result.warning)state.updated=Date.now()/1000;render();toast(result.warning||result.message,!!result.warning);}
  catch(error){toast(error.message,true);}
  finally{button.disabled=false;}
});
$("elevator").addEventListener("click",async()=>{
  $("elevator").disabled=true;
  try {toast((await api("elevator",{confirm:true})).message);}catch(error){toast(error.message,true);}finally{$("elevator").disabled=false;}
});

function openConnect(){ $("connect-error").textContent="";showDialog("connect-dialog"); }
$("connect-banner").addEventListener("click",openConnect);$("connect-settings").addEventListener("click",openConnect);
$("connection-retry").addEventListener("click",()=>{$("connection-form").hidden=false;$("search-form").hidden=false;$("certify-form").hidden=true;$("kd-code").value="";$("connect-error").textContent="";});
$("restore-settings").addEventListener("click",async()=>{
  $("restore-settings").disabled=true;
  try{toast((await api("connection/saved/restore",{})).message);await refresh();}catch(error){toast(error.message,true);$("restore-settings").disabled=false;}
});
$("saved-code-request").addEventListener("click",async()=>{
  $("saved-code-request").disabled=true;
  try{toast((await api("connection/saved/request",{})).message);$("connection-form").hidden=true;$("search-form").hidden=true;$("certify-form").hidden=false;$("kd-code").focus();}
  catch(error){$("connect-error").textContent=error.message;}finally{$("saved-code-request").disabled=false;}
});
$("disconnect-settings").addEventListener("click",async()=>{
  if(!await confirmAction("기기 연결 해제","예약은 연결 복구까지 대기합니다. 자동 끄기가 실행되지 않을 수 있으니 현재 동작 중인 기기를 확인하세요."))return;
  try{toast((await api("connection/disconnect",{confirm:true})).message);await refresh(false);$("connection-form").hidden=false;$("search-form").hidden=false;$("certify-form").hidden=true;}catch(error){toast(error.message,true);}
});
$("search-form").addEventListener("submit",async event=>{
  event.preventDefault(); const button=event.submitter;button.disabled=true;
  try {const result=await api(`complexes?q=${encodeURIComponent($("complex-query").value)}`);$("complex-select").innerHTML=result.items.length?result.items.map(item=>`<option value="${esc(item.id)}">${esc(item.name)}</option>`).join(""):'<option value="">검색 결과가 없습니다</option>';}
  catch(error){$("connect-error").textContent=error.message;}finally{button.disabled=false;}
});
$("connection-form").addEventListener("submit",async event=>{
  event.preventDefault();const button=event.submitter;button.disabled=true;$("connect-error").textContent="";
  try {const select=$("complex-select");const result=await api("connection/request",{complex_id:select.value,complex_name:select.selectedOptions[0]?.textContent,username:$("kd-username").value.trim(),password:$("kd-password").value});$("kd-password").value="";$("connection-form").hidden=true;$("search-form").hidden=true;$("certify-form").hidden=false;toast(result.message);$("kd-code").focus();}
  catch(error){$("kd-password").value="";$("connect-error").textContent=error.message;}finally{button.disabled=false;}
});
$("certify-form").addEventListener("submit",async event=>{
  event.preventDefault();const button=event.submitter;button.disabled=true;
  try {const result=await api("connection/certify",{code:$("kd-code").value});$("kd-code").value="";$("connect-dialog").close();toast(result.warning||result.message,!!result.warning);await refresh();}
  catch(error){$("connect-error").textContent=error.message;$("kd-code").value="";}
  finally{button.disabled=false;}
});
$("admin-form").addEventListener("submit",async event=>{
  event.preventDefault();
  if(pinBusy || !/^[0-9]{6}$/.test($("admin-pin").value)) return;
  pinBusy=true;$("admin-pin").readOnly=true;updatePinSubmit();
  $("pin-keypad").querySelectorAll("button").forEach(button=>button.disabled=true);
  try {const result=await api("login",{pin:$("admin-pin").value});csrf=result.csrf;$("admin-pin").value="";$("admin-dialog").close();initialized=true;window.cooling.setAuthenticated(true);await refresh();}
  catch(error){resetPinKeypad();$("admin-error").textContent=error.message;}
  finally{pinBusy=false;$("admin-pin").readOnly=false;$("pin-keypad").querySelectorAll("button").forEach(button=>button.disabled=false);updatePinSubmit();}
});
$("logout").addEventListener("click",async()=>{
  if(state.demo){toast("데모에서는 실제 계정에 로그인하지 않습니다.");return;}
  if(!await confirmAction("관리자 로그아웃","기기 연결과 저장한 예약은 유지됩니다.")) return;
  try{await api("logout",{});initialized=false;pendingLights.clear();resetHeating();state={connected:false,devices:{},complex:"우리 집"};render();await bootstrap();}catch(error){toast(error.message,true);}
});

function koreaInputTime(date) { const parts=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).format(date);return parts.replace(" ","T"); }
let sequenceRows=[], editingSchedule=null, savedTimers=[], savedAutomations=[];
const sequenceFields={lights:{OnOffStatus:["On","Off"]},ventilation:{PowerStatus:["On","Off"],Mode:["Normal","Sleep","Pleasant","Auto"],WindPower:["1","2","3"]},heating:{Heating:["On","Off"],Mode:["Off","On"],SettingTemp:null}};
function sequenceDevices(){return ["ventilation","heating","lights"].flatMap(family=>(state.devices[family]||[]).map(device=>({family,...device})));}
function sequenceValueLabel(field,value,family){if(field==="Mode")return family==="heating"?(value==="On"?"외출":"난방"):modes[value];return {On:"켜기",Off:"끄기"}[value]||value;}
function addSequenceRow(type){
  const device=sequenceDevices()[0];if(!device&&type==="action")return;
  sequenceRows.push(type==="wait"?{type,minutes:1}:{type,action:actionData(device.family,device,Object.keys(sequenceFields[device.family])[0],"On")});renderSequence();
}
function renderSequence(){
  const devices=sequenceDevices();
  $("sequence-rows").innerHTML=sequenceRows.map((row,index)=>{
    let content;
    if(row.type==="wait")content=`<label>대기 (분)<input data-step-key="minutes" type="number" min="1" max="10080" step="1" required value="${esc(row.minutes)}"></label>`;
    else{
      const action=row.action,values=sequenceFields[action.family][action.field];
      const device=devices.find(device=>device.family===action.family&&device.group===action.group&&device.sub===action.sub);
      content=`<label>기기<select data-step-key="device">${devices.map((device,i)=>`<option value="${i}" ${device.family===action.family&&device.group===action.group&&device.sub===action.sub?"selected":""}>${esc(device.name)}</option>`).join("")}</select></label><div class="form-row"><label>동작<select data-step-key="field">${Object.keys(sequenceFields[action.family]).map(field=>`<option value="${field}" ${field===action.field?"selected":""}>${esc(fieldLabels[field]||field)}</option>`).join("")}</select></label><label>설정${values?`<select data-step-key="value">${values.map(value=>`<option value="${value}" ${value===action.value?"selected":""}>${esc(sequenceValueLabel(action.field,value,action.family))}</option>`).join("")}</select>`:`<input data-step-key="value" type="number" min="${esc(device?.states.SettingMin||5)}" max="${esc(device?.states.SettingMax||45)}" step="1" required value="${esc(action.value)}">`}</label></div>`;
    }
    return `<article class="sequence-row" data-step-index="${index}"><div class="sequence-heading"><strong>${index+1}. ${row.type==="wait"?"대기":"기기 동작"}</strong><div><button type="button" class="text-button" data-step-move="-1" ${index===0?"disabled":""} aria-label="위로 이동">↑</button><button type="button" class="text-button" data-step-move="1" ${index===sequenceRows.length-1?"disabled":""} aria-label="아래로 이동">↓</button><button type="button" class="text-button" data-step-remove>삭제</button></div></div>${content}</article>`;
  }).join("");
}
$("add-action-row").addEventListener("click",()=>addSequenceRow("action"));
$("add-wait-row").addEventListener("click",()=>addSequenceRow("wait"));
$("timer-on-off-preset").addEventListener("click",()=>{
  const old=sequenceRows.find(row=>row.type==="action");
  if(!old)return;
  const device=old.action,field={lights:"OnOffStatus",ventilation:"PowerStatus",heating:"Heating"}[device.family];
  const minutes=sequenceRows.find(row=>row.type==="wait")?.minutes||1;
  sequenceRows=[{type:"action",action:actionData(device.family,device,field,"On")},{type:"wait",minutes},{type:"action",action:actionData(device.family,device,field,"Off")}];
  renderSequence();
});
function editableSequence(sequence){
  return sequence.flatMap(row=>{
    if(row.type==="wait")return [{type:"wait",minutes:row.minutes}];
    const {setup=[],...action}=row.action;
    const steps=setup.filter(step=>!(step.field==="WindPower"&&setup.some(item=>item.field==="Mode"&&item.value==="Auto")));
    const ordered=action.family==="ventilation"&&action.field==="PowerStatus"&&action.value==="On"?[action,...steps]:[...steps,action];
    return ordered.map(action=>({type:"action",action:{...action}}));
  });
}
function editSchedule(kind,id){
  openSchedule({currentTarget:{dataset:{kind}}});if(!state.connected)return;
  editingSchedule=id;$("schedule-kind").disabled=true;
  $("schedule-title").textContent=kind==="timer"?"타이머 수정":"자동화 수정";
  $("schedule-edit-help").textContent=kind==="timer"?"저장 시 기존의 남은 동작을 교체하고, 지금부터 수정한 순서의 처음부터 실행합니다. 이미 실행한 동작은 되돌리지 않습니다.":"수정 내용은 다음 회차부터 적용합니다. 진행 중인 회차는 기존 순서로 마칩니다.";
  if(kind==="timer"){
    const item=savedTimers.find(item=>item.id===id);
    if(item){$("sequence-name").value=item.label;sequenceRows=editableSequence(item.sequence);}
    else{
      const start=jobs.find(job=>job.id===id),off=jobs.find(job=>job.pair_id===id&&job.id!==id);
      $("sequence-name").value=start.label;
      sequenceRows=editableSequence([...(start.status==="pending"?[{type:"action",action:start.action}]:[]),{type:"wait",minutes:Math.max(1,Math.ceil((off.due-Date.now()/1000)/60))},{type:"action",action:off.action}]);
    }
  }else{
    const item=savedAutomations.find(item=>item.id===id),rule=item.rule;
    $("sequence-name").value=item.label;
    $("schedule-repeat").value=rule.kind;
    $("schedule-clock").value=rule.at||"08:00";
    $("schedule-interval").value=rule.minutes||120;
    if(rule.anchor)$("schedule-time").value=koreaInputTime(new Date(rule.anchor*1000));
    $("schedule-days").querySelectorAll("input").forEach(input=>{input.checked=(rule.days||[]).includes(Number(input.value));});
    sequenceRows=editableSequence(item.action.sequence||[{type:"action",action:item.action},{type:"wait",minutes:item.duration},{type:"action",action:{...item.action,setup:[],field:{lights:"OnOffStatus",ventilation:"PowerStatus",heating:"Heating"}[item.action.family],value:"Off"}}]);
  }
  renderSequence();scheduleOptions();
}
function sequenceSummary(sequence){return sequence.map(step=>step.type==="wait"?`${step.minutes}분 대기`:`${step.name||sequenceDevices().find(device=>device.family===step.action.family&&device.group===step.action.group&&device.sub===step.action.sub)?.name||"기기"}: ${fieldLabels[step.action.field]||step.action.field} ${sequenceValueLabel(step.action.field,step.action.value,step.action.family)}`).join(" → ");}
$("sequence-rows").addEventListener("change",event=>{
  const key=event.target.dataset.stepKey;if(!key)return;
  const row=sequenceRows[Number(event.target.closest("[data-step-index]").dataset.stepIndex)];
  if(key==="minutes")row.minutes=Number(event.target.value);
  else if(key==="device"){
    const device=sequenceDevices()[Number(event.target.value)];row.action=actionData(device.family,device,Object.keys(sequenceFields[device.family])[0],"On");renderSequence();
  }else if(key==="field"){
    row.action.field=event.target.value;row.action.value=sequenceFields[row.action.family][row.action.field]?.[0]||"21";renderSequence();
  }else row.action.value=event.target.value;
});
$("sequence-rows").addEventListener("click",event=>{
  const button=event.target.closest("button");if(!button)return;
  const index=Number(button.closest("[data-step-index]").dataset.stepIndex);
  if(button.hasAttribute("data-step-remove"))sequenceRows.splice(index,1);
  else if(button.hasAttribute("data-step-move")){const target=index+Number(button.dataset.stepMove);[sequenceRows[index],sequenceRows[target]]=[sequenceRows[target],sequenceRows[index]];}
  renderSequence();
});
function scheduleOptions() {
  const automation=$("schedule-kind").value==="automation",repeat=$("schedule-repeat").value;
  for(const id of ["timer-device-label","timer-duration-label","schedule-vent-options","schedule-temp-label"])$(id).hidden=true;
  for(const id of ["schedule-device","schedule-duration","schedule-temp"])$(id).disabled=true;
  $("sequence-options").hidden=false;
  $("timer-on-off-preset").hidden=automation;
  $("sequence-rows").querySelectorAll("input,select").forEach(input=>{input.disabled=false;});
  $("automation-options").hidden=!automation;
  $("schedule-days").hidden=repeat!=="weekdays";
  $("schedule-clock-label").hidden=repeat==="interval";
  $("schedule-interval-options").hidden=repeat!=="interval";
}
function openSchedule(event){
  if(!state.connected){toast("먼저 기기를 연결해 주세요.",true);return;}
  $("schedule-error").textContent="";
  editingSchedule=null;$("schedule-kind").disabled=false;
  $("schedule-title").textContent="타이머 · 자동화 추가";
  $("schedule-edit-help").textContent="대기와 기기 동작을 원하는 순서로 배치하세요. 타이머에는 1분 이상의 대기를 넣어 주세요.";
  $("schedule-form").reset();
  $("schedule-kind").value=event?.currentTarget?.dataset.kind||"timer";
  $("schedule-device").innerHTML=["ventilation","heating","lights"].flatMap(family=>(state.devices[family]||[]).map(device=>`<option data-family="${family}" data-group="${esc(device.group)}" data-sub="${esc(device.sub)}">${esc(({ventilation:"환기",heating:"난방",lights:"조명"})[family])} · ${esc(device.name)}</option>`)).join("");
  $("schedule-time").value=koreaInputTime(new Date(Date.now()+5*60000));
  sequenceRows=[];$("sequence-name").value="";
  if($("schedule-kind").value==="timer")addSequenceRow("wait");
  addSequenceRow("action");
  if($("schedule-kind").value==="timer"&&sequenceRows.at(-1)?.action){sequenceRows.at(-1).action.value="Off";renderSequence();}
  scheduleOptions();showDialog("schedule-dialog");
}
document.querySelectorAll(".schedule-shortcut").forEach(button=>button.addEventListener("click",openSchedule));
for(const id of ["schedule-device","schedule-kind","schedule-repeat","schedule-mode"])$(id).addEventListener("change",scheduleOptions);
$("schedule-form").addEventListener("submit",async event=>{
  event.preventDefault();const button=event.submitter;const option=$("schedule-device").selectedOptions[0];
  const kind=$("schedule-kind").value,repeat=$("schedule-repeat").value;
  const rule=repeat==="interval"?{kind:repeat,minutes:Number($("schedule-interval").value),anchor:new Date(`${$("schedule-time").value}:00+09:00`).getTime()/1000}:{kind:repeat,at:$("schedule-clock").value,days:[...$("schedule-days").querySelectorAll("input:checked")].map(input=>Number(input.value))};
  button.disabled=true;
  const payload={sequence:sequenceRows.map(row=>row.type==="wait"?{type:"wait",minutes:Number(row.minutes)}:{type:"action",action:row.action}),label:$("sequence-name").value,rule};
  const endpoint=editingSchedule?`${kind==="timer"?"timers":"automations"}/${editingSchedule}/edit`:(kind==="timer"?"timers":"automations");
  try {await api(endpoint,payload);$("schedule-dialog").close();toast(editingSchedule?"수정했습니다.":"저장했습니다.");setTab("schedules");}
  catch(error){$("schedule-error").textContent=error.message;}finally{button.disabled=false;}
});
async function loadJobs(){
  const result=await api("schedules");jobs=result.items;savedTimers=result.timers||[];savedAutomations=result.automations;
  const pending=jobs.filter(j=>j.status==="pending").length;$("nav-job-count").textContent=pending||"";
  const labels={pending:result.connected?"대기 중":"연결 대기",running:"실행 중",done:"완료",failed:"실패",cancelled:"취소됨",skipped:"시작 생략"};
  const date=value=>new Date(value*1000).toLocaleString("ko-KR",{timeZone:"Asia/Seoul",hour12:false});
  const timers=jobs.filter(job=>job.kind==="timer"&&!savedTimers.some(item=>item.id===job.id)&&job.id===job.pair_id&&jobs.some(row=>row.pair_id===job.id&&row.id!==job.id&&["pending","running","failed"].includes(row.status)));
  $("timers-list").innerHTML=(savedTimers.map(item=>`<article class="job"><div class="job-body"><h3>${esc(item.label)}</h3><p>${esc(sequenceSummary(item.sequence))}</p><p>${item.next_due?esc(date(item.next_due)):""}</p>${item.error?`<small>${esc(item.error)}</small>`:""}</div><button class="text-button" data-edit-timer="${esc(item.id)}">수정</button><button class="button secondary" data-stop-timer="${esc(item.id)}">취소</button></article>`).join("")+timers.map(job=>{const off=jobs.find(row=>row.pair_id===job.id&&row.id!==job.id);const active=off&&["pending","failed"].includes(off.status);return `<article class="job"><div class="job-body"><h3>${esc(job.label)}</h3><p>종료 ${esc(off?date(off.due):"—")} · ${esc(labels[off?.status]||"대기")}</p>${off?.error?`<small>${esc(off.error)}</small>`:""}</div><button class="text-button" data-edit-timer="${esc(job.id)}">수정</button>${active?`<button class="button secondary" data-stop-timer="${esc(job.id)}">지금 종료</button>`:""}</article>`;}).join(""))||'<div class="empty">등록된 타이머가 없습니다.</div>';
  $("automations-list").innerHTML=result.automations.map(item=>{const rule=item.rule;const repeat=rule.kind==="interval"?`${rule.minutes}분마다`:rule.kind==="daily"?`매일 ${rule.at}`:`${rule.days.map(day=>["월","화","수","목","금","토","일"][day]).join("·")} ${rule.at}`;return `<article class="job"><div class="job-body"><h3>${esc(item.label)}</h3><p>${esc(repeat)} · ${item.action.sequence?esc(sequenceSummary(item.action.sequence)):`${item.duration}분 동작 후 끄기`}</p><p>${item.enabled?`다음 시작 ${esc(date(item.next_due))}`:"일시정지됨"}${item.last_status?` · 최근 실행 ${esc(labels[item.last_status]||item.last_status)}`:""}</p>${item.last_error?`<small>${esc(item.last_error)}</small>`:""}</div><button class="text-button" data-edit-automation="${esc(item.id)}">수정</button><button class="text-button" data-automation="${esc(item.id)}" data-operation="toggle" data-enabled="${!item.enabled}">${item.enabled?"일시정지":"재개"}</button><button class="text-button" data-automation="${esc(item.id)}" data-operation="delete">삭제</button></article>`;}).join("")||'<div class="empty">등록된 자동화가 없습니다.</div>';
}
$("timers-list").addEventListener("click",async event=>{
  const edit=event.target.closest("[data-edit-timer]");if(edit){editSchedule("timer",edit.dataset.editTimer);return;}
  const button=event.target.closest("[data-stop-timer]");if(!button)return;button.disabled=true;
  try{await api(`timers/${button.dataset.stopTimer}/stop`,{});await refresh();}catch(error){toast(error.message,true);}finally{button.disabled=false;}
});
$("automations-list").addEventListener("click",async event=>{
  const edit=event.target.closest("[data-edit-automation]");if(edit){editSchedule("automation",edit.dataset.editAutomation);return;}
  const button=event.target.closest("[data-automation]");if(!button)return;button.disabled=true;
  try{await api(`automations/${button.dataset.automation}/${button.dataset.operation}`,{enabled:button.dataset.enabled==="true"});await loadJobs();}catch(error){toast(error.message,true);}finally{button.disabled=false;}
});
$("jobs-list").addEventListener("click",async event=>{
  const button=event.target.closest("[data-cancel-job]");if(!button)return;
  if(!await confirmAction("예약 취소","대기 중인 예약을 취소합니다. 현재 기기 상태는 바뀌지 않습니다. 자동 끄기를 취소하면 기기가 계속 켜져 있을 수 있습니다."))return;
  try {toast((await api(`schedules/${button.dataset.cancelJob}/cancel`,{})).message);await loadJobs();if($("jobs-history-dialog").open)await loadJobHistory(historyPage);}catch(error){toast(error.message,true);}
});
let historyPage=1,historyPages=1,historyGeneration=0;
async function loadJobHistory(page=1){
  const token=++historyGeneration;
  for(const id of ['jobs-history-prev','jobs-history-next','jobs-history-reload'])$(id).disabled=true;
  $('jobs-history-error').textContent='';
  try{
    const result=await api('schedules/history?page='+page);
    if(token!==historyGeneration||!$('jobs-history-dialog').open)return;
    historyPage=result.page;historyPages=result.pages;
    $('jobs-history-page').textContent=historyPage+' / '+historyPages+' · '+result.total+'건 · 페이지당 20건';
    renderJobHistory(result.items,result.connected);
  }catch(error){if(token===historyGeneration)$('jobs-history-error').textContent=error.message;}
  finally{if(token===historyGeneration){$('jobs-history-prev').disabled=historyPage<=1;$('jobs-history-next').disabled=historyPage>=historyPages;$('jobs-history-reload').disabled=false;}}
}
function renderJobHistory(items,connected){
  const labels={pending:connected?"대기 중":"연결 대기",running:"실행 중",done:"완료",failed:"실패",cancelled:"취소됨",skipped:"시작 생략"};
  $("jobs-list").innerHTML=items.length?items.map(job=>{const date=new Date(job.due*1000).toLocaleString("ko-KR",{timeZone:"Asia/Seoul",hour12:false});return `<article class="job"><span class="summary-icon mint">${icon("clock")}</span><div class="job-body"><h3>${esc(job.label)}</h3><p>${esc(date)} · ${esc(fieldLabels[job.action.field]||job.action.field)} ${esc(job.action.value)}</p>${job.error?`<small>${esc(job.error)}</small>`:""}</div><span class="job-state ${esc(job.status)}">${esc(labels[job.status]||job.status)}</span>${job.status==="pending"&&job.kind==="legacy"?`<button class="text-button" data-cancel-job="${esc(job.id)}">취소</button>`:""}</article>`;}).join(""):'<div class="empty">등록된 예약이 없습니다. 첫 번째 예약을 추가해 보세요.</div>';
}
$('jobs-history-open').addEventListener('click',()=>{$('jobs-history-dialog').showModal();loadJobHistory(1);});
$('jobs-history-close').addEventListener('click',()=>$('jobs-history-dialog').close());
$('jobs-history-dialog').addEventListener('close',()=>{historyGeneration++;});
$('jobs-history-prev').addEventListener('click',()=>loadJobHistory(historyPage-1));
$('jobs-history-next').addEventListener('click',()=>loadJobHistory(historyPage+1));
$('jobs-history-reload').addEventListener('click',()=>loadJobHistory(historyPage));

async function bootstrap(){
  try {const info=await api("session");csrf=info.csrf;$("demo-tag").hidden=!info.demo;
    if(!info.authenticated){showDialog("admin-dialog");return;}
    $("admin-dialog").close();initialized=true;window.cooling.setAuthenticated(true);await refresh();
  }catch(error){toast(error.message,true);}
}
const usageToday = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
$("usage-month").value=usageToday.slice(0,7);$("usage-month").max=usageToday.slice(0,7);
$("usage-year").value=usageToday.slice(0,4);$("usage-year").max=usageToday.slice(0,4);
$("usage-form").addEventListener("change",()=>{
  const daily=$("usage-period").value==="Day";
  $("usage-month-label").hidden=!daily;$("usage-month").required=daily;$("usage-month").disabled=!daily;
  $("usage-year-label").hidden=daily;$("usage-year").required=!daily;$("usage-year").disabled=daily;
  $("usage-compare-options").hidden=!$("usage-compare").checked;
  $("usage-compare-full-label").textContent=daily?"전년 월 전체":"전년 연도 전체";
  $("usage-result").replaceChildren();$("usage-status").textContent="선택한 조건으로 사용량을 조회하세요.";
});
$("usage-year").disabled=true;
function usageQuery() {
  const period=$("usage-period").value;
  let compare="0";
  if($("usage-compare").checked) compare=$("usage-compare-same-date").checked?"same_date":"1";
  return new URLSearchParams({
    category:$("usage-category").value,
    period,
    selected:$(period==="Day"?"usage-month":"usage-year").value,
    compare
  });
}
async function queryUsage(query) {
  const data=await api("usage?"+query);
  if(query.get("compare")==="same_date" && data.compare_range!=="same_date") {
    throw new Error("전년 같은 날짜 비교를 사용하려면 서버 업데이트가 필요합니다.");
  }
  return data;
}
function renderUsage(data) {
  const current=data.current, previous=data.previous;
  const fmt=value=>value==null?"—":Number(value).toLocaleString("ko-KR",{maximumFractionDigits:3});
  const rows=new Map();
  for(const series of [current,previous].filter(Boolean)) {
    const start=new Date(series.start+"T00:00:00Z");
    const end=new Date(series.end+"T00:00:00Z");
    for(let day=new Date(start);day<=end;data.period==="Day"?day.setUTCDate(day.getUTCDate()+1):day.setUTCMonth(day.getUTCMonth()+1)) {
      const key=day.toISOString().slice(5,data.period==="Day"?10:7);
      rows.set(key,{date:key});
    }
  }
  for(const point of current.points) {const key=point.date.slice(5);if(rows.has(key)) rows.get(key).current=point;}
  for(const point of previous?.points||[]) {const key=point.date.slice(5);if(rows.has(key)) rows.get(key).previous=point;}
  const value=point=>point?.amount==null?"—":`${fmt(point.amount)} ${esc(point.unit)}`;
  const markedValue=point=>value(point)+(point?.partial?' <small>부분 집계</small>':"")+(point?.pending?' <small>검토 대기</small>':"");
  const difference=(now,before)=>{
    if(now?.amount==null || before?.amount==null || !now.unit || now.unit!==before.unit) return "—";
    const delta=Math.round((now.amount-before.amount)*1e9)/1e9;
    return Number.isFinite(delta)?`${delta>0?"+":""}${fmt(delta)} ${esc(now.unit)}`:"—";
  };
  const total=series=>({amount:series?.total,unit:series?.unit});
  const tableRows=[...rows.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,row])=>
    `<tr><th scope="row">${esc(row.date)}</th>${previous?`<td>${markedValue(row.previous)}</td>`:""}<td>${markedValue(row.current)}</td>${previous?`<td>${difference(row.current,row.previous)}</td>`:""}</tr>`).join("");
  $("usage-result").innerHTML=`
    <h3>${esc(data.name)} · ${esc(data.selected)}</h3>
    <p>${previous?`전년: ${esc(previous.start)} ~ ${esc(previous.end)}<br>`:""}선택연도: ${esc(current.start)} ~ ${esc(current.end)}</p>
    <p class="muted small">저장된 일별 확정값의 합계입니다. 누락은 —, 일부 날짜만 있으면 부분 집계로 표시합니다. 검토 대기 중에는 기존 확정값을 유지합니다. 증감은 선택연도 − 전년입니다.</p>
    ${data.source==="archive"?`<p class="muted small">저장 일수: 선택연도 ${current.stored_days}/${current.expected_days}${current.partial?' (부분 집계)':""}${previous?` · 전년 ${previous.stored_days}/${previous.expected_days}${previous.partial?' (부분 집계)':""}`:""}</p>`:""}
    <div class="usage-table-wrap"><table class="usage-table">
      <caption>${esc(data.name)} ${data.period==="Day"?"일별":"월별"} 사용량${data.demo?" (데모 예제)":""}</caption>
      <thead><tr><th scope="col">기간</th>${previous?'<th scope="col">전년</th>':""}<th scope="col">선택연도</th>${previous?'<th scope="col">증감</th>':""}</tr></thead>
      <tbody>${tableRows}</tbody>
      <tfoot><tr><th scope="row">기록된 항목 합계</th>${previous?`<td>${value(total(previous))}</td>`:""}<td>${value(total(current))}</td>${previous?`<td>${difference(total(current),total(previous))}</td>`:""}</tr></tfoot>
    </table></div>`;
  if(previous && data.compare_range!=="same_date") {
    const start=new Date(previous.start+"T00:00:00Z");
    const expectedEnd=data.period==="Day"?new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,0)):new Date(Date.UTC(start.getUTCFullYear(),11,31));
    if(previous.end!==expectedEnd.toISOString().slice(0,10)) {
      const warning=document.createElement("p");warning.className="notice";
      warning.textContent="서버 업데이트가 필요합니다. 전년 조회가 월말·연말 이전에 종료되어 일부 기록이 빠져 있습니다. NAS의 energy_usage.py 교체 후 컨테이너를 다시 빌드하세요.";
      $("usage-result").prepend(warning);
    }
  }
}
$("usage-form").addEventListener("submit",async event=>{
  event.preventDefault();
  if($("usage-submit").disabled) return;
  const query=usageQuery();
  const controls=[...$("usage-form").querySelectorAll("input,select,button")], disabled=controls.map(control=>control.disabled);
  controls.forEach(control=>control.disabled=true);
  $("usage-result").replaceChildren();$("usage-status").textContent="사용량을 조회하고 있습니다…";
  try {
    let refreshMessage="";
    try {refreshMessage=(await api("usage/refresh",{category:$("usage-category").value})).message;}
    catch(error) {refreshMessage="최근 3일 재수집 실패. 저장된 값으로 표시합니다: "+error.message;}
    const data=await queryUsage(query);
    if(!initialized) return;
    renderUsage(data);
    $("usage-status").textContent=(data.demo?"데모 예제 · ":"")+(data.current.points.length?"조회 완료":"해당 기간에 조회된 기록이 없습니다.");
    $("usage-status").textContent+=" · "+refreshMessage;
    loadUsageMaintenance();
    const series = [["선택 기간",data.current],["전년",data.previous]];
    for(const [label,item] of series) {
      const diag=item?.diagnostics;
      if(!diag) continue;
      const note=document.createElement("p");note.className="muted small";
      note.textContent=`${label}: 서버 응답 ${diag.received}건 / 기간 내 ${diag.in_range}건 / 값 누락 ${diag.missing_amount}건. 요청 ${item.start}~${item.end}. 응답 날짜 ${diag.response_start||"없음"}~${diag.response_end||"없음"}. 날짜 원값 ${diag.first_timestamp||"문자열"}. Amount 필드 ${diag.amount_field_present?"있음":"없음"}.`;
      $("usage-result").prepend(note);
    }
  } catch(error) {$("usage-status").textContent=error.message;}
  finally {controls.forEach((control,index)=>control.disabled=disabled[index]);}
});
let usageEditVersion=null, usageEditKey=null, usageMaintenanceGeneration=0;
const usageNames={Electricity:"전기",Water:"수도",Heating:"난방",Hotwater:"온수",Gas:"가스"};
$("usage-edit-day").value=usageToday;$("usage-edit-day").max=usageToday;
async function loadUsageMaintenance(force=false) {
  if(!initialized) return;
  const generation=++usageMaintenanceGeneration;
  const results=await Promise.allSettled([api("usage/status"),api("usage/reviews")]);
  if(!initialized||generation!==usageMaintenanceGeneration) return;
  if(results[0].status==="fulfilled") {
    const info=results[0].value, counts=info.tasks;
    $("usage-sync-status").textContent=`확정 일별 기록 ${info.readings}건 · 검토 대기 ${info.pending_reviews}건 · 수집 대기 ${counts.pending||0} / 진행 ${counts.running||0} / 완료 ${counts.done||0} / 빈 구간 ${counts.empty||0} / 실패 ${counts.failed||0}. ${info.error||""}`;
    if(info.failed_tasks.length) $("usage-sync-status").textContent+=" 최근 실패: "+info.failed_tasks.map(item=>`${usageNames[item.category]} ${item.start}~${item.end}: ${item.error}`).join(" / ");
  } else $("usage-sync-status").textContent=results[0].reason.message;
  if(results[1].status==="fulfilled") {
    if(!force&&document.activeElement?.matches('[data-review-reason]'))return;
    const reasons=new Map([...$("usage-reviews").querySelectorAll('[data-review-reason]')].map(input=>[input.dataset.reviewReason,input.value]));
    $("usage-reviews").innerHTML=results[1].value.items.map(item=>`<article class="usage-review"><h4>${esc(usageNames[item.category])} · ${esc(item.day||"날짜 해석 불가")}</h4><p>${esc(item.reason)} · 기존 ${esc(item.old_amount??"없음")} ${esc(item.old_unit||"")} → 새 값 ${esc(item.candidate??"없음")} ${esc(item.candidate_unit||"")}</p><details><summary>수집 원본</summary><pre>${esc(item.raw)}</pre></details><label>검토 사유<input data-review-reason="${item.id}" maxlength="500" required></label><button class="button secondary" data-review-id="${item.id}" data-review-action="keep">기존 값 유지</button> <button class="button primary" data-review-id="${item.id}" data-review-action="accept" ${item.valid?"":"disabled"}>새 값 채택</button></article>`).join("")||"<p>검토 대기 항목이 없습니다.</p>";
    $("usage-reviews").querySelectorAll('[data-review-reason]').forEach(input=>{input.value=reasons.get(input.dataset.reviewReason)||"";});
  }
}
$("usage-sync-status-button").addEventListener("click",loadUsageMaintenance);
$("usage-export").addEventListener("click",async event=>{
  const button=event.currentTarget;button.disabled=true;
  try {
    const path="usage/export", target=apiBase.includes("?path=")?apiBase+encodeURIComponent(path):apiBase+path;
    const response=await fetch(target,{credentials:"same-origin"});
    if(!response.ok)throw new Error("저장 데이터 다운로드에 실패했습니다. 로그인 상태를 확인하세요.");
    const url=URL.createObjectURL(await response.blob()), link=document.createElement("a");
    link.href=url;link.download="kdone-usage-export.zip";document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),10000);
  }catch(error){$("usage-edit-status").textContent=error.message;}finally{button.disabled=false;}
});
$("usage-retry").addEventListener("click",async event=>{
  const button=event.currentTarget;button.disabled=true;
  try {$("usage-edit-status").textContent=(await api("usage/retry",{})).message;await loadUsageMaintenance();}
  catch(error){$("usage-edit-status").textContent=error.message;}finally{button.disabled=false;}
});
async function showStoredUsage() {
  const query=usageQuery();
  renderUsage(await queryUsage(query));
}
$("usage-reviews").addEventListener("click",async event=>{
  const button=event.target.closest("[data-review-id]");if(!button||button.disabled)return;
  const reason=document.querySelector(`[data-review-reason="${button.dataset.reviewId}"]`);
  if(!reason.reportValidity()){$("usage-review-status").textContent="검토 사유를 입력한 뒤 처리 버튼을 눌러주세요.";return;}
  button.disabled=true;
  try {
    const result=await api("usage/resolve",{id:Number(button.dataset.reviewId),action:button.dataset.reviewAction,reason:reason.value});
    $("usage-review-status").textContent=result.message;$("usage-edit-status").textContent=result.message;
    for(const id of result.resolved_ids||[Number(button.dataset.reviewId)]) document.querySelector(`[data-review-id="${id}"]`)?.closest('.usage-review')?.remove();
    await loadUsageMaintenance(true);await showStoredUsage();
  }
  catch(error){$("usage-review-status").textContent=error.message;$("usage-edit-status").textContent=error.message;}finally{button.disabled=false;}
});
function resetUsageEdit(){usageEditVersion=null;usageEditKey=null;$("usage-edit-save").disabled=true;$("usage-history").replaceChildren();$("usage-edit-value").value="";$("usage-edit-unit").value="";}
$("usage-category").addEventListener("change",resetUsageEdit);$("usage-edit-day").addEventListener("change",resetUsageEdit);
$("usage-history-button").addEventListener("click",async event=>{
  if(!$("usage-edit-day").reportValidity())return;
  const button=event.currentTarget;button.disabled=true;resetUsageEdit();
  try {
    const key={category:$("usage-category").value,day:$("usage-edit-day").value};
    const query=new URLSearchParams(key);
    const info=await api("usage/history?"+query);
    if(key.category!==$("usage-category").value||key.day!==$("usage-edit-day").value)return;
    usageEditKey=key;
    usageEditVersion=info.current?.version||0;$("usage-edit-value").value=info.current?.amount??"";$("usage-edit-unit").value=info.current?.unit||"";$("usage-edit-save").disabled=false;
    $("usage-history").innerHTML=`<p>수집 원본 (최근 100건)</p><ul>${info.observations.map(item=>`<li>${esc(new Date(item.observed*1000).toLocaleString("ko-KR",{timeZone:"Asia/Seoul"}))} · ${esc(item.raw)} · ${esc(item.reason)}</li>`).join("")}</ul><p>확정값 변경 이력 (최근 100건)</p><ul>${info.edits.map(item=>`<li>${esc(item.old_amount??"없음")} → ${esc(item.amount)} ${esc(item.unit)} · ${esc(item.origin)} · ${esc(item.reason)}</li>`).join("")}</ul>`;
    $("usage-edit-status").textContent="이력을 확인한 뒤 값·단위·수정 사유를 입력하세요.";
  }catch(error){$("usage-edit-status").textContent=error.message;}finally{button.disabled=false;}
});
$("usage-edit-form").addEventListener("submit",async event=>{
  event.preventDefault();if(usageEditVersion===null||!usageEditKey)return;
  const button=$("usage-edit-save");button.disabled=true;
  try {
    const payload={...usageEditKey,amount:$("usage-edit-value").value,unit:$("usage-edit-unit").value,version:usageEditVersion,reason:$("usage-edit-reason").value};
    usageEditVersion=null;usageEditKey=null;
    $("usage-edit-status").textContent=(await api("usage/edit",payload)).message;
    usageEditVersion=null;await showStoredUsage();await loadUsageMaintenance();
  }catch(error){$("usage-edit-status").textContent=error.message;usageEditVersion=null;}
});
let headerDateTimer;
function updateHeaderDate() {
  clearTimeout(headerDateTimer);
  const now=Date.now(),day=86400000,koreaOffset=9*3600000;
  $("today").textContent=new Date(now).toLocaleDateString("ko-KR",{timeZone:"Asia/Seoul",year:"numeric",month:"long",day:"numeric",weekday:"short"});
  const midnight=(Math.floor((now+koreaOffset)/day)+1)*day-koreaOffset;
  headerDateTimer=setTimeout(updateHeaderDate,Math.max(1000,midnight-now+50));
}
document.addEventListener("visibilitychange",()=>{if(!document.hidden)updateHeaderDate();});
window.addEventListener("pageshow",updateHeaderDate);
window.addEventListener("focus",updateHeaderDate);
updateHeaderDate();
window.cooling.configure(api,updateSharedRefresh);
bootstrap();
setInterval(()=>{if(initialized&&!document.hidden&&!document.querySelector("dialog[open]")&&!document.activeElement?.matches("input,select")&&!loading)refresh().catch(error=>toast(error.message,true));},60000);
setInterval(()=>{if(initialized&&currentTab==="schedules"&&!document.hidden&&!document.querySelector("dialog[open]")&&!loading)loadJobs().catch(error=>toast(error.message,true));},5000);
