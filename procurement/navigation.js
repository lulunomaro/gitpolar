import { selectTabLink } from '/ui/navigation.js';

// 顶栏严格按「提交采购 → 发起CNC → 流程进度 → 审批待办 → 拍照入库 → 采购工作台 → 回收站 → 权限设置」线性排列。
const tabs = [
  ['submit', 'plus', '发起采购'],
  ['cnc', 'cube', '发起CNC'],
  ['progress', 'truck', '流程进度'],
  ['inbox', 'clock', '我的待办'],
  ['warehouse', 'stock', '入库管理'],
  ['requests', 'list', '采购工作台'],
  ['trash', 'trash', '回收站'],
  ['permissions', 'team', '负责人设置'],
];

export const procurementIcon = id => `<svg class="ico" aria-hidden="true"><use href="/procurement/icons.svg#${id}"></use></svg>`;

export function mountProcurementTabs(nav, inWarehouse = false) {
  nav.innerHTML = tabs.map(([key, symbol, label]) => {
    const href = key === 'warehouse' ? '/warehouse/' : (inWarehouse ? '/procurement/' : '') + '#' + key;
    const count = ['submit', 'cnc', 'inbox', 'trash'].includes(key) ? ' <span class="counter" hidden></span>' : '';
    return `<a href="${href}" data-tab="${key}">${procurementIcon(symbol)}${label}${count}</a>`;
  }).join('');
  const link = key => nav.querySelector(`[data-tab="${key}"]`);
  const pending = link('inbox').querySelector('.counter');
  const cart = link('submit').querySelector('.counter');
  const cncCart = link('cnc').querySelector('.counter');
  const trash = link('trash').querySelector('.counter');
  const setBadge = (el, value) => {
    if (!el) return;
    const n = Number(value || 0);
    el.textContent = String(n);
    el.hidden = n <= 0;
  };
  return {
    update(access) {
      const permLink = link('permissions');
      const warehouseLink = link('warehouse');
      if (warehouseLink) warehouseLink.hidden = Boolean(access.user?.agency);
      permLink.hidden = !(access.manageDuties || access.cainiaoManager || access.procurementChief || access.cncManager);
      if (!access.manageDuties && access.cainiaoManager) {
        permLink.innerHTML = `${procurementIcon('truck')}菜鸟驿站同步`;
      } else if (!access.manageDuties && (access.procurementChief || access.cncManager)) {
        permLink.innerHTML = `${procurementIcon('team')}负责人与通知`;
      } else {
        permLink.innerHTML = `${procurementIcon('team')}负责人设置`;
      }
      setBadge(pending, access.pendingCount);
      setBadge(trash, access.trashCount);
      nav.hidden = false;
    },
    select(key) {
      const tab = tabs.find(([name]) => name === key);
      selectTabLink(nav, tab ? link(tab[0]) : null);
      return tab?.[2];
    },
    setPendingCount(count) { setBadge(pending, count); },
    setCartCount(count) { setBadge(cart, count); },
    setCncCartCount(count) { setBadge(cncCart, count); },
    setTrashCount(count) { setBadge(trash, count); },
  };
}

export const cartStorageKey = ({namespace, user}) => `gitpolar.procurement.cart.v1:${namespace}:${user.id}:${user.username}`;

export function readStoredCart(key) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if (Array.isArray(saved?.drafts?.local?.items) && Array.isArray(saved.drafts[saved.active]?.items)) return saved;
  } catch { /* 浏览器限制存储时仍可在当前采购页使用待提交清单。 */ }
  return null;
}
