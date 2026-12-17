import { icons } from '/ui/icons.js';
for (const node of document.querySelectorAll('[data-glyph]')) {
  const [h,w,path]=icons[node.dataset.glyph] || icons.info;
  node.innerHTML='<svg aria-hidden="true" width="16" height="16" viewBox="0 0 '+w+' '+h+'">'+path+'</svg>';
}
{
  const [h,w,path]=icons['arrow-up-right'] || icons['arrow-right'];
  const arrowSvg='<svg aria-hidden="true" width="14" height="14" viewBox="0 0 '+w+' '+h+'">'+path+'</svg>';
  for (const node of document.querySelectorAll('.out-arrow')) node.innerHTML=arrowSvg;
}
const search=document.getElementById('link-search');
const categories=document.querySelector('.category-list');
const aside=categories.closest('aside');
const sections=[...document.querySelectorAll('.link-group')];
const buttons=new Map([...categories.querySelectorAll('button[data-group]')].map(b=>[b.dataset.group,b]));
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
let active='all', inFlight=false, settledY=null, settleTimer=0, spyFrame=0, focusTimer=0;

function setActive(group) {
  if (active===group) return;
  active=group;
  for (const [id,option] of buttons) option.setAttribute('aria-pressed',String(id===group));
  const current=buttons.get(group);
  if (current && aside && aside.scrollHeight>aside.clientHeight) {
    const top=current.offsetTop, bottom=top+current.offsetHeight;
    if (top<aside.scrollTop) aside.scrollTop=top;
    else if (bottom>aside.scrollTop+aside.clientHeight) aside.scrollTop=bottom-aside.clientHeight;
  }
}

function highlightSection(target) {
  clearTimeout(focusTimer);
  for (const section of sections) delete section.dataset.focus;
  if (!target) return;
  target.dataset.focus='true';
  focusTimer=setTimeout(()=>{ delete target.dataset.focus; },950);
}

function filter() {
  const terms=search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let matches=0;
  for (const section of sections) {
    let count=0;
    for (const row of section.querySelectorAll('li')) {
      const text=(row.textContent+' '+row.dataset.alias).toLowerCase();
      row.hidden=!terms.every(term=>text.includes(term));
      if (!row.hidden) count++;
    }
    section.hidden=!count;
    section.querySelector('.tool-count').textContent=count;
    const btn=buttons.get(section.id);
    if (btn) {
      btn.querySelector('.tool-count').textContent=count;
      if (count===0) btn.dataset.empty='true';
      else delete btn.dataset.empty;
    }
    matches+=count;
  }
  const allBtn=buttons.get('all');
  if (allBtn) allBtn.querySelector('.tool-count').textContent=matches;
  document.getElementById('no-links').hidden=matches!==0;
}

function updateSpy() {
  spyFrame=0;
  if (inFlight) return;
  if (settledY!==null) {
    if (Math.abs(window.scrollY-settledY)<=8) return;
    settledY=null;
  }
  const visible=sections.filter(s=>!s.hidden);
  if (!visible.length || window.scrollY<=24) { setActive('all'); return; }
  if (window.innerHeight+window.scrollY>=document.documentElement.scrollHeight-6) {
    setActive(visible.at(-1).id);
    return;
  }
  let current=visible[0].id;
  for (const section of visible) {
    if (section.getBoundingClientRect().top<=96) current=section.id;
    else break;
  }
  setActive(current);
}

function unlockManual() {
  clearTimeout(settleTimer);
  inFlight=false;
  settledY=null;
}
window.addEventListener('wheel',unlockManual,{passive:true});
window.addEventListener('touchmove',unlockManual,{passive:true});
window.addEventListener('keydown',event=>{
  if (['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)) unlockManual();
});
window.addEventListener('scroll',()=>{
  if (inFlight) {
    clearTimeout(settleTimer);
    settleTimer=setTimeout(()=>{ inFlight=false; settledY=window.scrollY; },140);
    return;
  }
  if (!spyFrame) spyFrame=requestAnimationFrame(updateSpy);
},{passive:true});

categories.onclick=event=>{
  const button=event.target.closest('[data-group]');
  if (!button) return;
  const group=button.dataset.group;
  const behavior=reducedMotion.matches?'auto':'smooth';
  clearTimeout(settleTimer);
  inFlight=true;
  settledY=window.scrollY;
  settleTimer=setTimeout(()=>{ inFlight=false; settledY=window.scrollY; },220);
  if (group==='all') {
    highlightSection(null);
    setActive('all');
    window.scrollTo({top:0,behavior});
    return;
  }
  const target=document.getElementById(group);
  if (!target) return;
  if (target.hidden && search.value) {
    search.value='';
    filter();
  }
  setActive(group);
  highlightSection(target);
  target.scrollIntoView({behavior,block:'start'});
};

search.oninput=()=>{
  unlockManual();
  filter();
  updateSpy();
};
