export function mountTeamLeaders(root, {meta, initialTeam, memberLabel, onSave, onRemove}) {
  root.innerHTML = `<form id="leader-form" class="leader-form">
    <label class="field"><span>车组</span><select name="teamId" required><option value="">选择车组</option></select></label>
    <div class="field leader-field"><label for="leader-search">负责人</label>
      <div class="leader-combo"><input id="leader-search" type="text" role="combobox" autocomplete="off"
        aria-autocomplete="list" aria-controls="leader-options" aria-expanded="false" placeholder="按姓名、部门或账号搜索">
        <div id="leader-options" role="listbox" aria-label="可选负责人" hidden></div></div>
    </div>
    <div class="leader-form-actions"><button type="submit" class="btn primary">添加</button>
      <button type="button" class="btn" data-cancel hidden>取消</button></div>
  </form>
  <div class="table-wrap"><table class="leader-list" aria-label="车组负责人名单">
    <thead><tr><th scope="col">车组</th><th scope="col">负责人</th><th scope="col">操作</th></tr></thead><tbody></tbody>
  </table></div>`;
  const form = root.querySelector('form'), team = form.elements.teamId;
  const search = root.querySelector('[role=combobox]'), options = root.querySelector('[role=listbox]');
  const submit = form.querySelector('[type=submit]'), cancel = form.querySelector('[data-cancel]');
  const rows = root.querySelector('tbody');
  const people = new Map(meta.users.map(user => [user.id,{...user,label:memberLabel(user)}]));
  const leads = meta.assignments.filter(a => a.role === 'lead');
  let editing = null, selected = null, active = -1;

  for (const t of meta.teams) team.add(new Option(t.name,t.id));
  team.value = initialTeam || '';

  function updateActions() {
    search.disabled = !team.value;
    submit.disabled = !team.value || !selected || (editing?.teamId === team.value && editing.userId === selected.id);
  }
  function closeOptions() {
    options.hidden = true;
    search.setAttribute('aria-expanded','false');
    search.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function choose(person) {
    selected = person;
    search.value = person?.label || '';
    closeOptions();
    updateActions();
  }
  function highlight(index, scroll = false) {
    const previous = options.children[active], next = options.children[index];
    if (previous) previous.setAttribute('aria-selected','false');
    active = next?.hasAttribute('data-id') ? index : -1;
    if (active < 0) { search.removeAttribute('aria-activedescendant'); return; }
    next.setAttribute('aria-selected','true');
    search.setAttribute('aria-activedescendant',next.id);
    if (scroll) next.scrollIntoView({block:'nearest'});
  }
  function openOptions() {
    if (!team.value) return;
    const query = selected ? '' : search.value.trim().toLocaleLowerCase();
    const assigned = new Set(leads.filter(a => a.teamId === team.value && a !== editing).map(a => a.userId));
    const choices = [];
    for (const person of people.values()) {
      if (assigned.has(person.id) || !person.label.toLocaleLowerCase().includes(query)) continue;
      const item = document.createElement('div');
      item.setAttribute('role','option');
      item.setAttribute('aria-selected','false');
      item.dataset.id = person.id;
      item.id = 'leader-option-' + person.id;
      item.textContent = person.label;
      choices.push(item);
    }
    options.replaceChildren(...choices);
    if (!choices.length) {
      const message = document.createElement('div');
      message.className = 'leader-no-match';
      message.setAttribute('role','option');
      message.setAttribute('aria-disabled','true');
      message.textContent = query ? '没有匹配的成员' : '没有可添加的成员';
      options.append(message);
    }
    options.hidden = false;
    search.setAttribute('aria-expanded','true');
    highlight(query && choices.length ? 0 : choices.findIndex(el => Number(el.dataset.id) === selected?.id));
  }
  function edit(record, row) {
    rows.querySelector('.is-editing')?.classList.remove('is-editing');
    editing = record;
    if (row) { row.classList.add('is-editing'); team.value = record.teamId; }
    submit.textContent = record ? '保存变更' : '添加';
    cancel.hidden = !record;
    choose(record ? people.get(record.userId) : null);
    if (record) { search.focus(); search.select(); }
  }
  team.addEventListener('change', () => {
    const keep = editing && selected && !leads.some(a => a !== editing && a.teamId === team.value && a.userId === selected.id);
    choose(keep ? selected : null);
  });
  search.addEventListener('focus',() => { if (selected) search.select(); openOptions(); });
  search.addEventListener('click',() => { if (options.hidden) { if (selected) search.select(); openOptions(); } });
  search.addEventListener('input',() => { selected = null; updateActions(); openOptions(); });
  search.addEventListener('blur',closeOptions);
  search.addEventListener('keydown',event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); closeOptions(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (options.hidden) openOptions();
      const last = options.children.length - 1;
      const next = event.key === 'ArrowDown' ? Math.min(active+1,last) : active < 0 ? last : Math.max(0,active-1);
      highlight(next,true);
    } else if (event.key === 'Enter' && !options.hidden) {
      event.preventDefault();
      if (active >= 0) choose(people.get(Number(options.children[active].dataset.id)));
    }
  });
  // 保持输入框焦点，让鼠标选项和键盘选择共用同一份成员 ID。
  options.addEventListener('mousedown',event => { if (event.target.closest('[data-id]')) event.preventDefault(); });
  options.addEventListener('click',event => {
    const item = event.target.closest('[data-id]');
    if (item) choose(people.get(Number(item.dataset.id)));
  });
  cancel.addEventListener('click',() => { edit(null,null); team.focus(); });
  form.addEventListener('submit',event => {
    event.preventDefault();
    if (submit.disabled || !selected) return;
    const existing = meta.assignments.find(a => a.userId === selected.id && a.teamId === team.value);
    if (existing?.role === 'storekeeper' && !window.confirm('这位成员在该车组已有其他职责，确认改为负责人？')) return;
    const data = {teamId:team.value,userId:selected.id,role:'lead',previousRole:existing?.role === 'storekeeper' ? existing.role : null};
    if (editing) { data.previousTeamId = editing.teamId; data.previousUserId = editing.userId; }
    onSave(submit,data,Boolean(editing));
  });

  for (const lead of leads) {
    const row = rows.insertRow(), person = people.get(lead.userId);
    row.insertCell().textContent = lead.teamName;
    const identity = row.insertCell();
    identity.textContent = lead.name;
    const detail = document.createElement('small');
    detail.textContent = [person?.departments,'账号 ' + lead.userId].filter(Boolean).join(' · ');
    identity.append(detail);
    const actions = row.insertCell();
    actions.innerHTML = '<button type="button" class="btn">变更</button> <button type="button" class="btn danger">删除</button>';
    const [change, remove] = actions.querySelectorAll('button');
    change.setAttribute('aria-label','变更' + lead.teamName + '负责人' + lead.name);
    remove.setAttribute('aria-label','删除' + lead.teamName + '负责人' + lead.name);
    change.addEventListener('click',() => edit(lead,row));
    remove.addEventListener('click',() => {
      if (window.confirm(`删除${lead.name}在${lead.teamName}的负责人任命？`)) onRemove(remove,lead);
    });
  }
  if (!leads.length) {
    const cell = rows.insertRow().insertCell();
    cell.colSpan = 3;
    cell.className = 'leader-empty';
    cell.textContent = '暂无已添加的负责人';
  }
  updateActions();
}

