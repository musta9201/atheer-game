// ATHEER Mini App API — Cloudflare Worker + D1
// النقاط الحقيقية: أسئلة اليوم من الخادم، الإجابات الصحيحة ما توصلش للعميل،
// والمزامنة مع بوت تيليغرام (wash.db) عبر /sync/* بسر مشترك.
//
// الأسرار (wrangler secret put): BOT_TOKEN, SYNC_SECRET — ما كانش حتى سر في الكود.
import { GAME } from "./questions.js";

const ALLOWED_ORIGINS = new Set([
  "https://musta9201.github.io",
]);
const FIRST_END = Date.UTC(2026, 11, 31); // أول خميس: نهاية أول مسابقة

// ---------- أدوات عامة ----------
function corsHeaders(req) {
  const origin = req.headers.get("Origin") || "";
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "https://musta9201.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Sync-Secret",
    "Vary": "Origin",
  };
}
function json(req, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(req) },
  });
}
// نهار اليوم بتوقيت Africa/Algiers (UTC+1 بلا توقيت صيفي)
export function algiersDay(now = new Date()) {
  return new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}
export function contestPeriod(dayStr) {
  const day = Date.parse(dayStr + "T00:00:00Z");
  let end = FIRST_END;
  while (day > end) end += 14 * 86400000;
  while (day <= end - 14 * 86400000) end -= 14 * 86400000;
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  return { start: iso(end - 13 * 86400000), end: iso(end) };
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function hmacHex(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- التحقق من Telegram initData ----------
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function validateInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const secretHex = await hmacHex(new TextEncoder().encode("WebAppData"), botToken);
  const secretBytes = Uint8Array.from(secretHex.match(/../g).map((h) => parseInt(h, 16)));
  const expected = await hmacHex(secretBytes, check);
  if (!timingSafeEqual(expected, hash.toLowerCase())) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > maxAgeSec) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    if (!user || !user.id) return null;
    return user;
  } catch { return null; }
}

