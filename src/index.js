// ATHEER Mini App API — Cloudflare Worker + D1
// النقاط الحقيقية: أسئلة اليوم من الخادم، الإجابات الصحيحة ما توصلش للعميل،
// والمزامنة مع بوت تيليغرام (wash.db) عبر /sync/* بسر مشترك.
//
// الأسرار (wrangler secret put): BOT_TOKEN, SYNC_SECRET — ما كانش حتى سر في الكود.
import { GAME } from "./questions.js";
import { PRODUCTS } from "./catalog.js";

const ALLOWED_ORIGINS = new Set([
  "https://musta9201.github.io",
]);
const FIRST_END = Date.UTC(2026, 11, 31); // أول خميس: نهاية أول مسابقة
// نقاط اللعب 🎮 (من الإعلانات) وحدها، ونقاط الترتيب 🏆 وحدها.
// كل إعلان كامل = نقطة لعب وحدة، وسؤال إضافي = 3 نقاط لعب.
export const PLAY_POINT_RULES = {
  pointsPerAd: 1, maxAdsPerDay: 6, extraQuestionCost: 3,
  maxAdExtraPerDay: 2, hintCost: 2,
};

// ---------- أدوات عامة ----------
function corsHeaders(req) {
  const origin = req.headers.get("Origin") || "";
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  const allow = (ALLOWED_ORIGINS.has(origin) || isLocal) ? origin : "https://musta9201.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Sync-Secret, X-Ad-Postback-Secret",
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

// ---------- نقاط اللعب (إعلانات) ----------
let playPointsReady = false;
async function ensurePlayPoints(env) {
  if (playPointsReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS play_points (
       ref TEXT PRIMARY KEY, user_id INTEGER NOT NULL, day TEXT NOT NULL,
       delta INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '')`).run();
  playPointsReady = true;
}
async function playBalance(env, uid) {
  await ensurePlayPoints(env);
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(delta),0) AS bal FROM play_points WHERE user_id=?").bind(uid).first();
  return r.bal;
}
async function adsToday(env, uid, day) {
  await ensurePlayPoints(env);
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM play_points WHERE user_id=? AND day=? AND reason='ad'")
    .bind(uid, day).first();
  return r.n;
}
async function adExtraToday(env, uid, day) {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM purchases WHERE user_id=? AND day=? AND kind LIKE 'ad_extra_%'")
    .bind(uid, day).first();
  return r.n;
}
async function dailyLimit(env, uid, day) {
  const starsExtra = (await bought(env, uid, day, "extra")) ? 3 : 0;
  return 3 + starsExtra + (await adExtraToday(env, uid, day));
}
async function playPointsState(env, uid, day) {
  const [balance, ads, extras] = await Promise.all([
    playBalance(env, uid), adsToday(env, uid, day), adExtraToday(env, uid, day)]);
  return {
    balance, adsToday: ads,
    adsLeft: Math.max(0, PLAY_POINT_RULES.maxAdsPerDay - ads),
    pointsPerAd: PLAY_POINT_RULES.pointsPerAd,
    extraQuestionCost: PLAY_POINT_RULES.extraQuestionCost,
    hintCost: PLAY_POINT_RULES.hintCost,
    adExtraToday: extras,
    adExtraLeft: Math.max(0, PLAY_POINT_RULES.maxAdExtraPerDay - extras),
  };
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
  const limit = await dailyLimit(env, uid, day);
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
    playPoints: await playPointsState(env, user.id, day),
    total: await contestTotal(env, user.id, period.start),
    leaderboard: await leaderboard(env, period.start),
  };
}


// ---------- متجر ATHEER داخل التطبيق (طلب كامل بلا وسيط) ----------
// السعر يتحسب هنا من الكتالوج؛ أي سعر يبعثو العميل يتجاهل.
export const GIFT_CARD_IDS = new Set(["apple-gift-card","psn-card","steam-card","google-play-card"]);
export function validateOrder(body) {
  if (!body || typeof body.product_id !== "string") return { error: "bad_product" };
  const product = PRODUCTS.find((x) => x.id === body.product_id);
  if (!product) return { error: "bad_product" };
  const planIndex = Number(body.plan_index);
  if (!Number.isInteger(planIndex) || planIndex < 0 || planIndex >= product.plans.length)
    return { error: "bad_plan" };
  if (!["flexy","baridimob"].includes(body.payment_method)) return { error: "bad_payment" };
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 300) : "";
  let accountCountry = "";
  if (GIFT_CARD_IDS.has(product.id)) {
    accountCountry = String(body.account_country || "");
    if (!["us","dz","other"].includes(accountCountry)) return { error: "bad_country" };
    if (accountCountry === "dz") return { error: "dz_gift_card" };
  }
  const plan = product.plans[planIndex];
  return { product, plan, planIndex, paymentMethod: body.payment_method,
           amountDzd: plan.price_dzd, note, accountCountry };
}
let ordersReady = false;
async function ensureOrders(env) {
  if (ordersReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS orders (
       id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
       user_name TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
       product_id TEXT NOT NULL, product_name TEXT NOT NULL, plan_label TEXT NOT NULL,
       amount_dzd INTEGER NOT NULL, payment_method TEXT NOT NULL,
       account_country TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
       receipt_file_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending_verification',
       notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
       delivered_email TEXT NOT NULL DEFAULT '', delivered_password TEXT NOT NULL DEFAULT '',
       receipt_check TEXT NOT NULL DEFAULT 'pending',  -- pending | ok | suspicious | fake
       check_note TEXT NOT NULL DEFAULT '',
       customer_name TEXT NOT NULL DEFAULT '',   -- طلبات الموقع
       customer_phone TEXT NOT NULL DEFAULT '',
       tracking_code TEXT NOT NULL DEFAULT '',
       reject_note TEXT NOT NULL DEFAULT '',
       source TEXT NOT NULL DEFAULT 'app')`).run();  // app | web — user_id=0 للويب (العمود NOT NULL)
  // قواعد قديمة: زيد الأعمدة الناقصة إذا ما كانوش (ALTER يفشل إذا موجودين، عادي)
  for (const col of ["delivered_email TEXT NOT NULL DEFAULT ''",
                     "delivered_password TEXT NOT NULL DEFAULT ''",
                     "receipt_check TEXT NOT NULL DEFAULT 'pending'",
                     "check_note TEXT NOT NULL DEFAULT ''",
                     "customer_name TEXT NOT NULL DEFAULT ''",
                     "customer_phone TEXT NOT NULL DEFAULT ''",
                     "tracking_code TEXT NOT NULL DEFAULT ''",
                     "reject_note TEXT NOT NULL DEFAULT ''",
                     "source TEXT NOT NULL DEFAULT 'app'"]) {
    try { await env.DB.prepare(`ALTER TABLE orders ADD COLUMN ${col}`).run(); } catch {}
  }
  ordersReady = true;
}
let messagesReady = false;
async function ensureMessages(env) {
  if (messagesReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS messages (
       id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
       direction TEXT NOT NULL,               -- customer | admin
       text TEXT NOT NULL, is_read INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL,
       order_id INTEGER)`).run();  // رسائل الموقع مرتبطة بالطلب (user_id=0)
  try { await env.DB.prepare("ALTER TABLE messages ADD COLUMN order_id INTEGER").run(); } catch {}
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id, id)").run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_messages_order ON messages(order_id, id)").run();
  messagesReady = true;
}
async function tgSend(env, chatId, text, buttons) {
  if (!env.BOT_TOKEN || !chatId) return false;
  try {
    const payload = { chat_id: chatId, text };
    if (buttons) payload.reply_markup = { inline_keyboard: buttons };
    const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const d = await r.json().catch(() => null);
    return !!(d && d.ok);
  } catch { return false; }
}
// أزرار التسليم بضغطة وحدة في إشعار الأدمين (البوت يعالج approve:/reject:)
function orderButtons(orderId) {
  return [[{ text: "✅ وافق وسلّم", callback_data: "approve:" + orderId },
           { text: "❌ ارفض", callback_data: "reject:" + orderId }]];
}
async function notifyAdminOrder(env, order, receipt) {
  // تفاصيل «طلب جديد» توصل للأدمين برك، ما تخرجش للزبون.
  if (!env.ADMIN_ID || !env.BOT_TOKEN) return { notified: false, fileId: "" };
  const caption = ["🛍️ طلب جديد من التطبيق #" + order.id,
    order.product_name + " — " + order.plan_label,
    "المبلغ: " + order.amount_dzd + " دج (" + (order.payment_method === "flexy" ? "Flexy" : "BaridiMob") + ")",
    "الزبون: " + order.user_name + (order.username ? " (@" + order.username + ")" : "") + " — " + order.user_id,
    order.account_country ? "بلد الحساب: " + order.account_country : "",
    order.note ? "ملاحظة: " + order.note : "",
    "[#o" + order.id + "]",
    "للتحقق والتسليم: /deliver " + order.id + " email password",
    "للرفض: /reject " + order.id].filter(Boolean).join("\n");
  const fd = new FormData();
  fd.append("chat_id", String(env.ADMIN_ID));
  fd.append("photo", receipt, receipt.name || "receipt.jpg");
  fd.append("caption", caption);
  fd.append("reply_markup", JSON.stringify({ inline_keyboard: orderButtons(order.id) }));
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendPhoto",
    { method: "POST", body: fd });
  const data = await r.json().catch(() => null);
  const fileId = data?.result?.photo?.at(-1)?.file_id || "";
  return { notified: !!(data && data.ok), fileId };
}
async function createOrder(req, env, user) {
  const form = await req.formData().catch(() => null);
  if (!form) return json(req, { ok: false, error: "bad_form" }, 400);
  const v = validateOrder({
    product_id: form.get("product_id"), plan_index: form.get("plan_index"),
    payment_method: form.get("payment_method"), note: form.get("note"),
    account_country: form.get("account_country"),
  });
  if (v.error) return json(req, { ok: false, error: v.error }, 400);
  const receipt = form.get("receipt");
  if (!receipt || typeof receipt === "string" || !receipt.size)
    return json(req, { ok: false, error: "receipt_required" }, 400);
  if (receipt.size > 5 * 1024 * 1024)
    return json(req, { ok: false, error: "receipt_too_big" }, 400);
  if (!String(receipt.type || "").startsWith("image/"))
    return json(req, { ok: false, error: "receipt_not_image" }, 400);
  await ensureOrders(env);
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "زبون";
  const ins = await env.DB.prepare(
    `INSERT INTO orders(user_id,user_name,username,product_id,product_name,plan_label,
       amount_dzd,payment_method,account_country,note,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(user.id, name, user.username || "", v.product.id, v.product.name, v.plan.label,
          v.amountDzd, v.paymentMethod, v.accountCountry, v.note,
          Math.floor(Date.now() / 1000)).run();
  const orderId = ins.meta.last_row_id;
  let notified = false, fileId = "";
  try {
    const n = await notifyAdminOrder(env,
      { id: orderId, user_id: user.id, user_name: name, username: user.username || "",
        product_name: v.product.name, plan_label: v.plan.label,
        amount_dzd: v.amountDzd, payment_method: v.paymentMethod,
        account_country: v.accountCountry, note: v.note }, receipt);
    notified = n.notified; fileId = n.fileId;
  } catch { /* الطلب مسجل؛ الإشعار يتعاود يدويا */ }
  // الوصل ما يتخزنش عندنا: يروح للأدمين في تيليغرام ويبقى غير file_id تاعو.
  await env.DB.prepare("UPDATE orders SET notified=?, receipt_file_id=? WHERE id=?")
    .bind(notified ? 1 : 0, fileId, orderId).run();
  return json(req, { ok: true, orderId, amountDzd: v.amountDzd,
    productName: v.product.name, planLabel: v.plan.label, status: "pending_verification" });
}

// ---------- تواصل معنا + طلباتي + تسليم الأدمين ----------
// الإيميل وكلمة المرور يبانو غير لصاحب الطلب وبعد التسليم برك، وما يتسجلوش في logs.
async function sendCustomerMessage(req, env, user) {
  const body = await req.json().catch(() => null);
  const text = body && typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > 1000) return json(req, { ok: false, error: "bad_text" }, 400);
  await ensureMessages(env);
  const now = Math.floor(Date.now() / 1000);
  const ins = await env.DB.prepare(
    "INSERT INTO messages(user_id,direction,text,created_at) VALUES(?,'customer',?,?)")
    .bind(user.id, text, now).run();
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "زبون";
  await tgSend(env, env.ADMIN_ID,
    "💬 رسالة جديدة من المتجر [#u" + user.id + "]\n" +
    "الزبون: " + name + (user.username ? " (@" + user.username + ")" : "") + " — " + user.id + "\n\n" +
    text + "\n\n↩️ رد على هذي الرسالة (Reply) والرد يوصل للزبون في التطبيق.");
  return json(req, { ok: true, message: { id: ins.meta.last_row_id, direction: "customer", text, created_at: now } });
}
async function listCustomerMessages(req, env, user) {
  await ensureMessages(env);
  const rows = (await env.DB.prepare(
    "SELECT id,direction,text,created_at FROM messages WHERE user_id=? ORDER BY id DESC LIMIT 50")
    .bind(user.id).all()).results;
  await env.DB.prepare(
    "UPDATE messages SET is_read=1 WHERE user_id=? AND direction='admin' AND is_read=0")
    .bind(user.id).run();
  return json(req, { ok: true, messages: rows.reverse() });
}
async function listMyOrders(req, env, user) {
  await ensureOrders(env);
  const rows = (await env.DB.prepare(
    `SELECT id,product_name,plan_label,amount_dzd,payment_method,status,created_at,
            delivered_email,delivered_password
     FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 50`).bind(user.id).all()).results;
  const orders = rows.map((o) => {
    const delivered = o.status === "delivered";
    return {
      id: o.id, productName: o.product_name, planLabel: o.plan_label,
      amountDzd: o.amount_dzd, paymentMethod: o.payment_method,
      status: delivered ? "delivered" : o.status === "rejected" ? "rejected" : "pending",
      createdAt: o.created_at,
      ...(delivered ? { email: o.delivered_email, password: o.delivered_password } : {}),
    };
  });
  return json(req, { ok: true, orders });
}
async function adminReply(req, env) {
  const body = await req.json().catch(() => null);
  const text = body && typeof body.text === "string" ? body.text.trim() : "";
  if (!body || !text || text.length > 2000 ||
      (!Number.isInteger(body.user_id) && !Number.isInteger(body.order_id)))
    return json(req, { ok: false, error: "bad request" }, 400);
  await ensureMessages(env);
  const now = Math.floor(Date.now() / 1000);
  if (Number.isInteger(body.order_id)) {
    // رد على زبون الموقع: يتخزن مع الطلب ويبان في صفحة «تتبع طلبي»، بلا تيليغرام.
    await ensureOrders(env);
    const order = await env.DB.prepare(
      "SELECT id FROM orders WHERE id=? AND source='web'").bind(body.order_id).first();
    if (!order) return json(req, { ok: false, error: "order_not_found" }, 404);
    const ins = await env.DB.prepare(
      "INSERT INTO messages(user_id,order_id,direction,text,created_at) VALUES(0,?,'admin',?,?)")
      .bind(body.order_id, text, now).run();
    return json(req, { ok: true, messageId: ins.meta.last_row_id });
  }
  const ins = await env.DB.prepare(
    "INSERT INTO messages(user_id,direction,text,created_at) VALUES(?,'admin',?,?)")
    .bind(body.user_id, text, now).run();
  await tgSend(env, body.user_id, "💬 وصلتك رسالة من ATHEER، افتح التطبيق ← المتجر ← تواصل معنا.");
  return json(req, { ok: true, messageId: ins.meta.last_row_id });
}
async function adminLastCustomer(req, env) {
  await ensureMessages(env);
  const row = await env.DB.prepare(
    "SELECT user_id FROM messages WHERE direction='customer' AND user_id>0 ORDER BY id DESC LIMIT 1")
    .first();
  return json(req, { ok: true, user_id: row ? row.user_id : null });
}
// تسليم موحّد (يدوي /deliver ولا تلقائي من المخزون): البيانات على الطلب،
// تنبيه تيليغرام لزبون التطبيق بلا بيانات، ورسالة محادثة لزبون الموقع.
// onlyPending=true: التحديث مشروط ببقاء الطلب pending (حماية من سباق تسليمين).
async function deliverOrder(env, order, email, password, onlyPending = false) {
  const upd = await env.DB.prepare(
    "UPDATE orders SET status='delivered', delivered_email=?, delivered_password=? WHERE id=?" +
    (onlyPending ? " AND status='pending_verification'" : ""))
    .bind(email, password, order.id).run();
  if (!upd.meta.changes) return false;
  if (order.source === "web") {
    await ensureMessages(env);
    await env.DB.prepare(
      "INSERT INTO messages(user_id,order_id,direction,text,created_at) VALUES(0,?,'admin',?,?)")
      .bind(order.id,
        "✅ تم تسليم طلبك! الإيميل وكلمة المرور يبانولك في صفحة «تتبع طلبي».",
        Math.floor(Date.now() / 1000)).run();
  } else if (order.user_id > 0) {
    await tgSend(env, order.user_id,
      "✅ تم تسليم طلبك #" + order.id + " — افتح التطبيق ← المتجر ← طلباتي باش تلقى الإيميل وكلمة المرور.");
  }
  return true;
}
async function adminDeliver(req, env) {
  const body = await req.json().catch(() => null);
  const email = body && typeof body.email === "string" ? body.email.trim() : "";
  const password = body && typeof body.password === "string" ? body.password : "";
  if (!body || !Number.isInteger(body.order_id) || !email || email.length > 200 ||
      !password || password.length > 200)
    return json(req, { ok: false, error: "bad request" }, 400);
  await ensureOrders(env);
  const order = await env.DB.prepare("SELECT id,user_id,source FROM orders WHERE id=?")
    .bind(body.order_id).first();
  if (!order) return json(req, { ok: false, error: "order_not_found" }, 404);
  await deliverOrder(env, order, email, password);
  return json(req, { ok: true, orderId: body.order_id, status: "delivered" });
}
// ---------- فحص أصالة الوصل (آلي من البوت، والقرار الأخير عند الأدمين) ----------
// الفحص بالرؤية احتمالي: fake غير بثقة عالية، وsuspicious يروح للأدمين يتحقق بنفسو.
const FAKE_RECEIPT_WEB_TEXT =
  "❌ الوصل اللي بعثتو ما تقبلش، يبان ماشي حقيقي. " +
  "ابعث صورة حقيقية للوصل ولا فيديو قصير يبين عملية الدفع من التطبيق، " +
  "من محادثة صفحة «تتبع طلبي» ولا عاود الطلب.";
const FAKE_RECEIPT_TEXT =
  "❌ الوصل اللي بعثتو ما تقبلش، يبان ماشي حقيقي. " +
  "ابعث صورة حقيقية للوصل ولا فيديو قصير يبين عملية الدفع من التطبيق، " +
  "من «تواصل معنا» ولا عاود الطلب.";
async function adminUncheckedOrders(req, env) {
  await ensureOrders(env);
  const rows = (await env.DB.prepare(
    `SELECT id,user_id,product_name,plan_label,amount_dzd,payment_method,
            receipt_file_id,created_at,source,customer_name,customer_phone
     FROM orders
     WHERE status='pending_verification' AND receipt_check='pending'
       AND receipt_file_id<>''
     ORDER BY id ASC LIMIT 20`).all()).results;
  return json(req, { ok: true, orders: rows });
}
async function adminReceiptVerdict(req, env) {
  const body = await req.json().catch(() => null);
  const note = body && typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
  if (!body || !Number.isInteger(body.order_id) ||
      !["ok", "suspicious", "fake"].includes(body.verdict))
    return json(req, { ok: false, error: "bad request" }, 400);
  await ensureOrders(env);
  const order = await env.DB.prepare(
    "SELECT id,user_id,product_name,amount_dzd,payment_method,status,source FROM orders WHERE id=?")
    .bind(body.order_id).first();
  if (!order) return json(req, { ok: false, error: "order_not_found" }, 404);
  if (body.verdict === "fake") {
    const fakeText = order.source === "web" ? FAKE_RECEIPT_WEB_TEXT : FAKE_RECEIPT_TEXT;
    await env.DB.prepare(
      `UPDATE orders SET receipt_check='fake', check_note=?, status='rejected',
              reject_note=?, delivered_email='', delivered_password='' WHERE id=?`)
      .bind(note, fakeText, body.order_id).run();
    // للزبون: رسالة في المحادثة (+ تنبيه تيليغرام لزبون التطبيق)، بصيغة مهذبة بلا اتهام.
    await ensureMessages(env);
    if (order.source === "web") {
      await env.DB.prepare(
        "INSERT INTO messages(user_id,order_id,direction,text,created_at) VALUES(0,?,'admin',?,?)")
        .bind(order.id, fakeText, Math.floor(Date.now() / 1000)).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO messages(user_id,direction,text,created_at) VALUES(?,'admin',?,?)")
        .bind(order.user_id, fakeText, Math.floor(Date.now() / 1000)).run();
      await tgSend(env, order.user_id, fakeText);
    }
    await tgSend(env, env.ADMIN_ID,
      "❌ وصل الطلب #" + order.id + " ترفض آليا (يبان مزور/مخدوم بالذكاء الاصطناعي)." +
      (note ? "\nالسبب: " + note : "") +
      "\nالزبون تعلّم يبعث صورة حقيقية ولا فيديو." +
      (order.source === "web" ? " (طلب من الموقع 🌐)" : ""));
  } else if (body.verdict === "suspicious") {
    await env.DB.prepare(
      "UPDATE orders SET receipt_check='suspicious', check_note=? WHERE id=?")
      .bind(note, body.order_id).run();
    await tgSend(env, env.ADMIN_ID,
      "⚠️ وصل الطلب #" + order.id + " (" + order.product_name + " — " + order.amount_dzd +
      " دج) مشكوك فيه، تحقق منو بنفسك قبل التسليم." +
      (note ? "\nملاحظة الفحص: " + note : ""), orderButtons(order.id));
  } else {
    await env.DB.prepare(
      "UPDATE orders SET receipt_check='ok', check_note=? WHERE id=?")
      .bind(note, body.order_id).run();
    await tgSend(env, env.ADMIN_ID,
      "✅ الوصل يبان حقيقي — طلب #" + order.id + "، " + order.amount_dzd + " دج.",
      orderButtons(order.id));
  }
  return json(req, { ok: true, orderId: body.order_id, verdict: body.verdict,
    status: body.verdict === "fake" ? "rejected" : order.status });
}
async function adminReject(req, env) {
  const body = await req.json().catch(() => null);
  if (!body || !Number.isInteger(body.order_id))
    return json(req, { ok: false, error: "bad request" }, 400);
  await ensureOrders(env);
  const order = await env.DB.prepare("SELECT id,user_id,source FROM orders WHERE id=?")
    .bind(body.order_id).first();
  if (!order) return json(req, { ok: false, error: "order_not_found" }, 404);
  const rejectNote = order.source === "web"
    ? "⚠️ طلبك ترفض بعد التحقق من الوصل. كلمنا في محادثة صفحة «تتبع طلبي»."
    : "⚠️ طلبك ترفض بعد التحقق من الوصل. كلمنا في «تواصل معنا» داخل المتجر.";
  await env.DB.prepare(
    "UPDATE orders SET status='rejected', reject_note=?, delivered_email='', delivered_password='' WHERE id=?")
    .bind(rejectNote, body.order_id).run();
  if (order.source === "web") {
    await ensureMessages(env);
    await env.DB.prepare(
      "INSERT INTO messages(user_id,order_id,direction,text,created_at) VALUES(0,?,'admin',?,?)")
      .bind(order.id, rejectNote, Math.floor(Date.now() / 1000)).run();
  } else if (order.user_id > 0) {
    await tgSend(env, order.user_id,
      "⚠️ طلبك #" + body.order_id + " ترفض بعد التحقق من الوصل. كلمنا في «تواصل معنا» داخل المتجر.");
  }
  return json(req, { ok: true, orderId: body.order_id, status: "rejected" });
}

// ---------- مخزون الحسابات + تسليم تلقائي بضغطة وحدة ----------
// plan_key = رقم الخطة في الكتالوج ("0","1",...)؛ الطلب يخزن plan_label،
// والمطابقة ترجع من label لرقم الخطة عبر الكتالوج. بيانات المخزون ما تخرج
// غير لصاحب الطلب بعد التسليم، وما تتسجلش في logs ولا في قوائم الأدمين.
let stockReady = false;
async function ensureStock(env) {
  if (stockReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS stock (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       product_id TEXT NOT NULL,
       plan_key TEXT NOT NULL,
       email TEXT NOT NULL,
       password TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'available',  -- available | used
       used_order_id INTEGER,
       created_at INTEGER NOT NULL)`).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_stock_avail ON stock(product_id, plan_key, status, id)").run();
  stockReady = true;
}
// يقبل رقم الخطة (0/1..) ولا تسميتها («شهر»، «3_شهور») ويرجع {plan, planKey}
export function resolvePlan(product, planInput) {
  if (!product || planInput === undefined || planInput === null) return null;
  const raw = String(planInput).trim();
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    return idx < product.plans.length ? { plan: product.plans[idx], planKey: String(idx) } : null;
  }
  const norm = raw.replace(/_/g, " ").replace(/\s+/g, " ");
  const idx = product.plans.findIndex((p) => p.label === norm);
  return idx >= 0 ? { plan: product.plans[idx], planKey: String(idx) } : null;
}
async function stockRemaining(env, productId, planKey) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM stock
     WHERE product_id=? AND plan_key=? AND status='available'`)
    .bind(productId, planKey).first();
  return row ? row.n : 0;
}
async function adminProducts(req, env) {
  return json(req, { ok: true, products: PRODUCTS.map((p) => ({
    id: p.id, name: p.name,
    plans: p.plans.map((pl, i) => ({ key: String(i), label: pl.label, price_dzd: pl.price_dzd })),
  })) });
}
async function adminStockAdd(req, env) {
  const body = await req.json().catch(() => null);
  const email = body && typeof body.email === "string" ? body.email.trim() : "";
  const password = body && typeof body.password === "string" ? body.password : "";
  if (!body || typeof body.product_id !== "string" || !email || email.length > 200 ||
      !password || password.length > 200)
    return json(req, { ok: false, error: "bad request" }, 400);
  const product = PRODUCTS.find((x) => x.id === body.product_id);
  if (!product) return json(req, { ok: false, error: "bad_product" }, 400);
  const resolved = resolvePlan(product, body.plan);
  if (!resolved) return json(req, { ok: false, error: "bad_plan" }, 400);
  await ensureStock(env);
  const ins = await env.DB.prepare(
    `INSERT INTO stock(product_id,plan_key,email,password,status,created_at)
     VALUES(?,?,?,?,'available',?)`)
    .bind(product.id, resolved.planKey, email, password,
          Math.floor(Date.now() / 1000)).run();
  return json(req, { ok: true, stockId: ins.meta.last_row_id,
    product_id: product.id, productName: product.name,
    plan_key: resolved.planKey, planLabel: resolved.plan.label,
    remaining: await stockRemaining(env, product.id, resolved.planKey) });
}
async function adminStockCounts(req, env) {
  await ensureStock(env);
  const rows = (await env.DB.prepare(
    `SELECT product_id, plan_key, COUNT(*) AS n FROM stock
     WHERE status='available' GROUP BY product_id, plan_key
     ORDER BY product_id, plan_key`).all()).results;
  const stock = rows.map((r) => {
    const product = PRODUCTS.find((x) => x.id === r.product_id);
    const plan = product && product.plans[Number(r.plan_key)];
    return { product_id: r.product_id, productName: product ? product.name : r.product_id,
             plan_key: r.plan_key, planLabel: plan ? plan.label : r.plan_key, count: r.n };
  });
  return json(req, { ok: true, stock });
}
async function adminApprove(req, env) {
  const body = await req.json().catch(() => null);
  if (!body || !Number.isInteger(body.order_id))
    return json(req, { ok: false, error: "bad request" }, 400);
  await ensureOrders(env);
  await ensureStock(env);
  const order = await env.DB.prepare(
    `SELECT id,user_id,source,product_id,product_name,plan_label,status
     FROM orders WHERE id=?`).bind(body.order_id).first();
  if (!order) return json(req, { ok: false, error: "order_not_found" }, 404);
  if (order.status !== "pending_verification")
    return json(req, { ok: false, error: "not_pending", status: order.status }, 409);
  const product = PRODUCTS.find((x) => x.id === order.product_id);
  const resolved = product && resolvePlan(product, order.plan_label);
  if (!resolved) return json(req, { ok: false, error: "no_stock" }, 409);
  // حجز ذري: أول حساب متاح يتبدل used في نفس الاستعلام، فما يتسلّمش لزوج طلبات.
  const claimed = await env.DB.prepare(
    `UPDATE stock SET status='used', used_order_id=?
     WHERE id=(SELECT id FROM stock
               WHERE product_id=? AND plan_key=? AND status='available'
               ORDER BY id ASC LIMIT 1)
     RETURNING id,email,password`)
    .bind(order.id, product.id, resolved.planKey).first();
  if (!claimed) return json(req, { ok: false, error: "no_stock" }, 409);
  const delivered = await deliverOrder(env, order, claimed.email, claimed.password, true);
  if (!delivered) {
    // الطلب تبدلت حالتو في نفس الوقت: رجّع الحساب للمخزون
    await env.DB.prepare(
      "UPDATE stock SET status='available', used_order_id=NULL WHERE id=?")
      .bind(claimed.id).run();
    return json(req, { ok: false, error: "not_pending" }, 409);
  }
  const remaining = await stockRemaining(env, product.id, resolved.planKey);
  if (remaining <= 1)
    await tgSend(env, env.ADMIN_ID,
      "⚠️ المخزون قرب يخلص: " + product.name + " — " + resolved.plan.label +
      " بقى " + remaining + ". حمّل حسابات جداد بـ /addstock");
  return json(req, { ok: true, orderId: order.id, status: "delivered", remaining,
    productName: product.name, planLabel: resolved.plan.label });
}

// ---------- متجر الموقع (زوار بلا تيليغرام) ----------
// الهوية = رقم الطلب + كود تتبع عشوائي؛ الكود الغالط يرجع 404 عام بلا تفاصيل.
// user_id=0 وsource='web' (عمود user_id NOT NULL في القاعدة الحية).
export function makeTrackingCode() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // بلا أحرف تتلخبط (0/O, 1/I/L)
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}
export function normalizePhone(raw) {
  const digits = String(raw || "").replace(/[^\d+]/g, "");
  let d = digits.startsWith("+213") ? "0" + digits.slice(4)
        : digits.startsWith("00213") ? "0" + digits.slice(5)
        : digits.replace(/^\+/, "");
  return /^0[567]\d{8}$/.test(d) ? d : null; // أرقام جزائرية 05/06/07
}
async function webOrderByCode(env, id, code) {
  if (!Number.isInteger(id) || id <= 0 || typeof code !== "string" || !code) return null;
  await ensureOrders(env);
  const order = await env.DB.prepare(
    `SELECT id,product_name,plan_label,amount_dzd,payment_method,status,created_at,
            delivered_email,delivered_password,reject_note,tracking_code,
            customer_name,customer_phone
     FROM orders WHERE id=? AND source='web'`).bind(id).first();
  if (!order || !timingSafeEqual(String(order.tracking_code).toUpperCase(),
                                  code.trim().toUpperCase())) return null;
  return order;
}
async function notifyAdminWebOrder(env, order, receipt) {
  if (!env.ADMIN_ID || !env.BOT_TOKEN) return { notified: false, fileId: "" };
  const caption = ["🌐 طلب من الموقع #" + order.id,
    order.product_name + " — " + order.plan_label,
    "المبلغ: " + order.amount_dzd + " دج (" + (order.payment_method === "flexy" ? "Flexy" : "BaridiMob") + ")",
    "الزبون: " + order.customer_name + " — " + order.customer_phone,
    order.account_country ? "بلد الحساب: " + order.account_country : "",
    order.note ? "ملاحظة: " + order.note : "",
    "[#w" + order.id + "]",
    "للتحقق والتسليم: /deliver " + order.id + " email password",
    "للرفض: /reject " + order.id,
    "↩️ رد على هذي الرسالة (Reply) والرد يوصل للزبون في صفحة «تتبع طلبي»."].filter(Boolean).join("\n");
  const fd = new FormData();
  fd.append("chat_id", String(env.ADMIN_ID));
  fd.append("photo", receipt, receipt.name || "receipt.jpg");
  fd.append("caption", caption);
  fd.append("reply_markup", JSON.stringify({ inline_keyboard: orderButtons(order.id) }));
  const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendPhoto",
    { method: "POST", body: fd });
  const data = await r.json().catch(() => null);
  const fileId = data?.result?.photo?.at(-1)?.file_id || "";
  return { notified: !!(data && data.ok), fileId };
}
async function createWebOrder(req, env) {
  const form = await req.formData().catch(() => null);
  if (!form) return json(req, { ok: false, error: "bad_form" }, 400);
  const name = String(form.get("name") || "").trim().slice(0, 80);
  const phone = normalizePhone(form.get("phone"));
  if (name.length < 2) return json(req, { ok: false, error: "bad_name" }, 400);
  if (!phone) return json(req, { ok: false, error: "bad_phone" }, 400);
  const v = validateOrder({
    product_id: form.get("product_id"), plan_index: form.get("plan_index"),
    payment_method: form.get("payment_method"), note: form.get("note"),
    account_country: form.get("account_country"),
  });
  if (v.error) return json(req, { ok: false, error: v.error }, 400);
  const receipt = form.get("receipt");
  if (!receipt || typeof receipt === "string" || !receipt.size)
    return json(req, { ok: false, error: "receipt_required" }, 400);
  if (receipt.size > 5 * 1024 * 1024)
    return json(req, { ok: false, error: "receipt_too_big" }, 400);
  if (!String(receipt.type || "").startsWith("image/"))
    return json(req, { ok: false, error: "receipt_not_image" }, 400);
  await ensureOrders(env);
  const now = Math.floor(Date.now() / 1000);
  const dayStart = now - (now % 86400);
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM orders
     WHERE source='web' AND customer_phone=? AND created_at>=?`)
    .bind(phone, dayStart).first();
  if (recent && recent.n >= 5)
    return json(req, { ok: false, error: "rate_limited",
      message: "وصلت للحد الأقصى تاع الطلبات اليوم بهذا الرقم، عاود غدوة ولا كلمنا في تيليغرام." }, 429);
  const trackingCode = makeTrackingCode();
  const ins = await env.DB.prepare(
    `INSERT INTO orders(user_id,user_name,username,product_id,product_name,plan_label,
       amount_dzd,payment_method,account_country,note,created_at,
       customer_name,customer_phone,tracking_code,source)
     VALUES(0,?,'',?,?,?,?,?,?,?,?,?,?,?,'web')`)
    .bind(name, v.product.id, v.product.name, v.plan.label,
          v.amountDzd, v.paymentMethod, v.accountCountry, v.note, now,
          name, phone, trackingCode).run();
  const orderId = ins.meta.last_row_id;
  let notified = false, fileId = "";
  try {
    const n = await notifyAdminWebOrder(env,
      { id: orderId, customer_name: name, customer_phone: phone,
        product_name: v.product.name, plan_label: v.plan.label,
        amount_dzd: v.amountDzd, payment_method: v.paymentMethod,
        account_country: v.accountCountry, note: v.note }, receipt);
    notified = n.notified; fileId = n.fileId;
  } catch { /* الطلب مسجل؛ الإشعار يتعاود يدويا */ }
  await env.DB.prepare("UPDATE orders SET notified=?, receipt_file_id=? WHERE id=?")
    .bind(notified ? 1 : 0, fileId, orderId).run();
  return json(req, { ok: true, order_id: orderId, tracking_code: trackingCode,
    amountDzd: v.amountDzd, productName: v.product.name, planLabel: v.plan.label,
    status: "pending_verification" });
}
async function getWebOrder(req, env, url) {
  const order = await webOrderByCode(env, Number(url.searchParams.get("id")),
                                     url.searchParams.get("code") || "");
  if (!order) return json(req, { ok: false, error: "not_found" }, 404);
  const delivered = order.status === "delivered";
  return json(req, { ok: true, order: {
    id: order.id, productName: order.product_name, planLabel: order.plan_label,
    amountDzd: order.amount_dzd, paymentMethod: order.payment_method,
    status: delivered ? "delivered" : order.status === "rejected" ? "rejected" : "pending",
    createdAt: order.created_at,
    ...(delivered ? { email: order.delivered_email, password: order.delivered_password } : {}),
    ...(order.status === "rejected" ? { rejectNote: order.reject_note || "" } : {}),
  } });
}
async function sendWebMessage(req, env) {
  const body = await req.json().catch(() => null);
  const text = body && typeof body.text === "string" ? body.text.trim() : "";
  if (!body || !text || text.length > 1000)
    return json(req, { ok: false, error: "bad_text" }, 400);
  const order = await webOrderByCode(env, body.order_id, body.code || "");
  if (!order) return json(req, { ok: false, error: "not_found" }, 404);
  await ensureMessages(env);
  const now = Math.floor(Date.now() / 1000);
  const dayStart = now - (now % 86400);
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM messages
     WHERE order_id=? AND direction='customer' AND created_at>=?`)
    .bind(order.id, dayStart).first();
  if (recent && recent.n >= 20)
    return json(req, { ok: false, error: "rate_limited",
      message: "بعثت بزاف رسائل اليوم، استنى شوية وعاود." }, 429);
  const ins = await env.DB.prepare(
    "INSERT INTO messages(user_id,order_id,direction,text,created_at) VALUES(0,?,'customer',?,?)")
    .bind(order.id, text, now).run();
  await tgSend(env, env.ADMIN_ID,
    "💬 رسالة جديدة من الموقع [#w" + order.id + "]\n" +
    "الزبون: " + order.customer_name + " — " + order.customer_phone +
    " (طلب #" + order.id + ")\n\n" + text +
    "\n\n↩️ رد على هذي الرسالة (Reply) والرد يوصل للزبون في صفحة «تتبع طلبي».");
  return json(req, { ok: true, message: { id: ins.meta.last_row_id,
    direction: "customer", text, created_at: now } });
}
async function listWebMessages(req, env, url) {
  const order = await webOrderByCode(env, Number(url.searchParams.get("id")),
                                     url.searchParams.get("code") || "");
  if (!order) return json(req, { ok: false, error: "not_found" }, 404);
  await ensureMessages(env);
  const rows = (await env.DB.prepare(
    "SELECT id,direction,text,created_at FROM messages WHERE order_id=? ORDER BY id DESC LIMIT 50")
    .bind(order.id).all()).results;
  await env.DB.prepare(
    "UPDATE messages SET is_read=1 WHERE order_id=? AND direction='admin' AND is_read=0")
    .bind(order.id).run();
  return json(req, { ok: true, messages: rows.reverse() });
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


      // تأكيد شبكة الإعلانات (server-to-server): العميل وحدو ما يقدرش يزيد نقاط.
      // الصيغة النهائية تتبدل حسب شبكة الإعلانات، والسر يتحط في Cloudflare.
      if (url.pathname === "/ads/postback" && req.method === "POST") {
        if (!env.AD_POSTBACK_SECRET)
          return json(req, { ok: false, error: "ads not configured" }, 503);
        const given = req.headers.get("X-Ad-Postback-Secret") || "";
        if (!timingSafeEqual(given, env.AD_POSTBACK_SECRET))
          return json(req, { ok: false, error: "unauthorized" }, 401);
        const body = await req.json().catch(() => null);
        if (!body || !Number.isInteger(body.user_id) ||
            typeof body.ad_id !== "string" || !body.ad_id || body.ad_id.length > 128)
          return json(req, { ok: false, error: "bad request" }, 400);
        const day = algiersDay();
        if ((await adsToday(env, body.user_id, day)) >= PLAY_POINT_RULES.maxAdsPerDay)
          return json(req, { ok: true, credited: false, reason: "daily_cap",
            balance: await playBalance(env, body.user_id) });
        const ins = await env.DB.prepare(
          "INSERT OR IGNORE INTO play_points(ref,user_id,day,delta,reason) VALUES(?,?,?,?, 'ad')")
          .bind(`ad:${body.user_id}:${body.ad_id}`, body.user_id, day,
                PLAY_POINT_RULES.pointsPerAd).run();
        return json(req, { ok: true, credited: !!ins.meta.changes,
          balance: await playBalance(env, body.user_id) });
      }

      // أوامر الأدمين من البوت: بسر المزامنة، بلا initData
      if (url.pathname.startsWith("/api/admin/")) {
        if (!syncAuthorized(req, env)) return json(req, { ok: false, error: "unauthorized" }, 401);
        if (url.pathname === "/api/admin/reply" && req.method === "POST") return adminReply(req, env);
        if (url.pathname === "/api/admin/last-customer" && req.method === "GET") return adminLastCustomer(req, env);
        if (url.pathname === "/api/admin/deliver" && req.method === "POST") return adminDeliver(req, env);
        if (url.pathname === "/api/admin/reject" && req.method === "POST") return adminReject(req, env);
        if (url.pathname === "/api/admin/unchecked-orders" && req.method === "GET") return adminUncheckedOrders(req, env);
        if (url.pathname === "/api/admin/receipt-verdict" && req.method === "POST") return adminReceiptVerdict(req, env);
        if (url.pathname === "/api/admin/products" && req.method === "GET") return adminProducts(req, env);
        if (url.pathname === "/api/admin/stock" && req.method === "POST") return adminStockAdd(req, env);
        if (url.pathname === "/api/admin/stock" && req.method === "GET") return adminStockCounts(req, env);
        if (url.pathname === "/api/admin/approve" && req.method === "POST") return adminApprove(req, env);
        return json(req, { ok: false, error: "not found" }, 404);
      }

      // متجر الموقع: بلا initData، الهوية برقم الطلب + كود التتبع
      if (url.pathname === "/api/web/orders" && req.method === "POST")
        return createWebOrder(req, env);
      if (url.pathname === "/api/web/order" && req.method === "GET")
        return getWebOrder(req, env, url);
      if (url.pathname === "/api/web/messages" && req.method === "POST")
        return sendWebMessage(req, env);
      if (url.pathname === "/api/web/messages" && req.method === "GET")
        return listWebMessages(req, env, url);

      if (url.pathname.startsWith("/api/")) {
        const initData = req.headers.get("X-Telegram-Init-Data") || "";
        const user = await validateInitData(initData, env.BOT_TOKEN);
        if (!user) return json(req, { ok: false, error: "invalid initData" }, 401);

        if (url.pathname === "/api/orders" && req.method === "POST")
          return createOrder(req, env, user);

        if (url.pathname === "/api/messages" && req.method === "POST")
          return sendCustomerMessage(req, env, user);
        if (url.pathname === "/api/messages" && req.method === "GET")
          return listCustomerMessages(req, env, user);
        if (url.pathname === "/api/my-orders" && req.method === "GET")
          return listMyOrders(req, env, user);

        if (url.pathname === "/api/state" && req.method === "GET")
          return json(req, await stateFor(env, user));

        if (url.pathname === "/api/leaderboard" && req.method === "GET") {
          const period = contestPeriod(algiersDay());
          return json(req, { ok: true, contest: period, leaderboard: await leaderboard(env, period.start) });
        }


        if (url.pathname === "/api/play-points/extra" && req.method === "POST") {
          const day = algiersDay();
          const pp = await playPointsState(env, user.id, day);
          if (pp.adExtraLeft <= 0)
            return json(req, { ok: false, error: "daily_extra_cap", playPoints: pp }, 409);
          if (pp.balance < PLAY_POINT_RULES.extraQuestionCost)
            return json(req, { ok: false, error: "insufficient_play_points", playPoints: pp }, 409);
          const n = pp.adExtraToday + 1;
          const ins = await env.DB.prepare(
            "INSERT OR IGNORE INTO play_points(ref,user_id,day,delta,reason) VALUES(?,?,?,?, 'extra_question')")
            .bind(`spend:extra:${user.id}:${day}:${n}`, user.id, day,
                  -PLAY_POINT_RULES.extraQuestionCost).run();
          if (!ins.meta.changes)
            return json(req, { ok: false, error: "already_spent", playPoints: pp }, 409);
          await env.DB.prepare(
            "INSERT OR IGNORE INTO purchases(user_id,day,kind) VALUES(?,?,?)")
            .bind(user.id, day, `ad_extra_${n}`).run();
          return json(req, await stateFor(env, user));
        }

        if (url.pathname === "/api/play-points/hint" && req.method === "POST") {
          const body = await req.json().catch(() => null);
          if (!body || !Number.isInteger(body.qnum) || body.qnum < 0)
            return json(req, { ok: false, error: "bad request" }, 400);
          const day = algiersDay();
          const { rows } = await ensureAssignments(env, user.id, day);
          const row = rows.find((r) => r.qnum === body.qnum);
          if (!row) return json(req, { ok: false, error: "no question" }, 409);
          const answer = GAME[row.game_idx][3];
          const wrong = [0, 1, 2, 3].filter((i) => i !== answer);
          const removed = [wrong[body.qnum % 3], wrong[(body.qnum + 1) % 3]];
          if (await bought(env, user.id, day, `hint_ad:${body.qnum}`))
            return json(req, { ok: true, removed,
              playPoints: await playPointsState(env, user.id, day) });
          const pp = await playPointsState(env, user.id, day);
          if (pp.balance < PLAY_POINT_RULES.hintCost)
            return json(req, { ok: false, error: "insufficient_play_points", playPoints: pp }, 409);
          const ins = await env.DB.prepare(
            "INSERT OR IGNORE INTO play_points(ref,user_id,day,delta,reason) VALUES(?,?,?,?, 'hint')")
            .bind(`spend:hint:${user.id}:${day}:${body.qnum}`, user.id, day,
                  -PLAY_POINT_RULES.hintCost).run();
          if (!ins.meta.changes)
            return json(req, { ok: false, error: "already_spent", playPoints: pp }, 409);
          await env.DB.prepare(
            "INSERT OR IGNORE INTO purchases(user_id,day,kind) VALUES(?,?,?)")
            .bind(user.id, day, `hint_ad:${body.qnum}`).run();
          return json(req, { ok: true, removed,
            playPoints: await playPointsState(env, user.id, day) });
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
