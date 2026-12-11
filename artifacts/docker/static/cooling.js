"use strict";
// Isolate styles and DOM from KDOne while sharing its PIN session and API helper.
(() => {
const root=document.getElementById('cooling-host').attachShadow({mode:'open'});
root.append(document.getElementById('cooling-template').content.cloneNode(true));
const $=id=>root.getElementById(id);
let connected = false;
let busy = false;
let authenticated = false;
let displayedDevices = [];
let expandedDeviceId = null;
let expansionGeneration = 0;
let extraLoading = false;
let extraPhase = "idle";
let extraError = "";
let onBusyChange;
let shortcutActive=false;
let shortcuts=[],editingShortcut=null,shortcutSteps=[],shortcutsLoading=false;
const POWER_CACHE_MS=60000;
let lastPowerQueryAt=0,lastAutoAttempt=0;
function closeExtra() { expandedDeviceId=null;extraPhase="idle";extraError="";expansionGeneration++;if($("options-dialog").open)$("options-dialog").close();$("options-body").replaceChildren(); }
async function refresh() {
  const state = await api("cooling/state");
  if(!authenticated)return;
  const integration = state.integrations.samsung_local;
  connected = integration.connected;
  lastPowerQueryAt=integration.updated?integration.updated*1000:0;
  $("home-name").textContent = state.home_name;
  $("demo-tag").hidden = !state.demo;
  $("connection-badge").textContent = connected ? (integration.partial ? "일부 조회 실패" : "로컬 조회 완료") : "조회 대기";
  $("status").textContent = integration.error || (connected
    ? `에어컨 ${state.devices.length}대의 최근 전원 상태입니다.${integration.partial ? " 읽지 못한 항목은 확인 불가로 표시합니다." : ""}`
    : state.demo ? "상단 상태 새로고침으로 예제 기기를 조회할 수 있습니다."
    : integration.configured ? "상단 상태 새로고침으로 전원 상태를 조회하세요."
    : "로컬 연결 설정 파일을 준비한 뒤 상단 상태 새로고침을 눌러 주세요.");
  $("updated").textContent = integration.updated
    ? "최근 조회: " + new Date(integration.updated * 1000).toLocaleString("ko-KR", {timeZone:"Asia/Seoul", hour12:false}) + (typeof integration.query_seconds === "number" ? ` · 소요 ${integration.query_seconds}초` : "")
    : "";
  $("device-count").textContent = connected ? `(${state.devices.length})` : "";
  renderDevices(state.devices);
  updateButtons();
  $("error").textContent = "";
}
function updateButtons() {
  onBusyChange?.();
  root.querySelectorAll("[data-device-control]").forEach(element => {
    element.disabled = busy || shortcutActive || !authenticated || element.dataset.blocked === "true";
  });
  root.querySelectorAll('[data-extra-id]').forEach(button=>{
    button.disabled=!authenticated||!connected||shortcutActive||(busy&&!extraLoading);
  });
  $("options-device").disabled=!authenticated||(busy&&!extraLoading);
  $("options-reload").disabled=busy||!authenticated;
  $("shortcut-add").disabled=busy||shortcutActive||!authenticated||!displayedDevices.length;
  root.querySelectorAll('[data-shortcut]').forEach(button=>button.disabled=busy||shortcutActive||!authenticated);
}
function node(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}
function renderDevices(devices) {
  displayedDevices=devices;
  if(expandedDeviceId&&!devices.some(device=>device.id===expandedDeviceId))closeExtra();
  $("devices").replaceChildren();
  if(!devices.length)$("devices").append(node('p','냉방 화면에 들어오면 전원 상태를 자동 조회합니다. 다시 조회하려면 상단 상태 새로고침을 눌러 주세요.'));
  for(const device of devices) {
    const card=document.createElement('article');card.className='device light-card'+(device.power===true?' on':'');
    card.append(node('span','❄','ac-icon'),node('h3',device.name));
    const power=node('button','','power-toggle'+(device.power===true?' on':''));
    power.type='button';power.dataset.action='power';power.dataset.deviceControl='true';power.dataset.blocked=String(!device.controllable);
    power.setAttribute('role','switch');power.setAttribute('aria-checked',String(device.power===true));
    power.setAttribute('aria-label',device.name+' 전원 '+(device.power===true?'끄기':'켜기'));
    power.addEventListener('click',()=>performControl(device,'power',device.power!==true));
    const more=node('button','추가 설정','secondary extra-toggle');more.type='button';more.dataset.extraId=device.id;
    more.setAttribute('aria-haspopup','dialog');more.setAttribute('aria-controls','options-dialog');
    more.addEventListener('click',()=>toggleExtra(device));
    card.append(power,node('p',device.power===true?'켜짐':device.power===false?'꺼짐':'확인 불가','power-status'),more);
    $("devices").append(card);
  }
  renderPopup();
}
function renderPopup() {
  const dialog=$("options-dialog"), device=displayedDevices.find(item=>item.id===expandedDeviceId);
  if(!device){if(dialog.open)dialog.close();return;}
  $("options-title").textContent=device.name+' · 추가 설정';
  $("options-device").replaceChildren();
  for(const item of displayedDevices){const option=node('option',item.name);option.value=item.id;$("options-device").append(option);}
  $("options-device").value=device.id;
  const body=$("options-body"), scroll=body.scrollTop;body.replaceChildren();
  if(extraPhase==='ready') {
    const values=document.createElement('div');values.className='readings';
    const modes={Cool:'냉방',Wind:'송풍',Auto:'자동',Dry:'제습',ComfortCool:'쾌적 냉방'};
    const temp=value=>typeof value==='number'?value+'℃':'확인 불가';
    for(const [title,value] of [['현재온도',temp(device.current_temperature)],['설정온도',temp(device.target_temperature)],['모드',modes[device.mode]||device.mode||'확인 불가']]) {
      const item=document.createElement('div');item.append(node('small',title),node('strong',value));values.append(item);
    }
    body.append(values);
    if(device.controllable)body.append(deviceControls(device));
    body.append(optionControls(device));
    if(Object.keys(device.errors||{}).length)body.append(node('p','일부 항목을 읽지 못했습니다. 이 기기 다시 조회를 눌러주세요.','device-warning'));
  }else{const message=node('p',extraPhase==='error'?extraError:'선택한 에어컨의 설정을 조회하고 있습니다…');message.setAttribute('role',extraPhase==='error'?'alert':'status');body.append(message);}
  if(!dialog.open)dialog.showModal();body.scrollTop=scroll;
}

function toggleExtra(device) {
  if(expandedDeviceId===device.id) {
    closeExtra();renderDevices(displayedDevices);updateButtons();return;
  }
  if(busy&&!extraLoading)return;
  expandedDeviceId=device.id;expansionGeneration++;extraPhase='loading';extraError='';
  renderDevices(displayedDevices);updateButtons();
  if(!extraLoading)loadExtraLoop();
}
async function loadExtraLoop() {
  extraLoading=true;busy=true;updateButtons();
  try {
    while(authenticated&&connected&&expandedDeviceId) {
      const ident=expandedDeviceId,generation=expansionGeneration;
      try {
        await api('local/options',{device_id:ident});
        if(generation===expansionGeneration&&ident===expandedDeviceId&&authenticated) {
          extraPhase='ready';await refresh();
        }
      } catch(error) {
        if(generation===expansionGeneration&&authenticated) {
          extraPhase='error';extraError=error.message;renderDevices(displayedDevices);
        }
      }
      if(generation===expansionGeneration)break;
    }
  } finally {extraLoading=false;busy=false;updateButtons();}
}
function deviceControls(device) {
  const panel = document.createElement("div"); panel.className = "device-controls";
  const mark = (element, blocked=false) => {
    element.dataset.deviceControl = "true"; element.dataset.blocked = String(blocked); return element;
  };
  const power = mark(node("button", device.power === true ? "전원 끄기" : device.power === false ? "전원 켜기" : "전원 끄기"));
  power.dataset.action = "power";
  power.addEventListener("click", () => performControl(device, "power", device.power !== true && device.power === false));
  panel.append(power);
  const availableModes = (device.control_modes || []).filter(mode => (device.supported_modes || []).includes(mode));
  const modeLabel = document.createElement("label"); modeLabel.append(node("span", "운전 모드"));
  const select = mark(document.createElement("select"), device.power !== true || !availableModes.length);
  select.setAttribute("aria-label", device.name + " 운전 모드");
  const names = {Auto:"자동", Cool:"냉방", Dry:"제습", Wind:"송풍"};
  for (const mode of availableModes) {
    const option = node("option", names[mode] || mode); option.value = mode; select.append(option);
  }
  if ([...select.options].some(option => option.value === device.mode)) select.value = device.mode;
  else { const placeholder = node("option", "모드 선택"); placeholder.value = ""; placeholder.selected = true; placeholder.disabled = true; select.prepend(placeholder); }
  const modeButton = mark(node("button", "모드 적용"), device.power !== true || !availableModes.length);
  modeButton.className = "secondary"; modeButton.dataset.action = "mode";
  modeButton.addEventListener("click", () => { if (select.value) performControl(device, "mode", select.value); });
  modeLabel.append(select); panel.append(modeLabel, modeButton);
  const temperatureLabel = document.createElement("label"); temperatureLabel.append(node("span", "설정 온도 (℃)"));
  const unavailable = device.power !== true || device.mode !== "Cool" || !device.temperature_controllable || device.minimum == null || device.maximum == null;
  const input = mark(document.createElement("input"), unavailable);
  input.type = "number"; input.min = device.minimum ?? 18; input.max = device.maximum ?? 30; input.step = 1;
  input.value = device.target_temperature ?? ""; input.required = true;
  input.setAttribute("aria-label", device.name + " 설정 온도");
  const temperatureButton = mark(node("button", "온도 적용"), unavailable);
  temperatureButton.className = "secondary"; temperatureButton.dataset.action = "temperature";
  temperatureButton.addEventListener("click", () => { if (input.reportValidity()) performControl(device, "temperature", Number(input.value)); });
  temperatureLabel.append(input); panel.append(temperatureLabel, temperatureButton);
  panel.append(node("p", device.power !== true ? "모드·온도 변경은 먼저 전원을 켠 뒤 사용할 수 있습니다."
    : !device.temperature_controllable ? "이 기기의 온도 쓰기 기능을 확인하지 못했습니다. 상태를 다시 조회해 주세요."
    : device.mode !== "Cool" ? "설정 온도 변경은 냉방 모드에서 사용할 수 있습니다."
    : "모드를 바꾸면 해당 모드에 저장된 온도가 표시될 수 있습니다.", "muted control-help"));
  return panel;
}
function optionControls(device) {
  const panel=document.createElement("div");panel.className="option-controls";
  panel.append(node("h4","추가 설정"));
  const names={fan_speed:"바람세기",wind_direction:"바람방향",air_purify:"청정",wind_free:"무풍",long_wind:"롱바람",auto_dry:"자동 건조"};
  const labels={On:"켜짐",Off:"꺼짐",Fix:"고정",Left_And_Right:"좌우",Up_And_Low:"상하",All:"상하좌우",'0':"자연풍",'1':"미풍",'2':"약풍",'3':"강풍"};
  for(const [key,title] of Object.entries(names)) {
    const option=device.options?.[key];
    const row=document.createElement("div");row.className="option-row";row.dataset.option=key;
    const label=document.createElement("label");label.append(node("span",title));
    const current=option?.supported===false?"미지원":labels[option?.value]||"확인 불가";
    row.append(node("p",title+" · "+current,"option-current"));
    const select=document.createElement("select");select.setAttribute("aria-label",device.name+" "+title);
    select.dataset.deviceControl="true";select.dataset.blocked=String(!option?.controllable);
    for(const value of option?.choices||[]) {const item=node("option",labels[value]||value);item.value=value;select.append(item);}
    if([...select.options].some(item=>item.value===option?.value))select.value=option.value;
    else {const item=node("option","설정 선택");item.value="";item.selected=true;item.disabled=true;select.prepend(item);}
    label.append(select);
    const apply=node("button","적용","secondary");apply.dataset.action=key;
    apply.dataset.deviceControl="true";apply.dataset.blocked=String(!option?.controllable);
    apply.addEventListener("click",()=>{if(select.value)performControl(device,key,select.value);});
    row.append(label,apply);
    if(option?.reason||!option) row.append(node("small",option?.reason||"상태를 다시 조회하세요.","muted option-help"));
    if(key==='auto_dry') row.append(node("small","자동 건조는 사용 설정이며 즉시 건조 시작 명령이 아닙니다.","muted option-help"));
    panel.append(row);
  }
  return panel;
}
async function performControl(device, field, value) {
  if (busy) return;
  const reloadPopup=field==='mode'&&expandedDeviceId===device.id;
  if(field==='power'){closeExtra();renderDevices(displayedDevices);}
  busy = true; updateButtons(); $("error").textContent = "";
  $("status").textContent = device.name + " 설정을 적용하고 실제 상태를 확인하고 있습니다…";
  try {
    const result = await api("local/control", {confirm:true, action:{device_id:device.id, field, value}});
    await refresh();
    if (result.warning) $("error").textContent = result.warning;
    else $("status").textContent = device.name + " · " + result.message;
  } catch (error) {
    if (authenticated) { try { await refresh(); } catch (_) {} }
    $("error").textContent = error.message;
  } finally { busy = false; updateButtons();if(reloadPopup&&expandedDeviceId===device.id&&authenticated){extraPhase='loading';expansionGeneration++;if(!extraLoading)loadExtraLoop();} }
}
async function connectionAction(action,automatic=false) {
  if (busy) return;
  lastAutoAttempt=Date.now();
  closeExtra();renderDevices(displayedDevices);
  busy = true;
  updateButtons();
  $("error").textContent = "";
  $("status").textContent = action === "disconnect" ? "조회 결과를 지우고 있습니다…" : "에어컨 상태를 읽고 있습니다. 잠시 기다려 주세요…";
  try { await api("local/" + action, {automatic}); await refresh(); }
  catch (error) {
    if (authenticated) {
      try { await refresh(); } catch (_) { /* Keep the original failure visible. */ }
    }
    $("error").textContent = error.message;
  } finally { busy = false; updateButtons(); }
}
$("options-close").addEventListener('click',()=>{closeExtra();updateButtons();});
$("options-dialog").addEventListener('cancel',event=>{event.preventDefault();closeExtra();updateButtons();});
$("options-device").addEventListener('change',()=>{const device=displayedDevices.find(item=>item.id===$("options-device").value);if(device)toggleExtra(device);});
$("options-reload").addEventListener('click',()=>{const device=displayedDevices.find(item=>item.id===expandedDeviceId);if(device){expandedDeviceId=null;toggleExtra(device);}});
const shortcutFields={power:'전원',mode:'모드',temperature:'설정 온도',fan_speed:'바람세기',wind_direction:'바람방향',air_purify:'청정',wind_free:'무풍',long_wind:'롱바람',auto_dry:'자동 건조'};
const shortcutValues={power:[['true','켜기'],['false','끄기']],mode:[['Auto','자동'],['Cool','냉방'],['Dry','제습'],['Wind','송풍']],fan_speed:[['0','자연풍'],['1','미풍'],['2','약풍'],['3','강풍']],wind_direction:[['Fix','고정'],['Left_And_Right','좌우'],['Up_And_Low','상하'],['All','상하좌우']]};
function selectItems(items,value,change) {
  const select=document.createElement('select');
  for(const [key,title] of items){const option=node('option',title);option.value=key;select.append(option);}
  select.value=String(value);select.addEventListener('change',()=>change(select.value));return select;
}
function shortcutLabel(text,control){const label=node('label','');label.append(node('span',text),control);return label;}
async function loadShortcuts() {
  if(!authenticated)return;
  const data=await api('cooling/shortcuts');if(!authenticated)return;
  shortcuts=data.items;shortcutActive=data.active;renderShortcuts();updateButtons();
}
function renderShortcuts() {
  const list=$('shortcuts');list.replaceChildren();
  if(!shortcuts.length)list.append(node('p','저장된 단축 기능이 없습니다.','muted'));
  const statuses={pending:'실행 대기',running:'실행 중',waiting:'동작·대기 진행 중',done:'완료',failed:'실패'};
  for(const item of shortcuts){
    const row=node('div','','shortcut-button-group');
    const run=node('button',item.name,'shortcut-run');run.dataset.shortcut=item.id;
    run.title=item.last_run?statuses[item.last_run.status]||'':item.name;
    run.addEventListener('click',async()=>{
      if(busy||shortcutActive)return;
      closeExtra();busy=true;updateButtons();
      try{await api('cooling/shortcuts/'+item.id+'/run',{});await loadShortcuts();}
      catch(error){$('shortcut-status').textContent=error.message;}
      finally{busy=false;updateButtons();}
    });
    const edit=node('button','수정','secondary');edit.dataset.shortcut=item.id;edit.setAttribute('aria-label',item.name+' 수정');edit.addEventListener('click',()=>openShortcut(item));
    const remove=node('button','삭제','secondary');remove.dataset.shortcut=item.id;remove.setAttribute('aria-label',item.name+' 삭제');remove.addEventListener('click',async()=>{
      if(!window.confirm(item.name+' 단축 기능을 삭제할까요?'))return;
      busy=true;updateButtons();
      try{await api('cooling/shortcuts/'+item.id+'/delete',{});await loadShortcuts();}
      catch(error){$('shortcut-status').textContent=error.message;}
      finally{busy=false;updateButtons();}
    });
    row.append(run,edit,remove);list.append(row);
  }
  const latest=shortcuts.filter(item=>item.last_run).sort((a,b)=>b.last_run.updated-a.last_run.updated)[0];
  $('shortcut-status').textContent=latest?latest.name+' · '+(statuses[latest.last_run.status]||'')+(latest.last_run.error?' · '+latest.last_run.error:''):'';
}
function newShortcutAction(){return {type:'action',action:{device_id:displayedDevices[0]?.id||'',field:'power',value:true}};}
function openShortcut(item=null){
  if(busy||shortcutActive)return;
  editingShortcut=item?.id||null;shortcutSteps=item?structuredClone(item.steps):[newShortcutAction()];
  $('shortcut-name').value=item?.name||'';$('shortcut-error').textContent='';renderShortcutRows();$('shortcut-dialog').showModal();
}
function renderShortcutRows(){
  const container=$('shortcut-rows');container.replaceChildren();
  shortcutSteps.forEach((step,index)=>{
    const row=node('div','','shortcut-step');row.append(node('strong',(index+1)+'. '+(step.type==='wait'?'대기':'기기 동작')));
    if(step.type==='wait'){
      const input=document.createElement('input');input.type='number';input.min=1;input.max=1440;input.step=1;input.required=true;input.value=step.minutes;
      input.addEventListener('input',()=>step.minutes=Number(input.value));row.append(shortcutLabel('대기 시간 (분)',input));
    }else{
      const action=step.action;
      row.append(shortcutLabel('에어컨',selectItems(displayedDevices.map(device=>[device.id,device.name]),action.device_id,value=>action.device_id=value)));
      row.append(shortcutLabel('설정 항목',selectItems(Object.entries(shortcutFields),action.field,value=>{
        action.field=value;action.value=value==='temperature'?26:value==='power'?true:shortcutValues[value]?.[0][0]||'On';renderShortcutRows();
      })));
      if(action.field==='temperature'){
        const input=document.createElement('input');input.type='number';input.min=16;input.max=30;input.step=1;input.required=true;input.value=action.value;
        input.addEventListener('input',()=>action.value=Number(input.value));row.append(shortcutLabel('설정값 (℃)',input));
      }else{
        const choices=shortcutValues[action.field]||[['On','켜기'],['Off','끄기']];
        row.append(shortcutLabel('설정값',selectItems(choices,action.value,value=>action.value=action.field==='power'?value==='true':value)));
      }
    }
    const controls=node('div','','actions');
    for(const [title,offset] of [['위로',-1],['아래로',1]]){
      const button=node('button',title,'secondary');button.type='button';button.disabled=index+offset<0||index+offset>=shortcutSteps.length;
      button.addEventListener('click',()=>{[shortcutSteps[index],shortcutSteps[index+offset]]=[shortcutSteps[index+offset],shortcutSteps[index]];renderShortcutRows();});controls.append(button);
    }
    const remove=node('button','행 삭제','secondary');remove.type='button';remove.addEventListener('click',()=>{shortcutSteps.splice(index,1);renderShortcutRows();});controls.append(remove);row.append(controls);container.append(row);
  });
}
$('shortcut-add').addEventListener('click',()=>openShortcut());
$('shortcut-close').addEventListener('click',()=>$('shortcut-dialog').close());
$('shortcut-add-action').addEventListener('click',()=>{if(shortcutSteps.length<30){shortcutSteps.push(newShortcutAction());renderShortcutRows();}});
$('shortcut-add-wait').addEventListener('click',()=>{if(shortcutSteps.length<30){shortcutSteps.push({type:'wait',minutes:1});renderShortcutRows();}});
$('shortcut-form').addEventListener('submit',async event=>{
  event.preventDefault();$('shortcut-save').disabled=true;$('shortcut-error').textContent='';
  try{await api('cooling/shortcuts',{id:editingShortcut,name:$('shortcut-name').value,steps:shortcutSteps});$('shortcut-dialog').close();await loadShortcuts();}
  catch(error){$('shortcut-error').textContent=error.message;}
  finally{$('shortcut-save').disabled=false;}
});
setInterval(async()=>{
  if(!authenticated||!shortcutActive||shortcutsLoading||document.hidden)return;
  shortcutsLoading=true;
  try{await loadShortcuts();await refresh();}catch(error){$('shortcut-status').textContent=error.message;}
  finally{shortcutsLoading=false;}
},2000);
let request;
window.cooling = {
  configure(apiRequest,busyChanged) {request=apiRequest;onBusyChange=busyChanged;},
  setAuthenticated(value) {
    const start=value&&!authenticated;
    authenticated=value;
    if(!value) {connected=false;closeExtra();$("shortcut-dialog").close();shortcutActive=false;shortcuts=[];$("shortcuts").replaceChildren();$("shortcut-status").textContent='';displayedDevices=[];renderDevices([]);$("device-count").textContent='';$("updated").textContent='';$("status").textContent='관리자 로그인 후 조회하세요.';$("error").textContent='';}
    updateButtons();
    if(start)this.refreshPower(false).catch(error=>{$("error").textContent=error.message;});
  },
  async activate() {try{await this.refreshPower(false);}catch(error){$("error").textContent=error.message;}},
  async refreshPower(force=true) {
    if(!authenticated||busy)return;
    await loadShortcuts();
    if(!authenticated||busy)return;
    if(shortcutActive){await refresh();return;}
    if(!force){
      await refresh();
      const now=Date.now();
      if((connected&&lastPowerQueryAt&&now-lastPowerQueryAt>=0&&now-lastPowerQueryAt<POWER_CACHE_MS)||(lastAutoAttempt&&now-lastAutoAttempt<POWER_CACHE_MS))return;
      lastAutoAttempt=now;
    }
    await connectionAction(connected?'refresh':'connect',!force);
  },
  isBusy() {return busy||shortcutActive;},
  hide() {closeExtra();$("shortcut-dialog").close();}
};
function api(path,body) {return request(path,body);}
updateButtons();
})();
