import baseWorker from "./worker.js";

const SSO_AUTHORIZE = "https://login.eveonline.com/v2/oauth/authorize";
const SSO_TOKEN = "https://login.eveonline.com/v2/oauth/token";
const ESI_BASE = "https://esi.evetech.net/latest";
const MAIL_SCOPE = "esi-mail.send_mail.v1 esi-wallet.read_character_wallet.v1 esi-markets.read_character_orders.v1 esi-contracts.read_character_contracts.v1 esi-assets.read_assets.v1";
const MAIL_ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/mail-access-token";
const SKILL_SCOPE = "esi-skills.read_skills.v1 esi-skills.read_skillqueue.v1 esi-wallet.read_character_wallet.v1 esi-markets.read_character_orders.v1 esi-contracts.read_character_contracts.v1 esi-assets.read_assets.v1";
const SKILL_ACCESS_TOKEN_CACHE_KEY = "https://eve-contract-opener.internal/skill-access-token";
const REQUIRED_SKILL_CHARACTER = "MikeChong";
const ROUTE_SCOPES = ["esi-ui.write_waypoint.v1", "esi-location.read_location.v1"];
const ROUTE_CHARACTERS = ["MikeChong", "LadyGuaGua", "LadyBaBa", "Arb Hunter"];
const ROUTE_COOKIE = "eve_route_state";

const GITHUB_REPO = "samson8964/chatgpt-eve";

let memoryMailAccessToken = "";
let memoryMailAccessTokenExp = 0;
let mailRefreshInFlight = null;
let memorySkillAccessToken = "";
let memorySkillAccessTokenExp = 0;
let skillRefreshInFlight = null;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/auth-route" && request.method === "GET") {
      return startRouteAuth(url, env);
    }
    if (["/api/route-waypoints", "/api/route-location", "/api/route-plan", "/api/chat-route"].includes(url.pathname))
      return routeRequest(request, env, url);
    if (url.pathname === "/auth-mail") return startMailAuth(env);
    if (url.pathname === "/logout-mail") return logoutMail(env);
    if (url.pathname === "/mail-status") return mailStatus(env);
    if (url.pathname === "/api/mail-health") return handleMailHealth(request, env);
    if (url.pathname === "/api/scheduler-health") return handleSchedulerHealth(request, env);
    if (url.pathname === "/auth-skills") return startSkillAuth(env);
    if (url.pathname === "/logout-skills") return logoutSkills(env);
    if (url.pathname === "/skill-status") return skillStatus(env);
    if (url.pathname === "/api/mikechong-skills") return handleSkillData(request, env);
    if (url.pathname === "/api/trade-data") return handleTradeData(request, env);

    if (url.pathname === "/callback") {
      const cookies = parseCookies(request.headers.get("Cookie") || "");
      if (cookies[ROUTE_COOKIE] && cookies[ROUTE_COOKIE] === url.searchParams.get("state")) {
        return handleRouteCallback(url, env);
      }
      if (cookies.eve_skill_state) return handleSkillCallback(request, env, cookies);
      if (cookies.eve_mail_state) return handleMailCallback(request, env, cookies);
    }

    if (url.pathname === "/api/send-mail") return handleSendMail(request, env);

    return baseWorker.fetch(request, env);
  },

  async scheduled(controller, env, ctx) {
    // V3 fully retired: ignore any legacy scheduled event even if an old Cloudflare cron remains briefly registered.
    console.log("V3 scheduler retired; no GitHub dispatch", String(controller.cron || ""));
  },
};

async function handleSchedulerHealth(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  return json({
    ok: true,
    configured: Boolean(env.EVE_DISPATCH_TOKEN),
    repository: GITHUB_REPO,
    scheduler_enabled: false,
    retired_version: "V3",
    retained_mode: "V4 read-only authentication/market/mail API",
    fast_scan: { enabled: false, cron: null, workflow: "scan.yml" },
    bpc_deep: { enabled: false, cron: null, workflow: "v3-bpc-deep.yml" },
    o4t_prime: { enabled: false, cron: null, workflow: "v3-dc-o4t.yml" },
  });
}

// All legacy V3 dispatch functions were removed on 2026-10-13.
// This Worker remains active only for EVE SSO, authorised market-data reads, and the existing email API.

