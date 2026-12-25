import { writeClipboardText, copyWithFeedback } from '../../ui/core/clipboard.js';
import { esc, icon } from './format.js';
import { $, state, getModal, getModalContent, toast, setDialogCloser } from './state.js';

let modalClearTimer = null;

export function openDialog(kind, record, title, body, saveLabel = '', { danger = false, focus = '' } = {}) {
  const modal = getModal();
  const modalContent = getModalContent();
  if (!modal || !modalContent) return;
  clearTimeout(modalClearTimer);
  const opener = modal.open ? state.dialog?.opener : (globalThis.document?.activeElement ?? null);
  state.dialog = { kind, record, opener };
  const cancel = saveLabel ? '取消' : '关闭';
  modalContent.innerHTML = `<form id="action-form" autocomplete="off">
    <div class="dialog-heading"><h2 id="modal-title" tabindex="-1">${esc(title)}</h2><button type="button" class="icon-button" data-dialog="close" aria-label="关闭对话框">${icon('x')}</button></div>
    <div class="dialog-body">${body}<p class="form-error" id="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions"><button type="button" id="dialog-cancel" class="button" data-dialog="close">${cancel}</button>
    ${saveLabel ? `<button type="submit" class="button ${danger ? 'danger' : 'primary'}" id="dialog-submit">${saveLabel}</button>` : ''}</div></form>`;
  if (!modal.open) modal.showModal();
  $(focus || '#modal-title', modalContent)?.focus({ preventScroll: true });
}

export function closeDialog() {
  const modal = getModal();
  const modalContent = getModalContent();
  const opener = state.dialog?.opener;
  state.dialog = null;
  if (modal?.open) modal.close();
  clearTimeout(modalClearTimer);
  modalClearTimer = setTimeout(() => {
    if (modal && !modal.open && modalContent) modalContent.replaceChildren();
  }, 240);
  if (opener?.isConnected) opener.focus({ preventScroll: true });
}

export function showAdminCopyFeedback(anchorEl, message) {
  const modal = getModal();
  if (modal?.open && anchorEl) {
    let feedback = $('.copy-feedback', modal);
    if (!feedback) {
      feedback = document.createElement('p');
      feedback.className = 'copy-feedback';
      feedback.setAttribute('role', 'status');
      anchorEl.after(feedback);
    }
    feedback.textContent = message;
  } else {
    toast(message);
  }
}

export async function copyLine(button) {
  const line = button.closest('.code-line');
  const code = line?.querySelector('code');
  if (!code) return;
  const modal = getModal();
  const host = modal?.open ? modal : null;
  const copied = await writeClipboardText(code.textContent, { host });
  let message;
  if (copied) {
    message = '已复制到剪贴板。';
  } else {
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    message = '已选中文本，请按 Ctrl+C 复制。';
  }
  showAdminCopyFeedback(line, message);
}

export async function copyPreBlock(button) {
  const block = button.closest('.clone-block');
  const pre = block?.querySelector('pre');
  if (!pre) return;
  const modal = getModal();
  const host = modal?.open ? modal : null;
  const copied = await copyWithFeedback(pre.textContent, {
    buttonEl: button,
    host,
    doneHtml: `${icon('check-circle')}已复制`,
    copiedClass: '',
    durationMs: 1600,
  });
  showAdminCopyFeedback(pre, copied ? '客户端配置已复制到剪贴板。' : '复制受限，请手动选中复制。');
}

setDialogCloser(closeDialog);
