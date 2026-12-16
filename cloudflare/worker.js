const SSO_AUTHORIZE = "https://login.eveonline.com/v2/oauth/authorize";
const SSO_TOKEN = "https://login.eveonline.com/v2/oauth/token";
const ESI_BASE = "https://esi.evetech.net/latest";
const ESI_SKILLS_BASE = "https://esi.evetech.net/v4";
const SCOPE = "esi-ui.open_window.v1 esi-mail.send_mail.v1 esi-skills.read_skills.v1 esi-markets.structure_markets.v1";
const OPEN_WINDOW_SCOPE = "esi-ui.open_window.v1";
const LADY_OPEN_COOKIE = "eve_lady_open_state";
const LADY_OPEN_KEY = "lady_open_grant_v1";
const LADY_OPEN_CACHE = "https://eve-contract-opener.internal/lady-open-access-token";
let ladyOpenRefreshInFlight = null;
let ladyOpenMemory = null;
const ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/access-token";
const CJ_MARKET_SCOPE = "esi-markets.structure_markets.v1 esi-wallet.read_character_wallet.v1 esi-markets.read_character_orders.v1 esi-contracts.read_character_contracts.v1 esi-assets.read_assets.v1";
const CJ_ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/cj-market-access-token";
const DC_MARKET_SCOPE = "esi-markets.structure_markets.v1";
const DC_ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/dc-market-access-token";
const BANESTAR_MARKET_SCOPE = "esi-markets.structure_markets.v1";
const BANESTAR_ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/banestar-market-access-token";

let memoryAccessToken = "";
let memoryAccessTokenExp = 0;
let refreshInFlight = null;
let memoryCjAccessToken = "";
let memoryCjAccessTokenExp = 0;
let cjRefreshInFlight = null;
let memoryDcAccessToken = "";
let memoryDcAccessTokenExp = 0;
let dcRefreshInFlight = null;
let memoryBanestarAccessToken = "";
let memoryBanestarAccessTokenExp = 0;
let banestarRefreshInFlight = null;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.EVE_CLIENT_ID || !env.EVE_CLIENT_SECRET || !env.EVE_REDIRECT_URI) {
      return text("Worker 未配置完成：缺少 EVE_CLIENT_ID / EVE_CLIENT_SECRET / EVE_REDIRECT_URI。", 500);
    }
    if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);

    if (url.pathname === "/" || url.pathname === "/health") {
      const hasToken = Boolean(await env.AUTH_STORE.get("refresh_token"));
      const name = await env.AUTH_STORE.get("character_name");
      const id = await env.AUTH_STORE.get("character_id");
      const cjHasToken = Boolean(await env.AUTH_STORE.get("cj_refresh_token"));
      const cjName = await env.AUTH_STORE.get("cj_character_name");
      const cjId = await env.AUTH_STORE.get("cj_character_id");
      const dcHasToken = Boolean(await env.AUTH_STORE.get("dc_refresh_token"));
      const dcName = await env.AUTH_STORE.get("dc_character_name");
      const dcId = await env.AUTH_STORE.get("dc_character_id");
      const banestarHasToken = Boolean(await env.AUTH_STORE.get("banestar_refresh_token"));
      const banestarName = await env.AUTH_STORE.get("banestar_character_name");
      const banestarId = await env.AUTH_STORE.get("banestar_character_id");
      const ladyGrant = await readLadyOpenGrant(env);
      return html(`<!doctype html><meta charset="utf-8"><title>EVE Contract Opener</title>
        <style>body{font:16px system-ui;max-width:760px;margin:48px auto;padding:0 20px;line-height:1.65}code{background:#eee;padding:2px 6px;border-radius:5px}</style>
        <h1>EVE Contract Opener</h1>
        <p>状态：<b>${hasToken ? "已授权" : "尚未授权"}</b>${name ? ` · ${escapeHtml(name)} (${escapeHtml(id || "")})` : ""}</p>
        <p>权限：<code>${escapeHtml(SCOPE)}</code></p>
        <p>技能读取接口：<code>/api/skills</code>（需要 API Key）</p>
        <p>建筑市场接口：<code>/api/structure-market?structure_id=1053970513596&page=1</code>（需要 API Key）</p>
        <p>C-J6MT市场授权：<b>${cjHasToken ? "已授权" : "尚未授权"}</b>${cjName ? ` · ${escapeHtml(cjName)} (${escapeHtml(cjId || "")})` : ""} · <a href="/auth-cj">授权/更换</a> · <a href="/logout-cj">清除</a></p>
        <p>C-J6MT接口使用 <code>auth_profile=cj</code>，与原4-H主授权彼此独立。</p>
        <p>DC影子市场授权：<b>${dcHasToken ? "已授权" : "尚未授权"}</b>${dcName ? ` · ${escapeHtml(dcName)} (${escapeHtml(dcId || "")})` : ""} · <a href="/auth-dc">授权/更换</a> · <a href="/logout-dc">清除</a></p>
        <p>DC接口使用 <code>auth_profile=dc</code>；用于O4T-Z5 Prime正式V3扫描与TCAG-3影子研究，不影响4-H、C-J6MT和邮件角色。</p>
        <p>74L2-U BANESTAR 专用市场授权：<b>${banestarHasToken ? "已授权" : "尚未授权"}</b>${banestarName ? ` · ${escapeHtml(banestarName)} (${escapeHtml(banestarId || "")})` : ""} · <a href="/auth-banestar">授权/更换</a></p>
        <p>74L2-U 专用接口使用 <code>auth_profile=banestar</code>，独立于其他市场和邮件授权。</p>
        <p>双角色开窗：Arb Hunter（沿用主授权） · LadyGuaGua（${ladyGrant ? "已保存独立授权" : "尚未授权"}） · <a href="/auth-open-lady">授权 LadyGuaGua</a></p>
        <p>打开合同：<code>/c/合同ID</code></p>
        <p>打开市场：<code>/m/物品Type ID</code></p>
        <p><a href="/auth">重新授权角色</a> · <a href="/logout">清除授权</a></p>`);
    }

    if (url.pathname === "/logout") {
      memoryAccessToken = "";
      memoryAccessTokenExp = 0;
      await Promise.all(["refresh_token","character_id","character_name"].map(k => env.AUTH_STORE.delete(k)));
      return html("<!doctype html><meta charset='utf-8'><h2>已清除 EVE 授权。</h2><p><a href='/'>返回</a></p>");
    }
    if (url.pathname === "/auth-open-lady") {
      if (request.method !== "GET") return text("Method not allowed", 405);
      return startLadyOpenAuth(env);
    }
    if (url.pathname === "/auth") return startAuth(env, null);
    if (url.pathname === "/auth-cj") return startCjAuth(env);
    if (url.pathname === "/logout-cj") return logoutCjAuth(env);
    if (url.pathname === "/auth-dc") return startDcAuth(env);
    if (url.pathname === "/auth-banestar") return startBanestarAuth(env);
    if (url.pathname === "/logout-dc") return logoutDcAuth(env);
    if (url.pathname === "/callback") {
      const cookies = parseCookies(request.headers.get("Cookie") || "");
      if (cookies[LADY_OPEN_COOKIE] && cookies[LADY_OPEN_COOKIE] === url.searchParams.get("state")) {
        return handleLadyOpenCallback(request, env, cookies);
      }
      if (cookies.eve_banestar_state) return handleBanestarCallback(request, env, cookies);
      if (cookies.eve_dc_state) return handleDcCallback(request, env, cookies);
      if (cookies.eve_cj_state) return handleCjCallback(request, env, cookies);
      return handleCallback(request, env);
    }
    if (url.pathname === "/api/skills") return handleSkills(request, env);
    if (url.pathname === "/api/structure-market") return handleStructureMarket(request, env);
    if (url.pathname === "/api/structure-search") return handleStructureSearch(request, env);
    if (url.pathname === "/api/send-mail") return handleSendMail(request, env);

    const contractMatch = url.pathname.match(/^\/c\/(\d+)\/?$/);
    if (contractMatch) return handleOpen(env, `contract:${contractMatch[1]}`);
    const marketMatch = url.pathname.match(/^\/m\/(\d+)\/?$/);
    if (marketMatch) return handleOpen(env, `market:${marketMatch[1]}`);
    return text("Not found", 404);
  },
};

