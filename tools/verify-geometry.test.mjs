// Run with node tools/verify-geometry.test.mjs. No browser or live job required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../verify/verify.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");
const { fitGable, steppedRoof, tuckedTop, prepareRoofs, roofGap, fitReturn } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));

const wall = { L:20, bottom:8, top:[[0,10],[.5,15],[1,10]], holes:[{u0:8,u1:12,y1:13}] };
const top = tuckedTop(wall);
assert.ok(top[0][1] <= 10 && top[2][1] <= 10 && top[1][1] < 15);
assert.equal(top[1][1]-top[0][1],5);
for (const u0 of [4,14]) {
  const tight = tuckedTop({...wall, holes:[{u0,u1:u0+2,y1:11.95}]});
  assert.deepEqual(tight,wall.top);
}

for (const mirror of [false,true]) for (const length of [24,26,32]) {
  const roof = { x0:0,x1:length,y0:0,y1:20,eave:9,pitch:.5,ends:["gable","hip"] };
  const y = u => mirror ? 20-u : u;
  const frame = { a:[0,y(0)], b:[0,y(20)], bottom:9, top:[[0,9],[.5,14],[1,9]] };
  const outline = [[0,4],[8,4],[8,0],[length,0],[length,20],[0,20]].map(([x,u])=>[x,y(u)]);
  if (mirror) outline.reverse();
  const opening = { struct:"frame", at:[0,y(12)], ro:[48,24], sill:9.5 };
  const before = JSON.stringify([roof,outline,frame,opening]);
  const fit = fitGable(roof,outline,[frame],[opening]);
  assert.deepEqual(fit.frame.a,[0,y(4)]);
  assert.deepEqual(fit.frame.top,[[0,9],[.5,13],[1,9]]);
  const tris = steppedRoof(roof,fit,1,.5);
  const front = tris.filter(([x])=>x===-.5);
  assert.ok(front.some(([,v,h])=>v===opening.at[1] && h===13));
  assert.ok(front.some(([,v,h])=>v===y(3) && h===8.5));
  assert.ok(front.some(([,v,h])=>v===y(21) && h===8.5));
  // Each interior edge must be shared and the projected area must match the stepped plan.
  const edges = new Map();
  let area = 0;
  for (let i=0; i<tris.length; i+=3) {
    const [a,b,c] = tris.slice(i,i+3);
    const projected = ((b[1]-a[1])*(c[0]-a[0])-(c[1]-a[1])*(b[0]-a[0]))/2;
    assert.ok(projected>0);
    area += projected;
    for (const pair of [[a,b],[b,c],[c,a]]) {
      const key = JSON.stringify(pair.sort());
      edges.set(key,(edges.get(key)||0)+1);
    }
  }
  assert.equal(area,(length+1.5)*22-7.5*4);
  for (const [key,count] of edges) {
    const [a,b] = JSON.parse(key);
    if (count === 1) assert.ok(a[0]===-.5 && b[0]===-.5 || a[2]===8.5 && b[2]===8.5,key);
    else assert.equal(count,2);
  }
  assert.equal(JSON.stringify([roof,outline,frame,opening]),before);
  assert.equal(fitGable(roof,outline,[frame],[{...opening,sill:12}]),undefined);
  assert.equal(fitGable(roof,outline.slice(1,-1),[frame],[]),undefined);
}
// Only extend into a matching lower roof, never across an exterior edge.
const hip = { x0:0, x1:18, y0:0, y1:14, eave:10, pitch:.5, ends:["hip","hip"] };
const model = {
  roofs:[hip,{...hip,x0:18,x1:40,eave:8}],
  outline:[[0,0,"tall"],[22,0,"low"],[40,0,"low"],[40,14,"low"],[0,14,"low"]],
  edgeTypes:{tall:{blockTop:10},low:{blockTop:8}},
  dormers:[{x0:9.25,x1:13.25,roofEave:10,roofY0:0,face:2}]
};
const window = {id:"Test",at:[11.25,2],struct:"frame"};
const sourcePlan = JSON.stringify([model,window]);
const result = prepareRoofs(model,[window]);
assert.equal(result.roofs[0].x1,22.5);
assert.equal((result.roofs[0].x1+result.roofs[0].x0)/2,window.at[0]);
assert.equal(result.roofs[1].x0,18);
assert.deepEqual(result.warnings,[]);
assert.equal(JSON.stringify([model,window]),sourcePlan);
assert.ok(prepareRoofs(model,[{...window,at:[11,2]}]).warnings.length);
const separate = prepareRoofs({...model,roofs:[hip]},[window]);
assert.equal(separate.roofs[0].x1,18);
assert.ok(separate.warnings.length);
const offset = prepareRoofs({...model,dormers:[{...model.dormers[0],x0:12,x1:16}]},[]);
assert.equal(offset.roofs[0].x1,22);
assert.ok(offset.warnings.length);

const endWall = {a:[18,0],b:[18,14.5],L:14.5,mat:"frame",bottom:7,top:[[0,10],[1,10]],holes:[]};
assert.equal(fitReturn(endWall,[hip]).at(-1)[1],9.75);
assert.equal(fitReturn({...endWall,a:endWall.b,b:endWall.a},[hip])[0][1],9.75);
assert.equal(fitReturn({...endWall,holes:[{u0:12,u1:14.1}]},[hip]),endWall.top);
assert.equal(fitReturn({...endWall,mat:"block"},[hip]),endWall.top);

// Two adjacent planes cover the entire top. A tiny gap or a drop between
// them must be detected even when both wall endpoints are covered.
const point = (x,y=10,z=1) => ({x,y,z});
const strip = (lo,hi,h=10) => {
  const a=point(lo,h,0),b=point(hi,h,0),c=point(hi,h,2),d=point(lo,h,2);
  return [a,b,c,a,c,d];
};
const edgeGap = (...parts) => roofGap(point(0),point(10),parts.flat());
assert.equal(edgeGap(strip(0,4),strip(4,10)),null);
assert.equal(edgeGap(strip(0,6),strip(4,10)),null);
assert.equal(edgeGap(strip(0,4),strip(4.01,10)),.4);
assert.equal(edgeGap(strip(0,4),strip(4,6,9),strip(6,10)),.4);
assert.equal(edgeGap(strip(0,10,9)),0);
console.log("Verifier geometry checks passed");
