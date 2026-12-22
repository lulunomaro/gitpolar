import { Vector3 } from 'three';

const tapDrills = [[1.6, 'M2'], [2.05, 'M2.5'], [2.5, 'M3'], [3.3, 'M4'], [4.2, 'M5'], [5, 'M6'], [6.8, 'M8'], [8.5, 'M10'], [10.2, 'M12']];
const vectorAt = (array, index) => new Vector3().fromArray(array, 3 * index);
const project = (v, axis) => v.addScaledVector(axis, -v.dot(axis));

function fitBore(mesh, face, meshIndex, faceIndex) {
  const positions = mesh.attributes?.position?.array, normals = mesh.attributes?.normal?.array;
  const indices = mesh.index?.array;
  if (!normals || !positions || !indices || !Number.isInteger(face.first) || !Number.isInteger(face.last) ||
      face.last - face.first < 3 || face.first < 0 || (face.last + 1) * 3 > indices.length) return;
  const samples = [], seen = new Set();
  // OCCT duplicates vertices across BRep faces. Only use normals from this face.
  const stride = Math.max(1, Math.ceil((face.last - face.first + 1) / 192));
  for (let tri = face.first; tri <= face.last; tri += stride) {
    for (let k = 0; k < 3; k++) {
      const id = indices[3 * tri + k];
      if (seen.has(id)) continue;
      seen.add(id);
      const normal = vectorAt(normals, id).normalize();
      if (normal.lengthSq() < .99) return;
      samples.push({p:vectorAt(positions, id), n:normal});
    }
  }
  if (samples.length < 6) return;
  const first = samples[0], axis = new Vector3();
  for (const {n} of samples) {
    const cross = new Vector3().crossVectors(first.n, n);
    if (cross.lengthSq() > axis.lengthSq()) axis.copy(cross);
  }
  if (axis.lengthSq() < .4) return;
  axis.normalize();
  // Fit the projected vertices to a circle. OCCT smooths the normals at the seam,
  // so use normals to find the axis and determine which side contains material.
  const u = first.n, v = new Vector3().crossVectors(axis, u).normalize();
  let xx = 0, xy = 0, yy = 0, xrr = 0, yrr = 0;
  for (const {p,n} of samples) {
    if (Math.abs(n.dot(axis)) > .025) return;
    const delta = p.clone().sub(first.p), x = delta.dot(u), y = delta.dot(v), rr = x*x + y*y;
    xx += x*x; xy += x*y; yy += y*y; xrr += x*rr; yrr += y*rr;
  }
  const det = xx*yy - xy*xy;
  if (det <= 1e-8 * xx*yy) return;
  const cx = (yy*xrr - xy*yrr) / (2*det), cy = (xx*yrr - xy*xrr) / (2*det);
  const radius = Math.hypot(cx,cy), axisPoint = first.p.clone().addScaledVector(u,cx).addScaledVector(v,cy);
  if (!(radius > 0) || !Number.isFinite(radius)) return;
  const tolerance = Math.max(.003, radius * .01);
  let low = Infinity, high = -Infinity;
  for (const {p,n} of samples) {
    const offset = p.clone().sub(axisPoint), axial = offset.dot(axis);
    project(offset, axis);
    if (Math.abs(offset.length() - radius) > tolerance || offset.normalize().dot(n) > -.95) return;
    low = Math.min(low, axial); high = Math.max(high, axial);
  }
  if (high - low < .02) return;
  const center = axisPoint.addScaledVector(axis, (low + high) / 2);
  const point = first.p.clone().addScaledVector(axis, center.clone().sub(first.p).dot(axis));
  return {meshIndex, faceIndex, point:point.toArray(), radius, center, axis, length:high-low, normals:samples.map(s=>s.n)};
}

function sameWall(a, b) {
  const tolerance = Math.max(.005, a.radius * .006);
  return a.meshIndex === b.meshIndex && Math.abs(a.axis.dot(b.axis)) > .9995 &&
    Math.abs(a.radius-b.radius) < tolerance && Math.abs(a.length-b.length) < 2 * tolerance &&
    a.center.distanceTo(b.center) < 2 * tolerance;
}

function closesAroundAxis(group) {
  const u = group[0].normals[0], v = new Vector3().crossVectors(group[0].axis, u).normalize();
  const angles = group.flatMap(wall=>wall.normals.map(n=>Math.atan2(n.dot(v), n.dot(u)))).sort((a,b)=>a-b);
  let gap = angles[0] + Math.PI * 2 - angles.at(-1);
  for (let i=1; i<angles.length; i++) gap = Math.max(gap, angles[i]-angles[i-1]);
  return gap <= Math.PI / 3;
}

// OCCT can emit several touching solids for one STEP product. The product occurrence,
// not its display name, determines whether their cylindrical walls can form one bore.
function occurrenceMeshes(root, meshes) {
  const owners = meshes.map(() => ({}));
  const assigned = new Set();
  function visit(node) {
    if (!node) return;
    for (const index of node.meshes || []) {
      // A mesh reused in several occurrences has no unique owner.
      owners[index] = assigned.has(index) ? {} : node;
      assigned.add(index);
    }
    for (const child of node.children || []) visit(child);
  }
  visit(root);
  const members = new Map();
  return owners.map((owner, i) => {
    if (!members.has(owner)) members.set(owner, []);
    const group = members.get(owner);
    group.push(meshes[i]);
    return group;
  });
}

