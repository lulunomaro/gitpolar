// 铨洲智造 6.8 元 CNC 活动自动 DFM 规则与几何检测引擎（纯 JS，浏览器 / 3D 预览器 / Node 单测通用）

export const QUANZHOU_68_RULES = Object.freeze({
  maxFileBytes: 7 * 1024 * 1024, // STEP 单文件上限 7 MB
  minLengthMm: 10,
  minWidthMm: 10,
  minThicknessMm: 1,
  maxLengthMm: 650,
  maxWidthMm: 450,
  safeWidthWarnMm: 440,
  maxThicknessMm: 30,
  sideFeatureHeightWarnMm: 200,
  standardThicknessesMm: Object.freeze([1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 16, 18, 20, 30]),
  thicknessToleranceMm: 0.06,
  thinPlateBanMaxThicknessMm: 10,
  thinPlateBanMinSpanMm: 100,
  ultraThinNoPocketThicknessMm: 4,
  minHoleDiameterMm: 1.2,
  maxHoleDepthRatio: 5.0,
  warnHoleDepthRatio: 4.5,
  maxTiltDeg: 3.0,
  minTapWallMarginMm: 1.0,
  maxRecommendedChamferMm: 0.55,
  hardFailChamferMm: 1.05,
  tapDrillsMm: Object.freeze({
    M2: { drill: 1.6, nominal: 2.0 },
    'M2.5': { drill: 2.05, nominal: 2.5 },
    M3: { drill: 2.5, nominal: 3.0 },
    M4: { drill: 3.3, nominal: 4.0 },
    M5: { drill: 4.2, nominal: 5.0 },
    M6: { drill: 5.0, nominal: 6.0 },
    M8: { drill: 6.8, nominal: 8.0 },
    M10: { drill: 8.5, nominal: 10.0 },
    M12: { drill: 10.2, nominal: 12.0 },
  }),
});

const round2 = value => Math.round(Number(value || 0) * 100) / 100;
const round1 = value => Math.round(Number(value || 0) * 10) / 10;

function vecLen(x, y, z) {
  return Math.hypot(x, y, z);
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function norm3(v) {
  const len = vecLen(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
}

function countRootOccurrences(root) {
  if (!root || typeof root !== 'object') return 0;
  let leafProducts = 0;
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    const meshes = Array.isArray(node.meshes) ? node.meshes : [];
    const children = Array.isArray(node.children) ? node.children : [];
    if (meshes.length && !children.length) leafProducts++;
    for (const child of children) visit(child);
  }
  visit(root);
  return leafProducts;
}

function countDisconnectedBoxes(boxes, eps = 0.08) {
  if (boxes.length <= 1) return boxes.length;
  const parents = boxes.map((_, i) => i);
  const find = i => {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]];
      i = parents[i];
    }
    return i;
  };
  const overlaps = (a, b) => (
    a.min[0] <= b.max[0] + eps && a.max[0] + eps >= b.min[0] &&
    a.min[1] <= b.max[1] + eps && a.max[1] + eps >= b.min[1] &&
    a.min[2] <= b.max[2] + eps && a.max[2] + eps >= b.min[2]
  );
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlaps(boxes[i], boxes[j])) {
        parents[find(i)] = find(j);
      }
    }
  }
  const roots = new Set();
  for (let i = 0; i < boxes.length; i++) roots.add(find(i));
  return roots.size;
}

/**
 * 从 OCCT STEP 解析出的 meshes / holes / root 中提取用于 6.8 活动 DFM 检测的真实几何特征。
 * 纯数值计算，不依赖 DOM 或 Three.js。
 */