function requireApiKey(request, env) {
  if (!env.MAIL_API_KEY) return text("缺少 Cloudflare Secret：MAIL_API_KEY", 500);
  const auth = request.headers.get("Authorization") || "";
  if (auth !== `Bearer ${env.MAIL_API_KEY}`) return text("Unauthorized", 401);
  return null;
}

async function handleSkills(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;

  const characterId = Number(await env.AUTH_STORE.get("character_id") || 0);
  const characterName = await env.AUTH_STORE.get("character_name") || "unknown";
  if (!Number.isSafeInteger(characterId) || characterId <= 0) {
    return json({ ok: false, error: "not_authorized", auth_url: "/auth" }, 401);
  }

  const token = await getFreshToken(env);
  if (!token.ok) {
    return json({ ok: false, error: "token_refresh_failed", detail: token.detail || token.status, auth_url: "/auth" }, 401);
  }

  const resp = await fetch(`${ESI_SKILLS_BASE}/characters/${characterId}/skills/?datasource=tranquility`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/json",
    },
  });
  const detail = await resp.text();
  if (resp.status !== 200) {
    const missingScope = resp.status === 403;
    return json({
      ok: false,
      error: missingScope ? "missing_scope" : "esi_error",
      status: resp.status,
      detail,
      auth_url: "/auth",
    }, missingScope ? 403 : 502);
  }

  let data;
  try { data = JSON.parse(detail); } catch { return text("EVE skills returned invalid JSON", 502); }
  const totalSp = Number(data.total_sp || 0);
  const unallocatedSp = Number(data.unallocated_sp || 0);
  const skills = Array.isArray(data.skills) ? data.skills : [];
  const trainedSkills = skills.filter(s => Number(s.trained_skill_level || 0) > 0).length;
  const level5Skills = skills.filter(s => Number(s.trained_skill_level || 0) >= 5).length;

  return json({
    ok: true,
    character_id: characterId,
    character_name: characterName,
    total_sp: totalSp,
    unallocated_sp: unallocatedSp,
    allocated_sp: Math.max(0, totalSp - unallocatedSp),
    skills_count: skills.length,
    trained_skills_count: trainedSkills,
    level_5_skills_count: level5Skills,
    skills,
  });
}