async function startMailAuth(env) {
  if (!env.EVE_CLIENT_ID || !env.EVE_CLIENT_SECRET || !env.EVE_REDIRECT_URI) {
    return text("Worker 未配置完成：缺少 EVE_CLIENT_ID / EVE_CLIENT_SECRET / EVE_REDIRECT_URI。", 500);
  }
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);

  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", MAIL_SCOPE);
  authUrl.searchParams.set("state", state);

  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_mail_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function handleMailCallback(request, env, cookies) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState || !cookies.eve_mail_state || returnedState !== cookies.eve_mail_state) {
    return text("EVE 邮件发送角色授权失败：state 不匹配。", 400);
  }

  const resp = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code }));
  if (!resp.ok) return text(`EVE SSO token exchange failed (${resp.status}): ${resp.detail}`, 502);

  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  const characterName = String(claims.name || "");
  if (!/^\d+$/.test(characterId || "")) return text("无法识别授权角色 ID。", 502);

  try {
    await env.AUTH_STORE.put("mail_refresh_token", resp.refresh_token);
    await env.AUTH_STORE.put("mail_character_id", characterId);
    if (characterName) await env.AUTH_STORE.put("mail_character_name", characterName);
  } catch (err) {
    return text(`保存邮件角色授权失败：${String(err)}`, 503);
  }

  rememberMailAccessToken(resp.access_token, claims);
  await cacheMailAccessToken(resp.access_token, claims);

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_mail_state"));
  return new Response(
    `<!doctype html><meta charset='utf-8'><h2>邮件发送角色授权成功</h2>` +
    `<p>当前邮件发送者：<b>${escapeHtml(characterName || characterId)}</b></p>` +
    `<p>仅授权：${escapeHtml(MAIL_SCOPE)}</p>` +
    `<p><a href='/mail-status'>查看邮件发送角色状态</a></p>`,
    { status: 200, headers }
  );
}

async function logoutMail(env) {
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);
  memoryMailAccessToken = "";
  memoryMailAccessTokenExp = 0;
  await Promise.all([
    "mail_refresh_token",
    "mail_character_id",
    "mail_character_name",
  ].map(k => env.AUTH_STORE.delete(k)));
  return html("<!doctype html><meta charset='utf-8'><h2>已清除邮件发送角色授权。</h2><p><a href='/auth-mail'>重新授权邮件发送角色</a></p>");
}

async function mailStatus(env) {
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);
  const hasToken = Boolean(await env.AUTH_STORE.get("mail_refresh_token"));
  const name = await env.AUTH_STORE.get("mail_character_name");
  const id = await env.AUTH_STORE.get("mail_character_id");
  return html(`<!doctype html><meta charset='utf-8'><title>EVE Mail Sender</title>
    <style>body{font:16px system-ui;max-width:760px;margin:48px auto;padding:0 20px;line-height:1.65}code{background:#eee;padding:2px 6px;border-radius:5px}</style>
    <h1>EVE Mail Sender</h1>
    <p>邮件发送角色：<b>${hasToken ? "已授权" : "尚未授权"}</b>${name ? ` · ${escapeHtml(name)} (${escapeHtml(id || "")})` : ""}</p>
    <p>权限：<code>${escapeHtml(MAIL_SCOPE)}</code></p>
    <p><a href='/auth-mail'>授权/更换邮件发送角色</a> · <a href='/logout-mail'>清除邮件发送角色</a></p>
    <p>主角色授权仍由原来的 <code>/auth</code> 管理，技能、建筑市场和客户端开窗功能不会被这里覆盖。</p>`);
}

function requireApiKey(request, env) {
  if (!env.MAIL_API_KEY) return text("缺少 Cloudflare Secret：MAIL_API_KEY", 500);
  const auth = request.headers.get("Authorization") || "";
  if (auth !== `Bearer ${env.MAIL_API_KEY}`) return text("Unauthorized", 401);
  return null;
}

async function handleMailHealth(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  if (!env.AUTH_STORE) return json({ ok: false, error: "auth_store_missing" }, 500);

  const senderId = Number(await env.AUTH_STORE.get("mail_character_id") || 0);
  const senderName = await env.AUTH_STORE.get("mail_character_name") || "";
  const hasRefreshToken = Boolean(await env.AUTH_STORE.get("mail_refresh_token"));
  if (!senderId || !hasRefreshToken) {
    return json({ ok: false, error: "mail_sender_not_authorized", sender_id: senderId || null, sender_name: senderName || null, auth_url: "/auth-mail" }, 409);
  }

  const token = await getFreshMailToken(env);
  if (!token.ok) {
    return json({ ok: false, error: "mail_sender_token_refresh_failed", detail: token.detail || token.status, sender_id: senderId, sender_name: senderName, auth_url: "/auth-mail" }, 502);
  }
  return json({ ok: true, sender_id: senderId, sender_name: senderName, token_source: token.cached || "refresh" });
}