function mountRoleListEditor(root, {
  meta,
  memberLabel,
  items,
  prefix,
  fieldLabel,
  placeholder,
  listLabel,
  tableAriaLabel,
  columnHeader,
  roleTitle,
  emptyText,
  onSave,
  onRemove,
}) {
  root.innerHTML = `<form id="${prefix}-leader-form" class="leader-form chief-form-grid">
    <div class="field leader-field"><label for="${prefix}-search">${fieldLabel}</label>
      <div class="leader-combo"><input id="${prefix}-search" type="text" role="combobox" autocomplete="off"
        aria-autocomplete="list" aria-controls="${prefix}-options" aria-expanded="false" placeholder="${placeholder}">
        <div id="${prefix}-options" class="leader-options" role="listbox" aria-label="${listLabel}" hidden></div></div>
    </div>
    <div class="leader-form-actions"><button type="submit" class="btn primary">添加</button>
      <button type="button" class="btn" data-cancel hidden>取消</button></div>
  </form>
  <div class="table-wrap"><table class="leader-list" aria-label="${tableAriaLabel}">
    <thead><tr><th scope="col">${columnHeader}</th><th scope="col">部门 / 账号</th><th scope="col">操作</th></tr></thead><tbody></tbody>
  </table></div>`;

  const form = root.querySelector('form');
  const search = root.querySelector('[role=combobox]'), options = root.querySelector('[role=listbox]');
  const submit = form.querySelector('[type=submit]'), cancel = form.querySelector('[data-cancel]');
  const rows = root.querySelector('tbody');
  const people = new Map(meta.users.map(user => [user.id, {...user, label: memberLabel(user)}]));
  let editing = null, selected = null, active = -1;

  function updateActions() {
    submit.disabled = !selected || (editing?.userId === selected.id);
  }
  function closeOptions() {
    options.hidden = true;
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function choose(person) {
    selected = person;
    search.value = person?.label || '';
    closeOptions();
    updateActions();
  }
  function highlight(index, scroll = false) {
    const previous = options.children[active], next = options.children[index];
    if (previous) previous.setAttribute('aria-selected', 'false');
    active = next?.hasAttribute('data-id') ? index : -1;
    if (active < 0) { search.removeAttribute('aria-activedescendant'); return; }
    next.setAttribute('aria-selected', 'true');
    search.setAttribute('aria-activedescendant', next.id);
    if (scroll) next.scrollIntoView({block: 'nearest'});
  }
  function openOptions() {
    const query = selected ? '' : search.value.trim().toLocaleLowerCase();
    const assigned = new Set(items.filter(c => c !== editing).map(c => c.userId));
    const choices = [];
    for (const person of people.values()) {
      if (assigned.has(person.id) || !person.label.toLocaleLowerCase().includes(query)) continue;
      const item = document.createElement('div');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      item.dataset.id = person.id;
      item.id = `${prefix}-option-${person.id}`;
      item.textContent = person.label;
      choices.push(item);
    }
    options.replaceChildren(...choices);
    if (!choices.length) {
      const message = document.createElement('div');
      message.className = 'leader-no-match';
      message.setAttribute('role', 'option');
      message.setAttribute('aria-disabled', 'true');
      message.textContent = query ? '没有匹配的成员' : '没有可添加的成员';
      options.append(message);
    }
    options.hidden = false;
    search.setAttribute('aria-expanded', 'true');
    highlight(query && choices.length ? 0 : choices.findIndex(el => Number(el.dataset.id) === selected?.id));
  }
  function edit(record, row) {
    rows.querySelector('.is-editing')?.classList.remove('is-editing');
    editing = record;
    if (row) row.classList.add('is-editing');
    submit.textContent = record ? '保存变更' : '添加';
    cancel.hidden = !record;
    choose(record ? people.get(record.userId) : null);
    if (record) { search.focus(); search.select(); }
  }

  search.addEventListener('focus', () => { if (selected) search.select(); openOptions(); });
  search.addEventListener('click', () => { if (options.hidden) { if (selected) search.select(); openOptions(); } });
  search.addEventListener('input', () => { selected = null; updateActions(); openOptions(); });
  search.addEventListener('blur', closeOptions);
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); closeOptions(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (options.hidden) openOptions();
      const last = options.children.length - 1;
      const next = event.key === 'ArrowDown' ? Math.min(active + 1, last) : active < 0 ? last : Math.max(0, active - 1);
      highlight(next, true);
    } else if (event.key === 'Enter' && !options.hidden) {
      event.preventDefault();
      if (active >= 0) choose(people.get(Number(options.children[active].dataset.id)));
    }
  });
  options.addEventListener('mousedown', event => { if (event.target.closest('[data-id]')) event.preventDefault(); });
  options.addEventListener('click', event => {
    const item = event.target.closest('[data-id]');
    if (item) choose(people.get(Number(item.dataset.id)));
  });
  cancel.addEventListener('click', () => { edit(null, null); search.focus(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled || !selected) return;
    const data = editing
      ? { userId: selected.id, previousUserId: editing.userId }
      : { userId: selected.id };
    onSave(submit, data, Boolean(editing));
  });

  for (const record of items) {
    const row = rows.insertRow(), person = people.get(record.userId);
    const nameCell = row.insertCell();
    const strong = document.createElement('strong');
    strong.textContent = record.name;
    nameCell.append(strong);
    const detailCell = row.insertCell();
    detailCell.textContent = [person?.departments, record.username ? `@${record.username}` : '', '账号 ' + record.userId].filter(Boolean).join(' · ');
    const actions = row.insertCell();
    actions.innerHTML = '<button type="button" class="btn">变更</button> <button type="button" class="btn danger">删除</button>';
    const [change, remove] = actions.querySelectorAll('button');
    change.setAttribute('aria-label', '变更' + roleTitle + record.name);
    remove.setAttribute('aria-label', '删除' + roleTitle + record.name);
    change.addEventListener('click', () => edit(record, row));
    remove.addEventListener('click', () => {
      if (window.confirm(`删除${record.name}的${roleTitle}任命？`)) onRemove(remove, record);
    });
  }
  if (!items.length) {
    const cell = rows.insertRow().insertCell();
    cell.colSpan = 3;
    cell.className = 'leader-empty';
    cell.textContent = emptyText;
  }
  updateActions();
}