async function handleStructureMarket(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const structureId = Number(url.searchParams.get("structure_id") || "1053970513596");
  const page = Number(url.searchParams.get("page") || "1");
  const authProfile = String(url.searchParams.get("auth_profile") || "main").trim().toLowerCase();
  if (!Number.isSafeInteger(structureId) || structureId <= 0 || !Number.isSafeInteger(page) || page < 1) {
    return json({ ok: false, error: "invalid_structure_id_or_page" }, 400);
  }
  if (!["main", "cj", "dc", "banestar"].includes(authProfile)) {
    return json({ ok: false, error: "invalid_auth_profile", auth_profile: authProfile }, 400);
  }

  const token = authProfile === "banestar" ? await getFreshBanestarToken(env)
    : authProfile === "dc" ? await getFreshDcToken(env)
    : authProfile === "cj" ? await getFreshCjToken(env) : await getFreshToken(env);
  const authUrl = authProfile === "banestar" ? "/auth-banestar"
    : authProfile === "dc" ? "/auth-dc" : authProfile === "cj" ? "/auth-cj" : "/auth";
  if (!token.ok) {
    return json({ ok: false, error: "token_refresh_failed", detail: token.detail || token.status, auth_profile: authProfile, auth_url: authUrl }, 401);
  }

  const resp = await fetch(`${ESI_BASE}/markets/structures/${structureId}/?datasource=tranquility&page=${page}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" },
  });
  const detail = await resp.text();
  if (resp.status !== 200) {
    return json({
      ok: false,
      error: resp.status === 403 ? "missing_scope_or_structure_access" : "esi_error",
      status: resp.status,
      detail,
      structure_id: structureId,
      page,
      auth_profile: authProfile,
      auth_url: authUrl,
    }, resp.status === 403 ? 403 : 502);
  }

  let orders;
  try { orders = JSON.parse(detail); } catch { return text("EVE structure market returned invalid JSON", 502); }
  return json({
    ok: true,
    structure_id: structureId,
    auth_profile: authProfile,
    page,
    pages: Math.max(1, Number(resp.headers.get("X-Pages") || 1)),
    expires: resp.headers.get("Expires") || null,
    orders: Array.isArray(orders) ? orders : [],
  });
}

async function handleStructureSearch(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  if (!env.AUTH_STORE) return json({ok:false,error:"auth_store_missing"},500);
  const url = new URL(request.url);
  const query = String(url.searchParams.get("q") || "").trim();
  const authProfile = String(url.searchParams.get("auth_profile") || "dc").trim().toLowerCase();
  if (!query) return json({ok:false,error:"missing_query"},400);
  if (authProfile !== "dc") return json({ok:false,error:"structure_search_requires_dc_profile"},400);
  const upper = query.toUpperCase();
  const regionId = upper.includes("TCAG-3") ? 10000063 : upper.includes("O4T-Z5") ? 10000059 : 0;
  const targetSystemId = upper.includes("TCAG-3") ? 30004937 : upper.includes("O4T-Z5") ? 30004691 : 0;
  if (!regionId) return json({ok:false,error:"unsupported_dc_structure_query",query},400);

  const characterId = Number(await env.AUTH_STORE.get("dc_character_id") || 0);
  if (!Number.isSafeInteger(characterId) || characterId <= 0) return json({ok:false,error:"not_authorized",auth_url:"/auth-dc"},401);
  const token = await getFreshDcToken(env);
  if (!token.ok) return json({ok:false,error:"token_refresh_failed",detail:token.detail||token.status,auth_url:"/auth-dc"},401);

  // Cloudflare Workers Free: 50 outbound fetch subrequests/invocation. Leave
  // headroom for SSO refresh, redirects, and future middleware. Rotate candidate
  // discovery across scheduled runs rather than exhausting the Worker in one run.
  const MAX_ESI_REQUESTS = 32;
  const MAX_CANDIDATES_PER_RUN = 9;
  let esiRequests = 0;
  async function boundedFetch(url, options) {
    if (esiRequests >= MAX_ESI_REQUESTS) throw new Error("esi_request_budget_exhausted");
    esiRequests += 1;
    return fetch(url, options);
  }
  const headers = {Authorization:`Bearer ${token.access_token}`,Accept:"application/json"};
  const stateKey = `structure_discovery_v2:${targetSystemId}:${characterId}`;
  let state = {};
  try { state = JSON.parse(await env.AUTH_STORE.get(stateKey) || "{}"); } catch {}
  const publicCounts = new Map(Array.isArray(state.contract_counts) ? state.contract_counts : []);
  const directIds = new Set(Array.isArray(state.direct_ids) ? state.direct_ids : []);
  const privateIds = new Set(Array.isArray(state.private_ids) ? state.private_ids : []);
  const structurePath = id => `${ESI_BASE}/universe/structures/${id}/?datasource=tranquility`;
  const marketPath = id => `${ESI_BASE}/markets/structures/${id}/?datasource=tranquility&page=1`;
  const isPrime = row => row.solar_system_id === targetSystemId &&
    String(row.name || "").toLowerCase().includes("dracarys") &&
    String(row.name || "").toLowerCase().includes("prime");

  async function inspect(id, optionalPrivateToken) {
    const metadata = await boundedFetch(structurePath(id), {headers});
    let mr = metadata;
    if (metadata.status !== 200 && optionalPrivateToken) {
      mr = await boundedFetch(structurePath(id), {headers:{Authorization:`Bearer ${optionalPrivateToken}`,Accept:"application/json"}});
    }
    if (mr.status !== 200) return {structure:null,metadata_status:mr.status};
    let info = {};
    try {info = await mr.json();} catch {return {structure:null,metadata_status:200};}
    const row = {
      structure_id:id,
      name:String(info.name||""),
      solar_system_id:Number(info.solar_system_id||0),
      type_id:Number(info.type_id||0),
      metadata_status:200
    };
    if (!isPrime(row)) return {structure:null,metadata_status:200};
    const market = await boundedFetch(marketPath(id),{headers});
    if (market.status !== 200) return {structure:null,metadata_status:200,market_status:market.status};
    let orders = [];
    try {orders = await market.json();} catch {}
    return {structure:{
      ...row,
      market_pages:Math.max(1,Number(market.headers.get("X-Pages")||1)),
      page1_orders:Array.isArray(orders)?orders.length:0,
      contract_mentions:Number(publicCounts.get(id)||0)
    },metadata_status:200,market_status:200};
  }
  async function saveState() {
    const storedCounts=[...publicCounts.entries()].sort((a,b)=>b[1]-a[1]).slice(0,400);
    await env.AUTH_STORE.put(stateKey,JSON.stringify({
      ...state,
      contract_counts:storedCounts,
      direct_ids:[...directIds].slice(0,200),
      private_ids:[...privateIds].slice(0,200),
      last_checked_at:new Date().toISOString()
    }),{expirationTtl:7*86400});
  }
  // Exact Upwell structure link supplied by LadyBaBa in-game:
  // <url=showinfo:35834//1040804972352>O4T-Z5 - Dracarys. Prime (SummerHall)</url>
  // It is more authoritative for *identity* than guessing among search hits.
  // ESI still must validate live access, and any contrary metadata fails closed.
  const trustedO4tStructureId = 1040804972352;
  const exactRaw = url.searchParams.get("structure_id");
  if (exactRaw !== null) {
    if (!/^[0-9]{12,16}$/.test(exactRaw)) {
      return json({ok:false,error:"invalid_exact_structure_id"},400);
    }
    const id = Number(exactRaw);
    if (!Number.isSafeInteger(id) || id !== trustedO4tStructureId || targetSystemId !== 30004691) {
      return json({ok:false,error:"exact_id_not_user_verified_for_system",structure_id:id},400);
    }
    try {
      const verified = await inspect(id,null);
      if (verified.structure) {
        state.confirmed_id=id;
        await saveState();
        return json({ok:true,auth_profile:"dc",query,target_system_id:targetSystemId,
          discovery_status:"confirmed_live",validation_method:"esi_metadata_and_market",
          exact_structure_id:id,metadata_status:200,market_status:200,
          esi_requests:esiRequests,structures:[verified.structure]});
      }
      // Metadata ESI can reject a player structure even when market ESI is
      // readable. For the exact ID supplied from the in-game showinfo link,
      // test market permission independently, not a guessed neighborhood ID.
      let marketStatus=Number(verified.market_status||0);
      let pageCount=0,orderCount=0;
      if (verified.metadata_status!==200 && !marketStatus) {
        const mr=await boundedFetch(marketPath(id),{headers});
        marketStatus=mr.status;
        if (mr.status===200) {
          pageCount=Math.max(1,Number(mr.headers.get("X-Pages")||1));
          const orders=await mr.json();
          orderCount=Array.isArray(orders)?orders.length:0;
        }
      }
      if (verified.metadata_status!==200 && marketStatus===200) {
        // Metadata unavailable; identity is supported by the actual in-game
        // share, but mark that ESI itself did not verify name/system.
        state.confirmed_id=id;
        await saveState();
        return json({ok:true,auth_profile:"dc",query,target_system_id:targetSystemId,
          discovery_status:"confirmed_market_by_user_link",
          validation_method:"user_provided_showinfo_link_plus_live_esi_market",
          exact_structure_id:id,metadata_status:verified.metadata_status,
          market_status:200,esi_requests:esiRequests,
          structures:[{structure_id:id,name:"O4T-Z5 - Dracarys. Prime (SummerHall)",
            solar_system_id:targetSystemId,type_id:35834,metadata_status:verified.metadata_status,
            market_pages:pageCount,page1_orders:orderCount,contract_mentions:0}]});
      }
      return json({ok:true,auth_profile:"dc",query,target_system_id:targetSystemId,
        discovery_status:"exact_id_access_not_verified",exact_structure_id:id,
        metadata_status:verified.metadata_status||0,market_status:marketStatus,
        esi_requests:esiRequests,structures:[]});
    } catch(err) {
      return json({ok:false,error:"exact_structure_check_failed",detail:String(err).slice(0,240),
        exact_structure_id:id,esi_requests:esiRequests},502);
    }
  }

  try {
    // A previously authenticated exact identity is a hint, not a permission
    // bypass. Recheck both name/system and live market access on every run.
    const cachedId = Number(state.confirmed_id||0);
    if (cachedId >= 1e12) {
      const cached = await inspect(cachedId,null);
      if (cached.structure) {
        return json({ok:true,auth_profile:"dc",query,target_system_id:targetSystemId,
          discovery_status:"confirmed_live",candidate_count:1,checked_this_run:1,
          esi_requests:esiRequests,structures:[cached.structure]});
      }
      delete state.confirmed_id;
    }

    let searchStatus = 0;
    for (const term of [...new Set([query,"Dracarys. Prime","SummerHall"])]) {
      const su = new URL(`${ESI_BASE}/characters/${characterId}/search/`);
      su.searchParams.set("categories","structure");
      su.searchParams.set("datasource","tranquility");
      su.searchParams.set("language","en");
      su.searchParams.set("search",term);
      su.searchParams.set("strict","false");
      try {
        const sr = await boundedFetch(su,{headers});
        searchStatus = sr.status;
        if (sr.status!==200) continue;
        const payload=await sr.json();
        for(const raw of Array.isArray(payload.structure)?payload.structure:[]) {
          const id=Number(raw);
          if(Number.isSafeInteger(id)&&id>=1e12) directIds.add(id);
        }
      } catch(err) { console.warn("DC structure alias search failed",String(err)); }
    }

    // One Paragon Soul contract page per call; persist a cursor and the
    // accumulated location candidates. Do not rescan an entire region in one
    // Worker request.
    const publicPage=Math.max(1,Number(state.public_page||1));
    let publicStatus=0;
    try {
      const cr=await boundedFetch(`${ESI_BASE}/contracts/public/${regionId}/?datasource=tranquility&page=${publicPage}`,
        {headers:{Accept:"application/json"}});
      publicStatus=cr.status;
      if(cr.status===200) {
        const pageCount=Math.max(1,Number(cr.headers.get("X-Pages")||1));
        const rows=await cr.json();
        for(const row of Array.isArray(rows)?rows:[]) {
          for(const raw of [row.start_location_id,row.end_location_id]){
            const id=Number(raw||0);
            if(Number.isSafeInteger(id)&&id>=1e12) publicCounts.set(id,Number(publicCounts.get(id)||0)+1);
          }
        }
        state.public_page=publicPage>=pageCount?1:publicPage+1;
        state.public_pages=pageCount;
      } else if (publicStatus===404) {
        state.public_page=1;
      }
    } catch(err) {console.warn("DC public region page discovery failed",String(err));}

    // Only one page of each private ESI source per invocation.
    let privateToken=null,privateDiscovery="unavailable";
    const cjCharacterId=Number(await env.AUTH_STORE.get("cj_character_id")||0);
    if(cjCharacterId===characterId) {
      const cjToken=await getFreshCjToken(env);
      if(cjToken.ok){
        privateToken=cjToken.access_token;
        privateDiscovery="cj-profile";
        const ph={Authorization:`Bearer ${privateToken}`,Accept:"application/json"};
        for(const src of [
          {key:"assets",url:`${ESI_BASE}/characters/${characterId}/assets/?datasource=tranquility`},
          {key:"contracts",url:`${ESI_BASE}/characters/${characterId}/contracts/?datasource=tranquility`}
        ]){
          const page=Math.max(1,Number(state[src.key+"_page"]||1));
          try {
            const resp=await boundedFetch(`${src.url}&page=${page}`,{headers:ph});
            if(resp.status!==200) {state[src.key+"_page"]=1;continue;}
            const total=Math.max(1,Number(resp.headers.get("X-Pages")||1));
            const rows=await resp.json();
            for(const row of Array.isArray(rows)?rows:[]){
              const ids=src.key==="assets"?[row.location_id]:[row.start_location_id,row.end_location_id];
              for(const raw of ids) {
                const id=Number(raw||0);
                if(Number.isSafeInteger(id)&&id>=1e12) privateIds.add(id);
              }
            }
            state[src.key+"_page"]=page>=total?1:page+1;
          } catch(err) { console.warn("DC private candidates lookup failed",src.key,String(err)); }
        }
        try {
          const orders=await boundedFetch(`${ESI_BASE}/characters/${characterId}/orders/?datasource=tranquility`,{headers:ph});
          if(orders.status===200) for(const row of await orders.json()){
            const id=Number(row.location_id||0);
            if(Number.isSafeInteger(id)&&id>=1e12) privateIds.add(id);
          }
        } catch(err) {console.warn("DC active market order locations lookup failed",String(err));}
      }
    }

    const orderedPublic=[...publicCounts.entries()].sort((a,b)=>b[1]-a[1]).map(([id])=>Number(id));
    const candidateIds=[...new Set([...directIds,...privateIds,...orderedPublic])]
      .filter(id=>Number.isSafeInteger(id)&&id>=1e12);
    const offset=candidateIds.length?Math.max(0,Number(state.cursor||0))%candidateIds.length:0;
    const inspectCount=Math.min(candidateIds.length,MAX_CANDIDATES_PER_RUN);
    let checked=0,metadataDenied=0,marketDenied=0;
    const structures=[];
    for(let k=0;k<inspectCount;k++){
      const id=candidateIds[(offset+k)%candidateIds.length];
      const found=await inspect(id,privateToken);
      checked++;
      if(found.metadata_status===403) metadataDenied++;
      if(found.market_status===403) marketDenied++;
      if(found.structure) {
        structures.push(found.structure);
        state.confirmed_id=id;
        break;
      }
    }
    state.cursor=candidateIds.length?(offset+checked)%candidateIds.length:0;
    await saveState();
    return json({
      ok:true,auth_profile:"dc",query,region_id:regionId,target_system_id:targetSystemId,
      discovery_status:structures.length?"confirmed_live":"still_searching",
      search_status:searchStatus,public_contracts_status:publicStatus,
      public_pages:Number(state.public_pages||0),next_public_page:Number(state.public_page||1),
      private_discovery:privateDiscovery,direct_search_ids:directIds.size,
      private_candidate_ids:privateIds.size,candidate_count:candidateIds.length,
      checked_this_run:checked,candidate_cursor:state.cursor,metadata_denied:metadataDenied,
      market_denied:marketDenied,esi_requests:esiRequests,structures
    });
  } catch(err) {
    console.error("DC bounded structure search error",String(err));
    await saveState();
    return json({ok:false,error:"structure_search_failed",detail:String(err).slice(0,240),
      candidate_cursor:Number(state.cursor||0),esi_requests:esiRequests,auth_profile:"dc"},502);
  }
}

// UI-only grant for LadyGuaGua is deliberately separate from main/DC/mail/route.
export function isLadyOpenCallback(request) {
  const url = new URL(request.url);
  const state = parseCookies(request.headers.get("Cookie") || "")[LADY_OPEN_COOKIE];
  return url.pathname === "/callback" && Boolean(state) && state === url.searchParams.get("state");
}

function openClaims(token, expectedName, expectedId = null) {
  const claims = decodeJwtClaims(token || "");
  const id = String(claims.sub || "").match(/^CHARACTER:EVE:(\d+)$/i)?.[1];
  const rawScope = claims.scp ?? claims.scope ?? [];
  const scopes = Array.isArray(rawScope) ? rawScope : String(rawScope).split(/\s+/);
  if (!id || String(claims.name || "").toLowerCase() !== expectedName.toLowerCase()
      || (expectedId !== null && id !== String(expectedId)) || !scopes.includes(OPEN_WINDOW_SCOPE)
      || Number(claims.exp || 0) <= Math.floor(Date.now() / 1000) + 5) return null;
  return { id, exp: Number(claims.exp) };
}

async function readLadyOpenGrant(env) {
  try {
    const grant = JSON.parse(await env.AUTH_STORE.get(LADY_OPEN_KEY) || "null");
    return grant && /^\d+$/.test(String(grant.id)) && typeof grant.refresh_token === "string"
      && grant.refresh_token ? grant : null;
  } catch { return null; }
}

function startLadyOpenAuth(env) {
  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", OPEN_WINDOW_SCOPE);
  authUrl.searchParams.set("state", state);
  const headers = new Headers({ Location: authUrl.toString(), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", cookie(LADY_OPEN_COOKIE, state, 600));
  return new Response(null, { status: 302, headers });
}

async function handleLadyOpenCallback(request, env, cookies) {
  const url = new URL(request.url);
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  headers.append("Set-Cookie", expiredCookie(LADY_OPEN_COOKIE));
  const reply = (body, status) => new Response(`<!doctype html><meta charset="utf-8">${body}`, { status, headers });
  const code = url.searchParams.get("code");
  if (!code || !cookies[LADY_OPEN_COOKIE] || url.searchParams.get("state") !== cookies[LADY_OPEN_COOKIE])
    return reply("<h2>授权未完成</h2><p><a href='/auth-open-lady'>重试</a></p>", 400);
  let result;
  try { result = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code })); }
  catch { return reply("<h2>授权交换失败，请稍后重试。</h2>", 502); }
  const claims = result.ok && openClaims(result.access_token, "LadyGuaGua");
  if (!claims || !result.refresh_token)
    return reply("<h2>未保存授权</h2><p>请选择 LadyGuaGua 并允许打开窗口权限。</p><a href='/auth-open-lady'>重试</a>", 400);
  try {
    await env.AUTH_STORE.put(LADY_OPEN_KEY, JSON.stringify({ id: claims.id, refresh_token: result.refresh_token }));
  } catch { return reply("<h2>授权保存失败，请稍后重试。</h2>", 503); }
  await rememberLadyOpen(result.access_token, claims, result.refresh_token);
  return reply("<h2>LadyGuaGua 已授权</h2><p>只增加打开窗口权限，原角色授权不受影响。现在重新点击捡漏邮件测试。</p><a href='/'>返回状态页</a>", 200);
}

async function rememberLadyOpen(token, claims, grantVersion) {
  // Bind cache contents to the stored grant, never use an old grant's token.
  // A hash is sufficient for comparison; raw refresh tokens stay in KV only.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grantVersion));
  const version = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const entry = { access_token: token, id: claims.id, exp: claims.exp, version };
  ladyOpenMemory = entry;
  try {
    await caches.default.put(LADY_OPEN_CACHE, new Response(JSON.stringify(entry), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${Math.max(1, claims.exp - Math.floor(Date.now()/1000) - 60)}` },
    }));
  } catch { /* isolate memory or the next refresh remains available */ }
}
async function getLadyOpenToken(env) {
  const grant = await readLadyOpenGrant(env);
  if (!grant) return { ok: false, reason: "尚未授权 LadyGuaGua" };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grant.refresh_token));
  const version = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const valid = data => data?.version === version && data.id === grant.id
    && Number(data.exp) > Math.floor(Date.now()/1000) + 60
    && openClaims(data.access_token, "LadyGuaGua", grant.id);
  if (valid(ladyOpenMemory)) return { ok: true, access_token: ladyOpenMemory.access_token };
  try {
    const cached = await caches.default.match(LADY_OPEN_CACHE);
    const data = cached && await cached.json();
    if (valid(data)) {
      ladyOpenMemory = data;
      return { ok: true, access_token: data.access_token };
    }
  } catch { /* fall back to refresh */ }
  // Avoid concurrent refreshes in the same isolate. A changed grant must not reuse
  // an in-flight request for the previous version.
  if (ladyOpenRefreshInFlight?.version === version) return ladyOpenRefreshInFlight.promise;
  const pending = { version, promise: (async () => {
    const result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token }));
    const claims = result.ok && openClaims(result.access_token, "LadyGuaGua", grant.id);
    if (!claims) return { ok: false, reason: "LadyGuaGua 授权失效或角色不匹配" };
    const next = result.refresh_token || grant.refresh_token;
    if (next !== grant.refresh_token) {
      const current = await readLadyOpenGrant(env);
      if (current?.refresh_token !== grant.refresh_token) return { ok: false, reason: "授权已变化，请重新点击" };
      await env.AUTH_STORE.put(LADY_OPEN_KEY, JSON.stringify({ id: claims.id, refresh_token: next }));
    }
    await rememberLadyOpen(result.access_token, claims, next);
    return { ok: true, access_token: result.access_token };
  })() };
  ladyOpenRefreshInFlight = pending;
  try { return await pending.promise; }
  finally { if (ladyOpenRefreshInFlight === pending) ladyOpenRefreshInFlight = null; }
}

