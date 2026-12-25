import { createScope } from '../ui/core/lifecycle.js';

const $ = id => document.getElementById(id);
const kinds={build:'编译',flash:'烧录',edit:'VS Code 编辑','serial-open':'打开串口','serial-close':'关闭串口','serial-write':'串口发送'};
const states={queued:'排队中',running:'运行中',ok:'成功',failed:'失败',unknown:'结果待核对',expired:'已过期'};
function uuid() {
  const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
  const hex=Array.from(b,v=>v.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function options(node,items,empty) {
  const entries=items.length?items:[['',empty]];
  if(node.options.length===entries.length && entries.every(([v,label],i)=>node.options[i].value===v&&node.options[i].text===label))return;
  const selected=node.value;
  node.replaceChildren(...entries.map(([v,label])=>new Option(label,v)));
  if(entries.some(([v])=>v===selected))node.value=selected;
}

export function workstation({api,target,notice,escape,restoreDesktop}) {
  let stations=[],jobs=[],current='',selectedJob='',after=0,received=[],member=false,working=false,reading=false,started=false;
  let requestGeneration=0, pollError='', pending=null;
  const prefix=(id=current)=>'/stations/'+encodeURIComponent(id);
  const selected=()=>stations.find(s=>s.id===current);
  function controls() {
    const t=target(),s=selected(),status=s?.status||{};
    const profiles=(status.profiles||[]).filter(p=>p.family===t.family&&p.repository===t.repository);
    options($('profile'),profiles.map(p=>[p.id,p.target]),'暂无匹配的工位目标');
    const profile=$('profile').value,generate=$('generate').checked;
    const matches=jobs.filter(j=>j.kind==='build'&&j.state==='ok'&&j.source?.oid===t.oid&&j.source.ref===t.ref&&
      j.source.family===t.family&&j.source.group===t.group&&j.profile===profile&&Boolean(j.generate)===generate&&j.result?.sha256);
    options($('image'),matches.map(j=>[j.id,(j.result.image||'固件')+' · '+j.id.slice(0,8)]),'没有匹配的成功构建');
    const image=matches.find(j=>j.id===$('image').value);
    $('hash').textContent=image?'SHA-256 '+image.result.sha256:'';
    const ready=Boolean(member&&s?.online&&!working&&!jobs.some(j=>j.state==='running'||j.state==='queued'));
    $('build').disabled=!(ready&&profile&&t.canBuild&&!t.dirty);
    $('flash').disabled=!(ready&&image&&t.canBuild&&!t.dirty);
    $('desktop-edit').disabled=!(ready&&profile&&status.vscode&&t.canEdit&&!t.dirty&&/\.(c|h|cpp|hpp)$/i.test(t.path));
    options($('port'),(status.ports||[]).map(p=>[p,p]),'未检测到串口');
    $('serial-open').disabled=!(ready&&$('port').value&&!status.port);
    $('serial-close').disabled=!(ready&&status.port);
    const ident=status.identity;
    $('device-identity').textContent=ident?`板上版本 · ${ident.family==='dm'?'妙板':'C 板'} · ${ident.ref} · ${ident.oid} · 构建 ${ident.buildId||'未知'}`
      :status.serialError?'串口错误 · '+status.serialError:status.port?'正在监听 '+status.port+'，等待固件上报版本。':'串口未打开，当前板上版本未知。';
  }
  function drawJobs() {
    $('jobs').innerHTML=jobs.length?jobs.map(j=>`<button type="button" class="fw-job" data-job="${escape(j.id)}"><span><strong>${escape(kinds[j.kind]||j.kind)} · ${escape(states[j.state]||j.state)}</strong><small>${escape(j.path||j.result?.target||j.source?.ref||'')} ${escape(j.source?.oid?.slice(0,8)||'')} · ${escape(new Date(j.created).toLocaleString('zh-CN',{hour12:false}))}</small></span></button>`).join('')
      :'<p class="fw-empty">暂无操作记录</p>';
    const job=jobs.find(j=>j.id===selectedJob)||jobs[0];
    $('log').hidden=!job;
    $('log').textContent=job ? (job.result?.error || job.result?.log || [kinds[job.kind],states[job.state],job.id,job.result?.sha256].filter(Boolean).join('\n')) : '';
  }
  function reset(id) {current=id;requestGeneration++;jobs=[];selectedJob='';after=0;received=[];$('samples').textContent='等待串口数据…';}
  async function runRefresh({ throwOnError = false } = {}) {
    if(!started||reading)return;
    reading=true;
    const generation=requestGeneration;
    try {
      const list=await api('/stations');
      if(generation!==requestGeneration)return;
      stations=list.stations;
      if(!stations.some(s=>s.id===current))reset(stations.find(s=>s.online)?.id||stations[0]?.id||'');
      options($('station'),stations.map(s=>[s.id,s.label+' · '+(s.online?'在线':'离线')]),'尚未配对');
      $('station').value=current;
      const id=current,tag=requestGeneration;
      if(id) {
        const [data,samples]=await Promise.all([api(prefix(id)+'/jobs'),
          target().tab==='serial'?api(prefix(id)+'/samples?after='+after):null]);
        if(tag!==requestGeneration)return;
        jobs=data.jobs;
        if(samples?.samples.length) {
          for(const {seq,data:chunk} of samples.samples) {
            after=seq; const events=chunk.events||[];
            const raw=events.length?events.map(e=>JSON.stringify(e)).join(' '):Array.from(atob(chunk.raw||''),c=>c.charCodeAt(0).toString(16).padStart(2,'0')).join(' ');
            received.push(new Date(chunk.at).toLocaleTimeString('zh-CN')+'  '+raw);
          }
          received=received.slice(-100);$('samples').textContent=received.join('\n');$('samples').scrollTop=$('samples').scrollHeight;
        }
      }
      drawJobs();controls();pollError='';
    } catch(error){
      if(pollError!==error.message){pollError=error.message;notice('读取工位失败 · '+error.message,true);}
      if(throwOnError)throw error;
    }
    finally{reading=false;}
  }
  const refresh=()=>runRefresh({throwOnError:false});
  $('station').onchange=()=>{reset($('station').value);controls();drawJobs();refresh();};
  $('profile').onchange=$('generate').onchange=$('image').onchange=$('port').onchange=controls;
  async function submit(kind) {
    const t=target(),s=selected(),id=current;
    if(working||!s?.online)return;
    const data={kind};
    if(['build','flash','edit'].includes(kind)) {
      Object.assign(data,{ref:t.ref,oid:t.oid,family:t.family,group:t.group,profile:$('profile').value,generate:$('generate').checked});
      if(kind==='edit')data.path=t.path;
      if(kind==='flash') {
        data.build=$('image').value;
        if(!confirm(`将构建 ${data.build.slice(0,8)} 烧录到「${s.label}」调试器连接的${t.family==='dm'?'妙板':'C 板'}？\n源码提交 ${t.oid.slice(0,12)}。开发板上的固件将被覆盖。`))return;
      }
    } else if(kind==='serial-open'){data.port=$('port').value;data.baud=Number($('baud').value);}
    const signature=JSON.stringify([id,data]);
    if(!pending||pending.signature!==signature)pending={signature,id:uuid()};
    working=true;controls();
    try {
      const job=await api(prefix(id)+'/jobs',{method:'POST',body:{...data,id:pending.id}});
      pending=null;
      if(id===current){jobs=[job,...jobs.filter(j=>j.id!==job.id)];selectedJob=job.id;drawJobs();}
      notice(kind==='edit'?'已通知工位打开 VS Code':kinds[kind]+'任务已提交 · '+job.id.slice(0,8));
    } catch(error){if(error.status)pending=null;notice(error.message,true);}
    finally{working=false;controls();refresh();}
  }
  for(const kind of ['build','flash','serial-open','serial-close','edit']){
    $(kind==='edit'?'desktop-edit':kind).onclick=()=>submit(kind);
  }
  $('jobs').onclick=async e=>{
    const b=e.target.closest('[data-job]');if(!b)return;
    selectedJob=b.dataset.job;drawJobs();
    const item=jobs.find(j=>j.id===selectedJob);
    if(item?.kind==='edit'&&item.state==='ok')try{await restoreDesktop(await api(prefix()+'/jobs/'+item.id));}catch(error){notice(error.message,true);}
  };
  $('pair-open').onclick=()=>{ $('pair-key').textContent='';$('pair-key').hidden=true;$('pair-result').textContent='';if(!$('pair-dialog').open)$('pair-dialog').showModal(); };
  $('pair-dialog').addEventListener('close',()=>{$('pair-key').textContent='';$('pair-key').hidden=true;});
  $('pair-command').textContent='.\\connect.ps1 -Server '+location.origin;
  $('pair-form').onsubmit=async e=>{
    e.preventDefault();const button=e.submitter||$('pair-form').querySelector('button');button.disabled=true;
    try {
      const info=await api('/stations',{method:'POST',body:{label:$('station-label').value.trim()}});
      $('pair-result').textContent='';
      $('pair-key').textContent=info.key;$('pair-key').hidden=false;reset(info.id);refresh();
    } catch(error){$('pair-result').textContent=error.message;}
    finally{button.disabled=false;}
  };
  let scope=null,pollHandle=null;
  function stop(){started=false;pollHandle=null;scope?.dispose();scope=null;}
  return {controls,refresh,stop,start(canWrite){
    stop();
    member=canWrite;started=true;$('pair-open').disabled=!canWrite;
    scope=createScope();
    scope.on(window,'pagehide',stop);
    pollHandle=scope.poll(()=>runRefresh({throwOnError:true}),{intervalMs:2600,pauseWhenHidden:true,immediate:true});
    scope.on(document,'visibilitychange',()=>{if(!document.hidden)pollHandle?.trigger();});
  }};
}
