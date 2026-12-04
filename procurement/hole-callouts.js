const presetThreads = ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M16'];
const allNames = ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M14', 'M16'];
const faceKey = face => `${face.meshIndex}/${face.faceIndex}`;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const svgNS = 'http://www.w3.org/2000/svg';
const svgEl = tag => document.createElementNS(svgNS, tag);

// 纯 SVG 几何属性驱动的铨洲风格 3D 局部孔位引线与一键标螺纹浮层（零内联 style，100% 兼容严格 CSP）
export function createHoleCallouts(container, project, projectCenter) {
  const layer = document.createElement('div');
  layer.className = 'pc-callouts';
  const svg = svgEl('svg');
  svg.setAttribute('aria-label', '三维模型螺纹与孔位引线标注');
  const leadersGroup = svgEl('g');
  const tagsGroup = svgEl('g');
  const popupHost = svgEl('foreignObject');
  popupHost.setAttribute('width', '246');
  popupHost.setAttribute('height', '214');
  popupHost.setAttribute('visibility', 'hidden');
  svg.append(leadersGroup, tagsGroup, popupHost);

  const hoverBadge = document.createElement('div');
  hoverBadge.className = 'pc-hole-hover-bar';
  hoverBadge.hidden = true;
  layer.append(svg, hoverBadge);
  container.append(layer);

  let holes = [], marks = [], selected = new Set(), entries = [], byFace = new Map();
  let editor = null, activeKey = null, hoveredKey = null, pickedFace = null, showCandidates = false, frame = 0;

  function schedule() {
    if (!frame && (entries.length || activeKey)) frame = requestAnimationFrame(layout);
  }

  function closePopup() {
    if (!activeKey && popupHost.getAttribute('visibility') === 'hidden') return;
    activeKey = null;
    popupHost.setAttribute('visibility', 'hidden');
    popupHost.replaceChildren();
    if (pickedFace) {
      pickedFace = null;
      rebuild();
    }
    editor?.onEditing(false, null);
    schedule();
  }

  function shouldShowEntry(e) {
    if (e.mark || e.checked || e.key === activeKey || e.key === hoveredKey) return true;
    return showCandidates && !e.hole?.manualOnly;
  }

  function positionPopupFor(anchor, w, h) {
    if (!activeKey || !anchor) return;
    const pw = 246, ph = 214;
    const preferRight = anchor.x < w * 0.55;
    const x = clamp(preferRight ? anchor.x + 18 : anchor.x - pw - 18, 8, Math.max(8, w - pw - 8));
    const y = clamp(anchor.y - ph * 0.45, 8, Math.max(8, h - ph - 48));
    popupHost.setAttribute('x', x.toFixed(1));
    popupHost.setAttribute('y', y.toFixed(1));
  }

  function layout() {
    frame = 0;
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const centerScreen = projectCenter?.(w, h) || { x: w / 2, y: h / 2 };

    const shown = [];
    for (const e of entries) {
      e.anchor = project(e.face.meshIndex, e.points, w, h);
      const visible = Boolean(e.anchor) && shouldShowEntry(e);
      if (!visible) {
        e.leaderGroup.setAttribute('visibility', 'hidden');
        e.tagGroup.setAttribute('visibility', 'hidden');
        continue;
      }
      shown.push(e);
    }

    // 限制同屏未标注候选引线数量，避免密集孔阵列遮挡模型；已标螺纹与当前激活孔始终显示
    shown.sort((a, b) => {
      const pa = a.key === activeKey ? 4 : a.key === hoveredKey ? 3 : a.mark ? 2 : a.checked ? 1 : 0;
      const pb = b.key === activeKey ? 4 : b.key === hoveredKey ? 3 : b.mark ? 2 : b.checked ? 1 : 0;
      return pb - pa || a.index - b.index;
    });
    const activeList = shown.slice(0, 28);
    const activeSet = new Set(activeList);
    for (const e of shown) {
      if (!activeSet.has(e)) {
        e.leaderGroup.setAttribute('visibility', 'hidden');
        e.tagGroup.setAttribute('visibility', 'hidden');
      }
    }

    // 计算铨洲式局部径向短引线（从孔口沿远离模型中心方向斜拉 24px + 12px 水平折线）
    const placed = [];
    for (const e of activeList) {
      const { x, y } = e.anchor;
      let vx = x - centerScreen.x, vy = y - centerScreen.y;
      const vLen = Math.hypot(vx, vy);
      if (vLen < 4) { vx = 0.7; vy = -0.7; } else { vx /= vLen; vy /= vLen; }
      // 偏向斜上或斜外侧，还原铨洲智造 `丨 螺纹` 工程引线姿态
      vy = clamp(vy - 0.28, -0.92, 0.72);
      const norm = Math.hypot(vx, vy) || 1;
      vx /= norm; vy /= norm;
      const side = vx >= 0 ? 1 : -1;
      const tagW = e.tagWidth, tagH = 22;
      let kneeX = x + vx * 24;
      let kneeY = y + vy * 24;
      let shelfEndX = kneeX + side * 11;
      let boxX = side > 0 ? shelfEndX + 2 : shelfEndX - tagW - 2;
      let boxY = kneeY - tagH / 2;
      boxX = clamp(boxX, 6, Math.max(6, w - tagW - 6));
      boxY = clamp(boxY, 6, Math.max(6, h - tagH - 48));

      // 邻近局部标签轻微纵向避让，杜绝重叠
      for (let pass = 0; pass < 6; pass++) {
        const hit = placed.find(r =>
          boxX < r.x + r.w + 4 && boxX + tagW + 4 > r.x &&
          boxY < r.y + r.h + 3 && boxY + tagH + 3 > r.y
        );
        if (!hit) break;
        const shift = boxY <= hit.y ? -(tagH + 4) : (tagH + 4);
        boxY = clamp(boxY + shift, 6, Math.max(6, h - tagH - 48));
      }
      placed.push({ x: boxX, y: boxY, w: tagW, h: tagH });

      const attachX = side > 0 ? boxX : boxX + tagW;
      const attachY = boxY + tagH / 2;
      kneeX = attachX - side * 10;
      kneeY = attachY;

      e.dot.setAttribute('cx', x.toFixed(1));
      e.dot.setAttribute('cy', y.toFixed(1));
      e.path.setAttribute('points', `${x.toFixed(1)},${y.toFixed(1)} ${kneeX.toFixed(1)},${kneeY.toFixed(1)} ${attachX.toFixed(1)},${attachY.toFixed(1)}`);
      e.tagGroup.setAttribute('transform', `translate(${boxX.toFixed(1)} ${boxY.toFixed(1)})`);
      e.leaderGroup.setAttribute('visibility', 'visible');
      e.tagGroup.setAttribute('visibility', 'visible');

      if (e.key === activeKey) positionPopupFor(e.anchor, w, h);
    }
  }

  function applySpec(entry, mode, rawSpec = '') {
    const source = entry.mark || entry.face;
    const position = { meshIndex: source.meshIndex, faceIndex: source.faceIndex, point: source.point };
    if (mode === 'clear') {
      editor?.remove?.(entry.faces);
      closePopup();
      return;
    }
    if (mode === 'plain') {
      editor?.save([{ ...position, kind: 'plain' }]);
      closePopup();
      return;
    }
    const spec = rawSpec.trim();
    if (!spec) throw new Error('请选择或输入螺纹规格。');
    editor?.save([{ ...position, thread: spec, depthMode: 'supplier' }]);
    closePopup();
  }

  function open(entry) {
    if (!editor || !entry) return;
    if (activeKey === entry.key && popupHost.getAttribute('visibility') === 'visible') {
      closePopup();
      return;
    }
    closePopup();
    const current = byFace.get(entry.key);
    if (!current) return;
    activeKey = current.key;
    const mark = current.mark;
    const suggested = current.hole?.suggestion || '';
    const currentThread = mark && mark.kind !== 'plain' ? mark.thread : '';
    const isCustom = Boolean(currentThread && !allNames.includes(currentThread));

    const card = document.createElement('div');
    card.className = 'pc-callout-editor';
    card.innerHTML = `
      <div class="pc-callout-head">
        <strong>${current.name}${current.diameter ? ` · ${current.diameter}` : ''}</strong>
        <button type="button" data-close aria-label="关闭孔位编辑">×</button>
      </div>
      <div class="pc-quick-threads">
        ${presetThreads.map(t => {
          const rec = t === suggested;
          const on = currentThread === t;
          return `<button type="button" class="pc-thread-chip${on ? ' active' : ''}${rec ? ' recommended' : ''}" data-preset="${t}">${t}${rec ? '荐' : ''}</button>`;
        }).join('')}
        <button type="button" class="pc-thread-chip${mark?.kind === 'plain' ? ' active' : ''}" data-plain>不攻丝</button>
        ${mark ? '<button type="button" class="pc-thread-chip danger" data-clear-mark>清除</button>' : ''}
      </div>
      <form class="pc-custom-thread-row">
        <input name="spec" maxlength="64" placeholder="自定义如 M10×1.25" value="${isCustom ? currentThread.replace(/"/g, '&quot;') : ''}">
        <button class="btn primary compact" type="submit">确定</button>
      </form>
      <span role="alert" class="pc-callout-error"></span>`;

    popupHost.replaceChildren(card);
    popupHost.setAttribute('visibility', 'visible');
    editor.onEditing(true, current.mark || current.face);
    updateColors();
    schedule();

    const errEl = card.querySelector('.pc-callout-error');
    card.querySelector('[data-close]').onclick = event => {
      event.stopPropagation();
      closePopup();
    };
    card.addEventListener('click', event => {
      event.stopPropagation();
      const btn = event.target.closest('button');
      if (!btn) return;
      try {
        if (btn.dataset.preset) applySpec(current, 'thread', btn.dataset.preset);
        else if (btn.hasAttribute('data-plain')) applySpec(current, 'plain');
        else if (btn.hasAttribute('data-clear-mark')) applySpec(current, 'clear');
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
    card.querySelector('form').addEventListener('submit', event => {
      event.preventDefault();
      event.stopPropagation();
      try {
        const val = event.target.elements.spec.value.trim() || currentThread || suggested;
        applySpec(current, 'thread', val);
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  }

  function labelTextFor(hole, mark) {
    if (mark) return mark.kind === 'plain' ? '不攻丝' : `螺纹 ${mark.thread}`;
    if (hole?.suggestion) return `Ø${hole.diameter} · 建议${hole.suggestion}`;
    if (Number.isFinite(hole?.diameter)) return `Ø${hole.diameter}`;
    return '选点标螺纹';
  }

  function rebuild() {
    const prevActive = activeKey;
    leadersGroup.replaceChildren();
    tagsGroup.replaceChildren();
    entries = [];
    byFace = new Map();
    const remaining = new Map(marks.map(mark => [faceKey(mark), mark]));

    function add(hole, mark, index, manual) {
      if (!mark && !editor && !hole) return;
      const faces = hole?.faces || [mark || manual];
      const face = faces[0];
      const key = faceKey(face);
      const name = `孔 #${index + 1}`;
      const diameter = Number.isFinite(hole?.diameter) ? `Ø${hole.diameter} mm` : '';
      const text = labelTextFor(hole, mark);
      const tagWidth = Math.max(58, Math.min(148, Math.round(text.length * 9.5 + 18)));

      const leaderGroup = svgEl('g');
      leaderGroup.setAttribute('class', 'pc-svg-leader');
      const path = svgEl('polyline');
      const dot = svgEl('circle');
      dot.setAttribute('r', '2.8');
      leaderGroup.append(path, dot);
      leadersGroup.append(leaderGroup);

      const tagGroup = svgEl('g');
      tagGroup.setAttribute('class', editor ? 'pc-svg-tag interactive' : 'pc-svg-tag');
      const bg = svgEl('rect');
      bg.setAttribute('width', String(tagWidth));
      bg.setAttribute('height', '22');
      bg.setAttribute('rx', '4');
      const label = svgEl('text');
      label.setAttribute('x', String(tagWidth / 2));
      label.setAttribute('y', '11');
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('dominant-baseline', 'central');
      label.textContent = text;
      tagGroup.append(bg, label);
      tagsGroup.append(tagGroup);

      const wall = mark || manual || face;
      const points = hole && !hole.manualOnly ? hole.ends : [wall.point];
      const entry = {
        index, key, name, diameter, hole, mark,
        face: hole?.manualOnly ? wall : face,
        points, faces, tagWidth,
        leaderGroup, path, dot, tagGroup, bg, label,
      };
      for (const f of faces) {
        byFace.set(faceKey(f), entry);
        remaining.delete(faceKey(f));
      }
      if (editor) {
        tagGroup.addEventListener('click', event => {
          event.stopPropagation();
          open(entry);
        });
      }
      entries.push(entry);
    }

    const pickedKey = pickedFace && faceKey(pickedFace);
    holes.forEach((hole, index) => {
      const mark = hole.faces.map(f => remaining.get(faceKey(f))).find(Boolean);
      const picked = hole.faces.some(f => faceKey(f) === pickedKey) ? pickedFace : null;
      add(hole, mark, index, picked);
    });
    let n = holes.length;
    for (const mark of [...remaining.values()]) add(null, mark, n++, null);
    if (pickedFace && !byFace.has(faceKey(pickedFace))) add(null, null, n, pickedFace);
    if (prevActive && !byFace.has(prevActive)) closePopup();
    updateColors();
    schedule();
  }

  function updateColors() {
    for (const e of entries) {
      e.checked = e.faces.some(f => selected.has(faceKey(f)));
      const state = e.key === activeKey ? 'editing'
        : e.checked ? 'checked'
        : e.mark ? (e.mark.kind === 'plain' ? 'plain' : 'saved')
        : 'candidate';
      e.leaderGroup.setAttribute('data-state', state);
      e.tagGroup.setAttribute('data-state', state);
    }
  }

  function setHoveredFace(face) {
    const key = face ? (byFace.get(faceKey(face))?.key || null) : null;
    if (key === hoveredKey) return;
    hoveredKey = key;
    const entry = key ? byFace.get(key) : null;
    if (entry) {
      const parts = [
        entry.name,
        entry.diameter,
        entry.mark ? (entry.mark.kind === 'plain' ? '已标：不攻丝' : `已标：螺纹 ${entry.mark.thread}`) : (entry.hole?.suggestion ? `建议攻丝 ${entry.hole.suggestion}` : ''),
        editor ? '点击孔壁设置螺纹' : '',
      ].filter(Boolean);
      hoverBadge.textContent = parts.join(' · ');
      hoverBadge.hidden = false;
    } else {
      hoverBadge.hidden = true;
    }
    schedule();
  }

  return {
    schedule,
    setHoles(list) { holes = list || []; rebuild(); },
    setEditor(options) { editor = options; rebuild(); },
    setMarks(list) { marks = list || []; rebuild(); },
    setChecked(list) { selected = new Set((list || []).map(faceKey)); updateColors(); schedule(); },
    setShowCandidates(flag) { showCandidates = Boolean(flag); schedule(); },
    getShowCandidates() { return showCandidates; },
    setHoveredFace,
    holeInfoForFace(face) { return face ? byFace.get(faceKey(face)) || null : null; },
    editFace(face) {
      if (!editor) return false;
      const key = faceKey(face);
      if (!byFace.has(key)) {
        closePopup();
        pickedFace = face;
        rebuild();
      }
      open(byFace.get(key));
      return true;
    },
    reset() {
      closePopup();
      holes = [];
      marks = [];
      pickedFace = null;
      hoveredKey = null;
      hoverBadge.hidden = true;
      selected.clear();
      editor = null;
      rebuild();
    },
    dispose() {
      closePopup();
      cancelAnimationFrame(frame);
      layer.remove();
    },
  };
}
