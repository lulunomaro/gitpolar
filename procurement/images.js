export const MAX_IMAGES_PER_SLOT = 10;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export function isImageFile(file) {
  if (!file) return false;
  const type = String(file.type || '').toLowerCase();
  if (type === 'image/svg+xml') return false;
  if (type.startsWith('image/')) return true;
  return IMAGE_EXT_RE.test(String(file.name || ''));
}

export function extractClipboardImages(clipboardData, targetEl) {
  if (!clipboardData) return [];
  const inDropzone = Boolean(targetEl?.closest?.('[data-image-dropzone]'));
  const inTextControl = Boolean(
    targetEl?.matches?.('input:not([type=file]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea') ||
    targetEl?.isContentEditable
  );
  if (inTextControl && !inDropzone) {
    const plain = String(clipboardData.getData?.('text/plain') || '');
    if (plain.length > 0) return [];
  }
  const files = [];
  if (clipboardData.items?.length) {
    for (const item of clipboardData.items) {
      if (item.kind !== 'file') continue;
      const f = item.getAsFile?.();
      if (f && isImageFile(f)) files.push(f);
    }
  }
  if (!files.length && clipboardData.files?.length) {
    for (const f of clipboardData.files) {
      if (isImageFile(f)) files.push(f);
    }
  }
  return files;
}