async function sendOpenFor(name, tokenFn, endpoint) {
  try {
    const token = await tokenFn();
    if (!token.ok) return { name, status: null, message: token.reason || "授权不可用，请重新授权" };
    if (!openClaims(token.access_token, name)) return { name, status: null, message: "授权角色或权限不匹配" };
    const response = await fetch(endpoint, {
      method: "POST", redirect: "manual",
      headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" },
    });
    return { name, status: response.status, message: response.status === 204
      ? "ESI 已接收开窗请求（请在客户端确认）" : `开窗失败：HTTP ${response.status}` };
  } catch { return { name, status: null, message: "请求异常，请稍后重试" }; }
}

async function handleOpen(env, action) {
  const [kind, rawId] = action.split(":", 2);
  if (!["market", "contract"].includes(kind) || !/^\d+$/.test(rawId || "")) return text("Invalid action", 400);
  const endpoint = kind === "contract"
    ? `${ESI_BASE}/ui/openwindow/contract/?datasource=tranquility&contract_id=${rawId}`
    : `${ESI_BASE}/ui/openwindow/marketdetails/?datasource=tranquility&type_id=${rawId}`;
  const results = await Promise.all([
    sendOpenFor("Arb Hunter", () => getFreshToken(env), endpoint),
    sendOpenFor("LadyGuaGua", () => getLadyOpenToken(env), endpoint),
  ]);
  const accepted = results.filter(r => r.status === 204).length;
  const title = accepted === 2 ? "两个角色的开窗请求均已接收" : accepted === 1 ? "部分开窗请求已接收" : "开窗请求未成功";
  const rows = results.map((r, i) => `<li><b>${escapeHtml(r.name)}</b>：${escapeHtml(r.message)}${r.status === 204 ? "" :
    r.status === 401 || r.status === 403 || r.status === null ? ` · <a href="${i === 0 ? "/auth" : "/auth-open-lady"}">授权/检查授权</a>` : ""}</li>`).join("");
  return new Response(`<!doctype html><meta charset="utf-8"><title>EVE 双角色开窗</title><h2>${title}</h2>
    <p>${kind === "contract" ? "合同" : "市场"} ${rawId}</p><ul>${rows}</ul>
    <p>角色必须在线。ESI 接收不等于游戏画面已弹出。</p><p><a href="/">查看授权状态</a></p>`,
    { status: accepted ? 200 : 502, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function handleSendMail(request, env) {
  if (request.method !== "POST") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;

  let payload;
  try { payload = await request.json(); } catch { return text("Invalid JSON", 400); }
  const subject = String(payload.subject || "").slice(0, 1000);
  const body = String(payload.body || "").slice(0, 10000);
  const recipientId = Number(payload.recipient_id || 0);
  if (!subject || !body || !Number.isSafeInteger(recipientId) || recipientId <= 0) {
    return text("subject/body/recipient_id required", 400);
  }

  const idem = String(payload.idempotency_key || "").slice(0, 200);
  if (idem && await env.AUTH_STORE.get(`mail_sent:${idem}`)) {
    return json({ ok: true, skipped: true, reason: "duplicate" });
  }

  const senderId = Number(await env.AUTH_STORE.get("character_id") || 0);
  if (!senderId) return text("请重新 /auth，让 Worker 保存发送角色 ID。", 409);
  const token = await getFreshToken(env);
  if (!token.ok) return text(`EVE token refresh failed: ${token.detail || token.status}`, 502);

  const resp = await fetch(`${ESI_BASE}/characters/${senderId}/mail/?datasource=tranquility`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      approved_cost: 0,
      subject,
      body,
      recipients: [{ recipient_id: recipientId, recipient_type: "character" }],
    }),
  });
  const detail = await resp.text();
  if (resp.status !== 201) return text(`EVE mail failed (${resp.status}): ${detail}`, 502);
  if (idem) await env.AUTH_STORE.put(`mail_sent:${idem}`, "1", { expirationTtl: 172800 });
  return json({ ok: true, mail_id: Number(detail), sender_id: senderId, recipient_id: recipientId });
}

