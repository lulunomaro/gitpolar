import { BufferGeometry, Float32BufferAttribute, Group, LineBasicMaterial, LineSegments, Vector3 } from 'three';
import { formatStepLength } from '../ui/step-dimensions.js';

const axisNames = ['X', 'Y', 'Z'];
const svgNS = 'http://www.w3.org/2000/svg';
const svgElement = tag => document.createElementNS(svgNS, tag);

// 构建穿过原点的三色加长 3D 基准坐标轴（仿铨洲智造 CAD 视口长轴线风格）
function createCadAxes(center, size) {
  const reach = Math.max(size.x, size.y, size.z, 1) * 0.95;
  const negReach = reach * 0.55;
  const group = new Group();
  group.position.copy(center);
  const specs = [
    [[-negReach, 0, 0, reach, 0, 0], 0x8fd129], // X: 黄绿轴线
    [[0, -negReach, 0, 0, reach, 0], 0xf2a922], // Y: 暖橙黄轴线
    [[0, 0, -negReach, 0, 0, reach], 0x22a7f0], // Z: 天青蓝轴线
  ];
  const disposables = [];
  for (const [coords, color] of specs) {
    const geom = new BufferGeometry();
    geom.setAttribute('position', new Float32BufferAttribute(coords, 3));
    const mat = new LineBasicMaterial({ color, depthWrite: false, transparent: true, opacity: 0.9 });
    const line = new LineSegments(geom, mat);
    line.renderOrder = 1;
    group.add(line);
    disposables.push(geom, mat);
  }
  return {
    object: group,
    setVisible(v) { group.visible = v; },
    dispose() {
      group.removeFromParent();
      for (const item of disposables) item.dispose();
    },
  };
}

// 为每条主轴生成 3D 包围盒外轮廓候选 U 形尺寸框（在真实 3D 平面内引出延伸线，无闭合斜边）
function buildAxisCandidates(box, axis, extLen) {
  const uAxis = (axis + 1) % 3;
  const vAxis = (axis + 2) % 3;
  const minArr = box.min.toArray();
  const maxArr = box.max.toArray();
  const candidates = [];
  for (const su of [-1, 1]) {
    for (const sv of [-1, 1]) {
      const base = [0, 0, 0];
      base[uAxis] = su < 0 ? minArr[uAxis] : maxArr[uAxis];
      base[vAxis] = sv < 0 ? minArr[vAxis] : maxArr[vAxis];
      const a = [...base], b = [...base];
      a[axis] = minArr[axis];
      b[axis] = maxArr[axis];
      const pA = new Vector3(...a);
      const pB = new Vector3(...b);
      for (const [extAxis, sign] of [[uAxis, su], [vAxis, sv]]) {
        const dir = new Vector3();
        dir.setComponent(extAxis, sign);
        const gap = extLen * 0.08;
        const overshoot = extLen * 1.12;
        candidates.push({
          a0: pA.clone().addScaledVector(dir, gap),
          aDim: pA.clone().addScaledVector(dir, extLen),
          aTip: pA.clone().addScaledVector(dir, overshoot),
          b0: pB.clone().addScaledVector(dir, gap),
          bDim: pB.clone().addScaledVector(dir, extLen),
          bTip: pB.clone().addScaledVector(dir, overshoot),
        });
      }
    }
  }
  return candidates;
}

function freeLabel(x, y, padX, padY, occupied) {
  return occupied.every(r => x + padX < r.left || x - padX > r.right || y + padY < r.top || y - padY > r.bottom);
}

