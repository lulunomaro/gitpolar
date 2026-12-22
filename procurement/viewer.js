import * as THREE from 'three';
import { detectHoles } from './hole-candidates.js';
import { mountHolePicker } from './hole-picker.js';
import { createHoleCallouts } from './hole-callouts.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createStepGuides } from '../viewer/step-guides.js';
import { extractStepDfmMetrics } from './quanzhou-dfm.js';

// 从 OCCT BRep 面分段与三角网格中提取真实拓扑边界棱 + 锐利折痕边（还原铨洲智造 / SolidWorks 清晰黑边效果）
function buildBrepFeatureEdges(geometry, ranges) {
  const posAttr = geometry.attributes.position;
  const pos = posAttr.array;
  const idx = geometry.index ? geometry.index.array : null;
  const triCount = Math.floor((idx ? idx.length : posAttr.count) / 3);
  if (!triCount) return null;

  // 对顶点坐标按 1 微米量化焊接，消除 OCCT 跨 BRep 面重复顶点导致的缝隙漏检
  const vertMap = new Map();
  const canonOf = new Int32Array(posAttr.count);
  const canonCoords = [];
  let nextCanon = 0;
  for (let v = 0; v < posAttr.count; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    const qKey = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    let cid = vertMap.get(qKey);
    if (cid === undefined) {
      cid = nextCanon++;
      vertMap.set(qKey, cid);
      canonCoords.push(x, y, z);
    }
    canonOf[v] = cid;
  }

  const faceOfTri = new Int32Array(triCount).fill(-1);
  for (const r of ranges) {
    for (let t = r.first; t <= r.last && t < triCount; t++) faceOfTri[t] = r.faceIndex;
  }

  // 记录每条无向边首次出现的面编号与法向，若跨 BRep 面或折角 > 28° 则输出特征线段
  const edgeFirst = new Map();
  const sharpEdges = [];
  const pA = new THREE.Vector3(), pB = new THREE.Vector3(), pC = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), n = new THREE.Vector3();
  const cosThreshold = Math.cos(THREE.MathUtils.degToRad(28));

  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? idx[t * 3] : t * 3;
    const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
    const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
    const c0 = canonOf[i0], c1 = canonOf[i1], c2 = canonOf[i2];
    if (c0 === c1 || c1 === c2 || c2 === c0) continue;

    pA.set(pos[i0 * 3], pos[i0 * 3 + 1], pos[i0 * 3 + 2]);
    pB.set(pos[i1 * 3], pos[i1 * 3 + 1], pos[i1 * 3 + 2]);
    pC.set(pos[i2 * 3], pos[i2 * 3 + 1], pos[i2 * 3 + 2]);
    e1.subVectors(pB, pA);
    e2.subVectors(pC, pA);
    n.crossVectors(e1, e2);
    const len = n.length();
    if (len > 1e-12) n.divideScalar(len);
    const faceId = faceOfTri[t];

    const pairs = [[c0, c1], [c1, c2], [c2, c0]];
    const useNumKey = nextCanon < 94900000;
    for (const [u, w] of pairs) {
      const a = u < w ? u : w, b = u < w ? w : u;
      const eKey = useNumKey ? a * nextCanon + b : `${a}:${b}`;
      const prev = edgeFirst.get(eKey);
      if (!prev) {
        edgeFirst.set(eKey, { a, b, faceId, nx: n.x, ny: n.y, nz: n.z, count: 1 });
      } else if (prev.count === 1) {
        prev.count = 2;
        const diffBrep = faceId !== prev.faceId;
        const dot = prev.nx * n.x + prev.ny * n.y + prev.nz * n.z;
        if (diffBrep || dot < cosThreshold) {
          prev.emit = true;
        }
      }
    }
  }

  for (const info of edgeFirst.values()) {
    if (info.count === 1 || info.emit) {
      const a3 = info.a * 3, b3 = info.b * 3;
      sharpEdges.push(
        canonCoords[a3], canonCoords[a3 + 1], canonCoords[a3 + 2],
        canonCoords[b3], canonCoords[b3 + 1], canonCoords[b3 + 2]
      );
    }
  }
  if (!sharpEdges.length) return null;
  const lineGeom = new THREE.BufferGeometry();
  lineGeom.setAttribute('position', new THREE.Float32BufferAttribute(sharpEdges, 3));
  return lineGeom;
}