function startCjAuth(env) {
  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", CJ_MARKET_SCOPE);
  authUrl.searchParams.set("state", state);
  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_cj_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function logoutCjAuth(env) {
  memoryCjAccessToken = "";
  memoryCjAccessTokenExp = 0;
  await Promise.all(["cj_refresh_token", "cj_character_id", "cj_character_name"].map(k => env.AUTH_STORE.delete(k)));
  return html("<!doctype html><meta charset='utf-8'><h2>已清除 C-J6MT 市场授权。</h2><p><a href='/auth-cj'>重新授权 C-J6MT 角色</a> · <a href='/'>返回</a></p>");
}

async function handleCjCallback(request, env, cookies) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState || !cookies.eve_cj_state || returnedState !== cookies.eve_cj_state) {
    return text("C-J6MT EVE SSO 回调校验失败：state 不匹配。", 400);
  }

  const resp = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code }));
  if (!resp.ok) return text(`C-J6MT EVE SSO token exchange failed (${resp.status}): ${resp.detail}`, 502);

  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  if (!/^\d+$/.test(characterId || "")) return text("无法识别 C-J6MT 授权角色 ID。", 502);

  await env.AUTH_STORE.put("cj_refresh_token", resp.refresh_token);
  await env.AUTH_STORE.put("cj_character_id", characterId);
  if (claims.name) await env.AUTH_STORE.put("cj_character_name", String(claims.name));
  rememberCjAccessToken(resp.access_token, claims);
  await cacheCjAccessToken(resp.access_token, claims);

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_cj_state"));
  return new Response(
    `<!doctype html><meta charset='utf-8'><h2>C-J6MT 市场授权成功</h2><p>角色：${escapeHtml(claims.name || characterId)}</p><p>权限：<code>${escapeHtml(CJ_MARKET_SCOPE)}</code></p><p><a href='/'>返回状态页</a></p>`,
    { status: 200, headers }
  );
}