export function extractStepDfmMetrics(meshes = [], holes = [], root = null) {
  const validMeshes = [];
  const globalMin = [Infinity, Infinity, Infinity];
  const globalMax = [-Infinity, -Infinity, -Infinity];
  const meshBoxes = [];

  for (let meshIndex = 0; meshIndex < (meshes || []).length; meshIndex++) {
    const source = meshes[meshIndex];
    const pos = source?.attributes?.position?.array;
    if (!pos?.length) continue;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < min[0]) min[0] = x;
      if (y < min[1]) min[1] = y;
      if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x;
      if (y > max[1]) max[1] = y;
      if (z > max[2]) max[2] = z;
    }
    if (!Number.isFinite(min[0])) continue;
    for (let a = 0; a < 3; a++) {
      if (min[a] < globalMin[a]) globalMin[a] = min[a];
      if (max[a] > globalMax[a]) globalMax[a] = max[a];
    }
    meshBoxes.push({ min, max });
    validMeshes.push({ meshIndex, source });
  }

  if (!validMeshes.length || !Number.isFinite(globalMin[0])) {
    return null;
  }

  const rawDims = [
    globalMax[0] - globalMin[0],
    globalMax[1] - globalMin[1],
    globalMax[2] - globalMin[2],
  ];
  const axisOrder = [0, 1, 2].sort((a, b) => rawDims[b] - rawDims[a]);
  const lengthMm = round2(rawDims[axisOrder[0]]);
  const widthMm = round2(rawDims[axisOrder[1]]);
  const thicknessMm = round2(rawDims[axisOrder[2]]);
  const thicknessAxis = axisOrder[2];
  const primaryZ = [0, 0, 0];
  primaryZ[thicknessAxis] = 1;
  const uAxis = axisOrder[0];
  const vAxis = axisOrder[1];

  const disconnectedBodies = countDisconnectedBoxes(meshBoxes);
  const rootOccurrences = countRootOccurrences(root);
  // 两个以上空间分离实体，或装配体多 Occurrence 且多网格，均判定为多实体/装配体
  const solidCount = Math.max(
    disconnectedBodies,
    (validMeshes.length > 1 && rootOccurrences > 1) ? rootOccurrences : 1,
  );

  const holeFaceKeys = new Set();
  const holeMetrics = [];
  for (let i = 0; i < (holes || []).length; i++) {
    const hole = holes[i];
    const faces = Array.isArray(hole?.faces) ? hole.faces : [];
    const faceKeys = faces.map(f => `${f.meshIndex}/${f.faceIndex}`);
    for (const key of faceKeys) holeFaceKeys.add(key);

    const diameter = Number(hole?.diameter || 0);
    if (!(diameter > 0)) continue;
    const ends = Array.isArray(hole?.ends) && hole.ends.length === 2 ? hole.ends : null;
    let axis = Array.isArray(hole?.axis) && hole.axis.length === 3 ? norm3(hole.axis) : null;
    let depth = Number(hole?.depth || 0);
    if (ends) {
      const dx = ends[1][0] - ends[0][0];
      const dy = ends[1][1] - ends[0][1];
      const dz = ends[1][2] - ends[0][2];
      const dist = vecLen(dx, dy, dz);
      if (!(depth > 0)) depth = dist;
      if (!axis && dist > 1e-6) axis = [dx / dist, dy / dist, dz / dist];
    }
    axis = axis || primaryZ;
    const maxAxisDot = Math.max(Math.abs(axis[0]), Math.abs(axis[1]), Math.abs(axis[2]));
    const clampedDot = Math.min(1, Math.max(0, maxAxisDot));
    const tiltDeg = round2(Math.acos(clampedDot) * 180 / Math.PI);
    const isTilted = tiltDeg > QUANZHOU_68_RULES.maxTiltDeg;
    const zAlign = Math.abs(dot3(axis, primaryZ));
    const isSideHole = !isTilted && zAlign < 0.2;

    // 侧方向分类 (+X/-X/+Y/-Y)
    let sideDir = '';
    if (isSideHole) {
      const absA = [Math.abs(axis[0]), Math.abs(axis[1]), Math.abs(axis[2])];
      const dom = absA[0] >= absA[1] && absA[0] >= absA[2] ? 0 : absA[1] >= absA[2] ? 1 : 2;
      const center = hole.center || (ends ? [(ends[0][0] + ends[1][0]) / 2, (ends[0][1] + ends[1][1]) / 2, (ends[0][2] + ends[1][2]) / 2] : [0, 0, 0]);
      const mid = (globalMin[dom] + globalMax[dom]) / 2;
      sideDir = `${['X', 'Y', 'Z'][dom]}${center[dom] >= mid ? '+' : '-'}`;
    }

    // 距外边界最小单边余量（孔心到非轴向四个包络面的最小距离 - 半径）
    const center = Array.isArray(hole?.center) && hole.center.length === 3
      ? hole.center
      : (ends ? [(ends[0][0] + ends[1][0]) / 2, (ends[0][1] + ends[1][1]) / 2, (ends[0][2] + ends[1][2]) / 2] : null);
    let minEdgeDist = null;
    if (center && !isTilted) {
      const absA = [Math.abs(axis[0]), Math.abs(axis[1]), Math.abs(axis[2])];
      const domAxis = absA[0] >= absA[1] && absA[0] >= absA[2] ? 0 : absA[1] >= absA[2] ? 1 : 2;
      let dMin = Infinity;
      for (let a = 0; a < 3; a++) {
        if (a === domAxis) continue;
        dMin = Math.min(dMin, center[a] - globalMin[a], globalMax[a] - center[a]);
      }
      if (Number.isFinite(dMin)) minEdgeDist = round2(dMin);
    }

    holeMetrics.push({
      index: i + 1,
      diameter: round2(diameter),
      depth: round2(depth),
      depthRatio: diameter > 0 ? round2(depth / diameter) : 0,
      isSideHole,
      sideDir,
      isTilted,
      tiltDeg,
      manualOnly: Boolean(hole?.manualOnly),
      minEdgeDistMm: minEdgeDist,
      faceKeys,
      primaryFace: faces[0] || null,
    });
  }

  // 遍历非孔 BRep 面，分析：顶/底平面覆盖率与台阶、大倒角/斜面、3D 平面 R 角 / 自由曲面
  let topExtremeArea = 0;
  let bottomExtremeArea = 0;
  let topStepArea = 0;
  let bottomStepArea = 0;
  let topStepFaceCount = 0;
  let bottomStepFaceCount = 0;
  let totalPlanarOrthogonalArea = 0;
  let totalAllFaceArea = 0;

  let chamferCount = 0;
  let hardChamferCount = 0;
  let maxChamferSpanMm = 0;
  let topSideChamferCount = 0;
  let bottomSideChamferCount = 0;
  let curved3dFaceCount = 0;
  let maxCurved3dSpanMm = 0;
  const zMin = globalMin[thicknessAxis];
  const zMax = globalMax[thicknessAxis];
  const zMid = (zMin + zMax) / 2;
  const bboxFaceArea = Math.max(1e-6, lengthMm * widthMm);

  for (const { meshIndex, source } of validMeshes) {
    const pos = source.attributes?.position?.array;
    const idx = source.index?.array;
    const brepFaces = Array.isArray(source.brep_faces) ? source.brep_faces : [];
    if (!pos || !idx || !brepFaces.length) continue;
    const triTotal = Math.floor(idx.length / 3);

    for (let faceIndex = 0; faceIndex < brepFaces.length; faceIndex++) {
      if (holeFaceKeys.has(`${meshIndex}/${faceIndex}`)) continue;
      const range = brepFaces[faceIndex];
      if (!Number.isInteger(range?.first) || !Number.isInteger(range?.last) || range.first < 0 || range.last < range.first || range.last >= triTotal) {
        continue;
      }
      const triCount = range.last - range.first + 1;
      const stride = Math.max(1, Math.ceil(triCount / 96));

      let areaSum = 0;
      let avgNx = 0, avgNy = 0, avgNz = 0;
      let fzMin = Infinity, fzMax = -Infinity;
      let fuMin = Infinity, fuMax = -Infinity;
      let fvMin = Infinity, fvMax = -Infinity;
      const sampleNormals = [];

      for (let t = range.first; t <= range.last; t += stride) {
        const i0 = idx[t * 3] * 3;
        const i1 = idx[t * 3 + 1] * 3;
        const i2 = idx[t * 3 + 2] * 3;
        const p0 = [pos[i0], pos[i0 + 1], pos[i0 + 2]];
        const p1 = [pos[i1], pos[i1 + 1], pos[i1 + 2]];
        const p2 = [pos[i2], pos[i2 + 1], pos[i2 + 2]];
        const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        const cr = cross3(e1, e2);
        const crLen = vecLen(cr[0], cr[1], cr[2]);
        if (crLen < 1e-10) continue;
        const triArea = 0.5 * crLen * stride;
        const n = [cr[0] / crLen, cr[1] / crLen, cr[2] / crLen];
        areaSum += triArea;
        avgNx += n[0] * triArea;
        avgNy += n[1] * triArea;
        avgNz += n[2] * triArea;
        sampleNormals.push(n);

        for (const p of [p0, p1, p2]) {
          const pz = p[thicknessAxis], pu = p[uAxis], pv = p[vAxis];
          if (pz < fzMin) fzMin = pz;
          if (pz > fzMax) fzMax = pz;
          if (pu < fuMin) fuMin = pu;
          if (pu > fuMax) fuMax = pu;
          if (pv < fvMin) fvMin = pv;
          if (pv > fvMax) fvMax = pv;
        }
      }

      if (!(areaSum > 1e-4) || !sampleNormals.length) continue;
      totalAllFaceArea += areaSum;

      const avgLen = vecLen(avgNx, avgNy, avgNz);
      const meanNormal = avgLen > 1e-12 ? [avgNx / avgLen, avgNy / avgLen, avgNz / avgLen] : [0, 0, 1];
      let minDot = 1;
      let maxAbsNz = 0;
      let minAbsNz = 1;
      let sumAbsNz = 0;
      for (const n of sampleNormals) {
        const d = dot3(n, meanNormal);
        if (d < minDot) minDot = d;
        const az = Math.abs(n[thicknessAxis]);
        if (az > maxAbsNz) maxAbsNz = az;
        if (az < minAbsNz) minAbsNz = az;
        sumAbsNz += az;
      }
      const isPlanar = minDot > 0.994; // 约 <= 6° 法向波动视为平面
      const zSpan = fzMax - fzMin;
      const uSpan = fuMax - fuMin;
      const vSpan = fvMax - fvMin;
      const faceMaxSpan = Math.max(zSpan, uSpan, vSpan);
      const meanAbsZ = Math.abs(meanNormal[thicknessAxis]);

      if (isPlanar) {
        const maxComp = Math.max(Math.abs(meanNormal[0]), Math.abs(meanNormal[1]), Math.abs(meanNormal[2]));
        if (maxComp > 0.995) {
          totalPlanarOrthogonalArea += areaSum;
        }
        // 顶/底平面与台阶面检测
        if (meanAbsZ > 0.985) {
          const facingTop = meanNormal[thicknessAxis] > 0;
          const nearTop = Math.abs(fzMax - zMax) <= 0.08 && Math.abs(fzMin - zMax) <= 0.08;
          const nearBottom = Math.abs(fzMin - zMin) <= 0.08 && Math.abs(fzMax - zMin) <= 0.08;
          if (nearTop && facingTop) {
            topExtremeArea += areaSum;
          } else if (nearBottom && !facingTop) {
            bottomExtremeArea += areaSum;
          } else if (areaSum > 2.0) {
            // 位于板厚内部的朝上/朝下平面台阶
            if (facingTop && zMax - fzMax > 0.15) {
              topStepFaceCount++;
              topStepArea += areaSum;
            } else if (!facingTop && fzMin - zMin > 0.15) {
              bottomStepFaceCount++;
              bottomStepArea += areaSum;
            }
          }
        } else if (meanAbsZ >= 0.2 && meanAbsZ <= 0.96) {
          // 倾斜斜面 / 倒角面（与主加工厚度轴夹角 16°~78°）
          if (zSpan > QUANZHOU_68_RULES.maxRecommendedChamferMm && faceMaxSpan > 0.7) {
            chamferCount++;
            const spanRounded = round2(zSpan);
            if (spanRounded > maxChamferSpanMm) maxChamferSpanMm = spanRounded;
            if (zSpan > QUANZHOU_68_RULES.hardFailChamferMm) hardChamferCount++;
            const faceZCenter = (fzMin + fzMax) / 2;
            if (faceZCenter >= zMid) topSideChamferCount++;
            else bottomSideChamferCount++;
          }
        }
      } else {
        // 曲面 BRep 面：
        // 若所有法向几乎纯水平（maxAbsNz < 0.12），则为普通三轴垂直侧壁圆角/外轮廓 R 角（完全正常且鼓励），不报异常。
        // 若法向含明显 Z 分量变化（0.15 < avgAbsNz < 0.96 或法向在 Z 方向有显著曲率），说明是平面倒 3D R 角 / 球面 / 环面 / 孔底圆弧！
        const avgAbsNz = sumAbsNz / sampleNormals.length;
        const zCurvature = maxAbsNz - minAbsNz;
        const is3dPlanarFilletOrFreeform = (
          (maxAbsNz > 0.22 && (zCurvature > 0.18 || (avgAbsNz > 0.2 && avgAbsNz < 0.94)))
          && zSpan > 0.35
          && faceMaxSpan > 0.6
          && areaSum > 0.8
        );
        if (is3dPlanarFilletOrFreeform) {
          curved3dFaceCount++;
          const sp = round2(zSpan);
          if (sp > maxCurved3dSpanMm) maxCurved3dSpanMm = sp;
        }
      }
    }
  }

  const partAlignedToAxes = totalAllFaceArea > 0 ? (totalPlanarOrthogonalArea / totalAllFaceArea) >= 0.35 : true;
  const topExtremeAreaRatio = round2(Math.min(1, topExtremeArea / bboxFaceArea));
  const bottomExtremeAreaRatio = round2(Math.min(1, bottomExtremeArea / bboxFaceArea));
  const sideHoleDirs = [...new Set(holeMetrics.filter(h => h.isSideHole && h.sideDir).map(h => h.sideDir))];

  return {
    dimensions: [lengthMm, widthMm, thicknessMm],
    rawDimensions: rawDims.map(round2),
    thicknessAxis,
    meshCount: validMeshes.length,
    solidCount,
    partAlignedToAxes,
    holes: holeMetrics,
    sideHoleCount: holeMetrics.filter(h => h.isSideHole).length,
    sideHoleDirs,
    topExtremeAreaRatio,
    bottomExtremeAreaRatio,
    topStepFaceCount,
    bottomStepFaceCount,
    topStepArea: round2(topStepArea),
    bottomStepArea: round2(bottomStepArea),
    chamferCount,
    hardChamferCount,
    maxChamferSpanMm: round2(maxChamferSpanMm),
    bothSidesChamfer: topSideChamferCount > 0 && bottomSideChamferCount > 0,
    curved3dFaceCount,
    maxCurved3dSpanMm: round2(maxCurved3dSpanMm),
  };
}

