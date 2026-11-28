import { $, button, el, media, sizeText } from './ui.js';

// Only add a second transfer on a direct LAN entry. The relay keeps its own bandwidth policy.
export function uploadSlots(host) {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.local') || !/[.:]/.test(host)) return 2;
  if (/^\[(?:f[cd]|fe[89ab])/i.test(host)) return 2;
  const encoded = /(?:^|\.)(\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3})\.sslip\.io$/.exec(host);
  const address = encoded ? encoded[1].replaceAll('-', '.') : host;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return 1;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ? 2 : 1;
}

function transfer(endpoint, file, signal, onProgress) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', endpoint + '?' + new URLSearchParams({ name: file.name }));
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = event => onProgress(Math.min(file.size, event.loaded));
    xhr.onload = () => {
      if (xhr.status === 201 && xhr.response?.id) return resolve(xhr.response.id);
      const message = xhr.response?.error || `上传失败（HTTP ${xhr.status}）`;
      reject(Object.assign(new Error(message), { status: xhr.status }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('网络中断，请检查连接。'), { status: 0 }));
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(file);
  });
}

function retryDelay(signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 1000 + Math.random() * 500);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function photoQueue(endpoint) {
  const rows = [], list = $('queue'), meter = $('upload-progress'), pause = $('pause-upload');
  const thumbnails = new Map();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const row = thumbnails.get(target);
      if (!isIntersecting || !row) continue;
      row.url = URL.createObjectURL(row.file);
      target.src = row.url;
      observer.unobserve(target);
      thumbnails.delete(target);
    }
  }, { root: list, rootMargin: '80px 0px' });
  let run = null, locked = false, frame = 0, attempted = false;
  const dirty = new Set();
  function render() {
    cancelAnimationFrame(frame);
    frame = 0;
    let total = 0, loaded = 0, ready = 0;
    for (const row of rows) {
      total += row.file.size;
      loaded += row.loaded;
      if (row.id) ready++;
    }
    for (const row of dirty) {
      row.item.dataset.state = row.phase;
      row.label.textContent = row.text;
    }
    dirty.clear();
    $('queue-tools').hidden = !rows.length;
    const count = attempted ? `已就绪 ${ready} / ${rows.length} 张` : `已选 ${rows.length} 张`;
    if ($('queue-count').textContent !== count) $('queue-count').textContent = count;
    $('queue-bytes').textContent = attempted ? `${sizeText(loaded)} / ${sizeText(total)}` : sizeText(total);
    meter.hidden = !attempted;
    meter.max = total || 1;
    meter.value = loaded;
    pause.hidden = !run;
    pause.disabled = !run || run.signal.aborted;
    $('clear-queue').hidden = locked;
  }
  function update(row, phase, text, loaded = row.loaded) {
    Object.assign(row, { phase, text, loaded });
    dirty.add(row);
    if (!frame) frame = requestAnimationFrame(render);
  }
  function dispose(row) {
    observer.unobserve(row.image);
    thumbnails.delete(row.image);
    dirty.delete(row);
    if (row.url) URL.revokeObjectURL(row.url);
    row.item.remove();
  }
  function clear() {
    rows.splice(0).forEach(dispose);
    attempted = false;
    render();
  }
  function add(files) {
    if (locked) return '';
    const errors = [], names = new Set(rows.map(r => r.file.name.trim().normalize('NFC').toLowerCase()));
    const group = document.createDocumentFragment();
    for (const file of files) {
      const name = file.name.trim().normalize('NFC').toLowerCase();
      if (!/\.(?:jpe?g|png|webp|gif)$/.test(name) || file.size > 64 * 1024 ** 2 || !file.size) {
        errors.push(`${file.name} 的格式或大小不符`); continue;
      }
      if (names.has(name)) { errors.push(`已选过 ${file.name}`); continue; }
      if (rows.length >= 200) { errors.push('一次最多投稿 200 张'); break; }
      names.add(name);
      const item = el('div', 'queue-row'), image = media('', '', true), label = el('small', '', sizeText(file.size));
      const title = el('strong', '', file.name);
      title.title = file.name;
      const row = { file, item, image, label, id: '', phase: 'waiting', loaded: 0 };
      const remove = button('', () => {
        if (locked) return;
        rows.splice(rows.indexOf(row), 1);
        dispose(row);
        render();
      }, 'tool', 'close');
      remove.ariaLabel = '移除 ' + file.name;
      row.remove = remove;
      item.append(image, title, label, remove);
      group.append(item);
      rows.push(row);
      thumbnails.set(image, row);
      observer.observe(image);
    }
    list.append(group);
    render();
    return errors.slice(0, 3).join('；');
  }
  function lock(value) {
    locked = value;
    for (const row of rows) row.remove.disabled = value;
    render();
  }
  pause.onclick = () => { run?.abort(); render(); };
  $('clear-queue').onclick = () => { if (!locked) clear(); };
  async function send() {
    const controller = new AbortController(), signal = controller.signal;
    run = controller;
    attempted = true;
    const pending = rows.filter(row => !row.id);
    for (const row of pending) update(row, 'waiting', '待上传', 0);
    let index = 0, stopScheduling = false;
    render();
    async function worker() {
      while (!signal.aborted && !stopScheduling && index < pending.length) {
        const row = pending[index++];
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            if (attempt) await retryDelay(signal);
            update(row, 'sending', '上传中…', 0);
            row.id = await transfer(endpoint, row.file, signal, bytes => {
              const processing = bytes === row.file.size;
              update(row, processing ? 'processing' : 'sending', processing ? '生成预览…' : `上传 ${Math.floor(100 * bytes / row.file.size)}%`, bytes);
            });
            update(row, 'ready', '已就绪', row.file.size);
            break;
          } catch (err) {
            if (signal.aborted) { update(row, 'waiting', '等待继续', 0); break; }
            const temporary = [0, 408, 429, 502, 503, 504].includes(err.status);
            if (temporary && attempt === 0) { update(row, 'retrying', '稍后自动重试…', 0); continue; }
            update(row, 'failed', err.message, 0);
            if (temporary || err.status === 401 || err.status === 403) stopScheduling = true;
            break;
          }
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(uploadSlots(location.hostname), pending.length) }, worker));
      const failed = rows.filter(row => row.phase === 'failed').length;
      return { paused: signal.aborted, failed, ids: rows.map(row => row.id) };
    } finally { run = null; render(); }
  }
  return { add, clear, lock, send, get length() { return rows.length; } };
}