// 底部居中悬浮的铨洲风格圆胶囊工具栏 SVG 图标
const dockIcons = {
  home: '<path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1v-9.5z"/>',
  shadedEdges: '<path d="M12 2L3 7v10l9 5 9-5V7l-9-5zm0 2.2L18.8 8 12 11.8 5.2 8 12 4.2zM5 9.8l6 3.4v6.5l-6-3.4V9.8zm8 9.9v-6.5l6-3.4v6.5l-6 3.4z"/>',
  wireframe: '<path d="M12 2L3 7v10l9 5 9-5V7l-9-5zm0 2.3L18.5 8 12 11.7 5.5 8 12 4.3zM4.8 9.5L11 13v6.7l-6.2-3.5V9.5zm14.4 0v6.7L13 19.7V13l6.2-3.5z" fill="none" stroke="currentColor" stroke-width="1.6"/>',
  xray: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-dasharray="3 2"/><circle cx="12" cy="12" r="3.6"/>',
  views: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.2"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.2"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.2"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.2"/>',
  ruler: '<path d="M3 8a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8zm3 1v4h1.6V9H6zm3.6 0v2.8h1.6V9H9.6zm3.6 0v4h1.6V9h-1.6zm3.6 0v2.8h1.6V9h-1.6z"/>',
  holes: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="2.4 1.8"/>',
};

function dockButton(action, svgBody, label, pressed = null) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pc-dock-btn';
  btn.dataset.cadAction = action;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  if (pressed !== null) btn.setAttribute('aria-pressed', String(pressed));
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">${svgBody}</svg>`;
  return btn;
}

let sharedStepWorker = null;
let sharedStepIdleTimer = null;
let sharedStepQueue = Promise.resolve();

function resetSharedStepWorker() {
  clearTimeout(sharedStepIdleTimer);
  sharedStepIdleTimer = null;
  if (sharedStepWorker) {
    try { sharedStepWorker.terminate(); } catch {}
    sharedStepWorker = null;
  }
}

function parseStepWorker(bytes, { linearDeflection = 0.002 } = {}) {
  const buffer = bytes instanceof ArrayBuffer ? bytes.slice(0) : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const run = () => new Promise((resolve, reject) => {
    clearTimeout(sharedStepIdleTimer);
    if (!sharedStepWorker) sharedStepWorker = new Worker('/cad-worker.js');
    const worker = sharedStepWorker;
    const armIdle = () => {
      clearTimeout(sharedStepIdleTimer);
      sharedStepIdleTimer = setTimeout(resetSharedStepWorker, 60000);
    };
    worker.onmessage = ({ data }) => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      armIdle();
      if (data.ok) resolve(data);
      else reject(new Error(data.error || 'STEP 解析失败。'));
    };
    worker.onerror = () => {
      resetSharedStepWorker();
      reject(new Error('STEP 解析器加载失败，请检查浏览器增强安全模式（WebAssembly）或 NAS 的 CAD 资源。'));
    };
    worker.onmessageerror = () => {
      resetSharedStepWorker();
      reject(new Error('无法读取 STEP 几何数据。'));
    };
    try {
      worker.postMessage({ format: 'step', bytes: buffer, linearDeflection }, [buffer]);
    } catch (err) {
      resetSharedStepWorker();
      reject(err);
    }
  });
  const job = sharedStepQueue.then(run, run);
  sharedStepQueue = job.catch(() => {});
  return job;
}

