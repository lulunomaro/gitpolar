// Runs only in the top-level supplier page. Transfer uses the buyer's own open quote window.
(() => {
  if (!window.opener) return;
  const channel = 'gitpolar-quote-v1';
  const trustedOrigins = new Set(globalThis.gitpolarQuoteOrigins || []);
  function stepPicker() {
    if (!/^#\/home\/proofing(?:[?/#]|$)/.test(location.hash)) return null;
    if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]) .ant-modal')) return null;
    if (document.body.innerText.split('\n').some(line=>line.trim()==='请先登录')) return null;
    const candidates = [...document.querySelectorAll('input[type=file]:not([disabled])')].filter(el => {
      const wrapper=el.closest('.ant-upload,.el-upload');
      if (wrapper && (!wrapper.getClientRects().length || wrapper.closest('tr,.ant-table-row'))) return false;
      if (/\.(?:step|stp)\b/i.test(el.accept)) return true;
      const zone = el.closest('.ant-upload,.el-upload,[class*=dragger]')?.parentElement;
      return (!el.accept || el.accept==='*') && zone && /\b(?:STEP|STP)\b/i.test(zone.innerText);
    });
    return candidates.length===1 ? candidates[0] : null;
  }
  let peer, origin, batch, items = [], observed = new Map();
  function reply(type,fields={}) { peer.postMessage({channel,batch,type,...fields},origin); }
  window.addEventListener('message', event => {
    const data=event.data;
    if (event.source !== window.opener || !data || data.channel!==channel || !trustedOrigins.has(event.origin)) return;
    if (data.type==='hello' && Array.isArray(data.items)) {
      if (data.batch!==batch) observed=new Map();
      peer=event.source;origin=event.origin;batch=data.batch;items=data.items;
      const picker=stepPicker(); reply('ready',{picker:Boolean(picker),multiple:Boolean(picker?.multiple)});
      readRows();return;
    }
    if (!peer || event.origin!==origin || data.batch!==batch || data.type!=='files') return;
    const picker=stepPicker();
    if (!picker || !Array.isArray(data.files) || !data.files.length || (!picker.multiple && data.files.length!==1)) {
      reply('wait',{message:'请打开铨洲的 STEP 上传区，再继续导入。'});return;
    }
    try {
      const allowed=new Set(items.map(row=>row.name));
      const transfer=new DataTransfer();
      for (const file of data.files) {
        if (!(file instanceof File) || !allowed.has(file.name)) throw new Error('文件与送报清单不一致。');
        transfer.items.add(file);
      }
      picker.files=transfer.files;
      picker.dispatchEvent(new Event('change',{bubbles:true}));
      reply('handed',{names:data.files.map(f=>f.name)});
    } catch(error) { reply('wait',{message:error.message}); }
  });
  // Match one visible result card/row to one delivery ID. Ignore page-level advertising, prices and totals.
  function readRows() {
    if (!peer || !items.length) return;
    const allowed = new Set(items.map(row=>row.id)), changed=[];
    for (const row of document.querySelectorAll('tr,[role=row],.ant-list-item,[class*=cart-item],[class*=cartItem],.el-upload-list__item')) {
      const text=row.innerText?.trim();
      if (!text || text.length>3500) continue;
      const names = text+' '+[...row.querySelectorAll('[title]')].map(el=>el.title).join(' ');
      const ids=[...new Set([...names.matchAll(/GP_([a-f0-9-]{36})__/gi)].map(match=>match[1]))];
      if (ids.length!==1 || !allowed.has(ids[0])) continue;
      // Remove the part filename itself before looking for supplier feedback.
      let evidence=text.replace(/GP_[^\r\n]*?\.st(?:e)?p\b/gi,'').trim().slice(0,1900);
      const table=row.closest('table');
      const headers=table ? [...table.querySelectorAll('thead tr:last-child th')].map(cell=>cell.innerText.trim()):[];
      const index=headers.findIndex(name=>name==='基础价' || name==='活动单价');
      const amount=row.cells?.[index]?.innerText.trim().match(/^[¥￥]\s*(\d+(?:\.\d{1,2})?)(?![\d.])/);
      if (amount) evidence='活动单价 ¥'+amount[1]+'\n'+evidence;
      if (!evidence || observed.get(ids[0])===evidence) continue;
      observed.set(ids[0],evidence);changed.push({id:ids[0],evidence});
    }
    if(changed.length) reply('receipts',{rows:changed});
  }
})();
