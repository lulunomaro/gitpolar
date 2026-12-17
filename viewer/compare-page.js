import {comparisonHref as href,mountComparisonNavigation} from './compare-navigation.js';
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const bytes=n=>n>=1024**3?(n/1024**3).toFixed(2)+' GiB':n>=1024**2?(n/1024**2).toFixed(2)+' MiB':n>=1024?(n/1024).toFixed(1)+' KiB':n+' B';
const labels={added:'新增',removed:'删除',modified:'修改',moved:'移动',unchanged:'未变'};
let active;
function dispose(){active?.abort.abort();active=null;}

function versionPicker(repo,side,label,value) {
  const refs=repo.branchList||[],known=refs.some(branch=>branch.name===value),custom=value&&!known;
  return `<div class="compare-version-picker" data-version-picker="${side}"><label for="compare-${side}">${label}</label><select class="select" id="compare-${side}" name="${side}" aria-label="${label}分支或提交">${side==='base'?`<option value=""${!value?' selected':''}>上一次提交</option>`:''}${refs.map(branch=>`<option value="${escape(branch.name)}"${branch.name===value?' selected':''}>${escape(branch.name)} · ${branch.oid.slice(0,7)}</option>`).join('')}${custom?`<option value="${escape(value)}" selected>${escape(refs.find(branch=>branch.oid===value)?.name||'提交')} · ${escape(value.length===40?value.slice(0,7):value)}</option>`:''}<option value="__custom__" data-custom>指定提交或标签…</option></select><div class="compare-custom-combo" data-compare-combo="${side}" hidden><input class="form-input" name="${side}Custom" type="text" autocomplete="off" spellcheck="false" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="compare-versions-${side}" aria-label="${label}指定提交或标签" placeholder="提交 ID、分支或标签" data-compare-combo-input><div id="compare-versions-${side}" class="compare-custom-list" role="listbox" data-compare-combo-list hidden></div></div></div>`;
}

function bindCompareCombos(form, signal, getEntries) {
  let openWrap = null;
  let activeIdx = -1;
  const close = (wrap = openWrap) => {
    if (!wrap) return;
    const input = wrap.querySelector('[data-compare-combo-input]');
    const list = wrap.querySelector('[data-compare-combo-list]');
    if (list) list.hidden = true;
    if (input) { input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); }
    if (openWrap === wrap) { openWrap = null; activeIdx = -1; }
  };
  const render = (wrap, filter = false) => {
    const input = wrap?.querySelector('[data-compare-combo-input]');
    const list = wrap?.querySelector('[data-compare-combo-list]');
    if (!input || !list || wrap.hidden || input.disabled) return;
    if (openWrap && openWrap !== wrap) close(openWrap);
    const q = filter ? input.value.trim().toLocaleLowerCase() : '';
    const matches = getEntries().filter(([val, lbl]) => !q || val.toLocaleLowerCase().includes(q) || String(lbl || '').toLocaleLowerCase().includes(q));
    if (!matches.length) { close(wrap); return; }
    list.innerHTML = matches.map(([val, lbl], i) =>
      `<div id="${list.id}-opt-${i}" class="compare-custom-option" role="option" aria-selected="false" data-compare-opt="${escape(val)}"><code>${escape(val.length === 40 ? val.slice(0, 8) : val)}</code>${lbl && lbl !== val ? `<span>${escape(lbl)}</span>` : ''}</div>`
    ).join('');
    openWrap = wrap;
    activeIdx = -1;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  };
  const pick = (wrap, val) => {
    const input = wrap?.querySelector('[data-compare-combo-input]');
    if (!input) return;
    input.value = val;
    close(wrap);
    input.focus({ preventScroll: true });
  };
  document.addEventListener('pointerdown', e => {
    if (openWrap && !openWrap.contains(e.target)) close(openWrap);
  }, { capture: true, signal });
  form.addEventListener('mousedown', e => {
    if (e.target.closest('[data-compare-opt]')) e.preventDefault();
  }, { capture: true, signal });
  form.addEventListener('focusin', e => {
    const wrap = e.target.closest?.('[data-compare-combo]');
    if (openWrap && wrap !== openWrap) close(openWrap);
    if (e.target.matches?.('[data-compare-combo-input]') && wrap) render(wrap, false);
  }, { signal });
  form.addEventListener('click', e => {
    const opt = e.target.closest?.('[data-compare-opt]');
    if (opt) { e.preventDefault(); pick(opt.closest('[data-compare-combo]'), opt.dataset.compareOpt || ''); return; }
    const input = e.target.closest?.('[data-compare-combo-input]');
    if (input) {
      const wrap = input.closest('[data-compare-combo]');
      if (wrap?.querySelector('[data-compare-combo-list]')?.hidden) render(wrap, false);
    }
  }, { capture: true, signal });
  form.addEventListener('input', e => {
    if (e.target.matches?.('[data-compare-combo-input]')) render(e.target.closest('[data-compare-combo]'), true);
  }, { signal });
  form.addEventListener('keydown', e => {
    if (!e.target.matches?.('[data-compare-combo-input]') || e.isComposing || e.keyCode === 229) return;
    const wrap = e.target.closest('[data-compare-combo]');
    const list = wrap?.querySelector('[data-compare-combo-list]');
    if (!list) return;
    if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); close(wrap); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) render(wrap, false);
      const opts = [...list.querySelectorAll('[data-compare-opt]')];
      if (!opts.length) return;
      opts.forEach(o => o.setAttribute('aria-selected', 'false'));
      activeIdx = activeIdx < 0 ? (e.key === 'ArrowDown' ? 0 : opts.length - 1) : (e.key === 'ArrowDown' ? (activeIdx + 1) % opts.length : (activeIdx - 1 + opts.length) % opts.length);
      opts[activeIdx].setAttribute('aria-selected', 'true');
      e.target.setAttribute('aria-activedescendant', opts[activeIdx].id);
      opts[activeIdx].scrollIntoView?.({ block: 'nearest' });
    } else if (e.key === 'Enter' && !list.hidden && activeIdx >= 0) {
      const opts = [...list.querySelectorAll('[data-compare-opt]')];
      if (opts[activeIdx]) { e.preventDefault(); pick(wrap, opts[activeIdx].dataset.compareOpt || ''); }
    }
  }, { capture: true, signal });
  return { refreshOpen: () => { if (openWrap) render(openWrap, true); }, close };
}