async function handleSendMail(request, env) {
  if (request.method !== "POST") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);

  let payload;
  try { payload = await request.json(); } catch { return text("Invalid JSON", 400); }
  const subject = String(payload.subject || "").slice(0, 1000);
  const body = String(payload.body || "").slice(0, 10000);
  const recipientId = Number(payload.recipient_id || 0);
  if (!subject || !body || !Number.isSafeInteger(recipientId) || recipientId <= 0) {
    return text("subject/body/recipient_id required", 400);
  }

  const idem = String(payload.idempotency_key || "").slice(0, 200);
  if (idem) {
    try {
      if (await env.AUTH_STORE.get(`mail_sent:${idem}`)) {
        return json({ ok: true, skipped: true, reason: "duplicate" });
      }
    } catch (err) {
      console.warn("mail idempotency read failed", String(err));
    }
  }

  const senderId = Number(await env.AUTH_STORE.get("mail_character_id") || 0);
  const senderName = await env.AUTH_STORE.get("mail_character_name") || "";
  if (!Number.isSafeInteger(senderId) || senderId <= 0) {
    return json({ ok: false, error: "mail_sender_not_authorized", auth_url: "/auth-mail" }, 409);
  }

  const token = await getFreshMailToken(env);
  if (!token.ok) {
    return json({ ok: false, error: "mail_sender_token_refresh_failed", detail: token.detail || token.status, auth_url: "/auth-mail" }, 502);
  }

  const mailPayload = JSON.stringify({
    approved_cost: 0,
    subject,
    body,
    recipients: [{ recipient_id: recipientId, recipient_type: "character" }],
  });

  let resp = null;
  let detail = "";
  let lastException = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      resp = await fetch(`${ESI_BASE}/characters/${senderId}/mail/?datasource=tranquility`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: mailPayload,
      });
      detail = await resp.text();
      if (resp.status === 201) break;

      const retryable = resp.status === 420 || resp.status === 429 || resp.status >= 500;
      if (!retryable || attempt >= 3) {
        return text(`EVE mail failed (${resp.status}): ${detail}`, 502);
      }

      const retryAfter = Number(resp.headers.get("Retry-After") || 0);
      const esiReset = Number(resp.headers.get("X-Esi-Error-Limit-Reset") || 0);
      const backoffSeconds = Math.min(15, Math.max(attempt * 2, retryAfter, esiReset));
      console.warn(`EVE mail transient failure status=${resp.status}; retrying in ${backoffSeconds}s attempt=${attempt + 1}/3`);
      await new Promise((resolve) => setTimeout(resolve, backoffSeconds * 1000));
    } catch (err) {
      lastException = String(err);
      if (attempt >= 3) {
        return json({ ok: false, error: "eve_mail_request_exception", detail: lastException }, 502);
      }
      const backoffSeconds = attempt * 2;
      console.warn(`EVE mail request exception; retrying in ${backoffSeconds}s attempt=${attempt + 1}/3 detail=${lastException}`);
      await new Promise((resolve) => setTimeout(resolve, backoffSeconds * 1000));
    }
  }

  if (!resp || resp.status !== 201) {
    return text(`EVE mail failed (${resp ? resp.status : "exception"}): ${detail || lastException}`, 502);
  }

  // Once EVE returns 201 the mail is already accepted. Idempotency persistence is
  // best-effort only; never turn a successful send into HTTP 500 and trigger duplicates.
  if (idem) {
    try {
      await env.AUTH_STORE.put(`mail_sent:${idem}`, "1", { expirationTtl: 172800 });
    } catch (err) {
      console.warn("mail idempotency persistence failed after successful send", String(err));
    }
  }

  return json({
    ok: true,
    mail_id: Number(detail),
    sender_id: senderId,
    sender_name: senderName,
    recipient_id: recipientId,
  });
}

function rememberMailAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memoryMailAccessToken = accessToken || "";
  memoryMailAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedMailAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memoryMailAccessToken && memoryMailAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memoryMailAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(MAIL_ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memoryMailAccessToken = String(data.access_token);
    memoryMailAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memoryMailAccessToken, cached: "edge" };
  } catch (err) {
    console.warn("mail access token cache read failed", String(err));
    return null;
  }
}