function startDcAuth(env) {
  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", DC_MARKET_SCOPE);
  authUrl.searchParams.set("state", state);
  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_dc_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function logoutDcAuth(env) {
  memoryDcAccessToken = "";
  memoryDcAccessTokenExp = 0;
  await Promise.all(["dc_refresh_token", "dc_character_id", "dc_character_name"].map(k => env.AUTH_STORE.delete(k)));
  return html("<!doctype html><meta charset='utf-8'><h2>已清除 DC 影子市场授权。</h2><p><a href='/auth-dc'>重新授权 LadyBaBa / DC访问角色</a> · <a href='/'>返回</a></p>");
}

async function handleDcCallback(request, env, cookies) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState || !cookies.eve_dc_state || returnedState !== cookies.eve_dc_state) {
    return text("DC EVE SSO 回调校验失败：state 不匹配。", 400);
  }

  const resp = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code }));
  if (!resp.ok) return text(`DC EVE SSO token exchange failed (${resp.status}): ${resp.detail}`, 502);

  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  if (!/^\d+$/.test(characterId || "")) return text("无法识别 DC 授权角色 ID。", 502);

  await env.AUTH_STORE.put("dc_refresh_token", resp.refresh_token);
  await env.AUTH_STORE.put("dc_character_id", characterId);
  if (claims.name) await env.AUTH_STORE.put("dc_character_name", String(claims.name));
  rememberDcAccessToken(resp.access_token, claims);
  await cacheDcAccessToken(resp.access_token, claims);

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_dc_state"));
  return new Response(
    `<!doctype html><meta charset='utf-8'><h2>DC 影子市场授权成功</h2><p>角色：${escapeHtml(claims.name || characterId)}</p><p>权限：<code>${escapeHtml(DC_MARKET_SCOPE)}</code></p><p><a href='/'>返回状态页</a></p>`,
    { status: 200, headers }
  );
}