async function mount(container,repo,query) {
  dispose();const state={abort:new AbortController()};active=state;
  container.dataset.state='loading';delete container.dataset.base;delete container.dataset.head;
  const initialBase=query.get('base')||'',initialHead=query.get('head')||repo.defaultBranch;
  const returnHref='#/repos/'+repo.name+'?'+new URLSearchParams({branch:initialHead,...(query.get('path')?{path:query.get('path')}:{})});
  container.innerHTML=`<section class="comparison-page"><div class="compare-heading"><div><h1>比较版本</h1><p>${escape(repo.name)}</p></div><a class="button" href="${escape(returnHref)}">${query.get('path')?'返回文件':'返回仓库'}</a></div><form class="compare-form">${versionPicker(repo,'base','修改前',initialBase)}<button class="button compare-swap" type="button" data-compare-swap aria-label="交换修改前和修改后" title="交换修改前和修改后" disabled>⇄</button>${versionPicker(repo,'head','修改后',initialHead)}<button class="button primary" type="submit">比较</button></form><div class="compare-result" role="status">正在比较版本…</div></section>`;
  const form=container.querySelector('form'),result=container.querySelector('.compare-result');
  const options=new Map((repo.branchList||[]).map(branch=>[branch.name,branch.name]));
  const comboCtrl=bindCompareCombos(form,state.abort.signal,()=>[...options]);
  const readVersion=side=>form.elements[side].selectedOptions[0]?.hasAttribute('data-custom')?form.elements[side+'Custom'].value.trim():form.elements[side].value;
  const navigate=(base,head)=>{const target=href(repo.name,base,head,query.get('path')||'');if(target===location.hash){window.GitpolarPreview?.dispose();mount(container,repo,new URLSearchParams({base,head,...(query.get('path')?{path:query.get('path')}:{})}));}else location.hash=target;};
  const resolvedVersion=(side,oid)=>{if(readVersion(side))return;const select=form.elements[side],option=document.createElement('option');option.value=oid;option.textContent='上一次提交 · '+oid.slice(0,7);select.append(option);select.value=oid;};
  form.addEventListener('change',event=>{if(event.target.matches('select')){const side=event.target.name,wrap=form.querySelector(`[data-compare-combo="${side}"]`),input=form.elements[side+'Custom'];const isCustom=Boolean(event.target.selectedOptions[0]?.hasAttribute('data-custom'));if(wrap)wrap.hidden=!isCustom;input.required=isCustom;if(!isCustom)comboCtrl.close(wrap);else input.focus();}});
  form.addEventListener('submit',event=>{event.preventDefault();navigate(readVersion('base'),readVersion('head'));});
  form.querySelector('[data-compare-swap]').addEventListener('click',()=>navigate(readVersion('head'),readVersion('base')));
  const request=async route=>{const response=await fetch('/api/repos/'+repo.name+'/'+route,{signal:state.abort.signal,credentials:'same-origin'});const value=await response.json();if(!response.ok)throw Error(value.error||'无法比较版本。');return value;};
  try {
    const data=await request('compare?'+new URLSearchParams({base:readVersion('base'),head:readVersion('head'),...(query.get('path')?{path:query.get('path')}:{})}));if(active!==state)return;
    const branchLabel=(side)=>{const requested=side==='base'?initialBase:initialHead;return (repo.branchList||[]).find(branch=>branch.name===requested&&branch.oid===data[side].oid)?.name||(repo.branchList||[]).find(branch=>branch.oid===data[side].oid)?.name;};
    resolvedVersion('base',data.base.oid);form.querySelector('[data-compare-swap]').disabled=false;container.dataset.base=data.base.oid;container.dataset.head=data.head.oid;
    options.set(data.base.oid,data.base.message);options.set(data.head.oid,data.head.message);comboCtrl.refreshOpen();
    request('history?'+new URLSearchParams({ref:data.head.oid})).then(history=>{if(active!==state)return;for(const commit of history.commits)options.set(commit.oid,commit.hash+' · '+commit.message);comboCtrl.refreshOpen();}).catch(()=>{});
    const sourceChanges=data.changes.filter(change=>change.kind&&!change.path.startsWith('.gitpolar/')),cad=query.get('path')?sourceChanges.filter(change=>change.dependency||change.path===data.path):sourceChanges;
    const sourceLink=side=>'#/repos/'+repo.name+'?'+new URLSearchParams({branch:data[side].oid,path:data.path});
    const paneHeader=(side,label)=>`<header><strong>${label}${branchLabel(side)?' · '+escape(branchLabel(side)):''}</strong><code>${escape(data[side].hash)}</code><span>${escape(data[side].message)}</span><a href="${escape(sourceLink(side))}">查看此版本</a></header>`;
    const pane=(side,label)=>`<section class="compare-pane" data-side="${side}">${paneHeader(side,label)}<div class="cad-viewer" data-cad-viewer data-repo="${escape(repo.name)}" data-ref="${data[side].oid}" data-path="${escape(data.path)}"></div></section>`;
    const isModel=/\.(sldasm|sldprt|step|stp|stl)$/i.test(data.path),selectedChange=data.changes.find(change=>change.path===data.path);
    const modelHeader=`<div class="compare-model-heading"><h2>${escape(data.path||'文件比较')}</h2><div>${selectedChange?`<span class="change-badge change-${escape(selectedChange.status)}">${escape(labels[selectedChange.status])}</span>`:'<span class="label">原文件未改</span>'}${isModel?'<button class="button primary" data-compare-load>加载两个预览</button><label><input type="checkbox" data-compare-sync checked> 同步视角</label><label><input type="checkbox" data-compare-highlight checked> 突出变化</label><label><input type="checkbox" data-compare-focus disabled> 只看原图变化零件</label>':''}</div></div>`;
    const previewMarkup=isModel?`<div class="compare-panes">${pane('base','修改前')}${pane('head','修改后')}</div>`:`<div class="compare-panes compare-text-panes">${['base','head'].map((side,index)=>`<section class="compare-pane" data-side="${side}">${paneHeader(side,index?'修改后':'修改前')}<div class="compare-text-content" role="status">正在读取此版本的文件内容…</div></section>`).join('')}</div>`;
    result.removeAttribute('role');result.innerHTML=`${data.same?'<p class="version-banner">同一提交</p>':''}<div class="compare-layout"><aside class="compare-navigation" aria-label="版本比较文件导航"></aside><div class="compare-main"><div class="compare-storage panel"><div><strong>${cad.filter(change=>change.kind!=='exchange').length}</strong><span>个 CAD 文件变化</span></div><div><strong>${bytes(data.storage.newNativeBytes)}</strong><span>原图新增内容</span></div><div><strong>${bytes(data.storage.newPreviewBytes)}</strong><span>预览新增内容</span></div><div><strong>${bytes(data.storage.reusedContentBytes)}</strong><span>复用已有内容</span></div></div>${modelHeader}${data.path?previewMarkup:'<div class="panel empty">请选择文件</div>'}</div></div>`;
    mountComparisonNavigation(container.querySelector('.compare-navigation'),{repo,data,request,signal:state.abort.signal});
    if(!isModel&&data.path){await Promise.all(['base','head'].map(async side=>{const holder=container.querySelector(`[data-side="${side}"] .compare-text-content`);try{const info=await request('browse?'+new URLSearchParams({ref:data[side].oid,path:data.path}));if(active!==state)return;holder.removeAttribute('role');if(info.missing){holder.innerHTML='<p class="compare-file-unavailable">此版本中不存在这个文件。</p>';}else if(!info.file){holder.innerHTML='<p class="compare-file-unavailable">此路径在这个版本中为目录。</p>';}else if(info.file.binary){holder.innerHTML=`<div class="compare-file-unavailable"><p>二进制文件 · ${bytes(info.file.size)}</p><p>此文件没有网页内容预览。</p><a class="button" href="${escape(sourceLink(side))}">查看原文件版本</a></div>`;}else{holder.innerHTML=`<pre class="compare-source-code" tabindex="0" aria-label="${side==='base'?'修改前':'修改后'}文件内容"><code>${escape(info.file.text)}</code></pre>`;}}catch(error){if(active===state)holder.textContent=error.message;}}));}
    if(isModel){const panes=[...container.querySelectorAll('[data-side]')],loaded=new Map();
      const highlights=()=>{const enabled=container.querySelector('[data-compare-highlight]')?.checked;for(const [side,preview] of loaded){const changes=data.components.length?data.components:data.changes;window.GitpolarPreview.highlight(preview,changes.map(change=>({...change,id:change.id||change.path})),side,enabled);}};
      let linked=false;
      for(const paneElement of panes){const side=paneElement.dataset.side,viewer=paneElement.querySelector('[data-cad-viewer]');viewer.addEventListener('preview-ready',event=>{if(active!==state)return;loaded.set(side,event.detail);highlights();if(loaded.size===2&&!linked){linked=true;window.GitpolarPreview.link(loaded.get('base'),loaded.get('head'),()=>container.querySelector('[data-compare-sync]').checked);container.querySelector('[data-compare-focus]').disabled=false;}});await window.GitpolarPreview.mount(viewer,{meta:data.previews[side]});}
      container.querySelector('[data-compare-load]')?.addEventListener('click',()=>{for(const paneElement of panes){const button=paneElement.querySelector('[data-load]');if(button&&!button.hidden&&!button.disabled)button.click();}});
      container.querySelector('[data-compare-highlight]')?.addEventListener('change',highlights);
      container.querySelector('[data-compare-focus]')?.addEventListener('change',event=>{if(loaded.size!==2)return;const success=window.GitpolarPreview.focusChanges(loaded.get('base'),loaded.get('head'),data.components.length?data.components:data.changes,event.target.checked);if(!success)event.target.checked=false;});
      container.querySelector('[data-compare-sync]')?.addEventListener('change',()=>{if(loaded.size===2&&container.querySelector('[data-compare-sync]').checked){const a=loaded.get('base'),b=loaded.get('head');b.camera.position.copy(a.camera.position);b.camera.up.copy(a.camera.up);b.controls.target.copy(a.controls.target);b.controls.update();}});
    }
    if(active===state)container.dataset.state='ready';
  } catch(error){if(active===state&&error.name!=='AbortError'){result.innerHTML=`<p class="field-error" role="alert">${escape(error.message)}</p>`;container.dataset.state='error';}}
}
window.GitpolarComparison={mount,dispose};
