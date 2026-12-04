import { icons } from '/ui/icons.js';
import { workstation } from './station.js';

const $ = id => document.getElementById(id);
const api = (path,options) => window.GitpolarAPI('firmware'+path,options);
const escape = value => String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function icon(name) {
  const [h,w,path]=icons[name] || icons.file;
  return `<svg width="16" height="16" viewBox="0 0 ${w} ${h}" aria-hidden="true">${path}</svg>`;
}
document.querySelectorAll('[data-fw-icon]').forEach(el=>el.innerHTML=icon(el.dataset.fwIcon));
function notice(message='',error=false) {
  $('notice').textContent=message; $('notice').dataset.error=String(error); $('notice').hidden=!message;
}
const labels={dji:'C 板',dm:'妙板'};
const state={family:'dji',info:null,choice:null,oid:'',files:[],folder:'',path:'',text:'',tab:'overview',limit:100,loading:false};
let editor, editorReady, selection=0, opened=0, isText=false, writing=false;
let choices=[];
const query = values => '?'+new URLSearchParams(values);
const dirty = () => Boolean(editor && isText && editor.value()!==state.text);
const writable = () => Boolean(state.choice?.write && state.choice.head===state.oid);
const discard = () => !dirty() || window.confirm('放弃当前文件中未提交的修改？');
const target = () => ({family:state.family,group:state.choice?.group,ref:state.choice?.ref,oid:state.oid,
  repository:state.info?.repository,path:state.path,dirty:dirty(),canBuild:Boolean(state.choice?.build && !state.loading),
  canEdit:writable() && isText && !state.loading,tab:state.tab});
const station = workstation({api,target,notice,escape,restoreDesktop});
function syncEditor() {
  $('save').disabled=writing || !writable() || !isText || !dirty();
  $('edit-state').textContent=!isText?'':dirty()?'有未提交的修改':writable()?'可编辑':'只读';
  station.controls();
}
function showTab(tab) {
  state.tab=tab;
  document.querySelectorAll('[data-panel]').forEach(panel=>panel.hidden=panel.dataset.panel!==tab);
  document.querySelectorAll('[data-tab]').forEach(btn=>btn.toggleAttribute('aria-current',btn.dataset.tab===tab));
  document.querySelector(`[data-tab="${tab}"]`).setAttribute('aria-current','page');
  if (tab==='code' && !state.path && state.files.length && !state.loading) {
    const file=state.files.find(p=>p==='application/robot_param.h') || state.files.find(p=>/\.(?:h|c)$/i.test(p));
    if (file) openFile(file);
  }
  if (tab==='serial'||tab==='build') station.refresh();
}
document.querySelector('.fw-tabs').addEventListener('click',event=>{const btn=event.target.closest('[data-tab]');if(btn)showTab(btn.dataset.tab);});