function startBanestarAuth(env) {
  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", BANESTAR_MARKET_SCOPE);
  authUrl.searchParams.set("state", state);
  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_banestar_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function handleBanestarCallback(request, env, cookies) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState || !cookies.eve_banestar_state
      || returnedState !== cookies.eve_banestar_state) {
    return text("74L2-U EVE SSO state mismatch.", 400);
  }
  const resp = await tokenRequest(env, new URLSearchParams({
    grant_type: "authorization_code", code,
  }));
  if (!resp.ok) return text(`74L2-U SSO token exchange failed (${resp.status}).`, 502);
  if (!resp.access_token || !resp.refresh_token) return text("74L2-U SSO token response invalid.", 502);
  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  if (!/^\d+$/.test(characterId || "")) return text("74L2-U SSO character invalid.", 502);
  // New dedicated keys only; never replace main, C-J, O4T or mail token.
  await env.AUTH_STORE.put("banestar_refresh_token", resp.refresh_token);
  await env.AUTH_STORE.put("banestar_character_id", characterId);
  if (claims.name) await env.AUTH_STORE.put("banestar_character_name", String(claims.name));
  rememberBanestarAccessToken(resp.access_token, claims);
  await cacheBanestarAccessToken(resp.access_token, claims);
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_banestar_state"));
  return new Response(
    `<!doctype html><meta charset="utf-8"><h2>74L2-U 市场授权成功</h2>
    <p>角色：${escapeHtml(claims.name || characterId)}</p>
    <p>权限：${escapeHtml(BANESTAR_MARKET_SCOPE)}</p>
    <p>该授权只供 74L2-U 市场访问；仍需单独核验建筑 ACL 与全部分页。</p><a href="/">返回状态页</a>`,
    { status: 200, headers }
  );
}

function startAuth(env, action) {
  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", SCOPE);
  authUrl.searchParams.set("state", state);
  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_state", state, 600));
  if (action) headers.append("Set-Cookie", cookie("eve_action", action, 600));
  return new Response(null, { status: 302, headers });
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  if (!code || !returnedState || !cookies.eve_state || returnedState !== cookies.eve_state) {
    return text("EVE SSO 回调校验失败：state 不匹配。", 400);
  }

  const resp = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code }));
  if (!resp.ok) return text(`EVE SSO token exchange failed (${resp.status}): ${resp.detail}`, 502);
  await env.AUTH_STORE.put("refresh_token", resp.refresh_token);
  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  if (/^\d+$/.test(characterId || "")) await env.AUTH_STORE.put("character_id", characterId);
  if (claims.name) await env.AUTH_STORE.put("character_name", String(claims.name));
  rememberAccessToken(resp.access_token, claims);
  await cacheAccessToken(resp.access_token, claims);

  const action = cookies.eve_action || null;
  if (action) return openInEve(resp.access_token, action, true);
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_state"));
  headers.append("Set-Cookie", expiredCookie("eve_action"));
  return new Response(`<!doctype html><meta charset='utf-8'><h2>EVE 授权成功。</h2><p>角色：${escapeHtml(claims.name || characterId || "unknown")}</p><p>已申请合同窗口 + 发送邮件 + 读取技能 + 玩家建筑市场权限。</p><p><a href='/'>返回状态页</a></p>`, { status: 200, headers });
}

function rememberAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memoryAccessToken = accessToken || "";
  memoryAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memoryAccessToken && memoryAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memoryAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memoryAccessToken = String(data.access_token);
    memoryAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memoryAccessToken, cached: "edge" };
  } catch (err) {
    console.warn("access token cache read failed", String(err));
    return null;
  }
}

async function cacheAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    await caches.default.put(ACCESS_TOKEN_CACHE_KEY, response);
  } catch (err) {
    console.warn("access token cache write failed", String(err));
  }
}

async function refreshAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no refresh token" };

  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
  } catch (err) {
    return { ok: false, status: 502, detail: `token request exception: ${String(err)}` };
  }
  if (!result.ok) return result;

  const claims = decodeJwtClaims(result.access_token);
  rememberAccessToken(result.access_token, claims);
  await cacheAccessToken(result.access_token, claims);

  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("refresh_token", result.refresh_token);
    } catch (err) {
      // KV free-tier write exhaustion must not crash all market scans. The current
      // access token remains usable; a later /auth can restore persistence if needed.
      console.warn("refresh token persistence failed", String(err));
    }
  }

  // character_id/name are written during /auth callback only. Rewriting them on
  // every market page previously burned KV writes without changing the values.
  return result;
}

async function getFreshToken(env) {
  const cached = await readCachedAccessToken();
  if (cached) return cached;

  if (!refreshInFlight) refreshInFlight = refreshAccessToken(env);
  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

function rememberCjAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memoryCjAccessToken = accessToken || "";
  memoryCjAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedCjAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memoryCjAccessToken && memoryCjAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memoryCjAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(CJ_ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memoryCjAccessToken = String(data.access_token);
    memoryCjAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memoryCjAccessToken, cached: "edge" };
  } catch (err) {
    console.warn("C-J access token cache read failed", String(err));
    return null;
  }
}