async function cacheMailAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` },
    });
    await caches.default.put(MAIL_ACCESS_TOKEN_CACHE_KEY, response);
  } catch (err) {
    console.warn("mail access token cache write failed", String(err));
  }
}

async function refreshMailAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("mail_refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no mail refresh token" };

  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
  } catch (err) {
    return { ok: false, status: 502, detail: `token request exception: ${String(err)}` };
  }
  if (!result.ok) return result;

  const claims = decodeJwtClaims(result.access_token);
  rememberMailAccessToken(result.access_token, claims);
  await cacheMailAccessToken(result.access_token, claims);

  // Rotated refresh tokens must be persisted, but a temporary KV write failure must
  // not crash the current request because the new access token is already valid.
  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("mail_refresh_token", result.refresh_token);
    } catch (err) {
      console.warn("mail refresh token persistence failed", String(err));
    }
  }
  return result;
}

async function getFreshMailToken(env) {
  const cached = await readCachedMailAccessToken();
  if (cached) return cached;

  if (!mailRefreshInFlight) mailRefreshInFlight = refreshMailAccessToken(env);
  try {
    return await mailRefreshInFlight;
  } finally {
    mailRefreshInFlight = null;
  }
}


async function startSkillAuth(env) {
  if (!env.EVE_CLIENT_ID || !env.EVE_CLIENT_SECRET || !env.EVE_REDIRECT_URI) {
    return text("Worker 未配置完成：缺少 EVE_CLIENT_ID / EVE_CLIENT_SECRET / EVE_REDIRECT_URI。", 500);
  }
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);

  const state = randomHex(24);
  const authUrl = new URL(SSO_AUTHORIZE);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.EVE_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", env.EVE_REDIRECT_URI);
  authUrl.searchParams.set("scope", SKILL_SCOPE);
  authUrl.searchParams.set("state", state);

  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", cookie("eve_skill_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function handleSkillCallback(request, env, cookies) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  if (!code || !returnedState || !cookies.eve_skill_state || returnedState !== cookies.eve_skill_state) {
    return text("EVE 技能授权失败：state 不匹配。", 400);
  }

  const resp = await tokenRequest(env, new URLSearchParams({ grant_type: "authorization_code", code }));
  if (!resp.ok) return text(`EVE SSO token exchange failed (${resp.status}): ${resp.detail}`, 502);

  const claims = decodeJwtClaims(resp.access_token);
  const characterId = String(claims.sub || "").split(":").pop();
  const characterName = String(claims.name || "");
  if (!/^\d+$/.test(characterId || "")) return text("无法识别技能授权角色 ID。", 502);
  if (characterName.toLowerCase() !== REQUIRED_SKILL_CHARACTER.toLowerCase()) {
    return html(`<!doctype html><meta charset='utf-8'><h2>没有保存授权</h2><p>你刚才选择的是 <b>${escapeHtml(characterName || characterId)}</b>，技能槽只允许 <b>${escapeHtml(REQUIRED_SKILL_CHARACTER)}</b>。</p><p><a href='/auth-skills'>重新选择 MikeChong</a></p>`, 400);
  }

  try {
    await env.AUTH_STORE.put("skill_refresh_token", resp.refresh_token);
    await env.AUTH_STORE.put("skill_character_id", characterId);
    await env.AUTH_STORE.put("skill_character_name", characterName);
  } catch (err) {
    return text(`保存技能角色授权失败：${String(err)}`, 503);
  }

  rememberSkillAccessToken(resp.access_token, claims);
  await cacheSkillAccessToken(resp.access_token, claims);

  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
  headers.append("Set-Cookie", expiredCookie("eve_skill_state"));
  return new Response(
    `<!doctype html><meta charset='utf-8'><h2>MikeChong 技能授权成功</h2><p>角色：<b>${escapeHtml(characterName)}</b></p><p>权限：<code>${escapeHtml(SKILL_SCOPE)}</code></p><p>授权已独立保存，不会覆盖邮件或市场角色。</p><p><a href='/skill-status'>查看技能授权状态</a></p>`,
    { status: 200, headers }
  );
}

async function logoutSkills(env) {
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);
  memorySkillAccessToken = "";
  memorySkillAccessTokenExp = 0;
  await Promise.all([
    "skill_refresh_token",
    "skill_character_id",
    "skill_character_name",
  ].map(k => env.AUTH_STORE.delete(k)));
  return html("<!doctype html><meta charset='utf-8'><h2>已清除 MikeChong 技能授权。</h2><p><a href='/auth-skills'>重新授权</a></p>");
}

async function skillStatus(env) {
  if (!env.AUTH_STORE) return text("Worker 未绑定 KV：AUTH_STORE。", 500);
  const hasToken = Boolean(await env.AUTH_STORE.get("skill_refresh_token"));
  const name = await env.AUTH_STORE.get("skill_character_name");
  const id = await env.AUTH_STORE.get("skill_character_id");
  return html(`<!doctype html><meta charset='utf-8'><title>MikeChong Skill API</title>
    <style>body{font:16px system-ui;max-width:760px;margin:48px auto;padding:0 20px;line-height:1.65}code{background:#eee;padding:2px 6px;border-radius:5px}</style>
    <h1>MikeChong Skill API</h1>
    <p>技能角色：<b>${hasToken ? "已授权" : "尚未授权"}</b>${name ? ` · ${escapeHtml(name)} (${escapeHtml(id || "")})` : ""}</p>
    <p>权限：<code>${escapeHtml(SKILL_SCOPE)}</code></p>
    <p><a href='/auth-skills'>授权/重新授权 MikeChong</a> · <a href='/logout-skills'>清除技能授权</a></p>
    <p>该授权槽与邮件发送、主角色和 C-J 市场授权彼此独立。</p>`);
}

async function handleSkillData(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  if (!env.AUTH_STORE) return json({ ok: false, error: "auth_store_missing" }, 500);

  const characterId = Number(await env.AUTH_STORE.get("skill_character_id") || 0);
  const characterName = await env.AUTH_STORE.get("skill_character_name") || "";
  if (!Number.isSafeInteger(characterId) || characterId <= 0) {
    return json({ ok: false, error: "skill_character_not_authorized", auth_url: "/auth-skills" }, 409);
  }

  const token = await getFreshSkillToken(env);
  if (!token.ok) {
    return json({ ok: false, error: "skill_token_refresh_failed", detail: token.detail || token.status, auth_url: "/auth-skills" }, 502);
  }

  const headers = { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" };
  const [skillsResp, queueResp] = await Promise.all([
    fetch(`${ESI_BASE}/characters/${characterId}/skills/?datasource=tranquility`, { headers }),
    fetch(`${ESI_BASE}/characters/${characterId}/skillqueue/?datasource=tranquility`, { headers }),
  ]);
  const skillsText = await skillsResp.text();
  const queueText = await queueResp.text();
  if (skillsResp.status !== 200 || queueResp.status !== 200) {
    return json({
      ok: false,
      error: "esi_skill_read_failed",
      skills_status: skillsResp.status,
      queue_status: queueResp.status,
      skills_detail: skillsText,
      queue_detail: queueText,
      auth_url: "/auth-skills",
    }, 502);
  }

  let skillsData, queueData;
  try {
    skillsData = JSON.parse(skillsText);
    queueData = JSON.parse(queueText);
  } catch {
    return json({ ok: false, error: "invalid_esi_json" }, 502);
  }

  return json({
    ok: true,
    character_id: characterId,
    character_name: characterName,
    total_sp: Number(skillsData.total_sp || 0),
    unallocated_sp: Number(skillsData.unallocated_sp || 0),
    skills: Array.isArray(skillsData.skills) ? skillsData.skills : [],
    skillqueue: Array.isArray(queueData) ? queueData : [],
  });
}

function rememberSkillAccessToken(accessToken, claims = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  memorySkillAccessToken = accessToken || "";
  memorySkillAccessTokenExp = Number(claims.exp || 0) || (nowSec + 900);
}

async function readCachedSkillAccessToken() {
  const nowSec = Math.floor(Date.now() / 1000);
  if (memorySkillAccessToken && memorySkillAccessTokenExp > nowSec + 60) {
    return { ok: true, access_token: memorySkillAccessToken, cached: "memory" };
  }
  try {
    const cached = await caches.default.match(SKILL_ACCESS_TOKEN_CACHE_KEY);
    if (!cached) return null;
    const data = await cached.json();
    if (!data || !data.access_token || Number(data.exp || 0) <= nowSec + 60) return null;
    memorySkillAccessToken = String(data.access_token);
    memorySkillAccessTokenExp = Number(data.exp);
    return { ok: true, access_token: memorySkillAccessToken, cached: "edge" };
  } catch (err) {
    console.warn("skill access token cache read failed", String(err));
    return null;
  }
}

async function cacheSkillAccessToken(accessToken, claims = {}) {
  if (!accessToken) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0) || (nowSec + 900);
  const ttl = Math.max(60, Math.min(1100, exp - nowSec - 60));
  try {
    const response = new Response(JSON.stringify({ access_token: accessToken, exp }), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` },
    });
    await caches.default.put(SKILL_ACCESS_TOKEN_CACHE_KEY, response);
  } catch (err) {
    console.warn("skill access token cache write failed", String(err));
  }
}

