import test from "node:test";
import assert from "node:assert/strict";
import {planLoop, verifyLoop, verify, plan} from "../cloudflare/route_plan.mjs";

const ids=Array.from({length:31},(_,i)=>30000100+i);
function ring(n){
  const g={};
  for(let i=0;i<n;i++)g[ids[i]]={sec:5,region:"Kador",gates:[ids[(i+n-1)%n],ids[(i+1)%n]]};
  return g;
}
test("30 distinct scan waypoints, current system in ring, one-jump return",()=>{
  const g=ring(31), r=planLoop(g,ids[0],"blood-raiders",30,new Map());
  assert.ok(r); assert.equal(r.path.length,31); assert.equal(r.loopStart,0);
  assert.ok(verifyLoop(g,r.path,r.loopStart)); assert.equal(new Set(r.path).size,31);
});
test("no closed cycle means no result, not an open route",()=>{
  const g=ring(31);g[ids[0]].gates.shift();g[ids[30]].gates.pop();
  assert.equal(planLoop(g,ids[0],"blood-raiders",30,new Map()),null);
  assert.ok(verify(g,ids)); assert.ok(!verifyLoop(g,ids,0));
});
test("reject lowsec and missing return gate",()=>{
  const g=ring(6);assert.ok(verifyLoop(g,ids.slice(0,6),0));
  g[ids[2]].sec=4; assert.ok(!verifyLoop(g,ids.slice(0,6),0));
  g[ids[2]].sec=5;g[ids[0]].gates.shift();assert.ok(!verifyLoop(g,ids.slice(0,6),0));
});
test("highsec approach excluded from loop, no repeated waypoint",()=>{
  const g=ring(5), origin=ids[10];g[origin]={sec:8,region:"Domain",gates:[ids[0]]};
  g[ids[0]].gates.push(origin);
  const r=planLoop(g,origin,"blood-raiders",5,new Map());
  assert.ok(r);assert.equal(r.loopStart,1);assert.ok(verifyLoop(g,r.path,1));
  assert.equal(r.path.length,6);
});
test("ordinary scan mode still produces an open path",()=>{
  const g=ring(6); const p=plan(g,ids[0],"blood-raiders",3,new Map());
  assert.ok(verify(g,p)); assert.equal(p.length,4);
});
