import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {RouteGuard,signedRoute} from './worker_mail_sender.js';
import {plan, verify, factions} from './route_plan.mjs';
import regions from './route_factions.json' with {type:'json'};

const a=30000001,b=a+1,c=a+2;
function graph(region,n=12) {
  const g={};
  for(let i=0;i<n;i++) g[a+i]={sec:5,region,gates:[a+i-1,a+i+1].filter(id=>id>=a&&id<a+n)};
  return g;
}
for(const faction of factions) test(faction+' ten new systems',()=>{
  const g=graph(regions[faction][0]);
  const path=plan(g,a,faction,10,new Map());
  assert.equal(path.length,11);
  assert.equal(path[0],a);
  assert.ok(verify(g,path));
  assert.equal(plan(g,a,faction,12,new Map()),null);
});
test('reject low sec, one-way, repeated and missing gates',()=>{
  const g=graph('Genesis');
  assert.ok(!verify(g,[a,c]));
  assert.ok(!verify(g,[a,b,a]));
  g[b].sec=4;
  assert.ok(!verify(g,[a,b,c]));
  g[b].sec=5;g[b].gates=[c];
  assert.ok(!verify(g,[a,b]));
});
test('quieter connected systems, no transit counted',()=>{
  const g=graph('Genesis');
  g[b].region="Domain";
  assert.deepEqual(plan(g,a,'blood-raiders',2,new Map()),[a,b,c,c+1]);
  g[a].gates.push(c);
  g[c].gates.push(a);
  g[b].region="Genesis";
  assert.deepEqual(plan(g,a,'blood-raiders',1,new Map([[b,99],[c,1]])),[a,c]);
});
test('no anonymous access or tampered requests',async()=>{
  for(const op of ["chat-route","route-plan","route-location","route-waypoints"]) {
    const res=await worker.fetch(new Request('https://example.org/api/'+op,
      {method:op==='route-location'?'GET':'POST'}),{MAIL_API_KEY:"test"});
    assert.equal(res.status,401);
  }
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const pub=await crypto.subtle.exportKey('jwk',pair.publicKey);
  const sig=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},pair.privateKey,
    new TextEncoder().encode('eve-chat-route-v1\npreview'));
  assert.ok(await signedRoute('preview',Buffer.from(sig).toString('base64'),pub));
  assert.ok(!await signedRoute('send',Buffer.from(sig).toString('base64'),pub));
});
function fake(t,{move=false,fail=false,bad=false}={}) {
  const state = new Map(), calls=[];
  const release="20261210T010000Z", g=graph('Genesis');
  state.set('highsec-v1',{release,graph:g});
  const storage={get:async k=>structuredClone(state.get(k)),put:async(k,v)=>state.set(k,structuredClone(v))};
  const env={AUTH_STORE:{get:async()=>({characterId:1,refreshToken:'mock'})}};
  const claims={name:'MikeChong',scp:bad?[]:['esi-location.read_location.v1','esi-ui.write_waypoint.v1'],sub:'CHARACTER:EVE:1'};
  let checks=0;
  t.mock.method(globalThis,'setTimeout',fn=>fn());
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.includes("oauth/token")) return Response.json({access_token:'x.'+btoa(JSON.stringify(claims))+'.x'});
    if(url.includes('/location/')) return Response.json({solar_system_id:++checks>1&&move?b:a});
    if(url.includes('/latest/') && url.includes('sde.')) return Response.json({release});
    if(url.includes('/system_jumps/')) return Response.json([{system_id:b,ship_jumps:1}]);
    if(url.includes('waypoint')) {
      assert.equal(init.redirect,"manual");
      const q=new URL(url).searchParams;
      assert.equal(q.get('clear_other_waypoints'),'false');
      assert.equal(init.method,'POST');
      calls.push(+q.get('destination_id'));
      return new Response(null,{status:fail&&calls.length===2?503:204});
    }
    throw Error();
  });
  const guard=()=>new RouteGuard({storage},env);
  const run=async(action='send',nonce=null,obj=guard())=>(await obj.fetch(new Request("https://test/",{method:'POST',body:JSON.stringify({
      character:'MikeChong',faction:'blood-raiders',count:2,action,nonce})}))).json();
  return {calls,run,guard};
}
test('moves abort before first write',async t=>{
  const {calls,run}=fake(t,{move:true});
  assert.equal((await run()).error,'origin_mismatch');
  assert.deepEqual(calls,[]);
});
test('scope check',async t=>assert.equal((await fake(t,{bad:true}).run()).error,'authorization_required'));
test('preview, replay, 204, durable deduplication',async t=>{
  const {calls,run}=fake(t);
  assert.equal((await run('preview','x')).accepted,0);
  assert.equal((await run('preview','x')).error,'replay');
  assert.equal((await run()).accepted,2);
  assert.equal((await run()).error,'duplicate_suppressed');
  assert.deepEqual(calls,[c,b]);
});
test('concurrent requests cannot race',async t=>{
  const {calls,run,guard}=fake(t);
  const obj=guard();
  const results=await Promise.all([run('send',null,obj),run('send',null,obj)]);
  assert.ok(results.some(r=>r.error==='route_in_progress'));
  assert.equal(calls.length,2);
});
test('partial writes stay blocked after restart',async t=>{
  const {calls,run}=fake(t,{fail:true});
  const res=await run();
  assert.equal(res.error,'waypoint_response_unknown');
  assert.equal(res.accepted,1);
  assert.equal((await run()).error,'inspect_partial_route');
  assert.equal(calls.length,2);
});

// Include the loop regression suite in the existing deployment test gate.
import '../tests/route_loop.test.mjs';