async function cacheCjAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    await caches.default.put(CJ_ACCESS_TOKEN_CACHE_KEY, response);
  } catch (err) {
    console.warn("C-J access token cache write failed", String(err));
  }
}

async function refreshCjAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("cj_refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no C-J refresh token" };

  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
  } catch (err) {
    return { ok: false, status: 502, detail: `C-J token request exception: ${String(err)}` };
  }
  if (!result.ok) return result;

  const claims = decodeJwtClaims(result.access_token);
  rememberCjAccessToken(result.access_token, claims);
  await cacheCjAccessToken(result.access_token, claims);

  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("cj_refresh_token", result.refresh_token);
    } catch (err) {
      console.warn("C-J refresh token persistence failed", String(err));
    }
  }
  return result;
}

async function getFreshCjToken(env) {
  const cached = await readCachedCjAccessToken();
  if (cached) return cached;

  if (!cjRefreshInFlight) cjRefreshInFlight = refreshCjAccessToken(env);
  try {
    return await cjRefreshInFlight;
  } finally {
    cjRefreshInFlight = null;
  }
}

function rememberDcAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memoryDcAccessToken = accessToken || "";
  memoryDcAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedDcAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memoryDcAccessToken && memoryDcAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memoryDcAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(DC_ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memoryDcAccessToken = String(data.access_token);
    memoryDcAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memoryDcAccessToken, cached: "edge" };
  } catch (err) {
    console.warn("DC access token cache read failed", String(err));
    return null;
  }
}

async function cacheDcAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    await caches.default.put(DC_ACCESS_TOKEN_CACHE_KEY, response);
  } catch (err) {
    console.warn("DC access token cache write failed", String(err));
  }
}

async function refreshDcAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("dc_refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no DC refresh token" };

  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
  } catch (err) {
    return { ok: false, status: 502, detail: `DC token request exception: ${String(err)}` };
  }
  if (!result.ok) return result;

  const claims = decodeJwtClaims(result.access_token);
  rememberDcAccessToken(result.access_token, claims);
  await cacheDcAccessToken(result.access_token, claims);

  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("dc_refresh_token", result.refresh_token);
    } catch (err) {
      console.warn("DC refresh token persistence failed", String(err));
    }
  }
  return result;
}

async function getFreshDcToken(env) {
  const cached = await readCachedDcAccessToken();
  if (cached) return cached;
  if (!dcRefreshInFlight) dcRefreshInFlight = refreshDcAccessToken(env);
  try {
    return await dcRefreshInFlight;
  } finally {
    dcRefreshInFlight = null;
  }
}

function rememberBanestarAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memoryBanestarAccessToken = accessToken || "";
  memoryBanestarAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedBanestarAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memoryBanestarAccessToken && memoryBanestarAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memoryBanestarAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(BANESTAR_ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memoryBanestarAccessToken = String(data.access_token);
    memoryBanestarAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memoryBanestarAccessToken, cached: "edge" };
  } catch {
    return null;
  }
}

async function cacheBanestarAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttl}`,
      },
    });
    await caches.default.put(BANESTAR_ACCESS_TOKEN_CACHE_KEY, response);
  } catch {
    // KV token remains available; a failed edge cache write is not auth loss.
  }
}

async function refreshBanestarAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("banestar_refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no BANESTAR refresh token" };
  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({
      grant_type: "refresh_token", refresh_token: refreshToken,
    }));
  } catch {
    return { ok: false, status: 502, detail: "BANESTAR token request exception" };
  }
  if (!result.ok) return { ok: false, status: result.status, detail: "BANESTAR token refresh failed" };
  const claims = decodeJwtClaims(result.access_token);
  rememberBanestarAccessToken(result.access_token, claims);
  await cacheBanestarAccessToken(result.access_token, claims);
  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("banestar_refresh_token", result.refresh_token);
    } catch {
      // Fail closed on next cache expiry rather than expose secrets in logs.
    }
  }
  return result;
}

async function getFreshBanestarToken(env) {
  const cached = await readCachedBanestarAccessToken();
  if (cached) return cached;
  if (!banestarRefreshInFlight) banestarRefreshInFlight = refreshBanestarAccessToken(env);
  try {
    return await banestarRefreshInFlight;
  } finally {
    banestarRefreshInFlight = null;
  }
}

async function tokenRequest(env, body) {
  const basic = btoa(`${env.EVE_CLIENT_ID}:${env.EVE_CLIENT_SECRET}`);
  const resp = await fetch(SSO_TOKEN, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body,
  });
  if (!resp.ok) return { ok: false, status: resp.status, detail: await resp.text() };
  return { ok: true, ...(await resp.json()) };
}

async function openInEve(accessToken, action, clearCookies = false) {
  const [kind, rawId] = action.split(":", 2);
  if (!/^\d+$/.test(rawId || "")) return text("Invalid action", 400);
  const endpoint = kind === "contract"
    ? `${ESI_BASE}/ui/openwindow/contract/?datasource=tranquility&contract_id=${rawId}`
    : `${ESI_BASE}/ui/openwindow/marketdetails/?datasource=tranquility&type_id=${rawId}`;
  const label = kind === "contract" ? `合同 ${rawId}` : `市场 ${rawId}`;
  const resp = await fetch(endpoint, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  if (clearCookies) {
    headers.append("Set-Cookie", expiredCookie("eve_state"));
    headers.append("Set-Cookie", expiredCookie("eve_action"));
  }
  if (resp.status === 204) return new Response(`<!doctype html><meta charset="utf-8"><h2>已发送到 EVE 客户端</h2><p>${escapeHtml(label)} 应已打开。</p>`, { status: 200, headers });
  return new Response(`<!doctype html><meta charset="utf-8"><h2>EVE ESI 打开窗口失败</h2><p>HTTP ${resp.status}</p><pre>${escapeHtml(await resp.text())}</pre>`, { status: 502, headers });
}

function decodeJwtClaims(token) {
  try {
    const part = token.split(".")[1];
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    return JSON.parse(decodeURIComponent([...atob(b64)].map(c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("")));
  } catch { return {}; }
}

function parseCookies(raw) {
  const out = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx >= 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAge) { return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`; }
function expiredCookie(name) { return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`; }
function randomHex(bytes) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return [...a].map(x => x.toString(16).padStart(2, "0")).join(""); }
function text(body, status = 200) { return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } }); }
function html(body, status = 200) { return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } }); }
function json(obj, status = 200) { return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8" } }); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