function branchChoices() {
  const info=state.info, result=[];
  for (const group of info.groups) {
    const board=group.boards.find(b=>b.family===state.family);
    if (board?.oid) result.push({title:group.name+' · '+board.ref,ref:board.ref,head:board.oid,group:group.id,
      root:'',directory:board.directory,write:group.role!=='reader',build:group.role!=='reader'});
    if (board && info.main.oid) result.push({title:group.name+' · '+info.main.ref,ref:info.main.ref,head:info.main.oid,
      group:group.id,root:board.directory+'/',directory:board.directory,write:info.main.role!=='reader',build:info.main.role!=='reader'});
  }
  if (info.source) result.push({title:'原始版本 · '+info.source.ref,ref:info.source.ref,head:info.source.oid,group:info.source.ref,
    root:info.source.directories[state.family]+'/',directory:info.source.directories[state.family],write:false,build:info.source.canBuild});
  return result;
}
function resetFile() {
  opened++; isText=false; state.path=''; state.text=''; editor?.load(null);
  $('file-name').textContent='选择文件'; $('file-note').textContent=''; $('commit-message').value=''; syncEditor();
}
async function loadBoard(choice,oid) {
  const id=++selection; state.choice=choice; state.oid=oid; state.loading=true; state.folder='';state.files=[];state.limit=100;
  $('find-file').value=''; resetFile(); drawTree(); $('features').textContent=''; $('properties').textContent='';
  if (!choice) { state.loading=false;notice('此仓库尚未登记板卡工程。');return; }
  notice('正在读取板卡工程…');
  try {
    const historyArgs={ref:choice.ref};
    if(choice.root)historyArgs.path=choice.directory;
    const [listing,history]=await Promise.all([api('/files'+query({ref:choice.ref,oid})),api('/history'+query(historyArgs))]);
    if (id!==selection)return;
    const commits=history.commits.filter(c=>c.oid!==choice.head);
    $('revision').replaceChildren(new Option('最新 · '+choice.head.slice(0,8),choice.head),
      ...commits.map(c=>new Option(c.oid.slice(0,8)+' · '+c.message,c.oid)));
    if (![...$('revision').options].some(o=>o.value===oid)) $('revision').add(new Option(oid.slice(0,8),oid));
    $('revision').value=oid; $('revision').disabled=false;
    state.files=listing.files.filter(p=>p.startsWith(choice.root)).map(p=>p.slice(choice.root.length));
    state.loading=false; notice(); drawTree(); syncEditor(); drawOverview(id).catch(error=>{if(id===selection)notice(error.message,true);});
    if(state.tab==='code')showTab('code');
  } catch(error) {if(id===selection){state.loading=false;notice(error.message,true);syncEditor();}}
}
function board(family,preferred,group) {
  state.family=family;
  document.querySelectorAll('[data-board]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.board===family)));
  choices=branchChoices();
  const index=Math.max(0,choices.findIndex(b=>b.ref===preferred && (!group||b.group===group)));
  $('branch').replaceChildren(...choices.map((b,i)=>new Option(b.title,String(i))));
  $('branch').value=String(index); $('branch').disabled=!choices.length;
  $('revision').replaceChildren(); $('revision').disabled=true;
  return loadBoard(choices[index],choices[index]?.head||'');
}
document.querySelector('.fw-boards').addEventListener('click',event=>{
  const b=event.target.closest('[data-board]'); if(!b||!state.info||b.dataset.board===state.family||!discard())return;
  const previous=state.choice;
  const ref=previous?.ref.replace(/\/(?:dji|dm)$/,'/'+b.dataset.board);
  board(b.dataset.board,ref,previous?.group);
});
$('branch').onchange=()=>{const c=choices[Number($('branch').value)];if(discard())loadBoard(c,c.head);else $('branch').value=String(choices.indexOf(state.choice));};
$('revision').onchange=()=>{if(discard())loadBoard(state.choice,$('revision').value);else $('revision').value=state.oid;};
const fullPath = path => state.choice.root+path;
const read = path => api('/file'+query({ref:state.choice.ref,oid:state.oid,path:fullPath(path)}));
const featurePaths=[
  ['升降与图传','升降机构的控制与任务调度。','application/lift_video/lift_video_engineer.c','sliders'],
  ['机械臂','双臂关节的控制流程与状态反馈。','application/mechanical_arm/mechanical_arm_reinstall.c','gear'],
  ['工程车机械臂','机械臂任务的初始化和周期执行。','application/mechanical_arm/mechanical_arm_task.c','gear'],
  ['板级配置','查看该版本选择的工程参数与任务类型。','application/robot_param.h','code-square'],
  ['USB 通信','查看串口数据的收发与遥测协议。','application/communication/usb_task.c','terminal'],
];
async function drawOverview(id) {
  const paths=state.files;
  const active=featurePaths.filter(f=>paths.includes(f[2]) && !(f[0]==='工程车机械臂'&&paths.includes(featurePaths[1][2])));
  const ioc=paths.find(p=>p.endsWith('.ioc')),project=paths.find(p=>p.endsWith('.uvprojx'));
  if(ioc)active.push(['外设与引脚','查看 STM32CubeMX 为此工程保存的外设和引脚配置。',ioc,'sliders']);
  if(project)active.push(['Keil 工程','查看编译目标、源文件分组与工具链配置。',project,'project']);
  $('features').innerHTML=active.map(([name,description,path,symbol])=>`<button type="button" class="fw-feature" data-open="${escape(path)}">${icon(symbol)}<span><strong>${escape(name)}</strong><small>${escape(description)}</small></span>${icon('chevron-right')}</button>`).join('')||'<p class="fw-empty">打开「源码」浏览当前板卡文件。</p>';
  const param='application/robot_param.h';
  const [hardware,mdk,setup]=await Promise.all([ioc?read(ioc):null,project?read(project):null,paths.includes(param)?read(param):null]);
  if(id!==selection)return;
  const includes=[...(setup?.text||'').matchAll(/^\s*#include\s+"(robot_param_[\w-]+\.h)"/gm)].map(m=>'application/'+m[1]).filter(p=>paths.includes(p));
  const parameters=await Promise.all(includes.map(read));
  if(id!==selection)return;
  const defines=parameters.map(file=>file.text||'').join('\n');
  const functions=[];
  for(const [setting,name] of [['LIFT_VIDEO_TYPE','升降图传'],['MECHANICAL_ARM_TYPE','机械臂'],['CHASSIS_TYPE','底盘']]) {
    const match=new RegExp('^\\s*#define\\s+'+setting+'\\s+(\\w+)','m').exec(defines);
    if(match&&!match[1].endsWith('_NONE'))functions.push(name);
  }
  const config=hardware?.text||'', chip=config.match(/^Mcu\.(?:CPN|UserName|Name)=(.+)$/m)?.[1]?.trim();
  const targets=mdk?.text ? [...new DOMParser().parseFromString(mdk.text,'application/xml').querySelectorAll('Targets > Target > TargetName')].map(t=>t.textContent) : [];
  const peripherals=[...config.matchAll(/^Mcu\.IP\d+=(.+)$/gm)].map(m=>m[1].trim()).filter(v=>!v.startsWith('CORTEX'));
  const props=[['板卡',labels[state.family]],['微控制器',chip||'工程未声明'],['Keil 目标',targets.join('、')||'工程未声明'],...(functions.length?[['参数文件选用的功能',functions.join('、')]]:[]),['源码目录',state.choice.directory],['提交',state.oid.slice(0,12)],['已配置外设',peripherals.join('、')||'无记录']];
  $('properties').innerHTML=props.map(([k,v])=>`<dt>${k}</dt><dd>${escape(v)}</dd>`).join('');
}
$('features').onclick=e=>{const b=e.target.closest('[data-open]');if(b&&discard()){state.tab='code';openFile(b.dataset.open);showTab('code');}};
function drawTree() {
  const term=$('find-file').value.trim().toLowerCase();
  const prefix=state.folder?state.folder+'/':'';
  let rows=[];
  if(term)rows=state.files.filter(p=>p.toLowerCase().includes(term)).map(p=>({path:p,label:p}));
  else {
    const children=new Map();
    for(const path of state.files) {
      if(!path.startsWith(prefix))continue;
      const rest=path.slice(prefix.length),part=rest.split('/')[0],folder=rest.includes('/');
      children.set(part,{path:prefix+part,label:part,folder});
    }
    rows=[...children.values()].sort((a,b)=>Number(b.folder)-Number(a.folder)||a.label.localeCompare(b.label));
  }
  const item=r=>`<button type="button" class="fw-path" ${r.folder?'data-folder':'data-open'}="${escape(r.path)}" ${r.path===state.path?'aria-current="page"':''}>${icon(r.folder?'file-directory-fill':'file')}${escape(r.label)}</button>`;
  $('tree').innerHTML=(!term&&state.folder?`<button type="button" class="fw-path" data-folder="${escape(state.folder.split('/').slice(0,-1).join('/'))}">${icon('arrow-left')}上级目录</button>`:'')+
    rows.slice(0,state.limit).map(item).join('')+(rows.length>state.limit?'<button type="button" data-more>显示更多</button>':'')+(!rows.length?'<p class="fw-empty">没有匹配的文件</p>':'');
}
$('find-file').oninput=()=>{state.limit=100;drawTree();};
$('tree').onclick=e=>{const b=e.target.closest('button');if(!b)return;
  if(b.hasAttribute('data-more'))state.limit+=100;
  else if(b.hasAttribute('data-folder')){state.folder=b.dataset.folder;state.limit=100;}
  else if(b.dataset.open && b.dataset.open!==state.path && discard()){openFile(b.dataset.open);return;}drawTree();
};
async function openFile(path) {
  const id=++opened;state.path=path;state.text='';isText=false;editor?.load(null);$('file-name').textContent=path;
  $('file-note').textContent='正在读取文件…';$('commit-message').value='';syncEditor();drawTree();
  try {
    const data=await read(path);
    if(id!==opened)return;
    if(typeof data.text!=='string') {$('file-note').textContent='此文件为二进制或非 UTF-8 编码，仅支持浏览文件名。';return;}
    editorReady??=import('/firmware/editor.js').then(m=>m.sourceEditor($('editor'),syncEditor,()=>{if(!$('save').disabled)$('commit-form').requestSubmit();})).catch(err=>{editorReady=null;throw err;});
    const view=await editorReady;if(id!==opened)return;
    editor=view;editor.load(path,data.text,!writable());state.text=editor.value();isText=true;
    $('file-note').textContent=writable()?'':'当前版本只读。选择有写权限分支的最新版本即可提交。';
    syncEditor();
  } catch(error){if(id===opened){$('file-note').textContent=error.message;notice(error.message,true);}}
}
$('commit-form').onsubmit=async event=>{
  event.preventDefault();if($('save').disabled)return;
  const id=opened, ref=state.choice.ref, group=state.choice.group, family=state.family, path=state.path, base=state.oid;
  const text=editor.value(),message=$('commit-message').value.trim();if(!message){$('commit-message').focus();return;}
  writing=true;syncEditor();
  try {
    const saved=await api('/commits',{method:'POST',body:{ref,expectedHead:base,message,files:[{path:fullPath(path),text}]}});
    const info=await api('');state.info=info;
    if(id===opened){
      const pending=editor.value();state.text=pending;
      await board(family,ref,group);await openFile(path);
      if(pending!==text && state.path===path)editor.replace(pending);
      notice('已提交到 NAS · '+saved.oid.slice(0,12));
    }
  } catch(error){notice(error.status===409?'分支已更新。你的修改仍在编辑器中，请先保留修改，再重新载入最新版本。':error.message,true);}
  finally{writing=false;syncEditor();}
};
async function restoreDesktop(job) {
  const now=target();
  if(!now.canEdit||job.source.ref!==now.ref||job.source.oid!==now.oid||job.source.family!==now.family||job.path!==now.path)
    {notice('请先在源码页打开该任务对应分支、版本和文件，再载入 VS Code 修改。');return;}
  if(dirty() && !confirm('用 VS Code 返回的内容替换当前编辑器中的修改？'))return;
  editor.replace(job.result.text);showTab('code');notice('已载入 VS Code 修改，填写提交说明后即可保存到 NAS。');syncEditor();
}
addEventListener('beforeunload',event=>{if(dirty()){event.preventDefault();event.returnValue='';}});
(async()=>{
  try {
    const sess=await window.GitpolarAPI('session');
    if(!sess.user){location.replace('/login/?returnTo='+encodeURIComponent(location.pathname+location.search));return;}
    if(sess.user.personalOnly){notice('上位机需要团队成员账号。',true);return;}
    station.start(sess.user.role!=='reader');
    if(new URLSearchParams(location.search).get('pair')==='1' && sess.user.role!=='reader') $('pair-open').click();
    state.info=await api('');$('repository').textContent=state.info.repository;
    await board(state.family);
  } catch(error){$('repository').textContent='固件仓库暂不可用';notice(error.message,true);}
})();