export function mountChiefEditors(root, {meta, memberLabel, onSave, onRemove}) {
  mountRoleListEditor(root, {
    meta,
    memberLabel,
    items: meta.chiefs || (meta.chief ? [meta.chief] : []),
    prefix: 'chief',
    fieldLabel: '全队采购负责人（可添加多人，负责所有车组采购二审、送铨洲报价与导出采购汇总）',
    placeholder: '按姓名、部门或账号搜索并添加采购负责人',
    listLabel: '可选采购负责人',
    tableAriaLabel: '全队采购负责人名单',
    columnHeader: '采购负责人',
    roleTitle: '全队采购负责人',
    emptyText: '暂无已添加的全队采购负责人',
    onSave,
    onRemove,
  });
}

export function mountCainiaoManagers(root, {meta, memberLabel, onSave, onRemove}) {
  mountRoleListEditor(root, {
    meta,
    memberLabel,
    items: meta.cainiaoManagers || (meta.cainiaoPrincipal ? [meta.cainiaoPrincipal] : []),
    prefix: 'cainiao',
    fieldLabel: '菜鸟驿站负责人（与采购负责人独立分开，可添加多人，持有菜鸟/淘宝/京东账号扫码同步快递与取件码）',
    placeholder: '按姓名、部门或账号搜索并添加菜鸟驿站负责人',
    listLabel: '可选菜鸟驿站负责人',
    tableAriaLabel: '菜鸟驿站负责人名单',
    columnHeader: '菜鸟驿站负责人',
    roleTitle: '菜鸟驿站负责人',
    emptyText: '暂无已添加的菜鸟驿站负责人',
    onSave,
    onRemove,
  });
}
