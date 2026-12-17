function bindMemberCombo({search, options, people, getExcludedIds, onChange}) {
  let selected = null, active = -1;
  function closeOptions() {
    options.hidden = true;
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function choose(person) {
    selected = person || null;
    search.value = person?.label || '';
    closeOptions();
    onChange(selected);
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
    if (search.disabled) return;
    const query = selected ? '' : search.value.trim().toLocaleLowerCase();
    const excluded = getExcludedIds();
    const choices = [];
    for (const person of people.values()) {
      if (excluded.has(person.id) || !person.label.toLocaleLowerCase().includes(query)) continue;
      const item = document.createElement('div');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      item.dataset.id = person.id;
      item.id = `${options.id}-opt-${person.id}`;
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
  search.addEventListener('focus', () => { if (selected) search.select(); openOptions(); });
  search.addEventListener('click', () => { if (options.hidden) { if (selected) search.select(); openOptions(); } });
  search.addEventListener('input', () => { selected = null; onChange(null); openOptions(); });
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
  return {
    getSelected: () => selected,
    clear: () => choose(null),
  };
}

export function mountTeamLeaders(root, {meta, initialTeam, memberLabel, onOverride}) {
  root.innerHTML = `<form id="leader-form" class="leader-form">
    <label class="field"><span>车组</span><select name="teamId" required><option value="">选择车组</option></select></label>
    <div class="field leader-field"><label for="leader-search">采购审批人</label>
      <div class="leader-combo"><input id="leader-search" type="text" role="combobox" autocomplete="off"
        aria-autocomplete="list" aria-controls="leader-options" aria-expanded="false" placeholder="按姓名、部门或账号搜索">
        <div id="leader-options" role="listbox" aria-label="可选审批人" hidden></div></div>
    </div>
    <div class="leader-form-actions"><button type="submit" class="btn primary">单独指定</button></div>
  </form>
  <div class="table-wrap"><table class="leader-list" aria-label="车组采购审批名单">
    <thead><tr><th scope="col">车组</th><th scope="col">采购审批人</th><th scope="col">来源</th><th scope="col">操作</th></tr></thead><tbody></tbody>
  </table></div>`;

  const form = root.querySelector('form'), team = form.elements.teamId;
  const search = root.querySelector('[role=combobox]'), options = root.querySelector('[role=listbox]');
  const submit = form.querySelector('[type=submit]');
  const rows = root.querySelector('tbody');
  const people = new Map(meta.users.map(user => [user.id, {...user, label: memberLabel(user)}]));
  const overrideSet = new Set(meta.dutySources?.teamOverrideIds || []);
  for (const t of meta.teams) team.add(new Option(t.name, t.id));
  team.value = initialTeam || '';
  let modeForTeam = team.value && overrideSet.has(team.value) ? 'add' : 'set';

  const combo = bindMemberCombo({
    search,
    options,
    people,
    getExcludedIds: () => {
      if (!team.value || !overrideSet.has(team.value) || modeForTeam === 'set') return new Set();
      return new Set((meta.leads || []).filter(l => l.teamId === team.value).map(l => l.userId));
    },
    onChange: () => updateActions(),
  });

  function updateActions() {
    search.disabled = !team.value;
    const isOver = Boolean(team.value && overrideSet.has(team.value));
    if (!isOver) modeForTeam = 'set';
    submit.textContent = isOver && modeForTeam === 'add' ? '添加审批人' : '单独指定';
    submit.disabled = !team.value || !combo.getSelected();
  }

  team.addEventListener('change', () => {
    modeForTeam = overrideSet.has(team.value) ? 'add' : 'set';
    combo.clear();
    updateActions();
  });

  form.addEventListener('submit', event => {
    event.preventDefault();
    const chosen = combo.getSelected();
    if (submit.disabled || !team.value || !chosen) return;
    const action = overrideSet.has(team.value) && modeForTeam === 'add' ? 'add' : 'set';
    onOverride(
      submit,
      {scope: 'team', action, teamId: team.value, userId: chosen.id},
      action === 'add' ? '已添加单独指定的采购审批人。' : '已单独指定该组采购审批人。'
    );
  });

  for (const t of meta.teams) {
    const row = rows.insertRow();
    const isOver = overrideSet.has(t.id);
    const teamLeads = (meta.leads || []).filter(l => l.teamId === t.id);

    row.insertCell().textContent = t.name;

    const whoCell = row.insertCell();
    if (!teamLeads.length) {
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = '未指定';
      whoCell.append(span);
    } else if (isOver) {
      const wrap = document.createElement('div');
      wrap.className = 'pc-override-chips';
      for (const lead of teamLeads) {
        const chip = document.createElement('span');
        chip.className = 'pc-override-chip';
        const nm = document.createElement('strong');
        nm.textContent = lead.name;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'pc-override-chip-x';
        rm.textContent = '×';
        rm.setAttribute('aria-label', `移除${t.name}采购审批人${lead.name}`);
        rm.addEventListener('click', () => {
          onOverride(rm, {scope: 'team', action: 'remove', teamId: t.id, userId: lead.userId}, '已移除该审批人。');
        });
        chip.append(nm, rm);
        wrap.append(chip);
      }
      whoCell.append(wrap);
    } else {
      whoCell.textContent = teamLeads.map(l => l.name).join('、');
    }

    const srcCell = row.insertCell();
    const badge = document.createElement('span');
    badge.className = isOver ? 'badge blue' : 'badge';
    badge.textContent = isOver ? '单独指定' : '管理后台';
    srcCell.append(badge);

    const actions = row.insertCell();
    if (isOver) {
      actions.innerHTML = '<button type="button" class="btn compact">添加</button> <button type="button" class="btn compact">恢复默认</button>';
      const [addBtn, resetBtn] = actions.querySelectorAll('button');
      addBtn.addEventListener('click', () => {
        team.value = t.id;
        modeForTeam = 'add';
        combo.clear();
        updateActions();
        search.focus();
      });
      resetBtn.addEventListener('click', () => {
        onOverride(resetBtn, {scope: 'team', action: 'reset', teamId: t.id}, `已恢复${t.name}跟随管理后台组长。`);
      });
    } else {
      const setBtn = document.createElement('button');
      setBtn.type = 'button';
      setBtn.className = 'btn compact';
      setBtn.textContent = '单独指定';
      setBtn.addEventListener('click', () => {
        team.value = t.id;
        modeForTeam = 'set';
        combo.clear();
        updateActions();
        search.focus();
      });
      actions.append(setBtn);
    }
  }

  if (!meta.teams.length) {
    const cell = rows.insertRow().insertCell();
    cell.colSpan = 4;
    cell.className = 'leader-empty';
    cell.textContent = '暂无车组';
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

export function mountChiefEditors(root, {meta, memberLabel, onOverride}) {
  const isOver = Boolean(meta.dutySources?.chiefOverrideEnabled);
  const items = meta.chiefs || (meta.chief ? [meta.chief] : []);
  root.innerHTML = `<form id="chief-leader-form" class="leader-form chief-form-grid">
    <div class="field leader-field"><label for="chief-search">采购审批人</label>
      <div class="leader-combo"><input id="chief-search" type="text" role="combobox" autocomplete="off"
        aria-autocomplete="list" aria-controls="chief-options" aria-expanded="false" placeholder="按姓名、部门或账号搜索">
        <div id="chief-options" class="leader-options" role="listbox" aria-label="可选采购审批人" hidden></div></div>
    </div>
    <div class="leader-form-actions">
      <button type="submit" class="btn primary">${isOver ? '添加审批人' : '单独指定'}</button>
      ${isOver ? '<button type="button" class="btn" data-reset-chief>恢复默认</button>' : ''}
    </div>
  </form>
  <div class="table-wrap"><table class="leader-list" aria-label="全队采购审批名单">
    <thead><tr><th scope="col">采购审批人</th><th scope="col">来源</th><th scope="col">操作</th></tr></thead><tbody></tbody>
  </table></div>`;

  const form = root.querySelector('form');
  const search = root.querySelector('[role=combobox]'), options = root.querySelector('[role=listbox]');
  const submit = form.querySelector('[type=submit]');
  const resetBtn = root.querySelector('[data-reset-chief]');
  const rows = root.querySelector('tbody');
  const people = new Map(meta.users.map(user => [user.id, {...user, label: memberLabel(user)}]));

  const combo = bindMemberCombo({
    search,
    options,
    people,
    getExcludedIds: () => isOver ? new Set(items.map(c => c.userId)) : new Set(),
    onChange: sel => { submit.disabled = !sel; },
  });
  submit.disabled = true;

  form.addEventListener('submit', event => {
    event.preventDefault();
    const chosen = combo.getSelected();
    if (!chosen) return;
    const action = isOver ? 'add' : 'set';
    onOverride(
      submit,
      {scope: 'chief', action, userId: chosen.id},
      isOver ? '已添加单独指定的全队采购审批人。' : '已单独指定全队采购审批人。'
    );
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      onOverride(resetBtn, {scope: 'chief', action: 'reset'}, '已恢复跟随管理后台采购职务。');
    });
  }

  for (const record of items) {
    const row = rows.insertRow();
    const nameCell = row.insertCell();
    const strong = document.createElement('strong');
    strong.textContent = record.name;
    nameCell.append(strong);
    const srcCell = row.insertCell();
    const badge = document.createElement('span');
    badge.className = isOver ? 'badge blue' : 'badge';
    badge.textContent = isOver ? '单独指定' : '管理后台';
    srcCell.append(badge);
    const actCell = row.insertCell();
    if (isOver) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn danger compact';
      rm.textContent = '移除';
      rm.addEventListener('click', () => {
        onOverride(rm, {scope: 'chief', action: 'remove', userId: record.userId}, `已移除${record.name}。`);
      });
      actCell.append(rm);
    } else {
      const setBtn = document.createElement('button');
      setBtn.type = 'button';
      setBtn.className = 'btn compact';
      setBtn.textContent = '单独指定';
      setBtn.addEventListener('click', () => search.focus());
      actCell.append(setBtn);
    }
  }
  if (!items.length) {
    const cell = rows.insertRow().insertCell();
    cell.colSpan = 3;
    cell.className = 'leader-empty';
    cell.textContent = '未指定';
  }
}

export function mountCncEditors(root, {meta, memberLabel, onOverride}) {
  const isOver = Boolean(meta.dutySources?.cncOverrideEnabled);
  const items = meta.cncManagers || (meta.cncPrincipal ? [meta.cncPrincipal] : []);
  root.innerHTML = `<form id="cnc-leader-form" class="leader-form chief-form-grid">
    <div class="field leader-field"><label for="cnc-search">CNC 负责人</label>
      <div class="leader-combo"><input id="cnc-search" type="text" role="combobox" autocomplete="off"
        aria-autocomplete="list" aria-controls="cnc-options" aria-expanded="false" placeholder="按姓名、部门或账号搜索">
        <div id="cnc-options" class="leader-options" role="listbox" aria-label="可选 CNC 负责人" hidden></div></div>
    </div>
    <div class="leader-form-actions">
      <button type="submit" class="btn primary">${isOver ? '添加 CNC 负责人' : '单独指定'}</button>
      ${isOver ? '<button type="button" class="btn" data-reset-cnc>恢复默认</button>' : ''}
    </div>
  </form>
  <div class="table-wrap"><table class="leader-list" aria-label="CNC 负责人名单">
    <thead><tr><th scope="col">CNC 负责人</th><th scope="col">来源</th><th scope="col">操作</th></tr></thead><tbody></tbody>
  </table></div>`;

  const form = root.querySelector('form');
  const search = root.querySelector('[role=combobox]'), options = root.querySelector('[role=listbox]');
  const submit = form.querySelector('[type=submit]');
  const resetBtn = root.querySelector('[data-reset-cnc]');
  const rows = root.querySelector('tbody');
  const people = new Map(meta.users.map(user => [user.id, {...user, label: memberLabel(user)}]));

  const combo = bindMemberCombo({
    search,
    options,
    people,
    getExcludedIds: () => isOver ? new Set(items.map(c => c.userId)) : new Set(),
    onChange: sel => { submit.disabled = !sel; },
  });
  submit.disabled = true;

  form.addEventListener('submit', event => {
    event.preventDefault();
    const chosen = combo.getSelected();
    if (!chosen) return;
    const action = isOver ? 'add' : 'set';
    onOverride(
      submit,
      {scope: 'cnc', action, userId: chosen.id},
      isOver ? '已添加单独指定的 CNC 负责人。' : '已单独指定 CNC 负责人。'
    );
  });

  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      onOverride(resetBtn, {scope: 'cnc', action: 'reset'}, '已恢复跟随管理后台 CNC 职务。');
    });
  }

  for (const record of items) {
    const row = rows.insertRow();
    const nameCell = row.insertCell();
    const strong = document.createElement('strong');
    strong.textContent = record.name;
    nameCell.append(strong);
    const srcCell = row.insertCell();
    const badge = document.createElement('span');
    badge.className = isOver ? 'badge blue' : 'badge';
    badge.textContent = isOver ? '单独指定' : '管理后台';
    srcCell.append(badge);
    const actCell = row.insertCell();
    if (isOver) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'btn danger compact';
      rm.textContent = '移除';
      rm.addEventListener('click', () => {
        onOverride(rm, {scope: 'cnc', action: 'remove', userId: record.userId}, `已移除${record.name}。`);
      });
      actCell.append(rm);
    } else {
      const setBtn = document.createElement('button');
      setBtn.type = 'button';
      setBtn.className = 'btn compact';
      setBtn.textContent = '单独指定';
      setBtn.addEventListener('click', () => search.focus());
      actCell.append(setBtn);
    }
  }
  if (!items.length) {
    const cell = rows.insertRow().insertCell();
    cell.colSpan = 3;
    cell.className = 'leader-empty';
    cell.textContent = '未指定';
  }
}

export function mountCainiaoManagers(root, {meta, memberLabel, onSave, onRemove}) {
  mountRoleListEditor(root, {
    meta,
    memberLabel,
    items: meta.cainiaoManagers || (meta.cainiaoPrincipal ? [meta.cainiaoPrincipal] : []),
    prefix: 'cainiao',
    fieldLabel: '菜鸟驿站负责人',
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