// A shallow opening wider than the M2–M16 presets and spanning much of its own
// component stays available for manual marking. Measure in the bore plane so
// rotating an assembly or adding neighbouring occurrences does not change the result.
function isStructuralOpening(diameter, depth, center, axis, component) {
  if (diameter <= 16 || depth > diameter / 4) return false;
  const maxReachSq = diameter * diameter; // twice the bore radius from the center
  for (const mesh of component) {
    const vertices = mesh.attributes?.position?.array || [];
    for (let i = 0; i < vertices.length; i += 3) {
      const x = vertices[i] - center.x, y = vertices[i + 1] - center.y, z = vertices[i + 2] - center.z;
      const axial = x * axis.x + y * axis.y + z * axis.z;
      if (x*x + y*y + z*z - axial*axial > maxReachSq) return false;
    }
  }
  return true;
}

function joinBoreSections(sections, owners) {
  const seam = .001; // mm, only join sections that meet at their circular rim
  const parents = sections.map((_, index) => index);
  const rims = new Map();
  function root(index) {
    while (parents[index] !== index) { parents[index] = parents[parents[index]]; index = parents[index]; }
    return index;
  }
  sections.forEach((section, index) => {
    const owner = owners[section.faces[0].meshIndex];
    if (!rims.has(owner)) rims.set(owner, new Map());
    const grid = rims.get(owner);
    for (const [endIndex, end] of section.ends.entries()) {
      const [x,y,z] = end.toArray().map(value => Math.floor(value / seam));
      const inward = section.ends[1-endIndex].clone().sub(end).normalize();
      for (let i=x-1; i<=x+1; i++) for (let j=y-1; j<=y+1; j++) for (let k=z-1; k<=z+1; k++) {
        for (const other of grid.get(`${i}/${j}/${k}`) || []) {
          if (end.distanceToSquared(other.end) <= seam*seam && inward.dot(other.inward) < -.99999 &&
              Math.abs(section.radius - sections[other.index].radius) <= seam) parents[root(index)] = root(other.index);
        }
      }
      const cell = `${x}/${y}/${z}`;
      if (!grid.has(cell)) grid.set(cell, []);
      grid.get(cell).push({index, end, inward});
    }
  });
  const chains = new Map();
  sections.forEach((section, index) => {
    const id = root(index);
    if (!chains.has(id)) chains.set(id, []);
    chains.get(id).push(section);
  });
  return Array.from(chains.values(), chain => {
    const {axis,radius} = chain[0];
    const ends = chain.flatMap(section => section.ends).sort((a,b) => a.dot(axis)-b.dot(axis));
    const first = ends[0], last = ends.at(-1), diameter = Number((2*radius).toFixed(2));
    const center = first.clone().lerp(last, .5);
    const component = owners[chain[0].faces[0].meshIndex];
    return {diameter, depth:Number(first.distanceTo(last).toFixed(3)), axis:axis.toArray().map(v => Number(v.toFixed(6))), center:center.toArray(), ends:[first.toArray(),last.toArray()],
      manualOnly:isStructuralOpening(diameter, first.distanceTo(last), center, axis, component),
      suggestion:tapDrills.find(([drill]) => Math.abs(drill-diameter) <= .06)?.[1] || '',
      faces:chain.flatMap(section => section.faces)};
  });
}

export async function detectHoles(meshes, cancelled = () => false, root = null) {
  const sections = [];
  let lastYield = performance.now();
  for (const [meshIndex, mesh] of meshes.entries()) {
    const groups = [];
    for (const [faceIndex, face] of (mesh.brep_faces || []).entries()) {
      if (performance.now() - lastYield > 12) {
        await new Promise(resolve=>setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      if (cancelled()) throw new DOMException('载入已取消', 'AbortError');
      const wall = fitBore(mesh, face, meshIndex, faceIndex);
      if (!wall) continue;
      const group = groups.find(parts=>sameWall(parts[0], wall));
      if (group) group.push(wall); else groups.push([wall]);
    }
    for (const group of groups.filter(closesAroundAxis)) {
      const {center,axis,radius,length} = group[0];
      const ends = [-.5,.5].map(factor => center.clone().addScaledVector(axis, length*factor));
      sections.push({axis,radius,ends,faces:group.map(({meshIndex,faceIndex,point}) => ({meshIndex,faceIndex,point}))});
    }
  }
  // The picker numbers automatic candidates first. Saved and manually picked openings
  // follow them and still share the canonical face key across their bore sections.
  return joinBoreSections(sections, occurrenceMeshes(root, meshes)).sort((a,b) =>
    Number(a.manualOnly) - Number(b.manualOnly) || a.diameter - b.diameter ||
    a.faces[0].meshIndex - b.faces[0].meshIndex || a.faces[0].faceIndex - b.faces[0].faceIndex);
}
