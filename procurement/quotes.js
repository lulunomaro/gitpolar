import { createScope } from '../ui/core/lifecycle.js';
import { quoteVerdict } from './quote-result.js';

export const quoteLabel={pending:'待核对铨洲回执',pass:'报价通过',issue:'报价有问题',returned:'已退回修订',cancelled:'已撤销送报'};
const vendor='https://www.gy2025.com', channel='gitpolar-quote-v1';
const resultOptions=[['','按回执识别'],['pass','报价通过'],['issue','有问题']];
export function createQuoteView({api,fetchChecked,view,esc,btnLink,notify,go,fileUrl,refreshMeta}) {
  let active, transfer, transferScope=null;
  const viewScope=createScope();
  const drafts=new Map();
  const link=id=>`#quote/${encodeURIComponent(id)}`;
  const status=(item,isBuyer)=> !item.quoteState ? '' : `<div class="pc-cell-sub">${isBuyer?`<a href="${link(item.quoteId)}">${quoteLabel[item.quoteState]}</a>`:quoteLabel[item.quoteState]}${item.revisionId?` · <a href="#request/${esc(item.revisionId)}">修订单</a>`:''}</div>`;
  function progress(message) {
    if(transfer) transfer.message=message;
    const host=view.querySelector('#quote-progress');if(host)host.textContent=message;
  }
  function stop() {
    transferScope?.dispose();
    transferScope=null;
    transfer=null;
  }
  function connect(popup,batch) {
    stop();
    if(!popup){notify('浏览器拦截了报价窗口，可点击「打开铨洲并导入」。',true);return;}
    const lines=batch.lines.filter(row=>row.state==='pending');
    if(!lines.length){popup.close();return;}
    const ctx=transfer={popup,id:batch.id,lines,handed:new Set(),inFlight:null,busy:false,message:'请在铨洲登录并打开智能制造报价的 STEP 上传区。'};
    popup.location.href=vendor+'/#/home/proofing';
    function poll() {
      if(ctx!==transfer)return;
      if(popup.closed) {progress('报价窗口已关闭，可重新打开或手工录入回执。');stop();return;}
      popup.postMessage({channel,type:'hello',batch:ctx.id,items:lines.map(row=>({id:row.id,name:row.deliveryName}))},vendor);
    }
    const scope=transferScope=createScope();
    scope.setInterval(poll,1600);
    scope.on(window,'hashchange',()=>{if(ctx===transfer && location.hash!==link(ctx.id))stop();});
    progress(ctx.message);
  }
  async function start(ids,button) {
    if(!ids.length)throw new Error('请勾选待采购的碳板或 CNC 零件。');
    const popup=window.open('about:blank','_blank');button.disabled=true;
    try { const {batch}=await api('/quotes',{method:'POST',data:{itemIds:ids}});connect(popup,batch);go(link(batch.id)); }
    catch(error){popup?.close();throw error;}finally{button.disabled=false;}
  }
  function draft(row) {
    const key=active.id+'/'+row.id;
    if(!drafts.has(key))drafts.set(key,{reason:row.reason||'',activityPrice:'',verdict:''});
    return drafts.get(key);
  }
  function decision(row,fields) {const verdict=fields.verdict || quoteVerdict(fields.reason,fields.activityPrice);return verdict==='pending' && row.state==='issue'?'issue':verdict;}
  function lineRow(row) {
    const editable=['pending','issue'].includes(row.state),d=draft(row);
    const noteHtml = [
      row.note ? `<div class="pc-note-inline"><strong>单件备注：</strong>${esc(row.note)}</div>` : '',
      row.requestNotes ? `<div class="pc-note-inline pc-note-request"><strong>申请备注：</strong>${esc(row.requestNotes)}</div>` : '',
    ].filter(Boolean).join('');
    return `<tr data-line="${esc(row.id)}"><td><a href="#request/${esc(row.requestId)}"><b>${esc(row.name)}</b></a><div class="pc-cell-sub">${esc([row.process,row.material].filter(Boolean).join(' · '))} · ${row.quantity} 件 · ${row.threads.length} 处攻丝</div>${noteHtml}</td><td>${editable?`<textarea rows="2" data-receipt="reason" aria-label="${esc(row.name)}的铨洲原文" maxlength="1900" placeholder="粘贴此零件在铨洲显示的问题">${esc(d.reason)}</textarea><label>活动单价（元） <input data-receipt="activityPrice" inputmode="decimal" value="${esc(d.activityPrice)}" aria-label="活动单价"></label>`:esc(row.reason||'—')}</td><td>${editable?`<select data-receipt="verdict" aria-label="判断结果">${resultOptions.map(([v,n])=>`<option value="${v}" ${v===d.verdict?'selected':''}>${n}</option>`).join('')}</select><div data-result>${quoteLabel[decision(row,d)]}</div>`:quoteLabel[row.state]}${row.revisionId?`<p><a href="#request/${esc(row.revisionId)}">查看修复与复审</a></p>`:''}</td></tr>`;
  }
  function draw() {
    const pending=active.lines.filter(row=>row.state==='pending').length;
    const editable=active.lines.some(row=>['pending','issue'].includes(row.state));
    const progressHtml = transfer?.id===active.id && transfer.message
      ? `<section class="panel panel-body"><div id="quote-progress" role="status">${esc(transfer.message)}</div></section>`
      : `<div id="quote-progress" role="status" hidden></div>`;
    view.innerHTML=`<div class="breadcrumb"><a href="#requests">← 采购工作台</a></div><div class="heading"><div><h1>铨洲报价</h1></div><div class="actions">${pending?'<button class="btn primary" data-quote="connect">打开铨洲并导入</button>':''}<a class="btn" href="/api/procurement/quotes/${esc(active.id)}/package" download>下载送报包</a><a class="btn" href="/api/procurement/quote-bridge" download>下载报价助手</a></div></div>
      ${progressHtml}
      <section class="panel"><div class="panel-head"><h2>零件回执（${active.lines.length}）</h2></div><div class="table-wrap"><table class="quote-table"><thead><tr><th>送报零件</th><th>铨洲反馈</th><th>处理结果</th></tr></thead><tbody>${active.lines.map(lineRow).join('')}</tbody></table></div>${editable?'<div class="panel-body actions"><button class="btn primary" data-quote="return">保存回执并退回问题件</button><button class="btn" data-quote="save">仅保存回执</button>'+(pending?'<button class="btn" data-quote="cancel">撤销尚无回执的送报</button>':'')+'</div>':''}</section>`;
  }
  async function page(id,signal) {const {batch}=await api('/quotes/'+encodeURIComponent(id),{signal});if(signal.aborted)return;active=batch;draw();}
  async function record(command) {
    const results=[];
    for(const row of active.lines) {
      if(!['pending','issue'].includes(row.state))continue;
      const d=draft(row),base={itemId:row.id,expectedState:row.state};
      if(command==='cancel'){ if(row.state==='pending' && !d.reason && !d.activityPrice && !d.verdict) results.push({...base,operation:'cancel'});continue; }
      const verdict=decision(row,d);
      if(verdict==='pending') { if(d.reason || d.activityPrice || d.verdict) throw new Error(row.name+' 的回执尚无明确结果，请核对后选择。'); continue; }
      if(row.state==='issue' && command==='save' && d.reason===row.reason && !d.activityPrice && !d.verdict)continue;
      results.push({...base,...d,verdict});
    }
    if(!results.length)throw new Error('没有可处理的回执。请填写铨洲反馈、活动单价或选择明确结果。');
    const {batch}=await api('/quotes/'+active.id+'/results',{method:'POST',data:{results,returnIssues:command==='return'}});
    for(const result of results)drafts.delete(batch.id+'/'+result.itemId);
    active=batch;draw();
    await refreshMeta?.().catch(() => {});
    notify(`已处理 ${results.length} 个零件，已退回的零件可打开修订单查看。`);
  }
  view.addEventListener('input',event=>{
    const field=event.target.dataset.receipt;if(!field || !active)return;
    const tr=event.target.closest('[data-line]'), row=active.lines.find(line=>line.id===tr.dataset.line);
    const d=draft(row);d[field]=event.target.value;d.edited=true;tr.querySelector('[data-result]').textContent=quoteLabel[decision(row,d)];
  });
  view.addEventListener('click',async event=>{
    const button=event.target.closest('[data-quote]');if(!button)return;
    try {if(button.dataset.quote==='connect'){connect(window.open('about:blank','_blank'),active);return;}
      view.inert=true;await record(button.dataset.quote);
    }catch(error){notify(error.message,true);}finally{view.inert=false;}
  });
  viewScope.on(window,'pagehide',stop);
  viewScope.on(window,'beforeunload',stop);
  viewScope.on(window,'message',async event=>{
    const ctx=transfer,data=event.data;
    if(!ctx || event.source!==ctx.popup || event.origin!==vendor || data?.channel!==channel || data.batch!==ctx.id)return;
    try {
      if(data.type==='ready' && data.picker && !ctx.busy && !ctx.inFlight && !ctx.failed) {
        const unsent=ctx.lines.filter(row=>!ctx.handed.has(row.deliveryName));if(!unsent.length)return;
        ctx.busy=true;
        try {
          const files=[];let bytes=0;
          for(const row of unsent.slice(0,data.multiple?8:1)) {
            const response=await fetchChecked(fileUrl(row.fileId));const blob=await response.blob();
            files.push(new File([blob],row.deliveryName,{type:'application/octet-stream'}));bytes+=blob.size;if(bytes>=48*1024*1024)break;
          }
          if(transfer!==ctx)return;
          ctx.inFlight=files.map(file=>file.name);ctx.popup.postMessage({channel,batch:ctx.id,type:'files',files},vendor);
        }finally{ctx.busy=false;}
      } else if(data.type==='handed' && ctx.inFlight && JSON.stringify(data.names)===JSON.stringify(ctx.inFlight)) {
        for(const name of data.names)ctx.handed.add(name);ctx.inFlight=null;
        progress(`已有 ${ctx.handed.size} / ${ctx.lines.length} 个 STEP 交给铨洲上传控件。请在铨洲核对报价结果。`);
      } else if(data.type==='wait'){ctx.inFlight=null;progress(data.message);}
      else if(data.type==='receipts' && active?.id===ctx.id && location.hash===link(ctx.id) && Array.isArray(data.rows)) {
        for(const receipt of data.rows) {
          const row=active.lines.find(line=>line.id===receipt.id && line.state==='pending');
          if(!row || typeof receipt.evidence!=='string' || quoteVerdict(receipt.evidence)==='pending')continue;
          const d=draft(row);if(d.edited)continue;d.reason=receipt.evidence.slice(0,1900);
          const tr=view.querySelector(`[data-line="${row.id}"]`);if(tr){tr.querySelector('[data-receipt="reason"]').value=d.reason;tr.querySelector('[data-result]').textContent=quoteLabel[decision(row,d)];}
        }
      }
    }catch(error){ctx.inFlight=null;ctx.failed=true;progress('送报暂停。'+error.message+'。可重新打开报价窗口或下载送报包。');}
  });
  return {start,page,status,stop,dispose(){stop();viewScope.dispose();}};
}