function create(container, { onPick, onUnavailable, compact = false } = {}) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf1f2f5);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-label', 'STEP 三维模型');
  container.replaceChildren(canvas);

  const camera = new THREE.PerspectiveCamera(34, 1, 0.01, 10000);
  camera.up.set(0, 0, 1);
  scene.add(camera);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;

  // 随相机同步转动的 CAD 工业三点柔光灯组，任意视角旋转均保持金属质感与清晰倒角对比
  const hemi = new THREE.HemisphereLight(0xffffff, 0xcbd0d8, 1.35);
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.65);
  keyLight.position.set(2.4, 2.8, 4.2);
  const fillLight = new THREE.DirectionalLight(0xf6f8fc, 0.78);
  fillLight.position.set(-3.2, -1.8, 2.2);
  camera.add(keyLight, fillLight);
  scene.add(hemi);

  const group = new THREE.Group();
  const edgeGroup = new THREE.Group();
  scene.add(group, edgeGroup);

  // 材质槽位：0=铨洲亮银金属实体, 1=已标螺纹孔(皇家蓝), 2=当前激活孔(琥珀金), 3=勾选/悬停候选孔(天青蓝), 4=不攻丝光孔(青绿)
  const baseBodyMat = new THREE.MeshStandardMaterial({
    color: 0xd5d9df, roughness: 0.46, metalness: 0.14, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const tappedMat = new THREE.MeshStandardMaterial({
    color: 0x2563eb, roughness: 0.38, metalness: 0.1, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const selectedMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b, roughness: 0.36, metalness: 0.1, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const candidateMat = new THREE.MeshStandardMaterial({
    color: 0x0ea5e9, roughness: 0.38, metalness: 0.1, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const plainMat = new THREE.MeshStandardMaterial({
    color: 0x14b8a6, roughness: 0.42, metalness: 0.1, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const materials = [baseBodyMat, tappedMat, selectedMat, candidateMat, plainMat];
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x232830, transparent: true, opacity: 0.84 });

  const parts = new Map(), boreFaces = new Map();
  const faceKey = face => `${face.meshIndex}/${face.faceIndex}`;
  const facesOf = face => boreFaces.get(faceKey(face)) || [face];
  const holeKey = face => faceKey(facesOf(face)[0]);
  const projected = new THREE.Vector3(), world = new THREE.Vector3();

  function projectHole(meshIndex, points, width, height) {
    const part = parts.get(meshIndex);
    if (!part) return null;
    let closest = Infinity;
    for (const point of points) {
      world.fromArray(point).applyMatrix4(part.mesh.matrixWorld);
      const distance = world.distanceToSquared(camera.position);
      if (distance < closest) { closest = distance; projected.copy(world); }
    }
    projected.project(camera);
    if (Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1 || Math.abs(projected.z) > 1) return null;
    return { x: (projected.x + 1) * width / 2, y: (1 - projected.y) * height / 2 };
  }

  function projectCenter(width, height) {
    projected.set(0, 0, 0).project(camera);
    return { x: (projected.x + 1) * width / 2, y: (1 - projected.y) * height / 2 };
  }

  const callouts = createHoleCallouts(container, projectHole, projectCenter);
  const ray = new THREE.Raycaster();
  let task = null, disposed = false, spans = null, selection = null, hoveredFace = null;
  let annotations = [], candidateFaces = [], drag = null;
  let guides = null, pointerMode = 'rotate', displayMode = 'shaded-edges', orthoIndex = 0;

  // 挂载底部居中铨洲风格悬浮工具栏
  const dock = document.createElement('div');
  dock.className = 'pc-cad-dock';
  dock.setAttribute('role', 'toolbar');
  dock.setAttribute('aria-label', '三维模型显示与测量控制');
  const btnHome = dockButton('home', dockIcons.home, '复位等轴测视图');
  const btnShaded = dockButton('shaded-edges', dockIcons.shadedEdges, '实体带特征边线（默认）', true);
  const btnWire = dockButton('wireframe', dockIcons.wireframe, '线框透视模式', false);
  const btnXray = dockButton('xray', dockIcons.xray, '半透明透视内部盲孔/通孔', false);
  const btnViews = dockButton('ortho', dockIcons.views, '切换正视 / 俯视 / 右视方向');
  const btnRuler = dockButton('ruler', dockIcons.ruler, '显示 / 隐藏 XYZ 尺寸与坐标轴', true);
  const btnHoles = dockButton('holes', dockIcons.holes, '显示 / 隐藏全部候选孔引线', false);
  dock.append(btnHome, btnShaded, btnWire, btnXray, btnViews, btnRuler, btnHoles);
  if (!compact) container.append(dock);

  function applyDisplayMode(nextMode) {
    displayMode = nextMode;
    btnShaded.setAttribute('aria-pressed', String(displayMode === 'shaded-edges'));
    btnWire.setAttribute('aria-pressed', String(displayMode === 'wireframe'));
    btnXray.setAttribute('aria-pressed', String(displayMode === 'xray'));
    if (displayMode === 'wireframe') {
      baseBodyMat.transparent = true;
      baseBodyMat.opacity = 0.06;
      baseBodyMat.depthWrite = false;
      edgeGroup.visible = true;
      edgeMat.opacity = 0.92;
    } else if (displayMode === 'xray') {
      baseBodyMat.transparent = true;
      baseBodyMat.opacity = 0.28;
      baseBodyMat.depthWrite = false;
      edgeGroup.visible = true;
      edgeMat.opacity = 0.42;
    } else {
      baseBodyMat.transparent = false;
      baseBodyMat.opacity = 1;
      baseBodyMat.depthWrite = true;
      edgeGroup.visible = true;
      edgeMat.opacity = 0.84;
    }
    baseBodyMat.needsUpdate = true;
    render();
  }

  dock.addEventListener('click', event => {
    event.stopPropagation();
    const btn = event.target.closest('button[data-cad-action]');
    if (!btn) return;
    const act = btn.dataset.cadAction;
    if (act === 'home') { orthoIndex = 0; fit('iso'); }
    else if (act === 'shaded-edges') applyDisplayMode('shaded-edges');
    else if (act === 'wireframe') applyDisplayMode(displayMode === 'wireframe' ? 'shaded-edges' : 'wireframe');
    else if (act === 'xray') applyDisplayMode(displayMode === 'xray' ? 'shaded-edges' : 'xray');
    else if (act === 'ortho') {
      const dirs = ['front', 'top', 'right', 'iso'];
      fit(dirs[orthoIndex % dirs.length]);
      orthoIndex++;
    } else if (act === 'ruler' && guides) {
      const next = !guides.isVisible();
      guides.setVisible(next);
      btnRuler.setAttribute('aria-pressed', String(next));
      render();
    } else if (act === 'holes') {
      const next = !callouts.getShowCandidates();
      callouts.setShowCandidates(next);
      btnHoles.setAttribute('aria-pressed', String(next));
    }
  });

  function render() {
    if (!disposed) {
      renderer.render(scene, camera);
      guides?.update();
      callouts.schedule();
    }
  }
  controls.addEventListener('change', render);

  function resize() {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h || disposed) return;
    dock.hidden = compact || h < 210 || w < 240;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();

  function clear() {
    guides?.dispose();
    guides = null;
    for (const { mesh, edgeLines } of parts.values()) {
      mesh.geometry.dispose();
      edgeLines?.geometry.dispose();
    }
    group.clear();
    edgeGroup.clear();
    group.position.set(0, 0, 0);
    edgeGroup.position.set(0, 0, 0);
    parts.clear();
    boreFaces.clear();
    spans = null;
    selection = null;
    hoveredFace = null;
    annotations = [];
    candidateFaces = [];
    callouts.reset();
  }

  function fit(preset = 'iso') {
    if (!spans) return;
    const radius = Math.max(spans.length() / 2, 0.001);
    let back;
    if (preset === 'front') { back = new THREE.Vector3(0, -1, 0); camera.up.set(0, 0, 1); }
    else if (preset === 'top') { back = new THREE.Vector3(0, 0, 1); camera.up.set(0, 1, 0); }
    else if (preset === 'right') { back = new THREE.Vector3(1, 0, 0); camera.up.set(0, 0, 1); }
    else { back = new THREE.Vector3(1.25, -1.45, 1.05).normalize(); camera.up.set(0, 0, 1); }

    const right = new THREE.Vector3().crossVectors(camera.up, back).normalize();
    const up = new THREE.Vector3().crossVectors(back, right);
    const slopeY = 0.78 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const slopeX = Math.max(0.05, slopeY * camera.aspect);
    let left = Infinity, bottom = Infinity, top = -Infinity, rightmost = -Infinity, nearest = -Infinity;
    const vertex = new THREE.Vector3();

    for (const { mesh } of parts.values()) {
      const positions = mesh.geometry.attributes.position;
      for (let i = 0; i < positions.count; i++) {
        vertex.fromBufferAttribute(positions, i).add(group.position);
        const x = vertex.dot(right), y = vertex.dot(up), z = vertex.dot(back);
        left = Math.min(left, x - slopeX * z);
        rightmost = Math.max(rightmost, x + slopeX * z);
        bottom = Math.min(bottom, y - slopeY * z);
        top = Math.max(top, y + slopeY * z);
        nearest = Math.max(nearest, z);
      }
    }
    const modelDistance = Math.max((rightmost - left) / (2 * slopeX), (top - bottom) / (2 * slopeY), nearest + radius * 0.01);
    controls.target.copy(right).multiplyScalar((rightmost + left) / 2).addScaledVector(up, (top + bottom) / 2);
    const distance = guides ? guides.fitDistance(controls.target, back, camera.up, modelDistance) : modelDistance * 1.15;
    controls.minDistance = radius * 0.005;
    controls.maxDistance = Math.max(radius, distance) * 12;
    camera.near = radius / 10000;
    camera.far = controls.maxDistance + radius * 8;
    camera.position.copy(controls.target).addScaledVector(back, distance);
    camera.updateProjectionMatrix();
    controls.update();
    render();
  }

  function build(meshes) {
    let triangles = 0, faceCount = 0;
    meshes.forEach((source, meshIndex) => {
      const positions = source.attributes?.position?.array;
      if (!positions?.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      if (source.index?.array) geometry.setIndex(new THREE.BufferAttribute(source.index.array, 1));
      if (source.attributes.normal?.array?.length === positions.length) {
        geometry.setAttribute('normal', new THREE.BufferAttribute(source.attributes.normal.array, 3));
      } else {
        geometry.computeVertexNormals();
      }
      const count = Math.floor((geometry.index?.count ?? geometry.attributes.position.count) / 3);
      if (!count) { geometry.dispose(); return; }

      const ranges = (source.brep_faces || []).map(({ first, last }, faceIndex) => ({ first, last, faceIndex }))
        .filter(r => Number.isInteger(r.first) && Number.isInteger(r.last) && r.first >= 0 && r.last >= r.first && r.last < count)
        .sort((a, b) => a.first - b.first);
      const mesh = new THREE.Mesh(geometry, materials);
      mesh.userData.meshIndex = meshIndex;
      geometry.addGroup(0, count * 3, 0);

      let edgeLines = null;
      const edgeGeom = buildBrepFeatureEdges(geometry, ranges);
      if (edgeGeom) {
        edgeLines = new THREE.LineSegments(edgeGeom, edgeMat);
        edgeGroup.add(edgeLines);
      }

      parts.set(meshIndex, { mesh, edgeLines, count, ranges, byFace: new Map(ranges.map(r => [r.faceIndex, r])) });
      group.add(mesh);
      triangles += count;
      faceCount += ranges.length;
    });

    const box = new THREE.Box3().setFromObject(group);
    if (box.isEmpty()) throw new Error('STEP 中没有可显示的实体。');
    spans = box.getSize(new THREE.Vector3());
    if (!Number.isFinite(spans.length()) || spans.length() === 0) throw new Error('模型尺寸无效，请重新导出 STEP。');
    const offset = box.getCenter(new THREE.Vector3()).multiplyScalar(-1);
    group.position.copy(offset);
    edgeGroup.position.copy(offset);
    group.updateMatrixWorld(true);
    edgeGroup.updateMatrixWorld(true);

    guides = createStepGuides(container, scene, camera, box.translate(offset));
    btnRuler.setAttribute('aria-pressed', 'true');
    resize();
    fit('iso');
    return { dimensions: spans.toArray(), meshCount: parts.size, faceCount, triangleCount: triangles };
  }

  function cancelLoad() {
    if (!task) return;
    task.cancelled = true;
    task.reject(new DOMException('载入已取消', 'AbortError'));
    task = null;
  }

  async function load(bytes, { findHoles = false, analyzeDfm = false } = {}) {
    if (disposed) throw new DOMException('预览已关闭', 'AbortError');
    cancelLoad();
    clear();
    render();
    let token;
    const pending = new Promise((resolve, reject) => {
      token = task = { cancelled: false, reject };
      parseStepWorker(bytes).then(async message => {
        if (task !== token || token.cancelled || disposed) return;
        task = null;
        try {
          const info = build(message.meshes);
          info.fileSizeBytes = bytes instanceof ArrayBuffer ? bytes.byteLength : Number(bytes?.byteLength || 0);
          if (findHoles) {
            info.holes = await detectHoles(message.meshes, () => disposed || token.cancelled, message.root);
            for (const hole of info.holes) for (const face of hole.faces) boreFaces.set(faceKey(face), hole.faces);
            callouts.setHoles(info.holes);
          }
          if (findHoles || analyzeDfm) {
            info.dfmGeometry = extractStepDfmMetrics(message.meshes, info.holes || [], message.root);
          }
          btnHoles.hidden = !findHoles || !(info.holes?.length);
          resolve(info);
        } catch (err) {
          clear();
          render();
          reject(err);
        }
      }, err => {
        if (task === token) task = null;
        if (!token.cancelled) reject(err);
      });
    });
    return pending;
  }

  function updateHighlights() {
    const highlights = new Map();
    function add(face, material) {
      const range = parts.get(face?.meshIndex)?.byFace.get(face.faceIndex);
      if (!range) return;
      if (!highlights.has(face.meshIndex)) highlights.set(face.meshIndex, new Map());
      highlights.get(face.meshIndex).set(face.faceIndex, { ...range, material });
    }
    annotations.forEach(mark => {
      const matSlot = mark.kind === 'plain' ? 4 : 1;
      facesOf(mark).forEach(face => add(face, matSlot));
    });
    candidateFaces.forEach(face => add(face, 3));
    if (hoveredFace && boreFaces.has(faceKey(hoveredFace))) {
      facesOf(hoveredFace).forEach(face => add(face, 3));
    }
    if (selection) facesOf(selection).forEach(face => add(face, 2));

    for (const [id, { mesh, count }] of parts) {
      const geometry = mesh.geometry;
      geometry.clearGroups();
      let cursor = 0;
      for (const range of [...(highlights.get(id)?.values() || [])].sort((a, b) => a.first - b.first)) {
        if (cursor < range.first) geometry.addGroup(cursor * 3, (range.first - cursor) * 3, 0);
        geometry.addGroup(range.first * 3, (range.last - range.first + 1) * 3, range.material);
        cursor = range.last + 1;
      }
      if (cursor < count) geometry.addGroup(cursor * 3, (count - cursor) * 3, 0);
    }
    render();
  }

  function selectFace(face, { focus = false } = {}) {
    const part = face && parts.get(face.meshIndex);
    selection = part?.byFace.has(face.faceIndex) ? face : null;
    if (focus && selection && Array.isArray(face.point) && face.point.length === 3 && face.point.every(Number.isFinite)) {
      const target = part.mesh.localToWorld(new THREE.Vector3(...face.point));
      camera.position.add(new THREE.Vector3().subVectors(target, controls.target));
      controls.target.copy(target);
      controls.update();
    }
    updateHighlights();
  }

  function faceAt(ranges, triangle) {
    let lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1, range = ranges[mid];
      if (triangle < range.first) hi = mid - 1;
      else if (triangle > range.last) lo = mid + 1;
      else return range.faceIndex;
    }
    return null;
  }

  function raycastFace(clientX, clientY) {
    if (!spans) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    ray.setFromCamera(new THREE.Vector2((clientX - rect.left) / rect.width * 2 - 1, 1 - (clientY - rect.top) / rect.height * 2), camera);
    const [hit] = ray.intersectObjects(group.children, false);
    if (!hit) return null;
    const meshIndex = hit.object.userData.meshIndex;
    const faceIndex = faceAt(parts.get(meshIndex).ranges, hit.faceIndex);
    if (faceIndex === null) return { missingBrep: true };
    const point = hit.object.worldToLocal(hit.point.clone()).toArray();
    return { meshIndex, faceIndex, point };
  }

  function start(event) {
    drag = event.isPrimary && event.button === 0 && pointerMode === 'rotate' && !event.ctrlKey && !event.shiftKey && !event.metaKey
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  }

  let hoverRaf = 0;
  function move(event) {
    if (drag?.id === event.pointerId && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag = null;
    if (event.buttons !== 0 || hoverRaf || !boreFaces.size) return;
    const cx = event.clientX, cy = event.clientY;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (disposed) return;
      const hit = raycastFace(cx, cy);
      const next = hit && !hit.missingBrep && boreFaces.has(faceKey(hit)) ? hit : null;
      const prevKey = hoveredFace ? holeKey(hoveredFace) : '';
      const nextKey = next ? holeKey(next) : '';
      if (prevKey !== nextKey) {
        hoveredFace = next;
        callouts.setHoveredFace(next);
        updateHighlights();
      }
    });
  }

  function leave() {
    if (hoveredFace) {
      hoveredFace = null;
      callouts.setHoveredFace(null);
      updateHighlights();
    }
  }

  function finish(event) {
    if (drag?.id === event.pointerId && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 5) drag = null;
    const click = drag?.id === event.pointerId;
    drag = null;
    if (!click || !onPick || !spans) return;
    const hit = raycastFace(event.clientX, event.clientY);
    if (!hit) return;
    if (hit.missingBrep) { onUnavailable?.('这个三角面没有原始 BRep 面编号，无法标注。'); return; }
    if (callouts.editFace(hit)) return;
    selectFace(hit);
    onPick(hit);
  }

  function cancelDrag() { drag = null; }
  canvas.addEventListener('pointerdown', start);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerleave', leave);
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', cancelDrag);

  return {
    load,
    fit,
    selectFace,
    holeKey,
    setCalloutEditor(options) { callouts.setEditor(options); },
    setAnnotations(list) { annotations = Array.isArray(list) ? list : []; callouts.setMarks(annotations); updateHighlights(); },
    setMode(mode) {
      pointerMode = mode === 'pan' ? 'pan' : 'rotate';
      controls.mouseButtons.LEFT = pointerMode === 'pan' ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
      controls.touches.ONE = pointerMode === 'pan' ? THREE.TOUCH.PAN : THREE.TOUCH.ROTATE;
      canvas.classList.toggle('pan-mode', pointerMode === 'pan');
    },
    zoom(factor) {
      if (!spans || !(factor > 0)) return;
      const offset = camera.position.clone().sub(controls.target);
      offset.setLength(THREE.MathUtils.clamp(offset.length() / factor, controls.minDistance, controls.maxDistance));
      camera.position.copy(controls.target).add(offset);
      controls.update();
    },
    setCandidateFaces(faces) { candidateFaces = faces; callouts.setChecked(faces); updateHighlights(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(hoverRaf);
      cancelLoad();
      observer.disconnect();
      controls.dispose();
      canvas.removeEventListener('pointerdown', start);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('pointerup', finish);
      canvas.removeEventListener('pointercancel', cancelDrag);
      clear();
      materials.forEach(material => material.dispose());
      edgeMat.dispose();
      callouts.dispose();
      dock.remove();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

// 共享单实例离屏 WebGL 渲染器：为采购工作台与申请列表按需生成铨洲风格 3D 零件缩略图（避免多 WebGL 上下文耗尽）
let thumbRenderer = null;
let thumbQueue = Promise.resolve();

function renderStepThumbnailNow(bytes, { marks = [], width = 176, height = 132 } = {}) {
  return parseStepWorker(bytes, { linearDeflection: 0.03 }).then(message => {
    if (!thumbRenderer) {
      thumbRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
      thumbRenderer.setPixelRatio(2);
    }
    thumbRenderer.setSize(width, height, false);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf2f4f7);
    const camera = new THREE.PerspectiveCamera(32, width / height, 0.01, 10000);
    camera.up.set(0, 0, 1);
    scene.add(camera);
    const hemi = new THREE.HemisphereLight(0xffffff, 0xcbd0d8, 1.38);
    const keyL = new THREE.DirectionalLight(0xffffff, 1.65);
    keyL.position.set(2.4, 2.8, 4.2);
    const fillL = new THREE.DirectionalLight(0xf6f8fc, 0.8);
    fillL.position.set(-3.2, -1.8, 2.2);
    camera.add(keyL, fillL);
    scene.add(hemi);

    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xd2d7de, roughness: 0.45, metalness: 0.14, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    const tapMat = new THREE.MeshStandardMaterial({
      color: 0x2563eb, roughness: 0.36, metalness: 0.1, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x22272e, transparent: true, opacity: 0.86 });
    const mats = [bodyMat, tapMat];

    const group = new THREE.Group();
    const edgeGroup = new THREE.Group();
    scene.add(group, edgeGroup);
    const disposables = [bodyMat, tapMat, edgeMat];
    const markedSet = new Set(marks.filter(m => m.kind !== 'plain').map(m => `${m.meshIndex}/${m.faceIndex}`));

    message.meshes.forEach((source, meshIndex) => {
      const positions = source.attributes?.position?.array;
      if (!positions?.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      if (source.index?.array) geometry.setIndex(new THREE.BufferAttribute(source.index.array, 1));
      if (source.attributes.normal?.array?.length === positions.length) {
        geometry.setAttribute('normal', new THREE.BufferAttribute(source.attributes.normal.array, 3));
      } else {
        geometry.computeVertexNormals();
      }
      const count = Math.floor((geometry.index?.count ?? geometry.attributes.position.count) / 3);
      if (!count) { geometry.dispose(); return; }
      const ranges = (source.brep_faces || []).map(({ first, last }, faceIndex) => ({ first, last, faceIndex }))
        .filter(r => Number.isInteger(r.first) && Number.isInteger(r.last) && r.first >= 0 && r.last >= r.first && r.last < count)
        .sort((a, b) => a.first - b.first);

      let cursor = 0;
      for (const r of ranges) {
        if (!markedSet.has(`${meshIndex}/${r.faceIndex}`)) continue;
        if (cursor < r.first) geometry.addGroup(cursor * 3, (r.first - cursor) * 3, 0);
        geometry.addGroup(r.first * 3, (r.last - r.first + 1) * 3, 1);
        cursor = r.last + 1;
      }
      if (cursor < count) geometry.addGroup(cursor * 3, (count - cursor) * 3, 0);

      const mesh = new THREE.Mesh(geometry, mats);
      group.add(mesh);
      disposables.push(geometry);

      const edgeGeom = buildBrepFeatureEdges(geometry, ranges);
      if (edgeGeom) {
        edgeGroup.add(new THREE.LineSegments(edgeGeom, edgeMat));
        disposables.push(edgeGeom);
      }
    });

    const box = new THREE.Box3().setFromObject(group);
    if (box.isEmpty()) {
      for (const d of disposables) d.dispose();
      throw new Error('空 STEP 模型');
    }
    const spans = box.getSize(new THREE.Vector3());
    const offset = box.getCenter(new THREE.Vector3()).multiplyScalar(-1);
    group.position.copy(offset);
    edgeGroup.position.copy(offset);
    group.updateMatrixWorld(true);
    edgeGroup.updateMatrixWorld(true);

    const radius = Math.max(spans.length() / 2, 0.01);
    const back = new THREE.Vector3(1.25, -1.45, 1.05).normalize();
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) * 0.92;
    camera.near = radius / 1000;
    camera.far = dist * 8;
    camera.position.copy(back).multiplyScalar(dist);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();

    thumbRenderer.render(scene, camera);
    return new Promise(resolve => {
      thumbRenderer.domElement.toBlob(blob => {
        const dataUrl = thumbRenderer.domElement.toDataURL('image/png');
        for (const d of disposables) d.dispose();
        resolve({ blob, dataUrl, dimensions: spans.toArray() });
      }, 'image/png');
    });
  });
}

function renderThumbnail(bytes, options = {}) {
  const job = thumbQueue.then(() => renderStepThumbnailNow(bytes, options));
  thumbQueue = job.catch(() => {});
  return job;
}

window.GitpolarProcurementViewer = Object.freeze({ create, mountHolePicker, renderThumbnail });