export function createStepGuides(container, scene, camera, box, dark = false) {
  const center = box.getCenter(new Vector3());
  const size = box.getSize(new Vector3());
  const maxSpan = Math.max(size.x, size.y, size.z, 0.01);
  const extLen = Math.max(maxSpan * 0.15, Math.min(maxSpan * 0.24, 18));
  const cadAxes = createCadAxes(center, size);
  scene.add(cadAxes.object);

  const svg = svgElement('svg');
  svg.classList.add('step-dimension-guides');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('pointer-events', 'none');
  container.querySelector('canvas').after(svg);

  const rulers = axisNames.map((axis, index) => {
    const group = svgElement('g');
    const line = svgElement('path');
    const label = svgElement('text');
    group.setAttribute('data-axis', axis);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', dark ? '#ff7b72' : '#e03131');
    line.setAttribute('stroke-width', '1.15');
    line.setAttribute('stroke-linecap', 'round');
    label.setAttribute('fill', dark ? '#79c0ff' : '#185abc');
    label.setAttribute('stroke', dark ? '#161b22' : '#f1f2f5');
    label.setAttribute('stroke-width', '3.2');
    label.setAttribute('stroke-linejoin', 'round');
    label.setAttribute('paint-order', 'stroke');
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('dominant-baseline', 'central');
    label.setAttribute('font-family', 'Arial, "Segoe UI", sans-serif');
    label.setAttribute('font-weight', '600');
    label.textContent = `${axis}:${formatStepLength(size.getComponent(index), true)} mm`;
    group.append(line, label);
    svg.append(group);
    return {
      group,
      line,
      label,
      textWidth: 0,
      candidates: buildAxisCandidates(box, index, extLen),
    };
  });

  // 包围盒 + 尺寸延伸端点用于计算理想取景距离
  const fitCorners = [];
  for (let i = 0; i < 8; i++) {
    fitCorners.push(new Vector3(
      (i & 1 ? box.max.x + extLen : box.min.x - extLen),
      (i & 2 ? box.max.y + extLen : box.min.y - extLen),
      (i & 4 ? box.max.z + extLen : box.min.z - extLen)
    ));
  }

  let fontSize = 0;
  let visible = true;
  const tmp = new Vector3();
  const projCenter = { x: 0, y: 0 };

  function projectScreen(v, w, h) {
    tmp.copy(v).project(camera);
    if (Math.abs(tmp.z) > 1.05) return null;
    return { x: (tmp.x + 1) * w / 2, y: (1 - tmp.y) * h / 2 };
  }

  function fitDistance(target, back, cameraUp, distance) {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return distance;
    const margin = Math.min(54, Math.min(w, h) * 0.16);
    const slope = Math.tan(camera.fov * Math.PI / 360);
    const slopeX = Math.max(0.05, slope * camera.aspect * (1 - 2 * margin / w));
    const slopeY = Math.max(0.05, slope * (1 - 2 * margin / h));
    const right = new Vector3().crossVectors(cameraUp, back).normalize();
    const up = new Vector3().crossVectors(back, right);
    const delta = new Vector3();
    for (const corner of fitCorners) {
      delta.subVectors(corner, target);
      const depth = delta.dot(back);
      distance = Math.max(distance, depth + Math.abs(delta.dot(right)) / slopeX, depth + Math.abs(delta.dot(up)) / slopeY);
    }
    return distance;
  }

  function update() {
    if (!visible) return;
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    const font = Math.max(11, Math.min(15, Math.round(Math.min(w, h) * 0.032)));
    if (font !== fontSize) {
      fontSize = font;
      svg.setAttribute('font-size', font);
      for (const ruler of rulers) ruler.textWidth = ruler.label.getComputedTextLength() || 68;
    }
    camera.updateMatrixWorld();
    const cProj = projectScreen(center, w, h);
    if (!cProj) return;
    projCenter.x = cProj.x;
    projCenter.y = cProj.y;

    // 读取 8 个原始包围盒顶点的屏幕包络，确保选出的 3D U 形框位于轮廓外侧而不横穿零件中心
    const hullMin = { x: Infinity, y: Infinity }, hullMax = { x: -Infinity, y: -Infinity };
    for (let i = 0; i < 8; i++) {
      const p = projectScreen(new Vector3(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z
      ), w, h);
      if (p) {
        hullMin.x = Math.min(hullMin.x, p.x); hullMax.x = Math.max(hullMax.x, p.x);
        hullMin.y = Math.min(hullMin.y, p.y); hullMax.y = Math.max(hullMax.y, p.y);
      }
    }

    const occupied = [];
    rulers.forEach(({ group, line, label, textWidth, candidates }, axisIndex) => {
      const scored = [];
      for (const cand of candidates) {
        const a0 = projectScreen(cand.a0, w, h);
        const aDim = projectScreen(cand.aDim, w, h);
        const aTip = projectScreen(cand.aTip, w, h);
        const b0 = projectScreen(cand.b0, w, h);
        const bDim = projectScreen(cand.bDim, w, h);
        const bTip = projectScreen(cand.bTip, w, h);
        if (!a0 || !aDim || !aTip || !b0 || !bDim || !bTip) continue;
        const dx = bDim.x - aDim.x, dy = bDim.y - aDim.y;
        const dimLen = Math.hypot(dx, dy);
        if (dimLen < 6) continue;
        const extDx = ((aDim.x - a0.x) + (bDim.x - b0.x)) * 0.5;
        const extDy = ((aDim.y - a0.y) + (bDim.y - b0.y)) * 0.5;
        const extScreenLen = Math.hypot(extDx, extDy);
        if (extScreenLen < 4) continue;
        const midBaseX = (a0.x + b0.x) * 0.5, midBaseY = (a0.y + b0.y) * 0.5;
        const midDimX = (aDim.x + bDim.x) * 0.5, midDimY = (aDim.y + bDim.y) * 0.5;
        const outDot = (midBaseX - projCenter.x) * extDx + (midBaseY - projCenter.y) * extDy;
        if (outDot <= 0) continue;
        // 优先选择延伸方向朝向包围盒屏幕外侧且投影清晰的 3D 尺寸框
        const outsideBonus =
          (midDimX < hullMin.x || midDimX > hullMax.x ? 28 : 0) +
          (midDimY < hullMin.y || midDimY > hullMax.y ? 28 : 0);
        // 让 X/Y/Z 各自轻微偏向不同方位，呈现铨洲智造三向展开观感
        const dirBias = axisIndex === 0 ? extDx * 0.35 : axisIndex === 1 ? extDy * 0.35 : -extDx * 0.25 - extDy * 0.25;
        const score = outDot / extScreenLen + extScreenLen * 0.7 + Math.min(dimLen, 180) * 0.22 + outsideBonus + dirBias;
        let angle = Math.atan2(dy, dx);
        if (angle > Math.PI / 2) angle -= Math.PI;
        if (angle < -Math.PI / 2) angle += Math.PI;
        const ux = extDx / extScreenLen, uy = extDy / extScreenLen;
        const labelGap = font * 0.95 + 4;
        const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
        const padX = (cos * textWidth + sin * font) / 2 + 4;
        const padY = (sin * textWidth + cos * font) / 2 + 4;
        const lx = Math.max(padX, Math.min(w - padX, midDimX + ux * labelGap));
        const ly = Math.max(padY, Math.min(h - padY, midDimY + uy * labelGap));
        scored.push({ a0, aDim, aTip, b0, bDim, bTip, lx, ly, padX, padY, angle, score });
      }
      scored.sort((p, q) => q.score - p.score);
      if (!scored.length) {
        group.setAttribute('visibility', 'hidden');
        return;
      }
      group.removeAttribute('visibility');
      const chosen = scored.find(s => freeLabel(s.lx, s.ly, s.padX, s.padY, occupied)) || scored[0];
      const { a0, aDim, aTip, b0, bDim, bTip, lx, ly, padX, padY, angle } = chosen;
      // 开放式三边 CAD 尺寸延伸线 + 尺寸主线（无闭合 Z 边！）
      const d = [
        `M${a0.x.toFixed(1)},${a0.y.toFixed(1)}L${aTip.x.toFixed(1)},${aTip.y.toFixed(1)}`,
        `M${b0.x.toFixed(1)},${b0.y.toFixed(1)}L${bTip.x.toFixed(1)},${bTip.y.toFixed(1)}`,
        `M${aDim.x.toFixed(1)},${aDim.y.toFixed(1)}L${bDim.x.toFixed(1)},${bDim.y.toFixed(1)}`,
      ].join(' ');
      line.setAttribute('d', d);
      label.setAttribute('transform', `translate(${lx.toFixed(1)} ${ly.toFixed(1)}) rotate(${(angle * 180 / Math.PI).toFixed(1)})`);
      occupied.push({ left: lx - padX, right: lx + padX, top: ly - padY, bottom: ly + padY });
    });
  }

  return {
    update,
    fitDistance,
    setVisible(next) {
      visible = Boolean(next);
      cadAxes.setVisible(visible);
      if (visible) {
        svg.removeAttribute('visibility');
        update();
      } else {
        svg.setAttribute('visibility', 'hidden');
      }
    },
    isVisible() { return visible; },
    dispose() {
      svg.remove();
      cadAxes.dispose();
    },
  };
}
