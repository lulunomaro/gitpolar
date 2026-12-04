import assert from 'node:assert/strict';
import test from 'node:test';
import { detectHoles } from '../procurement/hole-candidates.js';

function meshOf(sections) {
  const positions = [], normals = [], indices = [], faces = [];
  for (const {low, high, x=0, r=1.65} of sections) {
    const start = positions.length/3, first = indices.length/3;
    for (let i=0; i<32; i++) {
      const c = Math.cos(i*Math.PI/16), s = Math.sin(i*Math.PI/16);
      for (const z of [low,high]) { positions.push(x + r*c, r*s, z); normals.push(-c,-s,0); }
      const a = start+i*2, b = start+((i+1)%32)*2;
      indices.push(a,a+1,b,b,a+1,b+1);
    }
    faces.push({first,last:indices.length/3-1});
  }
  return {attributes:{position:{array:positions},normal:{array:normals}},index:{array:indices},brep_faces:faces};
}
const product = indices => ({meshes:indices,children:[]});

test('touching coaxial sections of one STEP product join across mesh boundaries', async () => {
  const meshes = [meshOf([{low:2,high:5}]),meshOf([{low:0,high:2}]),meshOf([{low:5,high:11}])];
  const holes = await detectHoles(meshes, undefined, product([0,1,2]));
  assert.equal(holes.length,1);
  assert.deepEqual(holes[0].faces.map(f=>[f.meshIndex,f.faceIndex]),[[0,0],[1,0],[2,0]]);
  assert.deepEqual(holes[0].ends.map(p=>Math.round(p[2])).sort((a,b)=>a-b), [0,11]);
  assert.equal(holes[0].suggestion,'M4');
  assert.equal((await detectHoles([meshOf([{low:0,high:4},{low:4,high:8}])])).length,1);
});

test('separate assembly occurrences, gaps, parallel bores and different diameters stay distinct', async () => {
  const lower=meshOf([{low:0,high:2}]), upper=meshOf([{low:2,high:5}]);
  const separate = {meshes:[],children:[product([0]),product([1])]};
  assert.equal((await detectHoles([lower,upper],undefined,separate)).length,2);
  for (const section of [{low:2.03,high:5},{low:2,high:5,x:4},{low:2,high:5,r:3.5}]) {
    assert.equal((await detectHoles([lower,meshOf([section])],undefined,product([0,1]))).length,2);
  }
});

test('keep the mount holes as candidates and preserve the shallow structural opening for manual marking', async () => {
  // One plate delivered as two touching solids, plus an unrelated occurrence far away.
  const holesAtEnds = [{x:-48, r:1.5}, {x:48, r:1.65}];
  const layers = [[0,2],[2,5]].map(([low,high]) => meshOf([
    {low,high,r:41.6}, ...holesAtEnds.map(hole => ({low,high,...hole}))
  ]));
  const neighbour = meshOf([{low:0,high:5,x:500}]);
  const assembly = {meshes:[], children:[product([0,1]), product([2])]};
  const bores = await detectHoles([...layers,neighbour], undefined, assembly);
  assert.deepEqual(bores.filter(h => !h.manualOnly).map(h => h.diameter), [3,3.3,3.3]);
  const [opening] = bores.filter(h => h.manualOnly);
  assert.equal(opening.diameter, 83.2);
  assert.deepEqual(opening.faces.map(f => [f.meshIndex,f.faceIndex]), [[0,0],[1,0]]);
});

test('deep bores, small bores and large bores occupying only a small part of the same component stay selectable', async () => {
  const deep = meshOf([{low:0,high:30,r:41.6}]);
  const shallow = meshOf([{low:0,high:2,r:15}]);
  const flange = meshOf([{low:0,high:2,x:125,r:1.65}]);
  const small = meshOf([{low:0,high:1,r:1.5}]);
  for (const meshes of [[deep], [shallow,flange], [small]]) {
    const bores = await detectHoles(meshes, undefined, product(meshes.map((_,i) => i)));
    assert.equal(bores.length, meshes.length);
    assert.ok(bores.every(h => !h.manualOnly));
  }
});
