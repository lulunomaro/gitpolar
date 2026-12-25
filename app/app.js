import { copyWithFeedback } from '../ui/core/clipboard.js';

const $ = selector => document.querySelector(selector);
const state = { sha256: '' };
const formatBytes = bytes => {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB']; let value = bytes; let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value.toFixed(index ? 1 : 0)} ${units[index]}`;
};
async function loadRelease() {
  const response = await fetch('/api/app/android/latest', { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const release = await response.json();
  state.sha256 = release.sha256;
  $('#version').textContent = `v${release.versionName}`;
  $('#size').textContent = formatBytes(release.sizeBytes);
  $('#sha-short').textContent = `${release.sha256.slice(0, 12)}…${release.sha256.slice(-8)}`;
  $('#published').textContent = release.publishedAt ? new Date(release.publishedAt).toLocaleString('zh-CN') : '已发布';
  $('#download').href = release.apkUrl || '/api/app/android/download';
  $('#status').textContent = '签名包已准备好，下载后可在系统设置中允许安装未知来源应用。';
  $('#hash-state').textContent = 'SHA-256';
  if (release.mandatory) $('#mandatory').hidden = false;
  const notes = Array.isArray(release.releaseNotes) ? release.releaseNotes : [String(release.releaseNotes || '优化工作台体验与稳定性。')];
  $('#notes').textContent = notes.join('\n');
}
$('#copy-sha').addEventListener('click', async event => {
  if (!state.sha256) return;
  const buttonEl = event.currentTarget;
  await copyWithFeedback(state.sha256, {
    buttonEl,
    doneText: '已复制 SHA-256',
    durationMs: 1800,
    onFailure() {
      $('#status').textContent = `SHA-256：${state.sha256}`;
    },
  });
});
loadRelease().catch(error => { $('#status').textContent = '暂时无法读取发布信息，请稍后重试。'; $('#notes').textContent = error.message; });