function shanghaiStamp() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${byType.year}${byType.month}${byType.day}_${byType.hour}${byType.minute}${byType.second}`;
}

async function bmpToPngBlob(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('无法转换 BMP 图片。'))), 'image/png');
    });
  } finally {
    bitmap.close?.();
  }
}

export async function prepareImageUploadFile(file, index = 0) {
  if (!isImageFile(file)) {
    throw new Error(`「${file?.name || '文件'}」不是支持的 PNG / JPG / WebP / GIF 图片。`);
  }
  if (!file.size || file.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片「${file.name || '截图'}」大小须为 1 字节～16 MiB。`);
  }
  let blob = file;
  let mime = String(file.type || '').toLowerCase();
  let rawName = String(file.name || '').trim();
  if (mime === 'image/bmp' || /\.bmp$/i.test(rawName)) {
    blob = await bmpToPngBlob(file);
    mime = 'image/png';
    rawName = rawName.replace(/\.bmp$/i, '.png') || 'screenshot.png';
  }
  const extFromMime = MIME_TO_EXT[mime] || '.png';
  const genericName = !rawName || /^(?:image|clipboard|blob|pasted)(?:\.[a-z0-9]+)?$/i.test(rawName);
  let name;
  if (genericName) {
    const suffix = index > 0 ? `_${index + 1}` : '';
    name = `截图_${shanghaiStamp()}${suffix}${extFromMime}`;
  } else if (/\.(png|jpe?g|webp|gif)$/i.test(rawName)) {
    name = rawName;
  } else {
    name = rawName.replace(/\.[^.]+$/, '') + extFromMime;
  }
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片「${name}」超过 16 MiB 上限。`);
  }
  return { blob, name };
}

export function renderImageUploader({
  scope,
  images = [],
  max = MAX_IMAGES_PER_SLOT,
  compact = false,
  title = '',
  hint = '',
  esc,
  icon,
  fileUrl,
}) {
  const readyCount = images.filter(img => !img.uploading).length;
  const heading = title || (compact ? '整单补充图片（选填）' : '上传参考图片 / 截图（选填）');
  const subtitle = hint || (compact
    ? '可在此区 Ctrl+V 粘贴整单截图或选择图片（最多 10 张）'
    : '支持 Ctrl+C / Ctrl+V 直接粘贴截图、拖拽图片或选择文件（PNG/JPG/WebP/GIF，最多 10 张，单张 ≤ 16 MiB）');
  const cards = images.length
    ? `<div class="pc-img-grid">${images.map((img, idx) => {
        const src = img.previewUrl || (img.id ? fileUrl(img.id) : '');
        const label = img.name || `图片 ${idx + 1}`;
        return `<div class="pc-img-card${img.uploading ? ' is-uploading' : ''}" data-img-key="${esc(img._localId || img.id || idx)}">
          <button type="button" class="pc-img-thumb-btn" data-do="view-upload-image" data-scope="${esc(scope)}" data-index="${idx}" title="点击查看大图：${esc(label)}"${img.uploading ? ' disabled' : ''}>
            ${src ? `<img src="${esc(src)}" alt="${esc(label)}" loading="lazy">` : ''}
            ${img.uploading ? '<span class="pc-img-state">上传中…</span>' : ''}
          </button>
          <div class="pc-img-card-foot">
            <span class="pc-img-name" title="${esc(label)}">${esc(label)}</span>
            <button type="button" class="text-btn danger-text" data-do="remove-upload-image" data-scope="${esc(scope)}" data-index="${idx}" aria-label="移除 ${esc(label)}">移除</button>
          </div>
        </div>`;
      }).join('')}</div>`
    : '';
  return `<div class="pc-img-uploader${compact ? ' is-compact' : ''}" data-image-scope="${esc(scope)}" data-image-dropzone tabindex="0">
    <div class="pc-img-drop-bar">
      <div class="pc-img-drop-copy">
        ${icon('image')}
        <div>
          <strong>${esc(heading)}</strong>
          <small>${esc(subtitle)}</small>
        </div>
      </div>
      <div class="buttons">
        <button type="button" class="btn compact" data-do="pick-images" data-scope="${esc(scope)}">${icon('upload')}选择图片</button>
        <span class="counter" title="已上传图片数">${readyCount}/${max}</span>
      </div>
      <input type="file" class="pc-img-file-input" data-image-input="${esc(scope)}" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp" multiple hidden>
    </div>
    ${cards}
  </div>`;
}

export function buildInspectorImageEntries({ item, parentReq, fileUrl }) {
  const entries = [];
  const seen = new Set();
  for (const img of (item?.images || [])) {
    if (!img?.id || seen.has(img.id)) continue;
    seen.add(img.id);
    entries.push({
      id: img.id,
      name: img.name || '参考图片',
      url: fileUrl(img.id),
      downloadUrl: `${fileUrl(img.id)}?download=1`,
      tag: '物料附图',
      group: 'item',
    });
  }
  const reqImages = parentReq?.images || item?.requestImages || [];
  for (const img of reqImages) {
    if (!img?.id || seen.has(img.id)) continue;
    seen.add(img.id);
    entries.push({
      id: img.id,
      name: img.name || '采购单附图',
      url: fileUrl(img.id),
      downloadUrl: `${fileUrl(img.id)}?download=1`,
      tag: '采购单附图',
      group: 'request',
    });
  }
  const receiptObj = parentReq?.itemReceipts?.[item?.id];
  const receiptId = receiptObj?.receiptId || item?.receiptId;
  const hasPhoto = item?.hasReceiptPhoto ?? receiptObj?.hasPhoto ?? false;
  if (receiptId && hasPhoto) {
    const url = `/api/warehouse/receipts/${encodeURIComponent(receiptId)}/photo`;
    entries.push({
      id: `receipt:${receiptId}`,
      name: `${item?.name || '物料'} · 入库实拍`,
      url,
      downloadUrl: url,
      tag: '入库实拍',
      group: 'receipt',
    });
  }
  return entries;
}

export function renderInlinePhotoStage(entries, activeIndex, { esc, icon, targetAttr = 'data-inline-img' }) {
  if (!entries.length) return '';
  const idx = Math.max(0, Math.min(activeIndex, entries.length - 1));
  const cur = entries[idx];
  const thumbs = entries.length > 1
    ? `<div class="pc-inline-photo-strip">${entries.map((entry, i) => `
        <button type="button" class="pc-inline-strip-btn${i === idx ? ' active' : ''}" ${targetAttr}-pick="${i}" title="${esc(entry.name)}">
          <img src="${esc(entry.url)}" alt="${esc(entry.name)}" loading="lazy">
          <span>${esc(entry.tag)}</span>
        </button>`).join('')}</div>`
    : '';
  return `<div class="pc-inline-photo-wrap">
    <button type="button" class="pc-inline-photo-main" ${targetAttr}-zoom="${idx}" title="点击放大查看：${esc(cur.name)}">
      <img class="pc-inline-photo" src="${esc(cur.url)}" alt="${esc(cur.name)}">
      <span class="pc-inline-photo-tag">${esc(cur.tag)}${entries.length > 1 ? ` · ${idx + 1}/${entries.length}` : ''}</span>
    </button>
    <div class="pc-inline-photo-bar">
      <span class="pc-img-name" title="${esc(cur.name)}">${esc(cur.name)}</span>
      <div class="buttons">
        <button type="button" class="btn compact" ${targetAttr}-zoom="${idx}">${icon('fit')}查看大图</button>
        <a class="btn compact" href="${esc(cur.downloadUrl)}" download>下载原图</a>
      </div>
    </div>
    ${thumbs}
  </div>`;
}

export function renderSideImageGallery(entries, { esc, icon, title = '上传图片 / 附图', zoomAttr = 'data-gallery-zoom' }) {
  if (!entries.length) return '';
  return `<div class="pc-side-gallery">
    <div class="pc-side-gallery-head">
      <strong>${icon('image')}${esc(title)} <span class="counter">${entries.length}</span></strong>
      <small>点击缩略图查看大图</small>
    </div>
    <div class="pc-side-gallery-grid">
      ${entries.map((entry, i) => `<div class="pc-side-gallery-item">
        <button type="button" class="pc-side-gallery-thumb" ${zoomAttr}="${i}" title="查看大图：${esc(entry.name)}">
          <img src="${esc(entry.url)}" alt="${esc(entry.name)}" loading="lazy">
          <span class="pc-thumb-corner">${esc(entry.tag)}</span>
        </button>
        <div class="pc-side-gallery-foot">
          <span class="pc-img-name" title="${esc(entry.name)}">${esc(entry.name)}</span>
          <a class="text-btn" href="${esc(entry.downloadUrl)}" download>下载</a>
        </div>
      </div>`).join('')}
    </div>
  </div>`;
}