async function refreshSkillAccessToken(env) {
  const refreshToken = await env.AUTH_STORE.get("skill_refresh_token");
  if (!refreshToken) return { ok: false, status: 401, detail: "no skill refresh token" };

  let result;
  try {
    result = await tokenRequest(env, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
  } catch (err) {
    return { ok: false, status: 502, detail: `token request exception: ${String(err)}` };
  }
  if (!result.ok) return result;

  const claims = decodeJwtClaims(result.access_token);
  rememberSkillAccessToken(result.access_token, claims);
  await cacheSkillAccessToken(result.access_token, claims);
  if (result.refresh_token && result.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put("skill_refresh_token", result.refresh_token);
    } catch (err) {
      console.warn("skill refresh token persistence failed", String(err));
    }
  }
  return result;
}

async function getFreshSkillToken(env) {
  const cached = await readCachedSkillAccessToken();
  if (cached) return cached;
  if (!skillRefreshInFlight) skillRefreshInFlight = refreshSkillAccessToken(env);
  try {
    return await skillRefreshInFlight;
  } finally {
    skillRefreshInFlight = null;
  }
}


const TRADE_PROFILES = {
  mikechong: { prefix: "skill", expected: "MikeChong" },
  ladyguagua: { prefix: "mail", expected: "LadyGuaGua" },
  ladybaba: { prefix: "cj", expected: "LadyBaBa" },
};