// ---------- منطق اللعبة (نفس قواعد البوت) ----------
async function bought(env, uid, day, kind) {
  const r = await env.DB.prepare(
    "SELECT 1 FROM purchases WHERE user_id=? AND day=? AND kind=?").bind(uid, day, kind).first();
  return !!r;
}
export function pickPool({ seen, takenToday, ownToday, usedToday, need, bankSize }) {
  // الأولوية: حتى سؤال ما يتعاود عند زوج لاعبين في نفس النهار (منع الغش)،
  // من بعد ما يتعاودش عند نفس اللاعب، وفي الأخير الأقل استعمالا اليوم.
  let pool = [];
  for (let i = 0; i < bankSize; i++)
    if (!seen.has(i) && !takenToday.has(i)) pool.push(i);
  if (pool.length < need) {
    pool = [];
    for (let i = 0; i < bankSize; i++)
      if (!takenToday.has(i) && !ownToday.has(i)) pool.push(i);
  }
  if (pool.length < need) {
    pool = [];
    for (let i = 0; i < bankSize; i++) if (!ownToday.has(i)) pool.push(i);
    pool.sort((a, b) => (usedToday.get(a) || 0) - (usedToday.get(b) || 0));
    pool = pool.slice(0, Math.max(need, 12));
  }
  return pool;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
async function ensureAssignments(env, uid, day) {
  const limit = (await bought(env, uid, day, "extra")) ? 6 : 3;
  let rows = (await env.DB.prepare(
    "SELECT qnum, game_idx FROM assignments WHERE user_id=? AND day=? ORDER BY qnum")
    .bind(uid, day).all()).results;
  if (rows.length >= limit) return { limit, rows: rows.slice(0, limit) };
  const seen = new Set((await env.DB.prepare(
    "SELECT game_idx FROM assignments WHERE user_id=?").bind(uid).all()).results.map((r) => r.game_idx));
  const takenRows = (await env.DB.prepare(
    "SELECT game_idx, user_id FROM assignments WHERE day=?").bind(day).all()).results;
  const takenToday = new Set(takenRows.filter((r) => r.user_id !== uid).map((r) => r.game_idx));
  const usedToday = new Map();
  for (const r of takenRows) usedToday.set(r.game_idx, (usedToday.get(r.game_idx) || 0) + 1);
  const ownToday = new Set(rows.map((r) => r.game_idx));
  const need = limit - rows.length;
  const pool = shuffle(pickPool({ seen, takenToday, ownToday, usedToday, need, bankSize: GAME.length }));
  const chosen = pool.slice(0, need);
  const stmts = chosen.map((idx, j) => env.DB.prepare(
    "INSERT OR IGNORE INTO assignments(user_id,day,qnum,game_idx,source) VALUES(?,?,?,?,'app')")
    .bind(uid, day, rows.length + j, idx));
  if (stmts.length) await env.DB.batch(stmts);
  rows = (await env.DB.prepare(
    "SELECT qnum, game_idx FROM assignments WHERE user_id=? AND day=? ORDER BY qnum")
    .bind(uid, day).all()).results;
  return { limit, rows: rows.slice(0, limit) };
}
async function contestTotal(env, uid, start) {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(points),0) AS pts FROM (
       SELECT points, day FROM plays WHERE user_id=?
       UNION ALL SELECT points, day FROM bonus WHERE user_id=?
     ) WHERE day>=?`).bind(uid, uid, start).first();
  return r.pts;
}
async function leaderboard(env, start) {
  const rows = (await env.DB.prepare(
    `SELECT x.user_id, COALESCE(u.name,'لاعب') AS name, SUM(x.points) AS pts FROM (
       SELECT user_id, points, day FROM plays
       UNION ALL SELECT user_id, points, day FROM bonus
     ) x LEFT JOIN users u ON u.user_id=x.user_id
     WHERE x.day>=? GROUP BY x.user_id ORDER BY pts DESC LIMIT 10`).bind(start).all()).results;
  return rows.map((r) => ({ user_id: r.user_id, name: r.name, points: r.pts }));
}
async function stateFor(env, user) {
  const day = algiersDay();
  const period = contestPeriod(day);
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "لاعب";
  await env.DB.prepare(
    `INSERT INTO users(user_id,name,updated_at) VALUES(?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at`)
    .bind(user.id, name, Math.floor(Date.now() / 1000)).run();
  const { limit, rows } = await ensureAssignments(env, user.id, day);
  const played = (await env.DB.prepare(
    "SELECT qnum, correct, points FROM plays WHERE user_id=? AND day=? ORDER BY qnum")
    .bind(user.id, day).all()).results;
  const doubled = await bought(env, user.id, day, "double");
  const extra = limit > 3;
  return {
    ok: true,
    day,
    contest: period,
    user: { id: user.id, name },
    limit,
    doubled,
    extra,
    per: doubled ? 10 : 5,
    // الأسئلة بلا الإجابة الصحيحة
    questions: rows.map((r) => {
      const [emoji, clue, options, , platform] = GAME[r.game_idx];
      return { qnum: r.qnum, emoji, clue, options, platform };
    }),
    played: played.map((p) => ({ qnum: p.qnum, correct: !!p.correct, points: p.points })),
    dayPoints: played.reduce((s, p) => s + p.points, 0),
    total: await contestTotal(env, user.id, period.start),
    leaderboard: await leaderboard(env, period.start),
  };
}

// ---------- المزامنة مع البوت ----------
function syncAuthorized(req, env) {
  const given = req.headers.get("X-Sync-Secret") || "";
  return !!env.SYNC_SECRET && timingSafeEqual(given, env.SYNC_SECRET);
}
async function syncPush(req, env) {
  const body = await req.json().catch(() => null);
  if (!body) return json(req, { ok: false, error: "bad json" }, 400);
  const stmts = [];
  for (const u of body.users || [])
    stmts.push(env.DB.prepare(
      `INSERT INTO users(user_id,name,updated_at) VALUES(?,?,0)
       ON CONFLICT(user_id) DO UPDATE SET name=excluded.name`)
      .bind(u.user_id, u.name || "لاعب"));
  for (const a of body.assignments || [])
    stmts.push(env.DB.prepare(
      "INSERT OR IGNORE INTO assignments(user_id,day,qnum,game_idx,source) VALUES(?,?,?,?,'bot')")
      .bind(a.user_id, a.day, a.qnum, a.game_idx));
  for (const p of body.plays || [])
    stmts.push(env.DB.prepare(
      "INSERT OR IGNORE INTO plays(user_id,day,qnum,correct,points,source,synced) VALUES(?,?,?,?,?,'bot',1)")
      .bind(p.user_id, p.day, p.qnum, p.correct, p.points));
  for (const b of body.bonus || [])
    stmts.push(env.DB.prepare(
      "INSERT OR IGNORE INTO bonus(ref,user_id,day,points,reason,source,synced) VALUES(?,?,?,?,?,'bot',1)")
      .bind(b.ref, b.user_id, b.day, b.points, b.reason || ""));
  for (const p of body.purchases || [])
    stmts.push(env.DB.prepare(
      "INSERT OR IGNORE INTO purchases(user_id,day,kind) VALUES(?,?,?)")
      .bind(p.user_id, p.day, p.kind));
  // D1 batch عندها حد؛ نقطعو على دفعات
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json(req, { ok: true, received: stmts.length });
}
async function syncPull(req, env) {
  const plays = (await env.DB.prepare(
    "SELECT user_id,day,qnum,correct,points FROM plays WHERE source='app' AND synced=0").all()).results;
  const assignments = (await env.DB.prepare(
    `SELECT a.user_id,a.day,a.qnum,a.game_idx FROM assignments a
     JOIN plays p ON p.user_id=a.user_id AND p.day=a.day AND p.qnum=a.qnum
     WHERE p.source='app' AND p.synced=0`).all()).results;
  const bonus = (await env.DB.prepare(
    "SELECT ref,user_id,day,points,reason FROM bonus WHERE source='app' AND synced=0").all()).results;
  const users = (await env.DB.prepare("SELECT user_id,name FROM users").all()).results;
  return json(req, { ok: true, plays, assignments, bonus, users });
}
async function syncAck(req, env) {
  const body = await req.json().catch(() => ({}));
  const stmts = [];
  for (const p of body.plays || [])
    stmts.push(env.DB.prepare(
      "UPDATE plays SET synced=1 WHERE user_id=? AND day=? AND qnum=? AND source='app'")
      .bind(p.user_id, p.day, p.qnum));
  for (const ref of body.bonusRefs || [])
    stmts.push(env.DB.prepare("UPDATE bonus SET synced=1 WHERE ref=?").bind(ref));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json(req, { ok: true, acked: stmts.length });
}

// ---------- الدخول الرئيسي ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
    try {
      if (url.pathname === "/health") return json(req, { ok: true, bank: GAME.length });

      if (url.pathname.startsWith("/sync/")) {
        if (!syncAuthorized(req, env)) return json(req, { ok: false, error: "unauthorized" }, 401);
        if (url.pathname === "/sync/push" && req.method === "POST") return syncPush(req, env);
        if (url.pathname === "/sync/pull" && req.method === "GET") return syncPull(req, env);
        if (url.pathname === "/sync/ack" && req.method === "POST") return syncAck(req, env);
        return json(req, { ok: false, error: "not found" }, 404);
      }

      if (url.pathname.startsWith("/api/")) {
        const initData = req.headers.get("X-Telegram-Init-Data") || "";
        const user = await validateInitData(initData, env.BOT_TOKEN);
        if (!user) return json(req, { ok: false, error: "invalid initData" }, 401);

        if (url.pathname === "/api/state" && req.method === "GET")
          return json(req, await stateFor(env, user));

        if (url.pathname === "/api/leaderboard" && req.method === "GET") {
          const period = contestPeriod(algiersDay());
          return json(req, { ok: true, contest: period, leaderboard: await leaderboard(env, period.start) });
        }

        if (url.pathname === "/api/answer" && req.method === "POST") {
          const body = await req.json().catch(() => null);
          if (!body || !Number.isInteger(body.qnum) || !Number.isInteger(body.choice) ||
              body.choice < 0 || body.choice > 3)
            return json(req, { ok: false, error: "bad request" }, 400);
          const day = algiersDay();
          const { limit, rows } = await ensureAssignments(env, user.id, day);
          const played = (await env.DB.prepare(
            "SELECT qnum FROM plays WHERE user_id=? AND day=?").bind(user.id, day).all()).results;
          if (body.qnum !== played.length || body.qnum >= limit)
            return json(req, { ok: false, error: "out of order", state: await stateFor(env, user) }, 409);
          const row = rows.find((r) => r.qnum === body.qnum);
          if (!row) return json(req, { ok: false, error: "no question" }, 409);
          const [, , options, answer] = GAME[row.game_idx];
          const correct = body.choice === answer ? 1 : 0;
          const per = (await bought(env, user.id, day, "double")) ? 10 : 5;
          const points = correct ? per : 0;
          const ins = await env.DB.prepare(
            "INSERT OR IGNORE INTO plays(user_id,day,qnum,correct,points,source,synced) VALUES(?,?,?,?,?,'app',0)")
            .bind(user.id, day, body.qnum, correct, points).run();
          if (!ins.meta.changes)
            return json(req, { ok: false, error: "already answered", state: await stateFor(env, user) }, 409);
          const period = contestPeriod(day);
          return json(req, {
            ok: true, qnum: body.qnum, correct: !!correct,
            correctIndex: answer, correctTitle: options[answer],
            points, per,
            total: await contestTotal(env, user.id, period.start),
            leaderboard: await leaderboard(env, period.start),
          });
        }
        return json(req, { ok: false, error: "not found" }, 404);
      }
      return json(req, { ok: false, error: "not found" }, 404);
    } catch (e) {
      return json(req, { ok: false, error: "server error" }, 500);
    }
  },
};
