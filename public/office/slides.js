class GitpolarSlides extends HTMLElement {
  connectedCallback() {
    if (this.run) return;
    this.classList.add('gp-slides');
    this.tabIndex = 0;
    this.innerHTML =
      '<div class="gp-slide-controls"><button type="button" data-prev aria-label="上一页">‹ 上一页</button><label>第 <input type="number" min="1" value="1" aria-label="页码"> 页</label><span data-total></span><button type="button" data-next aria-label="下一页">下一页 ›</button><button type="button" data-full>全屏</button><a data-link hidden>单独打开</a></div><div class="gp-stage"><p role="status">正在生成幻灯片预览…</p><img hidden alt=""></div>';
    const q = (selector) => this.querySelector(selector),
      status = q('[role=status]'),
      img = q('img'),
      prev = q('[data-prev]'),
      next = q('[data-next]'),
      jump = q('input');
    const { repo, ref, path } = this.dataset,
      args = new URLSearchParams({ ref, path });
    const base = '/api/repos/' + encodeURIComponent(repo) + '/office/';
    let page = 1,
      total = 0;
    const abort = new AbortController();
    this.run = abort;
    const open = new URLSearchParams({ repo, ref, path });
    const link = q('[data-link]');
    link.href = '/office/?' + open;
    link.hidden = location.pathname.startsWith('/office');
    const show = (n) => {
      if (!total) return;
      page = Math.min(total, Math.max(1, Number(n) || 1));
      jump.value = page;
      prev.disabled = page === 1;
      next.disabled = page === total;
      status.hidden = false;
      status.textContent = '正在载入第 ' + page + ' 页…';
      img.hidden = true;
      img.alt = path + ' · 第 ' + page + ' 页';
      img.src = base + 'slide?' + args + '&page=' + page;
    };
    prev.disabled = next.disabled = jump.disabled = true;
    img.onload = () => {
      img.hidden = false;
      status.hidden = true;
    };
    img.onerror = () => {
      status.hidden = false;
      status.textContent = '本页预览未能载入。请重新选择页码重试。';
    };
    prev.onclick = () => show(page - 1);
    next.onclick = () => show(page + 1);
    jump.onchange = () => show(jump.value);
    q('[data-full]').onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (this.requestFullscreen) this.requestFullscreen().catch(() => location.assign(link.href));
      else location.assign(link.href);
    };
    this.onkeydown = (e) => {
      if (e.target === jump) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        show(page + (e.key === 'ArrowRight' ? 1 : -1));
      }
    };
    (async () => {
      while (!abort.signal.aborted) {
        const r = await fetch(base + 'preview?' + args, { signal: abort.signal });
        const data = await r.json();
        if (!r.ok) throw Error(data.error || '预览失败。');
        if (r.status === 202) {
          await new Promise((resolve) => setTimeout(resolve, 1400));
          continue;
        }
        total = data.pages;
        jump.max = total;
        jump.disabled = false;
        q('[data-total]').textContent = '共 ' + total + ' 页';
        show(1);
        return;
      }
    })().catch((e) => {
      if (!abort.signal.aborted) status.textContent = e.message;
    });
  }
  disconnectedCallback() {
    this.run?.abort();
    this.run = null;
  }
}
if (!customElements.get('gitpolar-slides')) customElements.define('gitpolar-slides', GitpolarSlides);