async function handleTradeData(request, env) {
  if (request.method !== "GET") return text("Method not allowed", 405);
  const denied = requireApiKey(request, env);
  if (denied) return denied;
  if (!env.AUTH_STORE) return json({ ok: false, error: "auth_store_missing" }, 500);

  const url = new URL(request.url);
  const profileName = String(url.searchParams.get("profile") || "").toLowerCase();
  const resource = String(url.searchParams.get("resource") || "").toLowerCase();
  const profile = TRADE_PROFILES[profileName];
  if (!profile) return json({ ok: false, error: "unknown_profile" }, 400);

  const prefix = profile.prefix;
  const characterId = Number(await env.AUTH_STORE.get(prefix + "_character_id") || 0);
  const characterName = await env.AUTH_STORE.get(prefix + "_character_name") || "";
  const refreshToken = await env.AUTH_STORE.get(prefix + "_refresh_token");
  if (!characterId || !refreshToken) {
    return json({ ok: false, error: "trade_profile_not_authorized", profile: profileName }, 409);
  }
  if (String(characterName).toLowerCase() !== profile.expected.toLowerCase()) {
    return json({ ok: false, error: "trade_profile_character_mismatch", profile: profileName, character_name: characterName }, 409);
  }

  const refreshed = await tokenRequest(env, new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  }));
  if (!refreshed.ok) {
    return json({ ok: false, error: "trade_token_refresh_failed", profile: profileName, detail: refreshed.detail || refreshed.status }, 502);
  }

  if (refreshed.refresh_token && refreshed.refresh_token !== refreshToken) {
    try {
      await env.AUTH_STORE.put(prefix + "_refresh_token", refreshed.refresh_token);
    } catch (err) {
      console.warn("trade refresh token persistence failed", profileName, String(err));
    }
  }

  const pageRaw = Number(url.searchParams.get("page") || 1);
  const page = Number.isFinite(pageRaw) ? Math.max(1, Math.min(5000, Math.trunc(pageRaw))) : 1;
  const fromIdRaw = Number(url.searchParams.get("from_id") || 0);
  const fromId = Number.isFinite(fromIdRaw) ? Math.max(0, Math.trunc(fromIdRaw)) : 0;
  const contractIdRaw = Number(url.searchParams.get("contract_id") || 0);
  const contractId = Number.isFinite(contractIdRaw) ? Math.max(0, Math.trunc(contractIdRaw)) : 0;

  let endpoint = "";
  if (resource === "transactions") {
    endpoint = `${ESI_BASE}/characters/${characterId}/wallet/transactions/?datasource=tranquility`;
    if (fromId > 0) endpoint += `&from_id=${fromId}`;
  } else if (resource === "journal") {
    endpoint = `${ESI_BASE}/characters/${characterId}/wallet/journal/?datasource=tranquility&page=${page}`;
  } else if (resource === "orders") {
    endpoint = `${ESI_BASE}/characters/${characterId}/orders/?datasource=tranquility`;
  } else if (resource === "orders-history") {
    endpoint = `${ESI_BASE}/characters/${characterId}/orders/history/?datasource=tranquility&page=${page}`;
  } else if (resource === "contracts") {
    endpoint = `${ESI_BASE}/characters/${characterId}/contracts/?datasource=tranquility&page=${page}`;
  } else if (resource === "contract-items") {
    if (!contractId) return json({ ok: false, error: "contract_id_required" }, 400);
    endpoint = `${ESI_BASE}/characters/${characterId}/contracts/${contractId}/items/?datasource=tranquility&page=${page}`;
  } else if (resource === "assets") {
    endpoint = `${ESI_BASE}/characters/${characterId}/assets/?datasource=tranquility&page=${page}`;
  } else {
    return json({ ok: false, error: "unknown_resource" }, 400);
  }

  const resp = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${refreshed.access_token}`,
      Accept: "application/json",
      "User-Agent": "samson8964-chatgpt-eve-trade-audit/1.0",
    },
  });
  const body = await resp.text();
  if (resp.status !== 200) {
    return json({ ok: false, error: "esi_trade_read_failed", profile: profileName, resource, status: resp.status, detail: body }, 502);
  }

  let data;
  try { data = JSON.parse(body); }
  catch { return json({ ok: false, error: "invalid_esi_json", profile: profileName, resource }, 502); }

  return json({
    ok: true,
    profile: profileName,
    character_id: characterId,
    character_name: characterName,
    resource,
    page,
    pages: Number(resp.headers.get("X-Pages") || 1),
    data,
  });
}

async function tokenRequest(env, body) {
  const basic = btoa(`${env.EVE_CLIENT_ID}:${env.EVE_CLIENT_SECRET}`);
  const resp = await fetch(SSO_TOKEN, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });
  if (!resp.ok) return { ok: false, status: resp.status, detail: await resp.text() };
  return { ok: true, ...(await resp.json()) };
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

function routeCharacter(value) {
  if (typeof value !== "string") return undefined;
  return ROUTE_CHARACTERS.find(name => name.toLowerCase() === value.trim().toLowerCase());
}

function routeProfileKey(character) {
  return "route_auth_v1:" + character.toLowerCase();
}

function routeIdentity(token) {
  const claims = decodeJwtClaims(token);
  const characterId = Number(/^CHARACTER:EVE:(\d+)$/.exec(claims.sub || "")?.[1]);
  const scopes = Array.isArray(claims.scp) ? claims.scp : String(claims.scp || "").split(" ");
  if (!Number.isSafeInteger(characterId) || characterId < 1 ||
      !ROUTE_SCOPES.every(scope => scopes.includes(scope))) return {};
  return { characterId, character: routeCharacter(claims.name) };
}

function startRouteAuth(url, env) {
  const character = routeCharacter(url.searchParams.get("character"));
  if (!character) return text("Select a supported EVE character in the URL.", 400);
  if (!env.EVE_CLIENT_ID || !env.EVE_REDIRECT_URI || !env.EVE_CLIENT_SECRET || !env.AUTH_STORE) {
    return text("EVE route authorization is not configured.", 503);
  }
  const state = randomHex(16) + "." + ROUTE_CHARACTERS.indexOf(character);
  const target = new URL(SSO_AUTHORIZE);
  target.search = new URLSearchParams({
    response_type: "code",
    client_id: env.EVE_CLIENT_ID,
    redirect_uri: env.EVE_REDIRECT_URI,
    scope: ROUTE_SCOPES.join(" "),
    state,
  }).toString();
  return new Response(null, {
    status: 302,
    headers: { Location: target.href, "Set-Cookie": cookie(ROUTE_COOKIE, state, 600) },
  });
}

async function handleRouteCallback(url, env) {
  const challenge = /^([a-f0-9]{32})\.(\d+)$/.exec(url.searchParams.get("state") || "");
  const character = challenge && ROUTE_CHARACTERS[Number(challenge[2])];
  const code = url.searchParams.get("code");
  if (!character || !code) return text("Route permission was not granted.", 400);
  try {
    const reply = await tokenRequest(env, new URLSearchParams({
      grant_type: "authorization_code",
      code,
    }));
    const identity = routeIdentity(reply.access_token);
    if (!reply.ok || !reply.refresh_token || identity.character !== character) {
      return text("Check that you selected the requested character and both route scopes.", 403);
    }
    await env.AUTH_STORE.put(routeProfileKey(character), JSON.stringify({
      characterId: identity.characterId,
      refreshToken: reply.refresh_token,
    }));
    return new Response("EVE route authorization saved for " + character, {
      headers: { "Set-Cookie": expiredCookie(ROUTE_COOKIE), "Cache-Control": "no-store" },
    });
  } catch {
    return text("Route authorization could not be saved.", 502);
  }
}

import { systemId, factions, loadMap, traffic, plan, verify, planLoop, verifyLoop } from "./route_plan.mjs";

// Only the private ChatGPT integration holds the matching signing key.
// Signatures are scoped to this operation. Never grant access to the mail API.
const NAV_PUBLIC = {"kty":"EC","x":"aunOrIwfryIqhaFSKAqfzfnkpiCh7CZlK20FVB3JpA8","y":"o2j3OotkUyU7YN2sYlZhSwnQS01Fu6ikBpdkly2nOhk","crv":"P-256"};
function routeReply(obj, status = 200) {
  return Response.json(obj, {status, headers:{"Cache-Control":"private, no-store"}});
}
export async function signedRoute(raw, signature, key = NAV_PUBLIC) {
  try {
    const publicKey = await crypto.subtle.importKey("jwk",key,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
    const bytes = Uint8Array.from(atob(signature), c=>c.charCodeAt(0));
    return await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},publicKey,bytes,
      new TextEncoder().encode("eve-chat-route-v1\n"+raw));
  } catch { return false; }
}
async function routeRequest(request, env, url) {
  const chat = url.pathname === "/api/chat-route", locate = url.pathname === "/api/route-location";
  const explicit = url.pathname === "/api/route-waypoints";
  if (request.method !== (locate ? "GET" : "POST")) return text("Method not allowed",405);
  if (!chat) {
    const denied = requireApiKey(request,env);
    if (denied) return denied;
  }
  try {
    if (Number(request.headers.get("Content-Length")) > 4096) return text("Too large",413);
    const raw = locate ? "" : await request.text();
    if (raw.length > 4096) return text("Too large",413);
    if (chat && !await signedRoute(raw,request.headers.get("X-Nav-Signature")))
      return text("Unauthorized",401);
    const body = locate ? {character:url.searchParams.get("character")} : JSON.parse(raw);
    const character = routeCharacter(body.character ?? "MikeChong");
    const faction = body.faction ?? "blood-raiders", count = body.count ?? 10;
    const action = locate ? "locate" : explicit ? "explicit" : body.action;
    const loop = body.loop ?? false;
    if (!character || (!explicit && !locate && (!["preview","send"].includes(action) ||
        !factions.includes(faction) || !Number.isInteger(count) || count<1 || count>30 ||
        typeof loop !== "boolean" || (loop && count<3))) ||
        (explicit && (!systemId(body.origin) || !Array.isArray(body.waypoints) ||
          !body.waypoints.length || !body.waypoints.every(systemId))) ||
        (chat && (!Number.isSafeInteger(body.time) || Math.abs(Date.now()-body.time)>60000 ||
          !/^[0-9a-f-]{36}$/.test(body.nonce))))
      return routeReply({error:"invalid_route",accepted:0},400);
    if (!env.ROUTE_GUARD) return routeReply({error:"guard_missing"},503);
    const stub = env.ROUTE_GUARD.get(env.ROUTE_GUARD.idFromName(character));
    return await stub.fetch("https://route.internal/",{method:"POST",body:JSON.stringify({
      character, faction, count, action, loop:!locate && !explicit && loop, nonce:chat ? body.nonce : null,
      path:explicit ? [body.origin,...body.waypoints] : null
    })});
  } catch { return routeReply({error:"guard_unavailable"},503); }
}

const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
export class RouteGuard {
  constructor(state, env) {
    this.store = state.storage;
    this.env = env;
    this.busy = false;
  }
  async fetch(request) {
    if (this.busy) return routeReply({error:"route_in_progress",accepted:0},409);
    this.busy = true;
    this.stage = "guard_storage";
    try {
      const payload = await request.json();
      if (payload.nonce) {
        const now = Date.now();
        const recent = (await this.store.get("nonces") || []).filter(x=>x.until>now);
        if (recent.some(x=>x.id===payload.nonce)) return routeReply({error:"replay"},409);
        await this.store.put("nonces",[...recent,{id:payload.nonce,until:now+125000}]);
      }
      return await this.execute(payload);
    } catch { return routeReply({error:this.stage},503); }
    finally { this.busy = false; }
  }
  async execute({character, faction, count, action, path, loop=false}) {
    let accepted = 0;
    const fail = (error,status=502,extra={})=>routeReply({error,accepted,...extra},status);
    const key = routeProfileKey(character);
    this.stage = "profile_unavailable";
    const profile = await this.env.AUTH_STORE.get(key,"json");
    if (!profile?.refreshToken) return fail("authorization_required",403);
    this.stage = "sso_unavailable";
    const token = await tokenRequest(this.env,new URLSearchParams({
      grant_type:"refresh_token",refresh_token:profile.refreshToken
    }));
    if (!token.ok && token.status !== 400 && token.status !== 401) return fail("sso_unavailable");
    const identity = routeIdentity(token.access_token);
    if (!token.ok || identity.character !== character || identity.characterId !== profile.characterId)
      return fail("authorization_required",403);
    if (token.refresh_token && token.refresh_token !== profile.refreshToken)
      await this.env.AUTH_STORE.put(key,JSON.stringify({...profile,refreshToken:token.refresh_token}));
    const headers = {Authorization:"Bearer "+token.access_token, "X-Compatibility-Date":"2025-12-16",
      Accept:"application/json", "User-Agent":"chatgpt-eve navigation (github.com/samson8964/chatgpt-eve)"};
    const locate = async()=>{
      this.stage = "location_failed";
      const res = await fetch(ESI_BASE+"/characters/"+profile.characterId+"/location/",
        {headers,redirect:"manual",signal:AbortSignal.timeout(8000)});
      if (!res.ok) return null;
      const id = (await res.json()).solar_system_id;
      return systemId(id) ? id : null;
    };
    const origin = await locate();
    if (!origin) return fail("location_failed");
    const checked = Date.now();
    if (action === "locate") return routeReply({ok:true,solar_system_id:origin});
    if (path && path[0] !== origin) return fail("origin_mismatch",409);
    this.stage = "map_unavailable";
    let graph, jumps;
    try {
      [graph,jumps] = await Promise.all([loadMap(this.store),path ? null : traffic()]);
    } catch { return fail("map_unavailable"); }
    if (!graph[origin]) return fail("origin_not_highsec",409);
    let loopStart = null;
    if (!path && loop) {
      const candidate = planLoop(graph,origin,faction,count,jumps);
      path = candidate?.path;
      loopStart = candidate?.loopStart;
    } else if (!path) path = plan(graph,origin,faction,count,jumps);
    if (!path || !verify(graph,path) || (loop && !verifyLoop(graph,path,loopStart)))
      return fail("no_safe_route",409);
    const summary = {ok:true,located:true,jumps:path.length-1,verified:path.length-1,
      highsec:true,scan_stops:jumps ? count : 0,traffic_available:!!jumps?.size,
      signatures_verified:false,preferred:jumps ? path.slice(-count).filter(id=>graph[id].sec<=6).length : 0,
      loop_verified:loop, loop_stops:loop ? path.length-loopStart : 0,
      return_gate_verified:loop, return_jumps:loop ? 1 : null};
    if (action === "preview") return routeReply({...summary,accepted:0});
    // Bound upstream operations, never truncate a long route or skip transit systems.
    if (path.length-1>36) return fail("too_many_hops",409);
    this.stage = "guard_storage";
    const history = (await this.store.get("writes-v1") || []).filter(x=>x.until>Date.now());
    const hash = async value=>btoa(String.fromCharCode(...new Uint8Array(
      await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(value))))));
    const route = await hash(path);
    const intent = jumps ? await hash(loop ? [origin,faction,count,true] : [origin,faction,count]) : route;
    const previous = history.find(x=>x.intent===intent || x.route===route || x.pending);
    if (previous) return fail(previous.pending ? "inspect_partial_route" : "duplicate_suppressed",
      409,{previous_accepted:previous.accepted});
    // Location can be cached by ESI for five seconds.
    await wait(Math.max(0,checked+5500-Date.now()));
    const current = await locate();
    if (!current) return fail("location_failed");
    if (current !== origin) return fail("origin_mismatch",409);
    this.stage = "guard_storage";
    const record = {intent,route,pending:true,accepted:0,until:Date.now()+3600000};
    history.push(record);
    await this.store.put("writes-v1",history);
    try {
      // Preserve existing destinations; never clear the player's queue or retry a failed POST.
      for (const destination of path.slice(1).reverse()) {
        const query = new URLSearchParams({destination_id:destination,
          add_to_beginning:"true",clear_other_waypoints:"false"});
        const resp = await fetch(ESI_BASE+"/ui/autopilot/waypoint/?"+query,{
          method:"POST",headers,redirect:"manual",signal:AbortSignal.timeout(8000)
        });
        if (resp.status !== 204) {
          if (!accepted && resp.status>=400 && resp.status<500)
            await this.store.put("writes-v1",history.slice(0,-1));
          return fail(resp.status>=500?"waypoint_response_unknown":"waypoint_failed",502,
            {upstream_status:resp.status});
        }
        record.accepted = ++accepted;
        await this.store.put("writes-v1",history);
      }
      record.pending = false;
      record.until = Date.now()+1800000;
      await this.store.put("writes-v1",history);
      return routeReply({...summary,accepted,origin_rechecked:true});
    } catch { return fail("waypoint_response_unknown"); }
  }
}
