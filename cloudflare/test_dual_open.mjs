import assert from "node:assert/strict";
import test from "node:test";
import worker from "./worker_mail_sender.js";

const root = "https://opener.test";
const ladyKey = "lady_open_grant_v1";
const mainKey = "refresh_token";
const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
const jwt = (name,id,scopes=["esi-ui.open_window.v1"]) =>
  encode({alg:"none"})+"."+encode({sub:"CHARACTER:EVE:"+id,name,scp:scopes,exp:Math.floor(Date.now()/1000)+900})+".mock";
const arb = jwt("Arb Hunter",1001);
const lady = jwt("LadyGuaGua",2002);
const wrong = jwt("MikeChong",3003);
const kv = new Map([[mainKey,"arb-refresh"],["dc_refresh_token","unchanged-dc"],["mail_refresh_token","unchanged-mail"]]);
const writes = [];
const env = {EVE_CLIENT_ID:"mock", EVE_CLIENT_SECRET:"mock", EVE_REDIRECT_URI:root+"/callback",
  AUTH_STORE:{get:async k=>kv.get(k)??null,put:async(k,v)=>{writes.push(k);kv.set(k,v)},delete:async k=>kv.delete(k)}};
const edge = new Map();
globalThis.caches = {default:{match:async k=>edge.get(k)?.clone(),put:async(k,r)=>edge.set(k,r.clone())}};
const sent = [];
let ladyStatus = 204, arbStatus = 204, ladyThrows = false;
globalThis.fetch = async (url, opts) => {
  const parsed = new URL(url);
  if (parsed.hostname === "login.eveonline.com") {
    const code = opts.body.get("code");
    const refresh = opts.body.get("refresh_token");
    const access_token = code === "lady" || refresh === "lady-refresh" ? lady :
      code === "wrong" || refresh === "wrong-main" ? wrong : code === "no-scope" ? jwt("LadyGuaGua",2002,[]) : refresh === "arb-refresh" ? arb : null;
    return access_token ? Response.json({access_token,refresh_token:access_token===arb?"arb-refresh":refresh==="wrong-main"?"wrong-main":"lady-refresh"}) : new Response("mock error",{status:401});
  }
  assert.equal(parsed.hostname,"esi.evetech.net");
  assert.equal(opts.method,"POST");
  assert.equal(opts.redirect,"manual");
  const bearer = opts.headers.Authorization;
  sent.push([parsed.pathname,parsed.search,bearer]);
  if (bearer === "Bearer "+lady && ladyThrows) throw Error("mock failure");
  return new Response(null,{status:bearer === "Bearer "+lady?ladyStatus:arbStatus});
};
const request = (path, cookie, method="GET") => worker.fetch(new Request(root+path,{method,headers:cookie?{Cookie:cookie}:{}}),env);
async function begin() {
  const r=await request("/auth-open-lady");
  assert.equal(r.status,302);
  const url=new URL(r.headers.get("Location"));
  assert.equal(url.searchParams.get("scope"),"esi-ui.open_window.v1");
  const state=url.searchParams.get("state");
  return {state,cookie:"eve_lady_open_state="+state+"; eve_mail_state=stale"};
}
async function callback(code) {
  const { state,cookie }=await begin();
  return request("/callback?state="+state+"&code="+code,cookie);
}

test("dual opener: isolated authorization, old market/contract links, partial failures",async()=>{
  let r=await request("/m/10156");
  assert.equal(r.status,200);
  let body=await r.text();
  assert.ok(body.includes("部分开窗请求已接收"));
  assert.ok(body.includes("尚未授权 LadyGuaGua"));
  assert.equal(sent.length,1);
  assert.equal(sent[0][2],"Bearer "+arb);
  assert.ok(!kv.has(ladyKey));
  assert.equal((await request("/auth-open-lady",null,"POST")).status,405);
  assert.equal((await callback("wrong")).status,400);
  assert.equal((await callback("no-scope")).status,400);
  assert.ok(!kv.has(ladyKey));
  const {state,cookie}=await begin();
  assert.equal((await request("/callback?state="+state+"x&code=lady",cookie)).status,400);
  assert.ok(!kv.has(ladyKey));
  assert.equal((await callback("lady")).status,200);
  assert.equal(JSON.parse(kv.get(ladyKey)).id,"2002");
  assert.deepEqual(writes,[ladyKey]);
  assert.equal(kv.get(mainKey),"arb-refresh");
  assert.equal(kv.get("dc_refresh_token"),"unchanged-dc");
  assert.equal(kv.get("mail_refresh_token"),"unchanged-mail");
  sent.length=0;
  for (const [path,endpoint,query] of [
    ["/m/98839","/latest/ui/openwindow/marketdetails/","type_id=98839"],
    ["/c/238578185","/latest/ui/openwindow/contract/","contract_id=238578185"]
  ]) {
    r=await request(path);
    body=await r.text();
    assert.ok(body.includes("两个角色的开窗请求均已接收"));
    assert.ok(body.includes("Arb Hunter"));
    assert.ok(body.includes("LadyGuaGua"));
    const last=sent.slice(-2);
    assert.ok(last.every(row=>row[0]===endpoint&&row[1].includes(query)));
    assert.deepEqual(new Set(last.map(row=>row[2])),new Set(["Bearer "+arb,"Bearer "+lady]));
  }
  ladyStatus=403;
  body=await (await request("/m/10156")).text();
  assert.ok(body.includes("HTTP 403")&&body.includes("部分开窗请求已接收"));
  ladyThrows=true;
  body=await (await request("/c/123")).text();
  assert.ok(body.includes("请求异常")&&body.includes("部分开窗请求已接收"));
  arbStatus=500;
  r=await request("/m/10156");
  assert.equal(r.status,502);
  assert.ok((await r.text()).includes("开窗请求未成功"));
  assert.equal((await request("/m/not-an-id")).status,404);
  assert.equal((await request("/api/scheduler-health")).status,500); // no mock API key
  // A failed or wrong-role reauthorization must leave the valid secondary grant intact.
  const previous=kv.get(ladyKey);
  assert.equal((await callback("wrong")).status,400);
  assert.equal(kv.get(ladyKey),previous);
  assert.equal(kv.get(mainKey),"arb-refresh");
});

test("fresh isolate refreshes LadyGuaGua only; wrong main role is not opened", async()=>{
  ladyThrows=false;
  ladyStatus=204;
  arbStatus=204;
  edge.clear();
  const fresh = (await import("./worker.js?fresh-lady-test")).default;
  kv.set(mainKey,"wrong-main");
  sent.length=0;
  const response = await fresh.fetch(new Request(root+"/m/10156"),env);
  assert.equal(response.status,200);
  const body=await response.text();
  assert.ok(body.includes("部分开窗请求已接收"));
  assert.equal(sent.length,1);
  assert.equal(sent[0][2],"Bearer "+lady);
  assert.equal(kv.get(mainKey),"wrong-main");
  kv.set(mainKey,"arb-refresh");
});
