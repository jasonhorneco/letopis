import assert from 'node:assert/strict';
import { collectSpectator, recordedTransfers, influenceEdges, drawInfluence, drawMarkers } from '../src/client/spectator.ts';
const makeMap = (w, h) => ({ info:{w,h}, explored:new Uint8Array(w*h).fill(1), water:new Set(), bandTech:new Map(),
  walkable(x,y){ return !this.water.has(y*w+x); }, tileTop(x,y){ return {x:(x-y)*16,y:(x+y)*8}; } });
const r = makeMap(12, 9), closed = new Uint8Array(108);
for (let y=0; y<9; y++) r.water.add(y*12+5);
r.explored[50] = 0;
closed[37] = 1;
const band = (id,x,y,extra={}) => ({id,x,y,settled:true,...extra});
const bands = [band(1,4,4,{kingdom:{id:7,color:10,capital:true}}), band(2,9,2,{settled:false}),
  band(3,5,4,{kingdom:{id:7,color:10}}), band(4,2,4), band(5,1,3), band(6,10,8)];
for (const b of bands) r.bandTech.set(b.id,new Set(b.id === 6 ? [] : ['fire']));
const influence = collectSpectator(r,closed,bands,'influence','fire');
assert(influence.tiles.has(52));
assert(!influence.tiles.has(54), 'the near shore must not cross a continuous river to an independent island');
for (const key of influence.tiles.keys()) assert(r.explored[key] && !r.water.has(key) && !closed[key]);
assert.deepEqual(influence.holderList.map(b=>b.id),[1,2]);
assert.equal(influence.holderCount,2);
const members = collectSpectator(r,closed,bands,'kingdoms','');
assert.deepEqual([...members.members.values()].map(p=>[p.band.id,p.capital]),[[1,true]]);
assert.equal(members.tiles.size,0);
const replay = (id, extra={}) => ({ id, kind:'learn', bandId:5, year:-1234,
  text:'Селото научи „Огън“ от съседите.', refs:[{b:3},{b:3}], ...extra });
assert.deepEqual(recordedTransfers([replay(9,{refs:[]}),replay(8,{refs:[{b:5}]}),replay(7,{refs:[{b:3},{b:4}]}),
  replay(6,{text:'Селото научи „Писменост“ от съседите.'}),replay(5),replay(5),replay(4,{kind:'discovery'})], 'Огън').map(e=>e.id),[5]);
assert.deepEqual(recordedTransfers([replay(1)], null), []);

const big = makeMap(512,512);
const many = Array.from({length:24_000},(_,i) => band(i+1,i%512,Math.floor(i/512)*10,
  {kingdom:{id:i%90,color:i%90,capital:i%60===0}}));
for (const b of many) big.bandTech.set(b.id,new Set(['fire']));
const started = performance.now();
const a = collectSpectator(big,null,many,'influence','fire');
const b = collectSpectator(big,null,many,'kingdoms','fire');
const elapsed = performance.now()-started;
assert.equal(a.holderCount, many.length);
assert.equal(a.holderList.length,12);
assert(a.sampled && b.sampled);
assert(a.tiles.size <= 16*16*25);
assert(b.members.size <= 24*24 && a.holders.size <= 24*24);
const reverse = collectSpectator(big,null,[...many].reverse(),'kingdoms','fire');
const chosen = data => [...data.members.values()].map(p=>p.band.id).sort((x,y)=>x-y);
assert.deepEqual(chosen(b),chosen(reverse));
const calls = {};
const graphics = new Proxy({}, { get(_,name){return ()=>{ calls[name]=(calls[name]??0)+1;return graphics; };} });
drawInfluence(graphics,big,a.tiles,32,16);
drawMarkers(graphics,big,b.members,b.holders);
assert.equal(calls.fill,[...b.members.values()].filter(p=>p.capital).length);
assert(calls.poly <= 2*576 && calls.circle <= 3*576);
assert(calls.lineTo <= 2*4*a.tiles.size);

const inlet = makeMap(12, 10);
for (let y=0; y<10; y++) inlet.water.add(y*12+7);
inlet.water.add(3*12+6);
inlet.water.add(4*12+6);
const villages = [band(10, 3, 4), band(20, 5, 4), band(30, 9, 4)];
const footprint = collectSpectator(inlet,null,villages,'influence','').tiles;
assert.deepEqual(footprint, collectSpectator(inlet,null,[...villages].reverse(),'influence','').tiles);
assert.equal(footprint.get(4*12+4).id, 10, 'distance tie goes to the lower ID');
assert.equal(footprint.get(4*12+5).id, 20);
const edgeKeys = tiles => [...influenceEdges(tiles, inlet.info)].map(e => e.join(','));
const edges = edgeKeys(footprint);
assert.equal(new Set(edges).size, edges.length);
assert(edges.includes('5,4,5,5') && !edges.includes('5,5,5,4'), 'draw the village seam once');
assert(edges.includes('6,4,6,5'), 'draw the indentation at the inlet');
for (const [tile, owner] of footprint) {
  assert(!inlet.water.has(tile));
  assert((tile % 12 < 7) === (owner.id !== 30), 'the island outline must stay separate');
}
for (const { id } of villages) {
  const region = new Map([...footprint].filter(([, owner]) => owner.id === id));
  const degree = new Map();
  for (const [ax, ay, bx, by] of influenceEdges(region, inlet.info)) {
    for (const point of [`${ax},${ay}`, `${bx},${by}`]) degree.set(point, (degree.get(point) ?? 0) + 1);
  }
  assert(degree.size > 4 && [...degree.values()].every(n => n === 2), `closed perimeter for ${id}`);
}
console.log(`Masking, neutral water barrier, real membership IDs, recorded evidence, stable budgets passed. ${many.length} bands, ${elapsed.toFixed(1)} ms for two collector passes, ${a.tiles.size} explored influence tiles, ${b.members.size} membership marks, ${a.holders.size} holder marks.`);