export function findNearestStandardThickness(thicknessMm) {
  const list = QUANZHOU_68_RULES.standardThicknessesMm;
  let best = list[0];
  let bestDiff = Math.abs(thicknessMm - best);
  for (const val of list) {
    const diff = Math.abs(thicknessMm - val);
    if (diff < bestDiff) {
      best = val;
      bestDiff = diff;
    }
  }
  return { nearest: best, diff: round2(bestDiff), isStandard: bestDiff <= QUANZHOU_68_RULES.thicknessToleranceMm };
}

function normalizeThreadSpec(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  const match = /^M(\d+(?:\.\d+)?)/.exec(s);
  return match ? `M${match[1]}` : s;
}

function formatSizeMb(bytes) {
  return `${(Number(bytes || 0) / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 综合几何数据 + 表单参数（材料 / 表面处理 / 攻丝标注 / 文件大小），按铨洲智造 6.8 元活动规则执行完整 DFM 检测。
 */
export function evaluateQuanzhou68Dfm({
  geometry = null,
  fileSizeBytes = 0,
  fileName = '',
  material = '',
  surface = '',
  threads = [],
  quantity = 1,
} = {}) {
  const checks = [];
  const add = (id, name, status, actual, limit, detail) => {
    checks.push({ id, name, status, actual, limit, detail });
  };

  // 1. STEP 文件大小 <= 7 MB
  if (Number(fileSizeBytes) > 0) {
    const sizeText = formatSizeMb(fileSizeBytes);
    if (fileSizeBytes > QUANZHOU_68_RULES.maxFileBytes) {
      add(
        'file_size',
        'STEP 文件大小',
        'fail',
        sizeText,
        '≤ 7.00 MB',
        `当前 STEP 文件 ${sizeText} 超过铨洲 6.8 活动 7 MB 上限，请简化模型圆角/刻字或拆分重新导出。`,
      );
    } else {
      add('file_size', 'STEP 文件大小', 'pass', sizeText, '≤ 7.00 MB', '文件体积符合上传限制。');
    }
  }

  let dimsText = '';
  let nearestThickness = null;

  if (geometry && Array.isArray(geometry.dimensions) && geometry.dimensions.length === 3) {
    const [L, W, T] = geometry.dimensions.map(Number);
    dimsText = `${round1(L)} × ${round1(W)} × ${round1(T)} mm`;

    // 2. 单实体检查（严禁装配体 / 拼板）
    const solids = Number(geometry.solidCount || 1);
    if (solids > 1) {
      add(
        'single_solid',
        '单实体限制（禁装配体/拼板）',
        'fail',
        `检测到 ${solids} 个实体`,
        '仅限 1 个独立零件',
        `检测到 ${solids} 个独立实体/装配体，铨洲 6.8 活动严禁上传装配体或拼板件（违规易被判 NG 甚至封号），请拆分为单个零件 STEP。`,
      );
    } else {
      add('single_solid', '单实体限制（禁装配体/拼板）', 'pass', '单实体', '仅限 1 个独立零件', '单零件实体，非装配体或拼板。');
    }

    // 3. 外形尺寸上下限：10×10×1 mm ~ 650×450×30 mm
    const tooSmall = L < QUANZHOU_68_RULES.minLengthMm - 0.05
      || W < QUANZHOU_68_RULES.minWidthMm - 0.05
      || T < QUANZHOU_68_RULES.minThicknessMm - 0.03;
    const tooLarge = L > QUANZHOU_68_RULES.maxLengthMm + 0.05
      || W > QUANZHOU_68_RULES.maxWidthMm + 0.05
      || T > QUANZHOU_68_RULES.maxThicknessMm + 0.05;
    if (tooSmall) {
      add(
        'bbox_size',
        '外形尺寸范围',
        'fail',
        dimsText,
        '10×10×1 ～ 650×450×30 mm',
        `实测外形 ${dimsText} 小于铨洲 6.8 最小尺寸（10 × 10 × 1 mm），无法走 6.8 活动。`,
      );
    } else if (tooLarge) {
      const overBits = [];
      if (L > QUANZHOU_68_RULES.maxLengthMm + 0.05) overBits.push(`长 ${round1(L)} > 650 mm`);
      if (W > QUANZHOU_68_RULES.maxWidthMm + 0.05) overBits.push(`宽 ${round1(W)} > 450 mm`);
      if (T > QUANZHOU_68_RULES.maxThicknessMm + 0.05) overBits.push(`厚 ${round1(T)} > 30 mm`);
      add(
        'bbox_size',
        '外形尺寸范围',
        'fail',
        dimsText,
        '≤ 650 × 450 × 30 mm',
        `超出铨洲 6.8 最大加工尺寸（${overBits.join('，')}），需缩小尺寸、拆分零件或改走常规 CNC 报价。`,
      );
    } else if (W > QUANZHOU_68_RULES.safeWidthWarnMm) {
      add(
        'bbox_size',
        '外形尺寸范围',
        'warn',
        dimsText,
        '≤ 650 × 450 × 30 mm',
        `宽度 ${round1(W)} mm 接近 450 mm 极限（部分机台建议 ≤ 440 mm），提交后请注意铨洲自动审核结果。`,
      );
    } else {
      add('bbox_size', '外形尺寸范围', 'pass', dimsText, '10×10×1 ～ 650×450×30 mm', '长宽高均在 6.8 活动加工范围内。');
    }

    // 4. 标准板材厚度与非标薄板红线
    const thickInfo = findNearestStandardThickness(T);
    nearestThickness = thickInfo.nearest;
    const hasDoubleSteps = Boolean(geometry.topStepFaceCount > 0 && geometry.bottomStepFaceCount > 0);
    if (thickInfo.isStandard) {
      add(
        'standard_thickness',
        '标准板厚匹配',
        'pass',
        `${round2(T)} mm（标准 ${thickInfo.nearest} mm）`,
        '1/2/3/4/5/6/8/10/12/15/16/18/20/30 mm',
        `命中铨洲 6061 标准板厚 ${thickInfo.nearest} mm。`,
      );
    } else if (T < QUANZHOU_68_RULES.thinPlateBanMaxThicknessMm && (L >= QUANZHOU_68_RULES.thinPlateBanMinSpanMm || W >= QUANZHOU_68_RULES.thinPlateBanMinSpanMm)) {
      add(
        'standard_thickness',
        '标准板厚与薄板红线',
        'fail',
        `${round2(T)} mm（非标大薄板）`,
        '1/2/3/4/5/6/8/10/12/15/16/18/20/30 mm',
        `实测厚度 ${round2(T)} mm 为非标准厚度且属于 10 mm 以下大尺寸薄板（${round1(L)}×${round1(W)} mm），铨洲 6.8 规则明文禁止（极易判 NG 或封号），请改为标准板厚 ${thickInfo.nearest} mm。`,
      );
    } else if (hasDoubleSteps) {
      add(
        'standard_thickness',
        '标准板厚与双面特征',
        'fail',
        `${round2(T)} mm（非标厚+双面台阶）`,
        '标准板厚或反面仅圆形沉头孔',
        `实测厚度 ${round2(T)} mm 非标准板厚，且检测到正反双面台阶；铨洲非标厚度反面仅支持圆形沉头孔，建议改为标准板厚 ${thickInfo.nearest} mm。`,
      );
    } else {
      add(
        'standard_thickness',
        '标准板厚匹配',
        'fail',
        `${round2(T)} mm（非标准厚度）`,
        '1/2/3/4/5/6/8/10/12/15/16/18/20/30 mm',
        `实测厚度 ${round2(T)} mm 不在铨洲 6.8 标准板厚序列内，非标厚件易被加价或判 NG，建议改为最接近的标准厚度 ${thickInfo.nearest} mm。`,
      );
    }

    // 5. < 4 mm 超薄板禁止大范围飞面减薄
    if (T < QUANZHOU_68_RULES.ultraThinNoPocketThicknessMm + 0.05) {
      const topPocketHeavy = geometry.topStepFaceCount > 0 && geometry.topExtremeAreaRatio < 0.45 && geometry.topStepArea > 20;
      const botPocketHeavy = geometry.bottomStepFaceCount > 0 && geometry.bottomExtremeAreaRatio < 0.45 && geometry.bottomStepArea > 20;
      if (topPocketHeavy || botPocketHeavy) {
        add(
          'thin_plate_pocket',
          '薄板（<4mm）禁大范围飞面',
          'fail',
          `厚 ${round2(T)} mm · 顶/底原面占比 ${Math.round(Math.min(geometry.topExtremeAreaRatio, geometry.bottomExtremeAreaRatio) * 100)}%`,
          '厚 < 4 mm 薄板不可大面积减薄',
          `厚度 ${round2(T)} mm 薄板存在较大范围降面/台阶切除，铨洲 6.8 活动规定 4 mm 以下薄板不允许大范围切除平面（装夹易变形 NG）。`,
        );
      }
    }

    // 6. 最小圆孔直径 >= 1.2 mm
    const holes = Array.isArray(geometry.holes) ? geometry.holes : [];
    const tinyHoles = holes.filter(h => h.diameter > 0 && h.diameter < QUANZHOU_68_RULES.minHoleDiameterMm - 0.02);
    if (tinyHoles.length) {
      const minD = Math.min(...tinyHoles.map(h => h.diameter));
      add(
        'min_hole_diameter',
        '最小圆孔直径',
        'fail',
        `${tinyHoles.length} 处 < 1.2 mm（最小 Ø${round2(minD)} mm）`,
        '≥ 1.2 mm',
        `检测到 ${tinyHoles.length} 处圆孔直径小于 1.2 mm（最小 Ø${round2(minD)} mm），铨洲 6.8 活动不支持微小孔（钻头易断会被判 NG）。`,
      );
    } else if (holes.length) {
      const minD = Math.min(...holes.map(h => h.diameter));
      add('min_hole_diameter', '最小圆孔直径', 'pass', `最小 Ø${round2(minD)} mm（共 ${holes.length} 孔）`, '≥ 1.2 mm', '所有识别到的圆孔直径均 ≥ 1.2 mm。');
    }

    // 7. 孔深径比 < 5D
    const deepHoles = holes.filter(h => !h.manualOnly && h.depthRatio >= QUANZHOU_68_RULES.maxHoleDepthRatio + 0.02);
    const nearDeepHoles = holes.filter(h => !h.manualOnly && h.depthRatio >= QUANZHOU_68_RULES.warnHoleDepthRatio && h.depthRatio < QUANZHOU_68_RULES.maxHoleDepthRatio + 0.02);
    if (deepHoles.length) {
      const worst = deepHoles.reduce((a, b) => (b.depthRatio > a.depthRatio ? b : a), deepHoles[0]);
      add(
        'hole_depth_ratio',
        '孔深径比上限',
        'fail',
        `${deepHoles.length} 处 ≥ 5D（最大 ${worst.depthRatio}D）`,
        '< 5 倍孔径（5D）',
        `检测到 ${deepHoles.length} 处深孔超限（最深 Ø${worst.diameter} mm × 深 ${worst.depth} mm = ${worst.depthRatio}D），铨洲 6.8 活动孔深径比须小于 5 倍径。`,
      );
    } else if (nearDeepHoles.length) {
      const worst = nearDeepHoles.reduce((a, b) => (b.depthRatio > a.depthRatio ? b : a), nearDeepHoles[0]);
      add(
        'hole_depth_ratio',
        '孔深径比上限',
        'warn',
        `最大 ${worst.depthRatio}D（接近 5D）`,
        '< 5 倍孔径（5D）',
        `存在深径比接近 5D 的较深孔（Ø${worst.diameter} mm × 深 ${worst.depth} mm），建议核对排屑与攻丝有效深度。`,
      );
    } else if (holes.length) {
      const maxR = Math.max(0, ...holes.filter(h => !h.manualOnly).map(h => h.depthRatio || 0));
      add('hole_depth_ratio', '孔深径比上限', 'pass', `最大 ${round2(maxR)}D`, '< 5D', '所有孔深径比均小于 5 倍径。');
    }

    // 8. 斜面孔 / 非正交孔检查（当零件本身对齐坐标轴时触发，避免零件整体斜放误报）
    const tiltedHoles = geometry.partAlignedToAxes !== false
      ? holes.filter(h => h.isTilted)
      : [];
    if (tiltedHoles.length) {
      const maxTilt = Math.max(...tiltedHoles.map(h => h.tiltDeg || 0));
      add(
        'tilted_holes',
        '正交孔位（禁斜面打孔）',
        'fail',
        `${tiltedHoles.length} 处倾斜孔（偏角 ${round1(maxTilt)}°）`,
        '仅支持 0° / 90° 正交孔',
        `检测到 ${tiltedHoles.length} 处非正交倾斜孔，铨洲 6.8 活动不支持斜面/曲面打孔（仅支持三轴正交与 90° 平面侧孔）。`,
      );
    } else if (holes.length) {
      const sideInfo = geometry.sideHoleCount > 0 ? `含 ${geometry.sideHoleCount} 处 90° 侧孔` : '全部正向通/盲孔';
      add('tilted_holes', '正交孔位（禁斜面打孔）', 'pass', sideInfo, '仅支持 0° / 90° 正交孔', '未发现斜面或非正交倾斜孔。');
    }

    // 9. 侧面高度 > 200mm 与多方向侧孔提醒
    if (geometry.sideHoleCount > 0 && W > QUANZHOU_68_RULES.sideFeatureHeightWarnMm) {
      add(
        'side_height_limit',
        '大高度侧面特征',
        'warn',
        `侧面宽/高 ${round1(W)} mm · ${geometry.sideHoleCount} 处侧孔`,
        '高度 > 200 mm 侧面仅支持圆孔',
        `零件宽度/高度超过 200 mm 且含侧面孔位，铨洲 6.8 活动侧面高度超 200 mm 时仅支持简单圆孔类特征。`,
      );
    }

    // 10. 攻丝底孔直径匹配、公制范围与单边壁厚 >= 1.0 mm
    const tapList = Array.isArray(threads) ? threads.filter(t => t && t.kind !== 'plain' && t.thread) : [];
    if (tapList.length) {
      const holeByFace = new Map();
      for (const h of holes) {
        for (const fk of (h.faceKeys || [])) holeByFace.set(fk, h);
      }
      const drillMismatches = [];
      const wallViolations = [];
      const unsupportedSpecs = [];
      const tapDepthViolations = [];

      for (const tap of tapList) {
        const spec = normalizeThreadSpec(tap.thread);
        const ref = QUANZHOU_68_RULES.tapDrillsMm[spec];
        const fk = `${tap.meshIndex}/${tap.faceIndex}`;
        const h = holeByFace.get(fk);
        if (!ref) {
          unsupportedSpecs.push(tap.thread);
          continue;
        }
        if (h) {
          if (Math.abs(h.diameter - ref.drill) > 0.16) {
            drillMismatches.push(`${spec}（实测 Ø${h.diameter} mm，应为底孔 Ø${ref.drill} mm）`);
          }
          const minDepthNeed = ref.nominal >= 3 ? 0.6 * ref.nominal : 0.8 * ref.nominal;
          if (h.depth > 5.05 * ref.nominal) {
            tapDepthViolations.push(`${spec}（深 ${h.depth} mm > 5D=${round1(5 * ref.nominal)} mm）`);
          } else if (h.depth > 0 && h.depth < minDepthNeed - 0.1) {
            tapDepthViolations.push(`${spec}（深 ${h.depth} mm < 最小牙深 ${round1(minDepthNeed)} mm）`);
          }
          if (Number.isFinite(h.minEdgeDistMm)) {
            const wallMargin = round2(h.minEdgeDistMm - ref.nominal / 2);
            if (wallMargin < QUANZHOU_68_RULES.minTapWallMarginMm - 0.03) {
              wallViolations.push(`${spec}（单边余量 ${wallMargin} mm < 1.0 mm）`);
            }
          }
        }
      }

      if (drillMismatches.length) {
        add(
          'tap_drill_match',
          '攻丝底孔建模校验',
          'fail',
          `${drillMismatches.length} 处底孔不符`,
          '须按标准螺纹底孔建模',
          `以下攻丝孔径与标准底孔不符：${drillMismatches.slice(0, 3).join('；')}。铨洲全自动识孔要求按底孔（如 M3 画 Ø2.5）建模，不可画公称孔径或过孔。`,
        );
      } else if (unsupportedSpecs.length) {
        add(
          'tap_drill_match',
          '攻丝规格范围',
          'warn',
          `含非常规螺纹 ${[...new Set(unsupportedSpecs)].slice(0, 3).join('、')}`,
          'M2 ～ M12 公制粗牙',
          `标注了非常规攻丝规格（${[...new Set(unsupportedSpecs)].join('、')}），请确认铨洲 6.8 活动是否支持该丝锥。`,
        );
      } else {
        add('tap_drill_match', '攻丝底孔建模校验', 'pass', `已标 ${tapList.length} 处螺纹孔`, 'M2～M12 标准底孔', '所有攻丝标注均匹配标准螺纹底孔直径。');
      }

      if (wallViolations.length) {
        add(
          'tap_wall_margin',
          '螺纹孔壁厚余量',
          'fail',
          `${wallViolations.length} 处余量 < 1.0 mm`,
          '单边侧壁余量 ≥ 1.0 mm',
          `攻丝孔距零件外边缘余量不足：${wallViolations.slice(0, 3).join('；')}，攻牙极易破壁报废被判 NG。`,
        );
      }
      if (tapDepthViolations.length) {
        add(
          'tap_depth_limit',
          '攻丝有效深度',
          'fail',
          `${tapDepthViolations.length} 处深度超限`,
          '0.6D～5D（M3以下≥0.8D）',
          `攻丝孔深度异常：${tapDepthViolations.slice(0, 3).join('；')}，不符合铨洲 6.8 攻丝深度要求。`,
        );
      }
    }

    // 11. 大倒角 (> C0.5) & 平面 3D R 角 / 自由曲面检查
    if (geometry.hardChamferCount > 0 || (geometry.chamferCount > 0 && geometry.bothSidesChamfer)) {
      add(
        'chamfer_limit',
        '倒角与斜面限制',
        'fail',
        `${geometry.chamferCount} 处大倒角/斜面（最大 ${geometry.maxChamferSpanMm} mm）`,
        '不画 > C0.5 倒角（默认免费去毛刺）',
        `检测到 ${geometry.chamferCount} 处大于 C0.5 的倒角或斜面（最大高 ${geometry.maxChamferSpanMm} mm${geometry.bothSidesChamfer ? '，且正反双面均有倒角' : ''}），铨洲 6.8 活动极易因大倒角/双面倒角判 NG，建议取消模型倒角（默认去毛刺 C0.1–C0.5）。`,
      );
    } else if (geometry.chamferCount > 0) {
      add(
        'chamfer_limit',
        '倒角与斜面限制',
        'warn',
        `${geometry.chamferCount} 处约 C${geometry.maxChamferSpanMm} 倒角`,
        '建议 ≤ C0.5 或不倒角',
        `检测到约 C${geometry.maxChamferSpanMm} 倒角，铨洲 6.8 活动建议尽量不画超过 C0.5 的倒角（留直角默认去毛刺）。`,
      );
    } else {
      add('chamfer_limit', '倒角与斜面限制', 'pass', '无超大倒角/斜面', '≤ C0.5', '未检测到超限大倒角或斜面特征。');
    }

    if (geometry.curved3dFaceCount > 0) {
      add(
        'planar_3d_fillet',
        '平面 R 角与 3D 曲面',
        'fail',
        `${geometry.curved3dFaceCount} 处平面 R 角 / 3D 曲面`,
        '禁止平面倒 R 角与自由曲面',
        `检测到 ${geometry.curved3dFaceCount} 处非垂直侧壁的 3D 曲面/平面 R 角（最大 Z 跨度 ${geometry.maxCurved3dSpanMm} mm），铨洲 6.8 活动禁止平面倒 R 角、孔底圆弧或球刀自由曲面（垂直型腔内角 R 角不受影响）。`,
      );
    } else {
      add('planar_3d_fillet', '平面 R 角与 3D 曲面', 'pass', '无平面 R 角 / 自由曲面', '仅限三轴平面与垂直侧壁圆角', '未检测到违规平面 R 角或 3D 自由曲面。');
    }

    // 12. 双面台阶 / 多面特征提醒
    if (hasDoubleSteps && thickInfo.isStandard) {
      add(
        'double_sided_steps',
        '正反双面台阶检查',
        'warn',
        `顶面 ${geometry.topStepFaceCount} 处 + 底面 ${geometry.bottomStepFaceCount} 处台阶`,
        '优先单面加工 / 反面简洁',
        '检测到正反两面均有台阶/型腔特征，请确认反面特征简洁且最大外轮廓处于基准面，避免二次装夹无法定位被判 NG。',
      );
    }
  }

  // 13. 材料检查（铨洲 6.8 主力为铝合金 6061）
  const mat = String(material || '').trim();
  const is6061 = /6061/i.test(mat);
  if (!mat) {
    add(
      'material_6061',
      '活动材质（6061 铝合金）',
      'warn',
      '未填写材料',
      '铝合金 6061',
      '尚未填写材料；发铨洲 6.8 元活动请选用「铝合金 6061」。',
    );
  } else if (is6061) {
    add('material_6061', '活动材质（6061 铝合金）', 'pass', mat, '铝合金 6061', '符合铨洲 6.8 元特惠活动主力材质。');
  } else {
    add(
      'material_6061',
      '活动材质（6061 铝合金）',
      'fail',
      mat,
      '铝合金 6061',
      `当前材料「${mat}」不是 6061 铝合金；铨洲 6.8 元活动主力仅支持 6061 铝合金，其他材质通常不享 6.8 活动价或受额外限制。`,
    );
  }

  // 14. 表面处理检查（6.8 活动仅含本色去毛刺，阳极氧化/喷砂等需额外收费）
  const surf = String(surface || '').trim();
  const isDefaultSurface = !surf || /^(按图纸|本色|无|光面|机加工本色|去毛刺|去毛刺倒角|默认|不处理|裸色)$/i.test(surf);
  if (isDefaultSurface) {
    add(
      'surface_finish',
      '表面处理（本色/去毛刺）',
      'pass',
      surf || '本色 / 去毛刺',
      '本色 / 去毛刺倒角',
      '符合铨洲 6.8 活动基础表面要求（免额外表面处理费）。',
    );
  } else {
    add(
      'surface_finish',
      '表面处理（本色/去毛刺）',
      'fail',
      surf,
      '仅限本色 / 默认去毛刺',
      `表面处理「${surf}」属于额外后处理（如阳极氧化/喷砂/电镀/发黑），铨洲 6.8 元活动仅含本色去毛刺，选特殊表面处理会产生额外费用或不享 6.8 活动价。`,
    );
  }

  // 15. 数量提示（铨洲 6.8 活动通常为单款打样/限件特惠）
  const qty = Number(quantity || 1);
  if (Number.isFinite(qty) && qty > 10) {
    add(
      'quantity_hint',
      '活动打样数量',
      'warn',
      `${qty} 件`,
      '建议单款打样 ≤ 10 件',
      `数量为 ${qty} 件，请注意铨洲 6.8 元活动对单款特惠件数有限制，超额部分将按常规单价计费。`,
    );
  }

  const failCount = checks.filter(c => c.status === 'fail').length;
  const warnCount = checks.filter(c => c.status === 'warn').length;
  const passCount = checks.filter(c => c.status === 'pass').length;
  const status = failCount > 0 ? 'fail' : warnCount > 0 ? 'warn' : 'pass';
  const headline = status === 'fail'
    ? `不符合铨洲 6.8 活动规则（${failCount} 项红线不达标${warnCount ? `，${warnCount} 项留意` : ''}）`
    : status === 'warn'
      ? `基本符合铨洲 6.8 规则，但有 ${warnCount} 项需确认`
      : '完全符合铨洲 6.8 活动 DFM 规则';

  return {
    status,
    failCount,
    warnCount,
    passCount,
    totalChecks: checks.length,
    headline,
    dimsText,
    nearestThickness,
    fileName: String(fileName || ''),
    checks,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 压缩为可持久化保存到 item.meta.quanzhouDfm 的紧凑结构，便于在草稿/工作台/审批详情/流程卡片中持续标红展示。
 */
export function summarizeDfmForMeta(report) {
  if (!report || typeof report !== 'object') return null;
  const status = ['pass', 'warn', 'fail'].includes(report.status) ? report.status : 'pass';
  const issues = (Array.isArray(report.checks) ? report.checks : [])
    .filter(c => c.status === 'fail' || c.status === 'warn')
    .sort((a, b) => (a.status === 'fail' ? 0 : 1) - (b.status === 'fail' ? 0 : 1))
    .slice(0, 12)
    .map(c => ({
      id: String(c.id || '').slice(0, 40),
      name: String(c.name || '').slice(0, 60),
      status: c.status === 'fail' ? 'fail' : 'warn',
      actual: String(c.actual || '').slice(0, 80),
      limit: String(c.limit || '').slice(0, 80),
      detail: String(c.detail || '').slice(0, 220),
    }));
  return {
    status,
    failCount: Math.max(0, Math.min(50, Number(report.failCount || 0))),
    warnCount: Math.max(0, Math.min(50, Number(report.warnCount || 0))),
    passCount: Math.max(0, Math.min(50, Number(report.passCount || 0))),
    summary: String(report.headline || '').slice(0, 220),
    dims: String(report.dimsText || '').slice(0, 80),
    checkedAt: String(report.checkedAt || new Date().toISOString()).slice(0, 40),
    issues,
  };
}

export function renderQuanzhouDfmBadge(dfm, { esc, compact = false } = {}) {
  if (!dfm || typeof dfm !== 'object' || !dfm.status) return '';
  const issues = Array.isArray(dfm.issues) ? dfm.issues : (Array.isArray(dfm.checks) ? dfm.checks.filter(c => c.status !== 'pass') : []);
  const tip = issues.length
    ? issues.map(i => `${i.status === 'fail' ? '[不符合]' : '[留意]'} ${i.name}：${i.detail || i.actual}`).join('\n')
    : (dfm.summary || dfm.headline || '符合铨洲 6.8 活动规则');
  if (dfm.status === 'fail') {
    const n = Number(dfm.failCount || issues.filter(i => i.status === 'fail').length || 1);
    return `<span class="badge red pc-dfm-badge is-fail" title="${esc(tip)}">${compact ? `✗ 不符合6.8 (${n}项)` : `✗ 不符合铨洲 6.8 DFM (${n}项)`}</span>`;
  }
  if (dfm.status === 'warn') {
    const n = Number(dfm.warnCount || issues.filter(i => i.status === 'warn').length || 1);
    return `<span class="badge amber pc-dfm-badge is-warn" title="${esc(tip)}">${compact ? `⚠ 6.8需留意 (${n}项)` : `⚠ 铨洲 6.8 DFM 留意 (${n}项)`}</span>`;
  }
  return `<span class="badge green pc-dfm-badge is-pass" title="${esc(tip)}">${compact ? '✓ 符合6.8' : '✓ 符合铨洲 6.8 DFM'}</span>`;
}

export function renderQuanzhouDfmPanel(reportOrMeta, { esc, icon, cncChannel = '', compact = false, showSwitchHint = false } = {}) {
  if (!reportOrMeta || typeof reportOrMeta !== 'object' || !reportOrMeta.status) return '';
  const isFullReport = Array.isArray(reportOrMeta.checks);
  const allChecks = isFullReport ? reportOrMeta.checks : (Array.isArray(reportOrMeta.issues) ? reportOrMeta.issues : []);
  const failRows = allChecks.filter(c => c.status === 'fail');
  const warnRows = allChecks.filter(c => c.status === 'warn');
  const passRows = allChecks.filter(c => c.status === 'pass');
  const status = reportOrMeta.status;
  const dims = reportOrMeta.dimsText || reportOrMeta.dims || '';
  const headline = reportOrMeta.headline || reportOrMeta.summary || (
    status === 'fail' ? '不符合铨洲 6.8 活动规则' : status === 'warn' ? '铨洲 6.8 活动规则存在提醒项' : '符合铨洲 6.8 活动规则'
  );
  const iconHtml = icon ? icon(status === 'pass' ? 'check' : 'alert') : '';

  const renderCheckRow = c => `<li class="pc-dfm-row is-${esc(c.status)}">
    <div class="pc-dfm-row-head">
      <span class="pc-dfm-pill is-${esc(c.status)}">${c.status === 'fail' ? '不符合' : c.status === 'warn' ? '需确认' : '通过'}</span>
      <strong>${esc(c.name)}</strong>
      ${c.actual ? `<span class="pc-dfm-actual">${esc(c.actual)}</span>` : ''}
      ${c.limit ? `<span class="pc-dfm-limit">规则：${esc(c.limit)}</span>` : ''}
    </div>
    ${c.detail ? `<p class="pc-dfm-detail">${esc(c.detail)}</p>` : ''}
  </li>`;

  const issueListHtml = [...failRows, ...warnRows].length
    ? `<ul class="pc-dfm-list">${[...failRows, ...warnRows].map(renderCheckRow).join('')}</ul>`
    : '';

  const passToggleHtml = isFullReport && passRows.length
    ? `<details class="pc-dfm-passed"${status === 'pass' && !compact ? ' open' : ''}>
        <summary>查看已通过的 ${passRows.length} 项铨洲 6.8 规则检测</summary>
        <ul class="pc-dfm-list is-pass-list">${passRows.map(renderCheckRow).join('')}</ul>
      </details>`
    : '';

  const adviceHtml = status === 'fail' && showSwitchHint
    ? `<div class="pc-dfm-advice">
        <strong>处理建议：</strong>无特殊情况请尽量按上方红字修改模型以符合铨洲 6.8 元活动（如调整标准板厚、取消 &gt;C0.5 倒角与平面 R 角、选用 6061 铝合金与本色去毛刺）；若确需保留当前结构，可在下方申请单切换为「找李然加工（队内自加工）」或备注说明走铨洲常规报价。
      </div>`
    : status === 'fail' && cncChannel === 'inhouse'
      ? `<div class="pc-dfm-advice is-inhouse">当前已选「找李然加工（队内自加工）」，上述铨洲 6.8 红线仅供参考。</div>`
      : '';

  return `<div class="pc-dfm-card is-${esc(status)}${compact ? ' is-compact' : ''}" role="region" aria-label="铨洲 6.8 活动 DFM 检测结果">
    <div class="pc-dfm-head">
      <div class="pc-dfm-title">${iconHtml}<strong>铨洲 6.8 活动 DFM 自动检测：${esc(headline)}</strong></div>
      <div class="pc-dfm-meta">
        ${dims ? `<span class="pc-dfm-dims">${esc(dims)}</span>` : ''}
        ${renderQuanzhouDfmBadge(reportOrMeta, { esc, compact: true })}
      </div>
    </div>
    ${issueListHtml}
    ${adviceHtml}
    ${passToggleHtml}
  </div>`;
}
