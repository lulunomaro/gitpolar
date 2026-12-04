export function mountHolePicker(host, bores, viewer, getMarks, apply) {
  const holes = bores.filter(hole => !hole.manualOnly);
  const openingHint = holes.length < bores.length
    ? '<p class="muted">大直径结构通孔可直接移动鼠标到模型内壁点击标注。</p>' : '';
  const selected = new Set();
  const key = face => `${face.meshIndex}/${face.faceIndex}`;

  if (!holes.length) {
    host.innerHTML = openingHint || '<p class="muted">未识别到标准圆柱底孔。可直接在左侧 3D 模型上点击孔壁一键选择螺纹。</p>';
    return () => {};
  }

  // 按孔径自动分组（如 Ø2.5 mm × 8 处 · 建议 M3），支持整组一键全标或展开逐孔定位
  const byDia = new Map();
  holes.forEach((hole, index) => {
    const dKey = String(hole.diameter);
    if (!byDia.has(dKey)) byDia.set(dKey, { diameter: hole.diameter, suggestion: hole.suggestion || '', indices: [] });
    byDia.get(dKey).indices.push(index);
  });

  const groupsHtml = [...byDia.values()].map((group, gi) => {
    const quickBtn = group.suggestion
      ? `<button type="button" class="btn compact primary" data-quick-dia="${group.diameter}" data-quick-thread="${group.suggestion}">全标 ${group.suggestion}</button>`
      : `<button type="button" class="btn compact" data-same="${group.diameter}">全选此径</button>`;
    const rows = group.indices.map(i => {
      const hole = holes[i];
      return `<div class="pc-hole-row">
        <label><input type="checkbox" data-hole="${i}"> 孔 #${i + 1} · Ø${hole.diameter} mm${hole.suggestion ? ` <span class="muted">(荐 ${hole.suggestion})</span>` : ''}</label>
        <span class="pc-hole-tag" data-marked="${i}"></span>
        <button type="button" class="text-btn" data-locate="${i}" aria-label="在模型中定位孔 ${i + 1}">定位</button>
      </div>`;
    }).join('');
    return `<details class="pc-dia-group"${gi < 2 ? ' open' : ''}>
      <summary>
        <span><b>Ø${group.diameter} mm</b> · 共 ${group.indices.length} 处${group.suggestion ? ` · 建议底孔 <b>${group.suggestion}</b>` : ''}</span>
        <span class="pc-dia-actions">${quickBtn}<button type="button" class="text-btn" data-same="${group.diameter}">勾选</button></span>
      </summary>
      <div class="pc-hole-list">${rows}</div>
    </details>`;
  }).join('');

  host.innerHTML = `
    <div class="pc-picker-top">
      <span class="muted">共识别 <b>${holes.length}</b> 个圆柱孔（也可直接在 3D 模型点击孔壁）</span>
      <button type="button" class="text-btn" data-clear>清空勾选</button>
    </div>
    ${openingHint}
    <div class="pc-dia-groups">${groupsHtml}</div>
    <div class="fields mark-section">
      <label class="field"><span>批量将勾选孔设为</span>
        <select data-thread>
          <option value="">按各孔推荐规格攻丝</option>
          <option value="plain">不攻丝（光孔）</option>
          ${['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M14', 'M16', '自定义'].map(t => `<option>${t}</option>`).join('')}
        </select>
      </label>
      <label class="field" hidden data-custom-label><span>自定义螺纹规格</span><input data-custom maxlength="64" placeholder="例如 M4 × 0.5"></label>
    </div>
    <div class="form-foot"><span data-count aria-live="polite"></span><button class="btn primary compact" type="button" data-apply>批量应用到勾选孔</button></div>
    <div class="inline-error" role="alert" data-error></div>`;

  const el = selector => host.querySelector(selector);
  const error = el('[data-error]');

  function refresh() {
    const existing = new Map(getMarks().map(mark => [key(mark), mark]));
    holes.forEach((hole, i) => {
      const mark = hole.faces.map(face => existing.get(key(face))).find(Boolean);
      const badgeEl = el(`[data-marked="${i}"]`);
      if (badgeEl) {
        badgeEl.textContent = mark ? (mark.kind === 'plain' ? '不攻丝' : `螺纹 ${mark.thread}`) : '';
        badgeEl.dataset.state = mark ? (mark.kind === 'plain' ? 'plain' : 'saved') : '';
      }
      const box = el(`[data-hole="${i}"]`);
      if (box) box.checked = selected.has(i);
    });
    el('[data-count]').textContent = selected.size ? `已勾选 ${selected.size} 处孔` : '未勾选批量孔';
    el('[data-apply]').disabled = !selected.size;
    viewer.setCandidateFaces([...selected].flatMap(i => holes[i].faces));
  }

  host.addEventListener('change', event => {
    const node = event.target;
    error.textContent = '';
    if (node.hasAttribute('data-hole')) {
      const i = Number(node.dataset.hole);
      if (node.checked) selected.add(i); else selected.delete(i);
      refresh();
    } else if (node.hasAttribute('data-thread')) {
      el('[data-custom-label]').hidden = node.value !== '自定义';
    }
  });

  host.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.closest('summary')) event.preventDefault();
    error.textContent = '';
    if (button.hasAttribute('data-locate')) {
      viewer.selectFace(holes[Number(button.dataset.locate)].faces[0], { focus: true });
    } else if (button.hasAttribute('data-clear')) {
      selected.clear();
      viewer.selectFace(null);
      refresh();
    } else if (button.hasAttribute('data-same')) {
      const diameter = Number(button.dataset.same);
      holes.forEach((hole, i) => { if (hole.diameter === diameter) selected.add(i); });
      refresh();
    } else if (button.hasAttribute('data-quick-dia')) {
      try {
        const diameter = Number(button.dataset.quickDia);
        const thread = button.dataset.quickThread;
        const existing = new Set(getMarks().map(key));
        const marks = [];
        holes.forEach(hole => {
          if (hole.diameter !== diameter) return;
          const face = hole.faces.find(f => existing.has(key(f))) || hole.faces[0];
          marks.push({ ...face, thread, depthMode: 'supplier' });
        });
        apply(marks);
        refresh();
      } catch (problem) { error.textContent = problem.message; }
    } else if (button.hasAttribute('data-apply')) {
      try {
        const choice = el('[data-thread]').value;
        const existing = new Set(getMarks().map(key));
        const marks = [...selected].map(i => {
          const hole = holes[i];
          const thread = choice === '自定义' ? el('[data-custom]').value.trim() : choice || hole.suggestion;
          const face = hole.faces.find(f => existing.has(key(f))) || hole.faces[0];
          if (choice === 'plain') return { ...face, kind: 'plain' };
          if (!thread) throw Error(`请为孔 #${i + 1} 指定螺纹规格。`);
          return { ...face, thread, depthMode: 'supplier' };
        });
        apply(marks);
        selected.clear();
        viewer.selectFace(null);
        refresh();
      } catch (problem) { error.textContent = problem.message; }
    }
  });

  refresh();
  return refresh;
}
