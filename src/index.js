// ربات پیام ناشناس + چت تصادفی + مینی‌اپ
// Cloudflare Workers + D1

const BOT_TOKEN = "YOUR_BOT_TOKEN_HERE";
const ADMIN_ID = "YOUR_ADMIN_ID_HERE";
const MAX_LINK_ADMINS = 5; // حداکثر تعداد ادمین‌های مجاز برای هر لینک

let RUNTIME_TOKEN = BOT_TOKEN;
let RUNTIME_ADMIN = ADMIN_ID;
function bindEnvSecrets(env) {
  RUNTIME_TOKEN = (env && env.BOT_TOKEN) ? env.BOT_TOKEN : BOT_TOKEN;
  RUNTIME_ADMIN = (env && env.ADMIN_ID) ? env.ADMIN_ID : ADMIN_ID;
}
const CLEAN_TOKEN = () => String(RUNTIME_TOKEN || "").trim();
const CLEAN_ADMIN = () => String(RUNTIME_ADMIN || "").trim();

// Deterministic webhook secret token derived from BOT_TOKEN (zero extra setup needed)
let cachedWebhookSecret = "";
let cachedWebhookFor = "";
async function getWebhookSecret() {
  const tok = CLEAN_TOKEN();
  if (!tok || tok === "YOUR_BOT_TOKEN_HERE") return "";
  if (cachedWebhookSecret && cachedWebhookFor === tok) return cachedWebhookSecret;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("TG_WH_SECRET:" + tok));
  cachedWebhookSecret = Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 40);
  cachedWebhookFor = tok;
  return cachedWebhookSecret;
}

// Normalize Telegram button text (strip emoji variation selector \uFE0F)
function normBtn(str = "") {
  return String(str || "").replace(/\uFE0F/g, "").trim();
}

// Generate opaque 8-char code for personal anonymous links
function genAnonCode() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 8; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// In-memory anti-spam (zero DB cost)
const rateMap = new Map();
function isRateLimited(userId, limitMs = 1200) {
  const now = Date.now();
  const last = rateMap.get(userId) || 0;
  if (now - last < limitMs) return true;
  rateMap.set(userId, now);
  if (rateMap.size > 5000) rateMap.clear();
  return false;
}

// ---
// Database (D1) Auto-Init & Legacy Schema Migration
// ---
let dbReady = false;

async function getTableCols(db, tableName) {
  try {
    const res = await db.prepare(`PRAGMA table_info(${tableName})`).all();
    return (res.results || []).map(r => r.name);
  } catch {
    return [];
  }
}

async function initDB(db, force = false) {
  if (dbReady && !force) return;

  // Parallel schema inspection for faster cold starts
  const [userCols, blockCols, setCols, mapCols] = await Promise.all([
    getTableCols(db, "users"),
    getTableCols(db, "blocks"),
    getTableCols(db, "settings"),
    getTableCols(db, "msg_map")
  ]);

  // 1. Migrate or create `users`
  const fullUsersDDL = `CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      first_name TEXT,
      username TEXT,
      lang TEXT DEFAULT 'fa',
      anon_code TEXT DEFAULT '',
      anon_target TEXT DEFAULT '',
      reply_target TEXT DEFAULT '',
      anon_name TEXT DEFAULT '',
      anon_bio TEXT DEFAULT '',
      anon_welcome TEXT DEFAULT '',
      seen_notify INTEGER DEFAULT 1,
      receive_mode TEXT DEFAULT 'instant',
      anon_channel TEXT DEFAULT '',
      anon_signature TEXT DEFAULT '',
      input_state TEXT DEFAULT '',
      recv_count INTEGER DEFAULT 0,
      sent_count INTEGER DEFAULT 0,
      created_at INTEGER
    )`;

  if (userCols.length === 0) {
    await db.prepare(fullUsersDDL).run();
  } else if (!userCols.includes("user_id")) {
    const legacy = `users_legacy_${Date.now()}`;
    await db.prepare(`ALTER TABLE users RENAME TO ${legacy}`).run();
    await db.prepare(fullUsersDDL).run();
    const idCol = userCols.includes("id") ? "id" : userCols[0];
    const fnCol = userCols.includes("first_name") ? "first_name" : "''";
    const unCol = userCols.includes("username") ? "username" : "''";
    const lgCol = userCols.includes("lang") ? "lang" : "'fa'";
    const tsCol = userCols.includes("created_at") ? "created_at" : String(Date.now());
    try {
      await db.prepare(
        `INSERT OR IGNORE INTO users (user_id, first_name, username, lang, created_at)
         SELECT CAST(${idCol} AS TEXT), ${fnCol}, ${unCol}, ${lgCol}, ${tsCol} FROM ${legacy}`
      ).run();
    } catch {}
  } else {
    const neededCols = [
      ["first_name", "TEXT DEFAULT ''"],
      ["username", "TEXT DEFAULT ''"],
      ["lang", "TEXT DEFAULT 'fa'"],
      ["anon_code", "TEXT DEFAULT ''"],
      ["anon_target", "TEXT DEFAULT ''"],
      ["reply_target", "TEXT DEFAULT ''"],
      ["anon_name", "TEXT DEFAULT ''"],
      ["anon_bio", "TEXT DEFAULT ''"],
      ["anon_welcome", "TEXT DEFAULT ''"],
      ["seen_notify", "INTEGER DEFAULT 1"],
      ["receive_mode", "TEXT DEFAULT 'instant'"],
      ["anon_channel", "TEXT DEFAULT ''"],
      ["anon_signature", "TEXT DEFAULT ''"],
      ["input_state", "TEXT DEFAULT ''"],
      ["recv_count", "INTEGER DEFAULT 0"],
      ["sent_count", "INTEGER DEFAULT 0"],
      ["created_at", "INTEGER DEFAULT 0"]
    ];
    for (const [col, def] of neededCols) {
      if (!userCols.includes(col)) {
        await db.prepare(`ALTER TABLE users ADD COLUMN ${col} ${def}`).run();
      }
    }
  }

  // 2. Migrate or create `blocks` (Admin global blocks)
  if (blockCols.length === 0) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS blocks (
      user_id TEXT PRIMARY KEY,
      blocked_at INTEGER
    )`).run();
  } else if (!blockCols.includes("user_id")) {
    const legacy = `blocks_legacy_${Date.now()}`;
    await db.prepare(`ALTER TABLE blocks RENAME TO ${legacy}`).run();
    await db.prepare(`CREATE TABLE blocks (
      user_id TEXT PRIMARY KEY,
      blocked_at INTEGER
    )`).run();
    const idCol = blockCols.includes("id") ? "id" : blockCols[0];
    try {
      await db.prepare(
        `INSERT OR IGNORE INTO blocks (user_id, blocked_at)
         SELECT CAST(${idCol} AS TEXT), ${Date.now()} FROM ${legacy}`
      ).run();
    } catch {}
  } else if (!blockCols.includes("blocked_at")) {
    await db.prepare("ALTER TABLE blocks ADD COLUMN blocked_at INTEGER DEFAULT 0").run();
  }

  // 3. Migrate or create `settings`
  if (setCols.length === 0) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`).run();
  } else if (!setCols.includes("key") || !setCols.includes("value")) {
    const legacy = `settings_legacy_${Date.now()}`;
    await db.prepare(`ALTER TABLE settings RENAME TO ${legacy}`).run();
    await db.prepare(`CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`).run();
  }

  // 4. Migrate or create `msg_map` (Admin inbox reply mapping)
  if (mapCols.length === 0) {
    await db.prepare(`CREATE TABLE IF NOT EXISTS msg_map (
      admin_msg_id INTEGER PRIMARY KEY,
      user_id TEXT,
      created_at INTEGER
    )`).run();
  } else if (!mapCols.includes("admin_msg_id") || !mapCols.includes("user_id")) {
    const legacy = `msg_map_legacy_${Date.now()}`;
    await db.prepare(`ALTER TABLE msg_map RENAME TO ${legacy}`).run();
    await db.prepare(`CREATE TABLE msg_map (
      admin_msg_id INTEGER PRIMARY KEY,
      user_id TEXT,
      created_at INTEGER
    )`).run();
  } else if (!mapCols.includes("created_at")) {
    await db.prepare("ALTER TABLE msg_map ADD COLUMN created_at INTEGER DEFAULT 0").run();
  }

  // 5. Random Chat + Personal Anonymous Link + Queue + Link Admins tables & indexes
  const stmts = [
    `CREATE TABLE IF NOT EXISTS random_queue (
      user_id TEXT PRIMARY KEY,
      lang TEXT DEFAULT 'fa',
      joined_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS random_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user1 TEXT,
      user2 TEXT,
      active INTEGER DEFAULT 1,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS random_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER,
      sender_id TEXT,
      receiver_id TEXT,
      msg_type TEXT,
      content TEXT,
      file_id TEXT,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS anon_msg_map (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receiver_id TEXT,
      receiver_msg_id INTEGER,
      sender_id TEXT,
      seen INTEGER DEFAULT 0,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id TEXT,
      blocked_id TEXT,
      created_at INTEGER,
      PRIMARY KEY (blocker_id, blocked_id)
    )`,
    `CREATE TABLE IF NOT EXISTS pending_anon_msgs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receiver_id TEXT,
      sender_id TEXT,
      from_chat_id TEXT,
      message_id INTEGER,
      text_html TEXT DEFAULT '',
      delivered INTEGER DEFAULT 0,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS link_admins (
      owner_id TEXT,
      admin_user_id TEXT,
      created_at INTEGER,
      PRIMARY KEY (owner_id, admin_user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_users_anon_code ON users(anon_code)`,
    `CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`,
    `CREATE INDEX IF NOT EXISTS idx_rs_active_u1 ON random_sessions(active, user1)`,
    `CREATE INDEX IF NOT EXISTS idx_rs_active_u2 ON random_sessions(active, user2)`,
    `CREATE INDEX IF NOT EXISTS idx_rm_sender ON random_messages(sender_id)`,
    `CREATE INDEX IF NOT EXISTS idx_rm_receiver ON random_messages(receiver_id)`,
    `CREATE INDEX IF NOT EXISTS idx_anon_map_recv ON anon_msg_map(receiver_id, receiver_msg_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pam_recv ON pending_anon_msgs(receiver_id, delivered)`
  ];
  stmts.push("CREATE INDEX IF NOT EXISTS idx_rq_time ON random_queue(joined_at)");
  await db.batch(stmts.map(sql => db.prepare(sql)));

  const amCols = await getTableCols(db, "anon_msg_map");
  if (amCols.length > 0 && !amCols.includes("seen")) {
    await db.prepare("ALTER TABLE anon_msg_map ADD COLUMN seen INTEGER DEFAULT 0").run();
  }

  dbReady = true;
}

// Lightweight cleanup of records older than 30 days to keep D1 fast
async function cleanupOldRecords(db) {
  try {
    const now = Date.now();
    const cutoff = now - 30 * 86400000;
    await db.batch([
      db.prepare("DELETE FROM msg_map WHERE created_at > 0 AND created_at < ?").bind(cutoff),
      db.prepare("DELETE FROM anon_msg_map WHERE created_at > 0 AND created_at < ?").bind(cutoff),
      db.prepare("DELETE FROM pending_anon_msgs WHERE delivered = 1 AND created_at > 0 AND created_at < ?").bind(cutoff),
      db.prepare("DELETE FROM random_messages WHERE created_at > 0 AND created_at < ?").bind(cutoff),
      db.prepare("DELETE FROM random_sessions WHERE active = 0 AND created_at > 0 AND created_at < ?").bind(cutoff),
      db.prepare("DELETE FROM random_queue WHERE joined_at > 0 AND joined_at < ?").bind(now - 21600000)
    ]);
  } catch {}
}

async function getSetting(db, key, fallback = "") {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
    return row && row.value !== null && row.value !== undefined ? String(row.value) : fallback;
  } catch {
    return fallback;
  }
}

async function setSetting(db, key, value) {
  await db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, String(value)).run();
}

async function getBotInfo(db, forceRefresh = false) {
  let [uname, bname] = forceRefresh
    ? ["", ""]
    : await Promise.all([
        getSetting(db, "bot_username", ""),
        getSetting(db, "bot_name", "")
      ]);
  if (!uname || !bname) {
    const me = await tg("getMe");
    if (me.ok && me.result) {
      if (me.result.username) {
        uname = me.result.username;
        await setSetting(db, "bot_username", uname).catch(() => {});
      }
      if (me.result.first_name) {
        bname = me.result.first_name;
        await setSetting(db, "bot_name", bname).catch(() => {});
      }
    }
  }
  return { username: uname, name: bname || "ربات ناشناس" };
}

async function getBotUsername(db) {
  const info = await getBotInfo(db, false);
  return info.username;
}

async function isBlocked(db, userId) {
  try {
    const row = await db.prepare("SELECT 1 FROM blocks WHERE user_id = ?").bind(String(userId)).first();
    return !!row;
  } catch {
    return false;
  }
}

async function isUserBlockedBy(db, blockerId, senderId) {
  try {
    const row = await db.prepare(
      "SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?"
    ).bind(String(blockerId), String(senderId)).first();
    return !!row;
  } catch {
    return false;
  }
}

async function getUserRow(db, userId) {
  try {
    return await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(String(userId)).first();
  } catch {
    return null;
  }
}

async function lookupUserByQuery(db, rawQuery) {
  const q = String(rawQuery || "").replace(/^https?:\/\/t\.me\//i, "").replace(/^@/, "").trim();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    return db.prepare("SELECT * FROM users WHERE user_id = ? LIMIT 1").bind(q).first();
  }
  return db.prepare("SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1").bind(q).first();
}

async function getLinkAdmins(db, ownerId) {
  try {
    const res = await db.prepare(
      `SELECT la.admin_user_id, u.first_name, u.username
       FROM link_admins la LEFT JOIN users u ON u.user_id = la.admin_user_id
       WHERE la.owner_id = ?`
    ).bind(String(ownerId)).all();
    return res.results || [];
  } catch {
    return [];
  }
}

async function ensureAnonCode(db, userId, existingRow = null) {
  const row = existingRow || await getUserRow(db, userId);
  if (row && row.anon_code) return row.anon_code;
  const code = genAnonCode();
  try {
    await db.prepare("UPDATE users SET anon_code = ? WHERE user_id = ?").bind(code, String(userId)).run();
  } catch {}
  return code;
}

async function clearUserStates(db, userId, existingRow = null) {
  if (existingRow && !existingRow.anon_target && !existingRow.reply_target && !existingRow.input_state) {
    return;
  }
  await db.prepare(
    "UPDATE users SET anon_target = '', reply_target = '', input_state = '' WHERE user_id = ? AND (anon_target != '' OR reply_target != '' OR input_state != '')"
  ).bind(String(userId)).run().catch(() => {});
  if (existingRow) {
    existingRow.anon_target = "";
    existingRow.reply_target = "";
    existingRow.input_state = "";
  }
}

// Single-query user sync: 1 Read + 0 Writes on normal messages when profile is unchanged
async function syncAndGetUser(db, user) {
  if (!user || !user.id) return null;
  const uid = String(user.id);
  const fname = user.first_name || "User";
  const uname = user.username || "";
  const defaultLang = (user.language_code || "").startsWith("en") ? "en" : "fa";
  try {
    const existing = await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(uid).first();
    if (!existing) {
      const code = genAnonCode();
      const now = Date.now();
      await db.prepare(
        `INSERT OR IGNORE INTO users (user_id, first_name, username, lang, anon_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(uid, fname, uname, defaultLang, code, now).run();
      return {
        user_id: uid,
        first_name: fname,
        username: uname,
        lang: defaultLang,
        anon_code: code,
        anon_target: "",
        reply_target: "",
        anon_name: "",
        anon_bio: "",
        anon_welcome: "",
        seen_notify: 1,
        receive_mode: "instant",
        anon_channel: "",
        anon_signature: "",
        input_state: "",
        recv_count: 0,
        sent_count: 0,
        created_at: now
      };
    }
    const needCode = !existing.anon_code;
    const needProfile = (existing.first_name || "") !== fname || (existing.username || "") !== uname;
    if (needCode) {
      const code = genAnonCode();
      await db.prepare(
        `UPDATE users SET first_name = ?, username = ?, anon_code = ? WHERE user_id = ?`
      ).bind(fname, uname, code, uid).run();
      existing.first_name = fname;
      existing.username = uname;
      existing.anon_code = code;
    } else if (needProfile) {
      await db.prepare(
        `UPDATE users SET first_name = ?, username = ? WHERE user_id = ?`
      ).bind(fname, uname, uid).run();
      existing.first_name = fname;
      existing.username = uname;
    }
    return existing;
  } catch {
    return null;
  }
}

async function getUserLang(db, userId) {
  try {
    const row = await db.prepare("SELECT lang FROM users WHERE user_id = ?").bind(String(userId)).first();
    return row?.lang === "en" ? "en" : "fa";
  } catch {
    return "fa";
  }
}

// ---
// Telegram API Helpers
// ---
async function tg(method, payload = {}) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${CLEAN_TOKEN()}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return await res.json();
  } catch (e) {
    return { ok: false, description: e?.message || "Telegram API error" };
  }
}

async function tgForm(method, formData) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${CLEAN_TOKEN()}/${method}`, {
      method: "POST",
      body: formData
    });
    return await res.json();
  } catch (e) {
    return { ok: false, description: e?.message || "Telegram upload error" };
  }
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatChannelUrl(ch = "") {
  const c = String(ch || "").trim();
  if (!c) return "";
  if (c.startsWith("http://") || c.startsWith("https://")) return c;
  if (c.startsWith("@")) return `https://t.me/${c.slice(1)}`;
  if (/^[a-zA-Z0-9_]{4,}$/.test(c)) return `https://t.me/${c}`;
  return "";
}

// Verify Telegram WebApp initData (HMAC-SHA256)
async function verifyInitData(initData) {
  if (!initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const keys = Array.from(params.keys()).sort();
    const dataCheckString = keys.map(k => `${k}=${params.get(k)}`).join("\n");

    const enc = new TextEncoder();
    const secretKey = await crypto.subtle.importKey(
      "raw",
      enc.encode("WebAppData"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const secret = await crypto.subtle.sign("HMAC", secretKey, enc.encode(CLEAN_TOKEN()));
    const checkKey = await crypto.subtle.importKey(
      "raw",
      secret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", checkKey, enc.encode(dataCheckString));
    const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
    if (hex !== hash) return null;

    const userStr = params.get("user");
    return userStr ? JSON.parse(userStr) : null;
  } catch {
    return null;
  }
}

// ---
// Keyboards (Clean 3x2 Colorful Menu — No Broken WebApp Button,
//            No Invite/VIP — Mini App opens from Telegram "Open")
// ---
function mainKeyboard(lang) {
  return {
    keyboard: [
      [
        { text: lang === "en" ? "🟣 🎲 Random Chat" : "🟣 🎲 چت تصادفی" },
        { text: lang === "en" ? "🟢 💌 My Anon Link" : "🟢 💌 لینک ناشناس من" }
      ],
      [
        { text: lang === "en" ? "📥 Receive Messages" : "📥 دریافت پیام" },
        { text: lang === "en" ? "📨 Send Without Link" : "📨 ارسال بدون لینک" }
      ],
      [
        { text: lang === "en" ? "⚙️ Settings" : "⚙️ تنظیمات" },
        { text: lang === "en" ? "🟠 🌐 Language" : "🟠 🌐 تغییر زبان" }
      ]
    ],
    resize_keyboard: true
  };
}

function waitingKeyboard(lang) {
  return {
    keyboard: [[{ text: lang === "en" ? "🔴 ❌ Cancel Search" : "🔴 ❌ لغو انتظار" }]],
    resize_keyboard: true
  };
}

function anonTargetKeyboard(lang) {
  return {
    keyboard: [[{ text: lang === "en" ? "🔴 ❌ Exit Anonymous Chat" : "🔴 ❌ خروج از پیام ناشناس" }]],
    resize_keyboard: true
  };
}

function cancelInputKeyboard(lang) {
  return {
    keyboard: [[{ text: lang === "en" ? "🔴 ❌ Cancel" : "🔴 ❌ انصراف" }]],
    resize_keyboard: true
  };
}

function activeRandomKeyboard(lang) {
  return {
    keyboard: [
      [
        { text: lang === "en" ? "🟡 ⏭ Next Partner" : "🟡 ⏭ نفر بعدی" },
        { text: lang === "en" ? "🔴 ❌ End Chat" : "🔴 ❌ پایان چت" }
      ],
      [{ text: lang === "en" ? "🚫 Report" : "🚫 گزارش مزاحمت" }]
    ],
    resize_keyboard: true
  };
}

const TOPICS = {
  question: { fa: "❓ سوال", en: "❓ Question" },
  confession: { fa: "🤫 اعتراف", en: "🤫 Confession" },
  suggestion: { fa: "💡 پیشنهاد", en: "💡 Suggestion" },
  critique: { fa: "📝 انتقاد", en: "📝 Feedback" }
};

// ---
// User Settings Inline Menu Builder (Bot Chat)
// ---
function receiveModeLabel(mode, lang) {
  const m = mode || "instant";
  if (lang === "en") {
    if (m === "queue") return "Manual (Queue)";
    if (m === "text_only") return "Text Only";
    if (m === "paused") return "Paused";
    return "Instant (All)";
  }
  if (m === "queue") return "دستی (با دکمه دریافت پیام)";
  if (m === "text_only") return "فقط پیام متنی";
  if (m === "paused") return "توقف موقت";
  return "فوری (همه پیام‌ها)";
}

function buildSettingsPayload(uRow, lang) {
  const seenOn = uRow && uRow.seen_notify === 0 ? false : true;
  const mode = (uRow && uRow.receive_mode) || "instant";
  const displayName = (uRow && uRow.anon_name) || (uRow && uRow.first_name) || "کاربر";

  const text = lang === "en"
    ? `⚙️ <b>Bot Settings</b>\n\n🏷 <b>Anon Name:</b> ${escapeHtml(displayName)}\n📥 <b>Receive Mode:</b> ${receiveModeLabel(mode, "en")}\n👁 <b>Seen Notify:</b> ${seenOn ? "On ✅" : "Off ❌"}\n\nChoose an option to customize:`
    : `⚙️ <b>به بخش تنظیمات ربات خوش اومدی!</b>\n\n🏷 <b>نام ناشناس:</b> ${escapeHtml(displayName)}\n📥 <b>نحوه دریافت:</b> ${receiveModeLabel(mode, "fa")}\n👁 <b>اعلانِ دیده شدن:</b> ${seenOn ? "روشن ✅" : "خاموش ❌"}\n\nهر بخش رو می‌خوای انتخاب کن:`;

  const keyboard = lang === "en"
    ? [
        [{ text: "🔗 Change Anon Link", callback_data: "st:regen" }, { text: "🏷 My Anon Name", callback_data: "st:name" }],
        [{ text: "📝 Custom Start Text", callback_data: "st:welcome" }, { text: "💡 Anon Bio", callback_data: "st:bio" }],
        [{ text: `👁 Seen Notify: ${seenOn ? "✅" : "❌"}`, callback_data: "st:seen" }, { text: "📥 Receive Mode", callback_data: "st:mode" }],
        [{ text: "📊 My Stats", callback_data: "st:stats" }, { text: "📢 My Channel", callback_data: "st:channel" }],
        [{ text: "✍️ Message Signature", callback_data: "st:sig" }, { text: "🔓 Unblock All", callback_data: "st:unblock_all" }],
        [{ text: "👥 Link Admins", callback_data: "st:admins" }]
      ]
    : [
        [{ text: "🔗 تغییر لینک ناشناس", callback_data: "st:regen" }, { text: "🏷 نام ناشناس من", callback_data: "st:name" }],
        [{ text: "📝 متن شروع ربات", callback_data: "st:welcome" }, { text: "💡 بیو ناشناس", callback_data: "st:bio" }],
        [{ text: `👁 اعلانِ دیده شدن ${seenOn ? "✅" : "❌"}`, callback_data: "st:seen" }, { text: "📥 نحوه دریافت پیام‌ها", callback_data: "st:mode" }],
        [{ text: "📊 آمار", callback_data: "st:stats" }, { text: "📢 کانال من", callback_data: "st:channel" }],
        [{ text: "✍️ امضای پیام‌ها", callback_data: "st:sig" }, { text: "🔓 حذف همه بلاک‌ها", callback_data: "st:unblock_all" }],
        [{ text: "👥 ادمین‌های لینک", callback_data: "st:admins" }]
      ];

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

async function editOrSendInline(chatId, messageId, text, replyMarkup) {
  const res = await tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    reply_markup: replyMarkup
  });
  if (!res || !res.ok) {
    if (res && res.description && res.description.includes("message is not modified")) return;
    await tg("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      reply_markup: replyMarkup
    });
  }
}

// ---
// Random Chat Engine (Race-Free Atomic Matching, Dead-Partner Skip)
// ---
async function getActiveSession(db, userId) {
  try {
    return await db.prepare(
      "SELECT * FROM random_sessions WHERE active = 1 AND (user1 = ? OR user2 = ?) ORDER BY id DESC LIMIT 1"
    ).bind(userId, userId).first();
  } catch {
    return null;
  }
}

async function resolveContextKeyboard(db, userId, lang) {
  const session = await getActiveSession(db, userId);
  if (session) return activeRandomKeyboard(lang);
  try {
    const queued = await db.prepare("SELECT 1 FROM random_queue WHERE user_id = ?").bind(userId).first();
    if (queued) return waitingKeyboard(lang);
  } catch {}
  return mainKeyboard(lang);
}

async function startRandomSearch(db, userId, lang) {
  const enabled = await getSetting(db, "random_enabled", "1");
  if (enabled === "0") {
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "🎲 Random chat is currently disabled by admin." : "🎲 چت تصادفی در حال حاضر توسط مدیر غیرفعال است.",
      reply_markup: mainKeyboard(lang)
    });
  }

  await clearUserStates(db, userId);

  const existing = await getActiveSession(db, userId);
  if (existing) {
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "You are already in a random chat! Send a message or end it." : "الان توی یک چت تصادفی هستی! پیامت رو بفرست یا چت رو تموم کن.",
      reply_markup: activeRandomKeyboard(lang)
    });
  }

  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM random_queue WHERE joined_at < ?").bind(now - 21600000),
    db.prepare("DELETE FROM random_queue WHERE user_id IN (SELECT user1 FROM random_sessions WHERE active = 1 UNION SELECT user2 FROM random_sessions WHERE active = 1)"),
    db.prepare("INSERT OR REPLACE INTO random_queue (user_id, joined_at) VALUES (?, ?)").bind(userId, now)
  ]);

  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate = await db.prepare(
      "SELECT user_id FROM random_queue WHERE user_id != ? ORDER BY joined_at ASC LIMIT 1"
    ).bind(userId).first();

    if (!candidate || !candidate.user_id) break;

    const partnerId = String(candidate.user_id);
    const del = await db.prepare(
      "DELETE FROM random_queue WHERE user_id IN (?, ?)"
    ).bind(userId, partnerId).run();

    const changes = del.meta ? del.meta.changes : 0;

    if (changes === 2) {
      const ins = await db.prepare(
        "INSERT INTO random_sessions (user1, user2, active, created_at) VALUES (?, ?, 1, ?)"
      ).bind(userId, partnerId, Date.now()).run();
      const sessionId = ins.meta ? ins.meta.last_row_id : null;

      const partnerLang = await getUserLang(db, partnerId);

      const buildConnectMsg = (targetLang) => {
        if (targetLang === "en") {
          return "🎉 <b>Connected to a random partner!</b>\n\n🔒 Feel safe; none of your messages are saved for the admin and everything is completely private and anonymous.\n⚡ A lightning reaction on your message confirms instant delivery.\n\nSend text, photo, voice, or sticker:";
        }
        return "🎉 <b>به یک نفر وصل شدی!</b>\n\n🔒 خیالت راحت باشه؛ هیچ‌کدوم از پیام‌های این چت برای مدیر ذخیره نمی‌شه و کاملاً امن و ناشناسه.\n⚡ ری‌اکشن رعد و برق روی پیامت یعنی پیام با موفقیت تحویل داده شد.\n\nمی‌تونی متن، عکس، ویس یا استیکر بفرستی:";
      };

      const partnerRes = await tg("sendMessage", {
        chat_id: partnerId,
        text: buildConnectMsg(partnerLang),
        parse_mode: "HTML",
        reply_markup: activeRandomKeyboard(partnerLang)
      });

      if (!partnerRes || !partnerRes.ok) {
        if (sessionId) {
          await db.prepare("UPDATE random_sessions SET active = 0 WHERE id = ?").bind(sessionId).run();
        }
        await db.prepare("INSERT OR REPLACE INTO random_queue (user_id, joined_at) VALUES (?, ?)").bind(userId, now).run();
        continue;
      }

      await tg("sendMessage", {
        chat_id: userId,
        text: buildConnectMsg(lang),
        parse_mode: "HTML",
        reply_markup: activeRandomKeyboard(lang)
      });
      return;
    }

    await new Promise(r => setTimeout(r, 120));
    const nowActive = await getActiveSession(db, userId);
    if (nowActive) return;

    await db.prepare("INSERT OR REPLACE INTO random_queue (user_id, joined_at) VALUES (?, ?)").bind(userId, now).run();
  }

  await tg("sendMessage", {
    chat_id: userId,
    text: lang === "en"
      ? "⏳ <b>Searching for a partner...</b>\nAs soon as someone else joins, you'll be connected instantly."
      : "⏳ <b>در صف انتظار قرار گرفتی...</b>\nبه محض اینکه نفر بعدی درخواست بده، بلافاصله به هم وصل می‌شید.",
    parse_mode: "HTML",
    reply_markup: waitingKeyboard(lang)
  });
}

async function endRandomChat(db, userId, lang, findNext = false, silentIfNone = false) {
  await db.prepare("DELETE FROM random_queue WHERE user_id = ?").bind(userId).run();
  const session = await getActiveSession(db, userId);

  if (session) {
    await db.prepare("UPDATE random_sessions SET active = 0 WHERE id = ?").bind(session.id).run();
    const partnerId = session.user1 === userId ? session.user2 : session.user1;
    const partnerLang = await getUserLang(db, partnerId);

    await tg("sendMessage", {
      chat_id: partnerId,
      text: partnerLang === "en"
        ? "❌ Your partner ended the chat. You're back to normal mode."
        : "❌ طرف مقابل چت را پایان داد. به حالت عادی برگشتی.",
      reply_markup: mainKeyboard(partnerLang)
    });
  } else if (silentIfNone && !findNext) {
    return;
  }

  if (findNext) {
    await startRandomSearch(db, userId, lang);
  } else {
    await tg("sendMessage", {
      chat_id: userId,
      text: lang === "en"
        ? "✅ Chat ended. Messages now go to the bot owner as usual."
        : "✅ چت تصادفی بسته شد. از این به بعد پیام‌هات مثل قبل برای مالک ربات ارسال می‌شه.",
      reply_markup: mainKeyboard(lang)
    });
  }
}

async function relayRandomMessage(db, session, senderId, msg, lang) {
  const receiverId = session.user1 === senderId ? session.user2 : session.user1;
  let msgType = "text";
  let content = msg.text || msg.caption || "";
  let fileId = "";

  if (msg.photo && msg.photo.length) {
    msgType = "photo";
    fileId = msg.photo[msg.photo.length - 1].file_id;
  } else if (msg.voice) {
    msgType = "voice";
    fileId = msg.voice.file_id;
  } else if (msg.video) {
    msgType = "video";
    fileId = msg.video.file_id;
  } else if (msg.video_note) {
    msgType = "video_note";
    fileId = msg.video_note.file_id;
  } else if (msg.sticker) {
    msgType = "sticker";
    fileId = msg.sticker.file_id;
  } else if (msg.animation) {
    msgType = "animation";
    fileId = msg.animation.file_id;
  } else if (msg.document) {
    msgType = "document";
    fileId = msg.document.file_id;
  } else if (msg.audio) {
    msgType = "audio";
    fileId = msg.audio.file_id;
  }

  try {
    await db.prepare(
      `INSERT INTO random_messages (session_id, sender_id, receiver_id, msg_type, content, file_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(session.id, senderId, receiverId, msgType, content, fileId, Date.now()).run();
  } catch {}

  const sent = await tg("copyMessage", {
    chat_id: receiverId,
    from_chat_id: senderId,
    message_id: msg.message_id
  });

  if (sent && sent.ok) {
    await tg("setMessageReaction", {
      chat_id: senderId,
      message_id: msg.message_id,
      reaction: [{ type: "emoji", emoji: "⚡" }]
    });
  } else {
    await tg("sendMessage", {
      chat_id: senderId,
      text: lang === "en"
        ? "⚠️ Could not deliver message (your partner may have left or blocked the bot)."
        : "⚠️ پیام ارسال نشد (احتمالاً طرف مقابل ربات را بسته یا بلاک کرده است).",
      reply_markup: activeRandomKeyboard(lang)
    });
  }
}

// ---
// Personal Anonymous Messaging Helpers (Respecting All Settings)
// ---
function buildAnonButtons(mapId, recvLang, showSeenBtn) {
  const row1 = [
    { text: recvLang === "en" ? "↩️ Reply" : "↩️ پاسخ ناشناس", callback_data: `ar:${mapId}` },
    { text: recvLang === "en" ? "🚫 Block Sender" : "🚫 بلاک فرستنده", callback_data: `ab:${mapId}` }
  ];
  const kb = [row1];
  if (showSeenBtn) {
    kb.push([{ text: recvLang === "en" ? "👁 Mark as Seen" : "👁 اعلام دیده شدن", callback_data: `as:${mapId}` }]);
  }
  return { inline_keyboard: kb };
}

async function forwardTextToLinkAdmins(db, ownerId, senderId, formattedHtml) {
  try {
    const adminsRes = await db.prepare(
      "SELECT admin_user_id FROM link_admins WHERE owner_id = ? LIMIT ?"
    ).bind(ownerId, MAX_LINK_ADMINS).all();
    for (const a of (adminsRes.results || [])) {
      const aid = String(a.admin_user_id);
      if (aid === ownerId || aid === senderId) continue;
      const aIns = await db.prepare(
        "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
      ).bind(aid, senderId, Date.now()).run();
      const aMapId = aIns.meta ? aIns.meta.last_row_id : 0;
      const aSent = await tg("sendMessage", {
        chat_id: aid,
        text: formattedHtml,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "↩️ پاسخ (ادمین لینک)", callback_data: `ar:${aMapId}` }
          ]]
        }
      });
      if (aSent?.ok && aSent.result?.message_id && aMapId) {
        await db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?")
          .bind(aSent.result.message_id, aMapId).run().catch(() => {});
      }
    }
  } catch {}
}

async function enterAnonTargetMode(db, senderId, targetRow, senderLang) {
  await endRandomChat(db, senderId, senderLang, false, true);
  await db.prepare("UPDATE users SET anon_target = ?, reply_target = '', input_state = '' WHERE user_id = ?")
    .bind(String(targetRow.user_id), senderId).run();

  const tName = escapeHtml(targetRow.anon_name || targetRow.first_name || "کاربر");
  const tBio = targetRow.anon_bio ? `\n💡 ${escapeHtml(targetRow.anon_bio)}` : "";
  const tWelcome = targetRow.anon_welcome
    ? `\n\n💬 ${escapeHtml(targetRow.anon_welcome)}`
    : (senderLang === "en"
      ? "\n\nSend any text, photo, voice, video, or sticker — your identity stays 100% hidden:"
      : "\n\nهر متن، عکس، ویس، ویدیو یا استیکری بفرستی کاملاً ناشناس براش ارسال می‌شه و اصلاً نمی‌فهمه تو کی هستی:");

  const modeNote = targetRow.receive_mode === "text_only"
    ? (senderLang === "en" ? "\nℹ️ <i>This user only accepts text messages.</i>" : "\nℹ️ <i>این کاربر فقط پیام متنی دریافت می‌کنه.</i>")
    : (targetRow.receive_mode === "paused"
      ? (senderLang === "en" ? "\n⏸ <i>This user has temporarily paused receiving messages.</i>" : "\n⏸ <i>این کاربر فعلاً دریافت پیام رو متوقف کرده.</i>")
      : "");

  const chUrl = formatChannelUrl(targetRow.anon_channel);
  const inlineKb = chUrl
    ? { inline_keyboard: [[{ text: senderLang === "en" ? "📢 Visit Channel" : "📢 مشاهده کانال", url: chUrl }]] }
    : null;

  await tg("sendMessage", {
    chat_id: senderId,
    text: (senderLang === "en"
      ? `💌 <b>Anonymous message to ${tName}</b>`
      : `💌 <b>ارسال پیام ناشناس به «${tName}»</b>`) + tBio + tWelcome + modeNote,
    parse_mode: "HTML",
    reply_markup: anonTargetKeyboard(senderLang)
  });

  if (inlineKb) {
    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en" ? "📢 Channel link:" : "📢 لینک کانال این کاربر:",
      reply_markup: inlineKb
    });
  }
}

async function deliverPersonalAnonCopy(db, senderId, receiverId, fromChatId, msg, senderLang, isReply = false) {
  if (await isUserBlockedBy(db, receiverId, senderId)) {
    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en"
        ? "🚫 You cannot send anonymous messages to this user."
        : "🚫 امکان ارسال پیام ناشناس به این کاربر برای شما مسدود شده است."
    });
    return false;
  }

  const [senderRow, recvRow] = await Promise.all([
    getUserRow(db, senderId),
    getUserRow(db, receiverId)
  ]);
  const recvLang = recvRow?.lang === "en" ? "en" : "fa";
  const recvMode = recvRow?.receive_mode || "instant";
  const seenOn = recvRow && recvRow.seen_notify === 0 ? false : true;

  if (!isReply) {
    if (recvMode === "paused") {
      await tg("sendMessage", {
        chat_id: senderId,
        text: senderLang === "en"
          ? "⏸ This user has temporarily paused receiving anonymous messages."
          : "⏸ این کاربر دریافت پیام ناشناس را موقتاً متوقف کرده است."
      });
      return false;
    }
    const isTextMsg = !!(msg.text && !msg.photo && !msg.video && !msg.voice && !msg.document && !msg.sticker && !msg.animation && !msg.audio && !msg.video_note);
    if (recvMode === "text_only" && !isTextMsg) {
      await tg("sendMessage", {
        chat_id: senderId,
        text: senderLang === "en"
          ? "📝 This user only accepts text messages."
          : "📝 این کاربر فقط پیام متنی قبول می‌کنه (ارسال عکس/ویس/فایل غیرفعاله)."
      });
      return false;
    }
  }

  if (!isReply && recvMode === "queue") {
    await db.prepare(
      `INSERT INTO pending_anon_msgs (receiver_id, sender_id, from_chat_id, message_id, text_html, delivered, created_at)
       VALUES (?, ?, ?, ?, '', 0, ?)`
    ).bind(receiverId, senderId, fromChatId, msg.message_id, Date.now()).run();

    await db.batch([
      db.prepare("UPDATE users SET sent_count = COALESCE(sent_count, 0) + 1 WHERE user_id = ?").bind(senderId),
      db.prepare("UPDATE users SET recv_count = COALESCE(recv_count, 0) + 1 WHERE user_id = ?").bind(receiverId)
    ]);

    const pendingRow = await db.prepare(
      "SELECT COUNT(*) as c FROM pending_anon_msgs WHERE receiver_id = ? AND delivered = 0"
    ).bind(receiverId).first();
    const pendingCount = pendingRow?.c || 1;

    await tg("sendMessage", {
      chat_id: receiverId,
      text: recvLang === "en"
        ? `📩 <b>You have a new anonymous message!</b> (Unread: ${pendingCount})\nTap <b>📥 Receive Messages</b> to open it.`
        : `📩 <b>یک پیام ناشناس جدید داری!</b> (پیام‌های نخوانده: ${pendingCount})\nبرای دیدنش دکمه <b>📥 دریافت پیام</b> رو بزن.`,
      parse_mode: "HTML"
    });

    await tg("setMessageReaction", {
      chat_id: senderId,
      message_id: msg.message_id,
      reaction: [{ type: "emoji", emoji: "⚡" }]
    });

    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en"
        ? "✅ Sent! You'll be notified when they open it."
        : "✅ پیامت با موفقیت ارسال شد! هر وقت بازش کنه بهت اطلاع می‌دم."
    });
    return true;
  }

  const ins = await db.prepare(
    "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
  ).bind(receiverId, senderId, Date.now()).run();
  const mapId = ins.meta ? ins.meta.last_row_id : 0;

  const sig = isReply && senderRow && senderRow.anon_signature
    ? `\n\n✍️ <i>${escapeHtml(senderRow.anon_signature)}</i>`
    : "";

  let sent;
  if (sig && msg.text) {
    sent = await tg("sendMessage", {
      chat_id: receiverId,
      text: escapeHtml(msg.text) + sig,
      parse_mode: "HTML",
      reply_markup: buildAnonButtons(mapId, recvLang, !isReply && seenOn)
    });
  } else {
    sent = await tg("copyMessage", {
      chat_id: receiverId,
      from_chat_id: fromChatId,
      message_id: msg.message_id,
      reply_markup: buildAnonButtons(mapId, recvLang, !isReply && seenOn)
    });
  }

  if (!sent || !sent.ok) {
    if (mapId) await db.prepare("DELETE FROM anon_msg_map WHERE id = ?").bind(mapId).run().catch(() => {});
    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en"
        ? "❌ Delivery failed (the recipient may have stopped the bot)."
        : "❌ ارسال ناموفق بود (احتمالاً این کاربر ربات را متوقف کرده است)."
    });
    return false;
  }

  if (mapId && sent.result && sent.result.message_id) {
    await db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?")
      .bind(sent.result.message_id, mapId).run().catch(() => {});
  }

  if (!isReply) {
    await db.batch([
      db.prepare("UPDATE users SET sent_count = COALESCE(sent_count, 0) + 1 WHERE user_id = ?").bind(senderId),
      db.prepare("UPDATE users SET recv_count = COALESCE(recv_count, 0) + 1 WHERE user_id = ?").bind(receiverId)
    ]);

    try {
      const adminsRes = await db.prepare(
        "SELECT admin_user_id FROM link_admins WHERE owner_id = ? LIMIT ?"
      ).bind(receiverId, MAX_LINK_ADMINS).all();
      for (const a of (adminsRes.results || [])) {
        const aid = String(a.admin_user_id);
        if (aid === receiverId || aid === senderId) continue;
        const aIns = await db.prepare(
          "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
        ).bind(aid, senderId, Date.now()).run();
        const aMapId = aIns.meta ? aIns.meta.last_row_id : 0;
        const aSent = await tg("copyMessage", {
          chat_id: aid,
          from_chat_id: fromChatId,
          message_id: msg.message_id,
          reply_markup: {
            inline_keyboard: [[
              { text: "↩️ پاسخ (ادمین لینک)", callback_data: `ar:${aMapId}` }
            ]]
          }
        });
        if (aSent?.ok && aSent.result?.message_id && aMapId) {
          await db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?")
            .bind(aSent.result.message_id, aMapId).run().catch(() => {});
        }
      }
    } catch {}
  }

  await tg("setMessageReaction", {
    chat_id: senderId,
    message_id: msg.message_id,
    reaction: [{ type: "emoji", emoji: "⚡" }]
  });

  if (isReply) {
    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en" ? "✅ Your anonymous reply was sent!" : "✅ پاسخ ناشناست با موفقیت ارسال شد!"
    });
  } else {
    await tg("sendMessage", {
      chat_id: senderId,
      text: senderLang === "en"
        ? "✅ Sent anonymously! Send another message or tap Exit."
        : "✅ پیامت کاملاً ناشناس ارسال شد! می‌تونی پیام بعدی رو بفرستی یا دکمه خروج رو بزنی."
    });
  }
  return true;
}

async function deliverPendingMessages(db, userId, uRow, lang, silentIfEmpty = false) {
  const rowsRes = await db.prepare(
    "SELECT * FROM pending_anon_msgs WHERE receiver_id = ? AND delivered = 0 ORDER BY id ASC LIMIT 10"
  ).bind(userId).all();
  const rows = rowsRes.results || [];
  if (!rows.length) {
    if (!silentIfEmpty) {
      const mode = uRow?.receive_mode || "instant";
      const extra = mode === "instant"
        ? (lang === "en" ? "\n(Your receive mode is currently Instant, so messages arrive right away.)" : "\n(نحوه دریافت تو الان روی «فوری» هست و پیام‌ها همون لحظه میان؛ اگه می‌خوای دستی بازشون کنی از ⚙️ تنظیمات تغییرش بده.)")
        : "";
      const kb = await resolveContextKeyboard(db, userId, lang);
      await tg("sendMessage", {
        chat_id: userId,
        text: (lang === "en" ? "📭 No unread anonymous messages in your inbox." : "📭 پیام ناشناس نخوانده‌ای توی صف نداری.") + extra,
        reply_markup: kb
      });
    }
    return 0;
  }

  const seenOn = uRow && uRow.seen_notify === 0 ? false : true;
  const notifiedSenders = new Set();
  let deliveredCount = 0;

  for (const item of rows) {
    await db.prepare("UPDATE pending_anon_msgs SET delivered = 1 WHERE id = ?").bind(item.id).run();
    const ins = await db.prepare(
      "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 1, ?)"
    ).bind(userId, item.sender_id, Date.now()).run();
    const mapId = ins.meta ? ins.meta.last_row_id : 0;

    let sent;
    if (item.text_html) {
      sent = await tg("sendMessage", {
        chat_id: userId,
        text: item.text_html,
        parse_mode: "HTML",
        reply_markup: buildAnonButtons(mapId, lang, false)
      });
    } else {
      sent = await tg("copyMessage", {
        chat_id: userId,
        from_chat_id: item.from_chat_id,
        message_id: item.message_id,
        reply_markup: buildAnonButtons(mapId, lang, false)
      });
    }
    if (sent?.ok && sent.result?.message_id) {
      deliveredCount++;
      if (mapId) {
        await db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?")
          .bind(sent.result.message_id, mapId).run().catch(() => {});
      }
      if (seenOn && !notifiedSenders.has(item.sender_id)) {
        notifiedSenders.add(item.sender_id);
        const sLang = await getUserLang(db, item.sender_id);
        await tg("sendMessage", {
          chat_id: item.sender_id,
          text: sLang === "en" ? "👁 Your anonymous message was seen!" : "👁 پیام ناشناس تو توسط گیرنده دیده شد!"
        });
      }
    } else if (mapId) {
      await db.prepare("DELETE FROM anon_msg_map WHERE id = ?").bind(mapId).run().catch(() => {});
    }
  }

  if (!silentIfEmpty && deliveredCount === 0) {
    const kb = await resolveContextKeyboard(db, userId, lang);
    await tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "📭 No deliverable unread messages remained." : "📭 پیام قابل نمایشی در صف باقی نمانده بود.",
      reply_markup: kb
    });
  } else if (!silentIfEmpty && rows.length === 10) {
    const rem = await db.prepare(
      "SELECT COUNT(*) as c FROM pending_anon_msgs WHERE receiver_id = ? AND delivered = 0"
    ).bind(userId).first();
    if (rem && rem.c > 0) {
      await tg("sendMessage", {
        chat_id: userId,
        text: lang === "en"
          ? `📬 ${rem.c} more unread message(s) remain. Tap <b>📥 Receive Messages</b> again.`
          : `📬 هنوز ${rem.c} پیام نخوانده دیگه توی صف هست؛ دوباره <b>📥 دریافت پیام</b> رو بزن.`,
        parse_mode: "HTML"
      });
    }
  }
  return deliveredCount;
}

// ---
// Telegram Update Handler
// ---
async function handleUpdate(update, env) {
  const db = env.DB;
  if (!db) return;
  await initDB(db);

  const adminId = CLEAN_ADMIN();

  // ---------------- Callback Queries ----------------
  if (update.callback_query) {
    const cb = update.callback_query;
    const fromId = String(cb.from.id);
    const data = cb.data || "";
    const msgId = cb.message?.message_id;
    const uRow = await getUserRow(db, fromId);
    const uLang = uRow?.lang === "en" ? "en" : "fa";

    if (data === "post:channel") {
      const botU = await getBotUsername(db);
      const codeVal = await ensureAnonCode(db, fromId, uRow);
      if (!botU) {
        return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "Bot username not ready." : "ابتدا /setup را اجرا کنید.", show_alert: true });
      }
      const myLink = `https://t.me/${botU}?start=m_${codeVal}`;
      const dName = escapeHtml((uRow && uRow.anon_name) || (uRow && uRow.first_name) || (uLang === "en" ? "Me" : "من"));
      const dBio = uRow && uRow.anon_bio ? `\n💡 ${escapeHtml(uRow.anon_bio)}` : "";
      const dSig = uRow && uRow.anon_signature ? `\n\n✍️ ${escapeHtml(uRow.anon_signature)}` : "";
      const postText = uLang === "en"
        ? `💌 <b>Send an anonymous message to ${dName}!</b>${dBio}\n\nTap the button below to say whatever is on your mind — 100% private & anonymous.${dSig}`
        : `💌 <b>هر حرفی تو دلته کاملاً ناشناس به «${dName}» بگو!</b>${dBio}\n\nروی دکمه زیر بزن و پیامت، نقدت یا اعترافت رو بفرست؛ هیچ‌کس نمی‌فهمه تو کی هستی.${dSig}`;

      await tg("sendMessage", {
        chat_id: fromId,
        text: postText,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: uLang === "en" ? "💌 Send Anonymous Message" : "💌 ارسال پیام ناشناس", url: myLink }
          ]]
        }
      });
      await tg("sendMessage", {
        chat_id: fromId,
        text: uLang === "en"
          ? "👆 Forward the message above to your channel (turn on <b>Hide Sender Name</b> in forward options) so the glass button stays active!"
          : "👆 پیام بالا رو مستقیم توی کانالت <b>Forward</b> کن (موقع فوروارد گزینه <b>Hide Sender Name</b> رو بزن) تا دکمه شیشه‌ایش هم توی کانالت حفظ بشه!",
        parse_mode: "HTML"
      });
      return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "✅ Ready post created!" : "✅ پست آماده کانال ساخته شد!" });
    }

    if (data.startsWith("st:")) {
      const action = data.slice(3);

      if (action === "back") {
        const p = buildSettingsPayload(uRow, uLang);
        await editOrSendInline(fromId, msgId, p.text, p.reply_markup);
        return tg("answerCallbackQuery", { callback_query_id: cb.id });
      }

      if (action === "regen") {
        const newCode = genAnonCode();
        await db.prepare("UPDATE users SET anon_code = ? WHERE user_id = ?").bind(newCode, fromId).run();
        const botU = await getBotUsername(db);
        const link = botU ? `https://t.me/${botU}?start=m_${newCode}` : newCode;
        await tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "✅ New link generated!" : "✅ لینک جدید ساخته شد!" });
        return tg("sendMessage", {
          chat_id: fromId,
          text: uLang === "en"
            ? `🔗 <b>Your new anonymous link (old link is now disabled):</b>\n\n<code>${link}</code>`
            : `🔗 <b>لینک ناشناس جدید تو ساخته شد (لینک قبلی از کار افتاد):</b>\n\n<code>${link}</code>`,
          parse_mode: "HTML"
        });
      }

      if (action === "seen") {
        const nextSeen = uRow && uRow.seen_notify === 0 ? 1 : 0;
        await db.prepare("UPDATE users SET seen_notify = ? WHERE user_id = ?").bind(nextSeen, fromId).run();
        const fresh = await getUserRow(db, fromId);
        const p = buildSettingsPayload(fresh, uLang);
        await editOrSendInline(fromId, msgId, p.text, p.reply_markup);
        return tg("answerCallbackQuery", {
          callback_query_id: cb.id,
          text: nextSeen ? (uLang === "en" ? "Seen notify ON ✅" : "اعلان دیده شدن روشن شد ✅") : (uLang === "en" ? "Seen notify OFF ❌" : "اعلان دیده شدن خاموش شد ❌")
        });
      }

      if (action === "mode") {
        const cur = (uRow && uRow.receive_mode) || "instant";
        const mk = (m, lbl) => ({ text: (cur === m ? "✅ " : "") + lbl, callback_data: `st:setmode:${m}` });
        const kb = {
          inline_keyboard: [
            [mk("instant", uLang === "en" ? "⚡ Instant (All)" : "⚡ فوری (همه پیام‌ها)")],
            [mk("queue", uLang === "en" ? "📥 Manual (Queue)" : "📥 دستی (با دکمه دریافت پیام)")],
            [mk("text_only", uLang === "en" ? "📝 Text Only" : "📝 فقط پیام متنی")],
            [mk("paused", uLang === "en" ? "⏸ Pause Receiving" : "⏸ توقف موقت دریافت پیام")],
            [{ text: uLang === "en" ? "🔙 Back" : "🔙 بازگشت به تنظیمات", callback_data: "st:back" }]
          ]
        };
        await editOrSendInline(
          fromId, msgId,
          uLang === "en" ? "📥 <b>Choose how you want to receive anonymous messages:</b>" : "📥 <b>نحوه دریافت پیام‌های ناشناس رو انتخاب کن:</b>",
          kb
        );
        return tg("answerCallbackQuery", { callback_query_id: cb.id });
      }

      if (action.startsWith("setmode:")) {
        const m = action.slice(8);
        if (["instant", "queue", "text_only", "paused"].includes(m)) {
          await db.prepare("UPDATE users SET receive_mode = ? WHERE user_id = ?").bind(m, fromId).run();
        }
        const fresh = await getUserRow(db, fromId);
        const p = buildSettingsPayload(fresh, uLang);
        await editOrSendInline(fromId, msgId, p.text, p.reply_markup);
        return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "✅ Updated!" : "✅ ذخیره شد!" });
      }

      if (action === "stats") {
        const [blkRow, admRow, pendRow] = await Promise.all([
          db.prepare("SELECT COUNT(*) as c FROM user_blocks WHERE blocker_id = ?").bind(fromId).first(),
          db.prepare("SELECT COUNT(*) as c FROM link_admins WHERE owner_id = ?").bind(fromId).first(),
          db.prepare("SELECT COUNT(*) as c FROM pending_anon_msgs WHERE receiver_id = ? AND delivered = 0").bind(fromId).first()
        ]);
        const statsText = uLang === "en"
          ? `📊 <b>Your Personal Stats</b>\n\n📩 Received: <b>${uRow?.recv_count || 0}</b>\n📤 Sent: <b>${uRow?.sent_count || 0}</b>\n📬 Unread Queue: <b>${pendRow?.c || 0}</b>\n🚫 Blocked Senders: <b>${blkRow?.c || 0}</b>\n👥 Link Admins: <b>${admRow?.c || 0}</b>`
          : `📊 <b>آمار شخصی تو</b>\n\n📩 پیام‌های دریافتی: <b>${uRow?.recv_count || 0}</b>\n📤 پیام‌های ارسالی: <b>${uRow?.sent_count || 0}</b>\n📬 پیام‌های نخوانده در صف: <b>${pendRow?.c || 0}</b>\n🚫 افراد بلاک‌شده توسط تو: <b>${blkRow?.c || 0}</b>\n👥 ادمین‌های لینک: <b>${admRow?.c || 0}</b>`;
        await editOrSendInline(fromId, msgId, statsText, {
          inline_keyboard: [[{ text: uLang === "en" ? "🔙 Back" : "🔙 بازگشت به تنظیمات", callback_data: "st:back" }]]
        });
        return tg("answerCallbackQuery", { callback_query_id: cb.id });
      }

      if (action === "unblock_all") {
        const del = await db.prepare("DELETE FROM user_blocks WHERE blocker_id = ?").bind(fromId).run();
        const n = del.meta ? del.meta.changes : 0;
        return tg("answerCallbackQuery", {
          callback_query_id: cb.id,
          text: uLang === "en" ? `🔓 Unblocked ${n} sender(s).` : `🔓 لیست بلاک‌ها پاک شد (${n} نفر آنبلاک شدن).`,
          show_alert: true
        });
      }

      if (action === "admins") {
        const admins = await getLinkAdmins(db, fromId);
        const kb = [];
        for (const a of admins) {
          const label = `❌ حذف ${a.first_name || a.admin_user_id}${a.username ? " (@" + a.username + ")" : ""}`;
          kb.push([{ text: label, callback_data: `st:rmadm:${a.admin_user_id}` }]);
        }
        if (admins.length < MAX_LINK_ADMINS) {
          kb.push([{ text: uLang === "en" ? "➕ Add Link Admin" : "➕ افزودن ادمین لینک", callback_data: "st:addadm" }]);
        }
        kb.push([{ text: uLang === "en" ? "🔙 Back" : "🔙 بازگشت به تنظیمات", callback_data: "st:back" }]);

        const txt = uLang === "en"
          ? `👥 <b>Link Admins (${admins.length}/${MAX_LINK_ADMINS})</b>\n\nAdmins also receive incoming messages from your anonymous link and can reply anonymously.`
          : `👥 <b>ادمین‌های لینک (${admins.length} از ${MAX_LINK_ADMINS})</b>\n\nپیام‌هایی که به لینک ناشناس تو ارسال می‌شن، همزمان برای ادمین‌های لینکت هم میان و می‌تونن ناشناس جواب بدن.`;
        await editOrSendInline(fromId, msgId, txt, { inline_keyboard: kb });
        return tg("answerCallbackQuery", { callback_query_id: cb.id });
      }

      if (action.startsWith("rmadm:")) {
        const aid = action.slice(6);
        await db.prepare("DELETE FROM link_admins WHERE owner_id = ? AND admin_user_id = ?").bind(fromId, aid).run();
        await tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "✅ Admin removed" : "✅ ادمین حذف شد" });
        const fresh = await getUserRow(db, fromId);
        const p = buildSettingsPayload(fresh, uLang);
        return editOrSendInline(fromId, msgId, p.text, p.reply_markup);
      }

      const promptMap = {
        name: ["set_name", uLang === "en" ? "🏷 Send your new Anonymous Name (or send '-' to reset):" : "🏷 نام ناشناس جدیدت رو بفرست (برای پاک کردن، علامت - بفرست):"],
        bio: ["set_bio", uLang === "en" ? "💡 Send your new Anonymous Bio (or send '-' to clear):" : "💡 بیو ناشناس خودت رو بفرست (برای پاک کردن، علامت - بفرست):"],
        welcome: ["set_welcome", uLang === "en" ? "📝 Send custom Start text for your link visitors (or '-' to reset):" : "📝 متن شروع اختصاصی برای کسایی که وارد لینکت می‌شن بفرست (برای پیش‌فرض، - بفرست):"],
        channel: ["set_channel", uLang === "en" ? "📢 Send your Channel @username or link (or '-' to remove):" : "📢 آیدی کانال (مثلاً @MyChannel) یا لینک کانالت رو بفرست (برای حذف، - بفرست):"],
        sig: ["set_sig", uLang === "en" ? "✍️ Send your custom signature for replies & links (or '-' to remove):" : "✍️ امضای دلخواهت رو بفرست تا زیر پاسخ‌هات بیاد (برای حذف، - بفرست):"],
        addadm: ["add_link_admin", uLang === "en" ? "👥 Send the @username or numeric ID of the user to add as Link Admin (they must have started the bot):" : "👥 یوزرنیم (مثلاً @username) یا آیدی عددی کسی که می‌خوای ادمین لینکت بشه بفرست (باید عضو ربات باشه):"]
      };

      if (promptMap[action]) {
        const [stKey, promptTxt] = promptMap[action];
        await db.prepare("UPDATE users SET input_state = ? WHERE user_id = ?").bind(stKey, fromId).run();
        await tg("answerCallbackQuery", { callback_query_id: cb.id });
        return tg("sendMessage", {
          chat_id: fromId,
          text: promptTxt,
          reply_markup: cancelInputKeyboard(uLang)
        });
      }

      return tg("answerCallbackQuery", { callback_query_id: cb.id });
    }

    if (data.startsWith("as:")) {
      const mapId = Number(data.slice(3));
      const row = await db.prepare("SELECT sender_id, receiver_id, seen FROM anon_msg_map WHERE id = ?").bind(mapId).first();
      if (!row || String(row.receiver_id) !== fromId) {
        return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "Message not found." : "پیام پیدا نشد.", show_alert: true });
      }
      if (!row.seen) {
        await db.prepare("UPDATE anon_msg_map SET seen = 1 WHERE id = ?").bind(mapId).run();
        const sLang = await getUserLang(db, row.sender_id);
        await tg("sendMessage", {
          chat_id: row.sender_id,
          text: sLang === "en" ? "👁 Your anonymous message was seen!" : "👁 پیام ناشناس تو توسط گیرنده دیده شد!"
        });
      }
      if (msgId) {
        await tg("editMessageReplyMarkup", {
          chat_id: fromId,
          message_id: msgId,
          reply_markup: buildAnonButtons(mapId, uLang, false)
        });
      }
      return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "👁 Marked as seen" : "👁 اعلان دیده شدن برای فرستنده ارسال شد" });
    }

    if (data.startsWith("ar:")) {
      const mapId = Number(data.slice(3));
      const row = await db.prepare("SELECT sender_id, receiver_id, seen FROM anon_msg_map WHERE id = ?").bind(mapId).first();
      if (!row || String(row.receiver_id) !== fromId) {
        return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "Message not found." : "پیام پیدا نشد.", show_alert: true });
      }
      if (!row.seen) {
        await db.prepare("UPDATE anon_msg_map SET seen = 1 WHERE id = ?").bind(mapId).run();
      }
      await db.prepare("UPDATE users SET reply_target = ?, input_state = '' WHERE user_id = ?").bind(row.sender_id, fromId).run();
      await tg("answerCallbackQuery", { callback_query_id: cb.id });
      return tg("sendMessage", {
        chat_id: fromId,
        text: uLang === "en"
          ? "✍️ Send your reply now (text, photo, voice, or sticker) — it will be delivered anonymously:"
          : "✍️ الان پاسخت رو بفرست (متن، عکس، ویس یا استیکر) تا به‌صورت ناشناس برای فرستنده ارسال بشه:",
        reply_markup: anonTargetKeyboard(uLang)
      });
    }

    if (data.startsWith("ab:")) {
      const mapId = Number(data.slice(3));
      const row = await db.prepare("SELECT sender_id, receiver_id FROM anon_msg_map WHERE id = ?").bind(mapId).first();
      if (!row || String(row.receiver_id) !== fromId) {
        return tg("answerCallbackQuery", { callback_query_id: cb.id, text: uLang === "en" ? "Message not found." : "پیام پیدا نشد.", show_alert: true });
      }
      await db.prepare(
        "INSERT OR REPLACE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)"
      ).bind(fromId, row.sender_id, Date.now()).run();
      return tg("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: uLang === "en" ? "🚫 Sender blocked from messaging you." : "🚫 این فرستنده بلاک شد و دیگه نمی‌تونه بهت پیام ناشناس بده.",
        show_alert: true
      });
    }

    if (fromId !== adminId) {
      return tg("answerCallbackQuery", { callback_query_id: cb.id });
    }
    if (data.startsWith("who:")) {
      const uid = data.slice(4);
      const u = await getUserRow(db, uid);
      const info = u
        ? `👤 ${u.first_name || "User"}\n🆔 ${uid}\n🔗 ${u.username ? "@" + u.username : "بدون یوزرنیم"}`
        : `🆔 ${uid}`;
      return tg("answerCallbackQuery", { callback_query_id: cb.id, text: info, show_alert: true });
    }
    if (data.startsWith("block:")) {
      const uid = data.slice(6);
      await db.prepare("INSERT OR REPLACE INTO blocks (user_id, blocked_at) VALUES (?, ?)").bind(uid, Date.now()).run();
      return tg("answerCallbackQuery", { callback_query_id: cb.id, text: "🚫 کاربر بلاک شد.", show_alert: true });
    }
    return tg("answerCallbackQuery", { callback_query_id: cb.id });
  }

  // ---------------- Messages ----------------
  const msg = update.message;
  if (!msg || !msg.from) return;

  const userId = String(msg.from.id);
  const isAdmin = userId === adminId;
  const rawText = (msg.text || "").trim();
  const text = normBtn(rawText);

  let startParam = "";
  if (rawText.startsWith("/start")) {
    startParam = rawText.split(/\s+/)[1] || "";
  }

  const userRow = await syncAndGetUser(db, msg.from);
  const lang = userRow?.lang === "en" ? "en" : "fa";

  // 1. Native Telegram Reply
  if (msg.reply_to_message) {
    const anonMap = await db.prepare(
      "SELECT id, sender_id, seen FROM anon_msg_map WHERE receiver_id = ? AND receiver_msg_id = ? LIMIT 1"
    ).bind(userId, msg.reply_to_message.message_id).first();
    if (anonMap && anonMap.sender_id) {
      if (!anonMap.seen) {
        await db.prepare("UPDATE anon_msg_map SET seen = 1 WHERE id = ?").bind(anonMap.id).run().catch(() => {});
      }
      await deliverPersonalAnonCopy(db, userId, anonMap.sender_id, userId, msg, lang, true);
      return;
    }

    if (isAdmin) {
      const map = await db.prepare("SELECT user_id FROM msg_map WHERE admin_msg_id = ?").bind(msg.reply_to_message.message_id).first();
      if (map && map.user_id) {
        const res = await tg("copyMessage", {
          chat_id: map.user_id,
          from_chat_id: adminId,
          message_id: msg.message_id
        });
        await tg("sendMessage", {
          chat_id: adminId,
          text: res.ok ? "✅ پاسخ ارسال شد." : "❌ ارسال ناموفق (احتمالاً کاربر ربات را بلاک کرده).",
          reply_to_message_id: msg.message_id
        });
        return;
      }
    }
  }

  // 2. /start
  if (rawText.startsWith("/start")) {
    if (startParam.startsWith("m_")) {
      const code = startParam.slice(2).trim();
      const target = await db.prepare("SELECT * FROM users WHERE anon_code = ? LIMIT 1").bind(code).first();
      if (!target) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en" ? "❌ This anonymous link is invalid or expired." : "❌ این لینک ناشناس نامعتبر است.",
          reply_markup: mainKeyboard(lang)
        });
      }
      if (String(target.user_id) === userId) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en"
            ? "😄 That's your own anonymous link! Share it in your channel or bio so others can message you."
            : "😄 این لینک ناشناس خودته! توی کانالت یا بیوگرافیت بذار تا بقیه بهت پیام ناشناس بدن.",
          reply_markup: mainKeyboard(lang)
        });
      }
      return enterAnonTargetMode(db, userId, target, lang);
    }

    await clearUserStates(db, userId, userRow);
    await endRandomChat(db, userId, lang, false, true);

    if (startParam && TOPICS[startParam]) {
      await setSetting(db, `topic_${userId}`, startParam);
    }
    const customWelcome = await getSetting(db, "welcome_text", "");
    const topicLabel = startParam && TOPICS[startParam] ? `\n\n🏷 موضوع: <b>${TOPICS[startParam][lang]}</b>` : "";
    const defaultWelcome = lang === "en"
      ? "👋 <b>Welcome!</b>\nSend any anonymous message here — or grab <b>My Anon Link</b> for your channel, customize it in <b>⚙️ Settings</b>, start a <b>Random Chat</b>, or open the <b>Mini App</b> via the <b>Open</b> button below!"
      : "👋 <b>خوش اومدی!</b>\nهر پیام، عکس، ویس یا فایلی بفرستی به‌صورت کاملاً ناشناس ارسال می‌شه. از دکمه‌های پایین می‌تونی <b>لینک ناشناس خودت</b> رو برای کانال برداری، توی <b>⚙️ تنظیمات</b> شخصی‌سازیش کنی، <b>ارسال بدون لینک</b> بزنی، وارد <b>چت تصادفی</b> بشی یا از دکمه <b>Open</b> گوشه پایین، مینی‌اپ شیشه‌ای رو باز کنی.";

    return tg("sendMessage", {
      chat_id: userId,
      text: (customWelcome || defaultWelcome) + topicLabel,
      parse_mode: "HTML",
      reply_markup: mainKeyboard(lang)
    });
  }

  // 3. Cancel / Exit buttons
  if (
    text === normBtn("🔴 ❌ خروج از پیام ناشناس") ||
    text === normBtn("🔴 ❌ Exit Anonymous Chat") ||
    text === normBtn("🔴 ❌ انصراف") ||
    text === normBtn("🔴 ❌ Cancel") ||
    text === "/cancel"
  ) {
    await clearUserStates(db, userId, userRow);
    const activeSess = await getActiveSession(db, userId);
    if (activeSess) {
      return endRandomChat(db, userId, lang, false);
    }
    await db.prepare("DELETE FROM random_queue WHERE user_id = ?").bind(userId).run().catch(() => {});
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "✅ Returned to main menu." : "✅ به صفحه اصلی برگشتیم.",
      reply_markup: mainKeyboard(lang)
    });
  }

  // 4. Main Menu Buttons
  if (text === normBtn("⚙️ تنظیمات") || text === normBtn("⚙️ Settings") || text === "/settings") {
    await clearUserStates(db, userId, userRow);
    const p = buildSettingsPayload(userRow, lang);
    return tg("sendMessage", {
      chat_id: userId,
      text: p.text,
      parse_mode: "HTML",
      reply_markup: p.reply_markup
    });
  }

  if (text === normBtn("📥 دریافت پیام") || text === normBtn("📥 Receive Messages") || text === "/inbox") {
    await clearUserStates(db, userId, userRow);
    await deliverPendingMessages(db, userId, userRow, lang, false);
    return;
  }

  if (text === normBtn("📨 ارسال بدون لینک") || text === normBtn("📨 Send Without Link")) {
    await clearUserStates(db, userId, userRow);
    await db.prepare("UPDATE users SET input_state = 'send_no_link' WHERE user_id = ?").bind(userId).run();
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en"
        ? "📨 <b>Send Without Link</b>\n\nSend the recipient's <b>@username</b> or numeric Telegram ID:"
        : "📨 <b>ارسال پیام ناشناس بدون لینک</b>\n\nیوزرنیم (مثلاً <code>@username</code>) یا آیدی عددی کسی که می‌خوای بهش پیام بدی رو بفرست:",
      parse_mode: "HTML",
      reply_markup: cancelInputKeyboard(lang)
    });
  }

  if (
    text === normBtn("🟢 💌 لینک ناشناس من") ||
    text === normBtn("🟢 💌 My Anon Link") ||
    text === "/mylink"
  ) {
    await clearUserStates(db, userId, userRow);
    const botUsername = await getBotUsername(db);
    const code = await ensureAnonCode(db, userId, userRow);
    const myLink = botUsername ? `https://t.me/${botUsername}?start=m_${code}` : "";
    const sigLine = userRow && userRow.anon_signature ? `\n\n✍️ ${escapeHtml(userRow.anon_signature)}` : "";
    const shareText = (lang === "en"
      ? "Send me an anonymous message! 💌"
      : "هر حرفی تو دلته به‌صورت کاملاً ناشناس بهم بگو! 💌") + (userRow?.anon_signature ? "\n" + userRow.anon_signature : "");
    const shareUrl = myLink
      ? `https://t.me/share/url?url=${encodeURIComponent(myLink)}&text=${encodeURIComponent(shareText)}`
      : "";

    const msgText = lang === "en"
      ? `💌 <b>Your Personal Anonymous Link</b>\n\nPut this link in your Telegram channel, bio, or send it to friends:\n\n<code>${myLink || "Run /setup first"}</code>${sigLine}\n\n💡 Customize your name, bio, welcome text & channel in <b>⚙️ Settings</b>.`
      : `💌 <b>لینک اختصاصی پیام ناشناس تو</b>\n\nاین لینک رو توی کانال تلگرام، بیوگرافی یا برای دوستات بذار تا هر کسی خواست کاملاً ناشناس برات پیام بفرسته:\n\n<code>${myLink || "ابتدا /setup را اجرا کنید"}</code>${sigLine}\n\n💡 از بخش <b>⚙️ تنظیمات</b> می‌تونی نام، بیو، متن شروع، کانال و نحوه دریافت پیام‌هات رو شخصی‌سازی کنی.`;

    return tg("sendMessage", {
      chat_id: userId,
      text: msgText,
      parse_mode: "HTML",
      reply_markup: shareUrl
        ? {
            inline_keyboard: [
              [{ text: lang === "en" ? "📢 Create Ready Channel Post" : "📢 ساخت پست آماده برای کانال", callback_data: "post:channel" }],
              [{ text: lang === "en" ? "📤 Share to Channel / Friends" : "📤 اشتراک‌گذاری سریع", url: shareUrl }]
            ]
          }
        : mainKeyboard(lang)
    });
  }

  if (
    text === normBtn("🟠 🌐 تغییر زبان") ||
    text === normBtn("🟠 🌐 Language") ||
    text === normBtn("🌐 تغییر زبان (FA/EN)") ||
    text === normBtn("🌐 Language (FA/EN)") ||
    text === "/lang"
  ) {
    await clearUserStates(db, userId, userRow);
    const newLang = lang === "en" ? "fa" : "en";
    await db.prepare("UPDATE users SET lang = ? WHERE user_id = ?").bind(newLang, userId).run();
    const kb = await resolveContextKeyboard(db, userId, newLang);
    return tg("sendMessage", {
      chat_id: userId,
      text: newLang === "en" ? "✅ Language switched to English." : "✅ زبان ربات به فارسی تغییر کرد.",
      reply_markup: kb
    });
  }

  if (text === normBtn("⚪ 📖 راهنمای سریع") || text === normBtn("⚪ 📖 Quick Guide") || text === "/help") {
    await clearUserStates(db, userId, userRow);
    const helpText = lang === "en"
      ? "📖 <b>Quick Guide</b>\n\n• <b>🟢 My Anon Link:</b> Grab your own personal link for your channel or bio.\n• <b>⚙️ Settings:</b> Customize your anon name, bio, welcome text, channel, signature, seen notify, receive mode & link admins.\n• <b>📨 Send Without Link:</b> Message any bot member anonymously using their @username.\n• <b>🟣 Random Chat:</b> Chat 1-on-1 anonymously with ⚡ delivery reactions.\n• <b>Open (Mini App):</b> Tap the Open button next to the input bar for the Mini App, Spoiler messages & files up to 20MB."
      : "📖 <b>راهنمای سریع ربات</b>\n\n• <b>🟢 لینک ناشناس من:</b> لینک اختصاصی خودت برای کانال و بیو.\n• <b>⚙️ تنظیمات:</b> تغییر لینک، نام و بیو ناشناس، متن شروع، اعلان دیده شدن، نحوه دریافت پیام، کانال، امضا و ادمین‌های لینک.\n• <b>📨 ارسال بدون لینک:</b> ارسال پیام ناشناس به اعضای ربات فقط با یوزرنیم.\n• <b>🟣 چت تصادفی:</b> چت ناشناس دو نفره با ری‌اکشن تایید تحویل ⚡.\n• <b>دکمه Open (مینی‌اپ شیشه‌ای):</b> از گوشه پایین سمت چپ وارد مینی‌اپ شو (ارسال پیام تار Spoiler و فایل تا ۲۰ مگابایت).";

    const kb = await resolveContextKeyboard(db, userId, lang);
    return tg("sendMessage", {
      chat_id: userId,
      text: helpText,
      parse_mode: "HTML",
      reply_markup: kb
    });
  }

  // Random Chat Controls
  if (
    text === normBtn("🟣 🎲 چت تصادفی") ||
    text === normBtn("🟣 🎲 Random Chat") ||
    text === normBtn("🎲 چت تصادفی") ||
    text === normBtn("🎲 Random Chat") ||
    text === "/random"
  ) {
    if (!isAdmin && await isBlocked(db, userId)) {
      return tg("sendMessage", { chat_id: userId, text: lang === "en" ? "🚫 You are blocked." : "🚫 دسترسی شما مسدود شده است." });
    }
    return startRandomSearch(db, userId, lang);
  }

  if (
    text === normBtn("🔴 ❌ لغو انتظار") ||
    text === normBtn("🔴 ❌ Cancel Search") ||
    text === normBtn("❌ لغو انتظار") ||
    text === normBtn("❌ Cancel Search")
  ) {
    await db.prepare("DELETE FROM random_queue WHERE user_id = ?").bind(userId).run();
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "✅ Search cancelled." : "✅ از صف انتظار خارج شدی.",
      reply_markup: mainKeyboard(lang)
    });
  }

  if (
    text === normBtn("🔴 ❌ پایان چت") ||
    text === normBtn("🔴 ❌ End Chat") ||
    text === normBtn("❌ پایان چت") ||
    text === normBtn("❌ End Chat") ||
    text === "/end"
  ) {
    return endRandomChat(db, userId, lang, false);
  }

  if (
    text === normBtn("🟡 ⏭ نفر بعدی") ||
    text === normBtn("🟡 ⏭ Next Partner") ||
    text === normBtn("⏭ نفر بعدی") ||
    text === normBtn("⏭ Next Partner") ||
    text === "/next"
  ) {
    return endRandomChat(db, userId, lang, true);
  }

  if (text === normBtn("🚫 گزارش مزاحمت") || text === normBtn("🚫 Report")) {
    const session = await getActiveSession(db, userId);
    if (session) {
      const partnerId = session.user1 === userId ? session.user2 : session.user1;
      await tg("sendMessage", {
        chat_id: adminId,
        text: `🚨 <b>گزارش مزاحمت در چت تصادفی</b>\nگزارش‌دهنده: <code>${userId}</code>\nفرد گزارش‌شده: <code>${partnerId}</code>`,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "👤 کیه؟", callback_data: `who:${partnerId}` },
            { text: "🚫 بلاک", callback_data: `block:${partnerId}` }
          ]]
        }
      });
      await endRandomChat(db, userId, lang, false);
    }
    return;
  }

  // 5. Handle Active `input_state`
  if (userRow && userRow.input_state) {
    const st = userRow.input_state;
    await db.prepare("UPDATE users SET input_state = '' WHERE user_id = ?").bind(userId).run();

    if (!rawText) {
      return tg("sendMessage", {
        chat_id: userId,
        text: lang === "en" ? "⚠️ Please send plain text." : "⚠️ لطفاً فقط متن ارسال کن.",
        reply_markup: mainKeyboard(lang)
      });
    }

    const val = rawText === "-" ? "" : rawText.slice(0, 300);

    if (st === "set_name") {
      await db.prepare("UPDATE users SET anon_name = ? WHERE user_id = ?").bind(val.slice(0, 64), userId).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: val ? (lang === "en" ? "✅ Anonymous name updated!" : "✅ نام ناشناس تو ذخیره شد!") : (lang === "en" ? "✅ Reset to default name." : "✅ نام ناشناس به حالت پیش‌فرض برگشت."),
        reply_markup: mainKeyboard(lang)
      });
    }
    if (st === "set_bio") {
      await db.prepare("UPDATE users SET anon_bio = ? WHERE user_id = ?").bind(val, userId).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: val ? (lang === "en" ? "✅ Anonymous bio updated!" : "✅ بیو ناشناس تو ذخیره شد!") : (lang === "en" ? "✅ Bio cleared." : "✅ بیو ناشناس پاک شد."),
        reply_markup: mainKeyboard(lang)
      });
    }
    if (st === "set_welcome") {
      await db.prepare("UPDATE users SET anon_welcome = ? WHERE user_id = ?").bind(val, userId).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: val ? (lang === "en" ? "✅ Custom start text saved!" : "✅ متن شروع اختصاصی ذخیره شد!") : (lang === "en" ? "✅ Start text reset." : "✅ متن شروع به حالت پیش‌فرض برگشت."),
        reply_markup: mainKeyboard(lang)
      });
    }
    if (st === "set_channel") {
      if (val && !formatChannelUrl(val)) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en" ? "❌ Invalid channel format. Send @channel or https://t.me/channel" : "❌ فرمت کانال نامعتبره؛ مثل @MyChannel یا لینک https://t.me/... بفرست.",
          reply_markup: mainKeyboard(lang)
        });
      }
      await db.prepare("UPDATE users SET anon_channel = ? WHERE user_id = ?").bind(val.slice(0, 120), userId).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: val ? (lang === "en" ? "✅ Channel saved!" : "✅ کانال تو ذخیره شد!") : (lang === "en" ? "✅ Channel removed." : "✅ کانال حذف شد."),
        reply_markup: mainKeyboard(lang)
      });
    }
    if (st === "set_sig") {
      await db.prepare("UPDATE users SET anon_signature = ? WHERE user_id = ?").bind(val.slice(0, 120), userId).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: val ? (lang === "en" ? "✅ Signature saved!" : "✅ امضای پیام‌ها ذخیره شد!") : (lang === "en" ? "✅ Signature removed." : "✅ امضای پیام‌ها حذف شد."),
        reply_markup: mainKeyboard(lang)
      });
    }

    if (st === "send_no_link" || st === "add_link_admin") {
      const found = await lookupUserByQuery(db, rawText);
      if (!found) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en"
            ? "😕 Unfortunately, this user hasn't joined the bot yet.\nReturned to the main menu."
            : "متأسفانه این کاربر عضو ربات نیست 😕\nبه صفحه اصلی برگشتیم.",
          reply_markup: mainKeyboard(lang)
        });
      }
      if (String(found.user_id) === userId) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en" ? "😄 You can't select yourself!" : "😄 نمی‌تونی خودت رو انتخاب کنی!",
          reply_markup: mainKeyboard(lang)
        });
      }

      if (st === "send_no_link") {
        return enterAnonTargetMode(db, userId, found, lang);
      }

      const cnt = await db.prepare("SELECT COUNT(*) as c FROM link_admins WHERE owner_id = ?").bind(userId).first();
      if ((cnt?.c || 0) >= MAX_LINK_ADMINS) {
        return tg("sendMessage", {
          chat_id: userId,
          text: lang === "en" ? `⚠️ Max ${MAX_LINK_ADMINS} link admins allowed.` : `⚠️ حداکثر ${MAX_LINK_ADMINS} ادمین می‌تونی برای لینکت اضافه کنی.`,
          reply_markup: mainKeyboard(lang)
        });
      }
      await db.prepare("INSERT OR REPLACE INTO link_admins (owner_id, admin_user_id, created_at) VALUES (?, ?, ?)")
        .bind(userId, String(found.user_id), Date.now()).run();
      return tg("sendMessage", {
        chat_id: userId,
        text: lang === "en"
          ? `✅ <b>${escapeHtml(found.first_name || found.user_id)}</b> added as a Link Admin!`
          : `✅ <b>${escapeHtml(found.first_name || found.user_id)}</b> به عنوان ادمین لینک تو اضافه شد!`,
        parse_mode: "HTML",
        reply_markup: mainKeyboard(lang)
      });
    }
  }

  // 6. Active Inline Reply Target
  if (userRow && userRow.reply_target) {
    const rTarget = String(userRow.reply_target);
    await db.prepare("UPDATE users SET reply_target = '' WHERE user_id = ?").bind(userId).run();
    await deliverPersonalAnonCopy(db, userId, rTarget, userId, msg, lang, true);
    await tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "Back to main menu." : "به منوی اصلی برگشتی.",
      reply_markup: mainKeyboard(lang)
    });
    return;
  }

  // 7. Active Personal Anonymous Target
  if (userRow && userRow.anon_target) {
    if (!isAdmin && await isBlocked(db, userId)) {
      return tg("sendMessage", { chat_id: userId, text: lang === "en" ? "🚫 You are blocked." : "🚫 دسترسی شما مسدود شده است." });
    }
    if (isRateLimited(userId, 1500)) {
      return tg("sendMessage", {
        chat_id: userId,
        text: lang === "en" ? "⏳ Please wait a moment." : "⏳ لطفاً کمی صبر کن و بعد پیام بعدی رو بفرست."
      });
    }
    await deliverPersonalAnonCopy(db, userId, String(userRow.anon_target), userId, msg, lang, false);
    return;
  }

  // 8. Active Random Chat Session
  const activeSession = await getActiveSession(db, userId);
  if (activeSession) {
    return relayRandomMessage(db, activeSession, userId, msg, lang);
  }

  // 9. Default: Anonymous message to Bot Owner (Admin)
  if (isAdmin) return;

  if (await isBlocked(db, userId)) {
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "🚫 You are blocked from sending messages." : "🚫 امکان ارسال پیام برای شما مسدود شده است."
    });
  }

  const paused = await getSetting(db, "paused", "0");
  if (paused === "1") {
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "⏸ Receiving messages is temporarily paused." : "⏸ دریافت پیام موقتاً متوقف شده است."
    });
  }

  if (isRateLimited(userId, 1500)) {
    return tg("sendMessage", {
      chat_id: userId,
      text: lang === "en" ? "⏳ Please wait a moment before sending another message." : "⏳ لطفاً کمی صبر کن و بعد پیام بعدی رو بفرست."
    });
  }

  const topicKey = await getSetting(db, `topic_${userId}`, "");
  const topicBadge = topicKey && TOPICS[topicKey] ? ` [${TOPICS[topicKey].fa}]` : "";

  const sent = await tg("copyMessage", {
    chat_id: adminId,
    from_chat_id: userId,
    message_id: msg.message_id,
    reply_markup: {
      inline_keyboard: [[
        { text: `👤 کیه؟${topicBadge}`, callback_data: `who:${userId}` },
        { text: "🚫 بلاک", callback_data: `block:${userId}` }
      ]]
    }
  });

  if (sent.ok && sent.result && sent.result.message_id) {
    await db.prepare("INSERT OR REPLACE INTO msg_map (admin_msg_id, user_id, created_at) VALUES (?, ?, ?)")
      .bind(sent.result.message_id, userId, Date.now()).run();
  }

  const autoReply = await getSetting(db, "auto_reply", "");
  await tg("sendMessage", {
    chat_id: userId,
    text: autoReply || (lang === "en" ? "✅ Sent anonymously!" : "✅ پیامت به‌صورت ناشناس ارسال شد!")
  });
}

// ---
// API Endpoints for Mini App (Fully Guarded with Try/Catch)
// ---
function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function handleApi(request, url, env) {
  try {
    const db = env.DB;
    if (!db) return jsonRes({ ok: false, error: "دیتابیس D1 با نام DB متصل نیست (Bindings را چک کنید)." }, 500);
    if (request.method !== "POST") return jsonRes({ ok: false, error: "Method not allowed" }, 405);

    await initDB(db);
    const adminId = CLEAN_ADMIN();
    const path = url.pathname;

    // Direct Story Card PNG delivery to user's own Telegram chat (works 100% on Mobile WebView)
    if (path === "/api/user/send-card") {
      const form = await request.formData();
      const initData = form.get("initData") || "";
      const user = await verifyInitData(initData);
      if (!user) return jsonRes({ ok: false, error: "دسترسی غیرمجاز؛ لطفاً از دکمه Open داخل تلگرام باز کنید." }, 401);

      const userId = String(user.id);
      if (isRateLimited("card_" + userId, 4000)) {
        return jsonRes({ ok: false, error: "لطفاً چند ثانیه صبر کنید." }, 429);
      }
      const file = form.get("file");
      if (!file || typeof file === "string") return jsonRes({ ok: false, error: "تصویر کارت نامعتبر است." }, 400);
      if (file.size > 10 * 1024 * 1024) return jsonRes({ ok: false, error: "حجم تصویر بیش از حد مجاز است." }, 400);

      const uRow = await getUserRow(db, userId);
      const lang = uRow?.lang === "en" ? "en" : "fa";
      const botInfo = await getBotInfo(db);
      const codeVal = await ensureAnonCode(db, userId, uRow);
      const myLink = botInfo.username ? `https://t.me/${botInfo.username}?start=m_${codeVal}` : "";

      const fd = new FormData();
      fd.append("chat_id", userId);
      fd.append("photo", file, "anonymous-card.png");
      fd.append("caption", lang === "en"
        ? `🎨 <b>Your Anonymous Story Card is ready!</b>\nSave it to your gallery or share it in your channel/story.\n\n🔗 <code>${myLink}</code>`
        : `🎨 <b>کارت اختصاصی تو آماده شد!</b>\nمی‌تونی همینجا ذخیره‌اش کنی یا مستقیم برای استوری و کانالت استفاده کنی.\n\n🔗 <code>${myLink}</code>`
      );
      fd.append("parse_mode", "HTML");
      if (myLink) {
        fd.append("reply_markup", JSON.stringify({
          inline_keyboard: [[
            { text: lang === "en" ? "💌 Send Anonymous Message" : "💌 ارسال پیام ناشناس", url: myLink }
          ]]
        }));
      }

      const sent = await tgForm("sendPhoto", fd);
      if (!sent.ok) return jsonRes({ ok: false, error: sent.description || "خطا در ارسال کارت به تلگرام" }, 400);
      return jsonRes({ ok: true });
    }

    // Multipart file upload
    if (path === "/api/send-media") {
      const form = await request.formData();
      const initData = form.get("initData") || "";
      const user = await verifyInitData(initData);
      if (!user) return jsonRes({ ok: false, error: "دسترسی غیرمجاز؛ لطفاً از دکمه Open داخل تلگرام باز کنید." }, 401);

      const userId = String(user.id);
      const isAdmin = userId === adminId;
      if (!isAdmin && await isBlocked(db, userId)) return jsonRes({ ok: false, error: "دسترسی مسدود است." }, 403);

      const uRow = await getUserRow(db, userId);
      const personalTarget = (!isAdmin && uRow && uRow.anon_target) ? String(uRow.anon_target) : "";
      if (!isAdmin && !personalTarget && (await getSetting(db, "paused", "0")) === "1") {
        return jsonRes({ ok: false, error: "دریافت پیام موقتاً متوقف است." }, 403);
      }

      let recvRow = null;
      if (personalTarget) {
        if (await isUserBlockedBy(db, personalTarget, userId)) {
          return jsonRes({ ok: false, error: "امکان ارسال پیام به این کاربر برای شما مسدود است." }, 403);
        }
        recvRow = await getUserRow(db, personalTarget);
        if (recvRow?.receive_mode === "paused") {
          return jsonRes({ ok: false, error: "این کاربر دریافت پیام را موقتاً متوقف کرده است." }, 403);
        }
        if (recvRow?.receive_mode === "text_only") {
          return jsonRes({ ok: false, error: "این کاربر فقط پیام متنی قبول می‌کند." }, 403);
        }
        if (recvRow?.receive_mode === "queue") {
          return jsonRes({ ok: false, error: "این کاربر دریافت دستی (صف) را فعال کرده؛ لطفاً عکس یا فایل را مستقیم در چت ربات ارسال کنید تا در صف قرار بگیرد." }, 400);
        }
      }

      const file = form.get("file");
      const caption = (form.get("caption") || "").trim();
      const spoiler = form.get("spoiler") === "1";
      const targetUserId = isAdmin ? String(form.get("targetUserId") || "").trim() : "";

      if (!file || typeof file === "string") return jsonRes({ ok: false, error: "فایلی انتخاب نشده." }, 400);
      if (file.size > 20 * 1024 * 1024) {
        return jsonRes({ ok: false, error: "حجم فایل بیش از ۲۰ مگابایت است. لطفاً مستقیم از داخل چت ربات تلگرام ارسال کنید." }, 400);
      }

      const destChatId = isAdmin && targetUserId ? targetUserId : (personalTarget || adminId);

      const mime = file.type || "";
      let method = "sendDocument";
      let field = "document";
      if (mime.startsWith("image/") && !mime.includes("gif")) {
        method = "sendPhoto";
        field = "photo";
      } else if (mime.startsWith("video/")) {
        method = "sendVideo";
        field = "video";
      } else if (mime.startsWith("audio/ogg")) {
        method = "sendVoice";
        field = "voice";
      }

      let anonMapId = 0;
      if (personalTarget) {
        const ins = await db.prepare(
          "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
        ).bind(personalTarget, userId, Date.now()).run();
        anonMapId = ins.meta ? ins.meta.last_row_id : 0;
      }

      const fd = new FormData();
      fd.append("chat_id", destChatId);
      fd.append(field, file, file.name || "file");
      if (caption) {
        fd.append("caption", spoiler ? `<tg-spoiler>${escapeHtml(caption)}</tg-spoiler>` : escapeHtml(caption));
        fd.append("parse_mode", "HTML");
      }
      if (spoiler && (method === "sendPhoto" || method === "sendVideo")) {
        fd.append("has_spoiler", "true");
      }
      if (personalTarget) {
        const recvLang = recvRow?.lang === "en" ? "en" : "fa";
        const seenOn = recvRow && recvRow.seen_notify === 0 ? false : true;
        fd.append("reply_markup", JSON.stringify(buildAnonButtons(anonMapId, recvLang, seenOn)));
      } else if (!isAdmin) {
        fd.append("reply_markup", JSON.stringify({
          inline_keyboard: [[
            { text: "👤 کیه؟", callback_data: `who:${userId}` },
            { text: "🚫 بلاک", callback_data: `block:${userId}` }
          ]]
        }));
      }

      const sent = await tgForm(method, fd);
      if (!sent.ok) {
        if (anonMapId) await db.prepare("DELETE FROM anon_msg_map WHERE id = ?").bind(anonMapId).run().catch(() => {});
        return jsonRes({ ok: false, error: sent.description || "خطا در ارسال فایل" }, 400);
      }

      if (personalTarget && anonMapId && sent.result?.message_id) {
        await db.batch([
          db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?").bind(sent.result.message_id, anonMapId),
          db.prepare("UPDATE users SET sent_count = COALESCE(sent_count, 0) + 1 WHERE user_id = ?").bind(userId),
          db.prepare("UPDATE users SET recv_count = COALESCE(recv_count, 0) + 1 WHERE user_id = ?").bind(personalTarget)
        ]).catch(() => {});
        // Forward media copy to Link Admins (if owner has any)
        try {
          const adminsRes = await db.prepare(
            "SELECT admin_user_id FROM link_admins WHERE owner_id = ? LIMIT ?"
          ).bind(personalTarget, MAX_LINK_ADMINS).all();
          for (const a of (adminsRes.results || [])) {
            const aid = String(a.admin_user_id);
            if (aid === personalTarget || aid === userId) continue;
            const aIns = await db.prepare(
              "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
            ).bind(aid, userId, Date.now()).run();
            const aMapId = aIns.meta ? aIns.meta.last_row_id : 0;
            const aSent = await tg("copyMessage", {
              chat_id: aid,
              from_chat_id: personalTarget,
              message_id: sent.result.message_id,
              reply_markup: {
                inline_keyboard: [[
                  { text: "↩️ پاسخ (ادمین لینک)", callback_data: `ar:${aMapId}` }
                ]]
              }
            });
            if (aSent?.ok && aSent.result?.message_id && aMapId) {
              await db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?")
                .bind(aSent.result.message_id, aMapId).run().catch(() => {});
            }
          }
        } catch {}
      } else if (!isAdmin && sent.result?.message_id) {
        await db.prepare("INSERT OR REPLACE INTO msg_map (admin_msg_id, user_id, created_at) VALUES (?, ?, ?)")
          .bind(sent.result.message_id, userId, Date.now()).run();
      }
      return jsonRes({ ok: true });
    }

    let body = {};
    try {
      body = await request.json();
    } catch {
      return jsonRes({ ok: false, error: "Invalid JSON" }, 400);
    }

    const user = await verifyInitData(body.initData || "");
    if (!user) return jsonRes({ ok: false, error: "دسترسی غیرمجاز؛ لطفاً از دکمه Open داخل تلگرام باز کنید (یا BOT_TOKEN را چک کنید)." }, 401);

    const userId = String(user.id);
    const isAdmin = userId === adminId;
    const uRow = await syncAndGetUser(db, user);

    if (path === "/api/bootstrap") {
      const lang = uRow?.lang === "en" ? "en" : "fa";
      const paused = (await getSetting(db, "paused", "0")) === "1";
      const randomEnabled = (await getSetting(db, "random_enabled", "1")) !== "0";
      const botInfo = await getBotInfo(db);
      const botUsername = botInfo.username;
      const botName = botInfo.name;
      const anonCode = await ensureAnonCode(db, userId, uRow);

      const safeCount = async (sql, bindVal = null) => {
        try {
          const stmt = bindVal !== null ? db.prepare(sql).bind(bindVal) : db.prepare(sql);
          const r = await stmt.first();
          return r?.c || 0;
        } catch { return 0; }
      };

      const [pendingCount, myBlockedCount, linkAdmins] = await Promise.all([
        safeCount("SELECT COUNT(*) as c FROM pending_anon_msgs WHERE receiver_id = ? AND delivered = 0", userId),
        safeCount("SELECT COUNT(*) as c FROM user_blocks WHERE blocker_id = ?", userId),
        getLinkAdmins(db, userId)
      ]);

      let anonTargetName = "";
      if (uRow && uRow.anon_target) {
        const tRow = await getUserRow(db, uRow.anon_target);
        anonTargetName = tRow?.anon_name || tRow?.first_name || "کاربر";
      }

      const data = {
        ok: true,
        isAdmin,
        lang,
        paused,
        randomEnabled,
        botUsername,
        botName,
        maxLinkAdmins: MAX_LINK_ADMINS,
        user: {
          id: userId,
          name: user.first_name || "User",
          anonCode,
          anonTarget: uRow?.anon_target || "",
          anonTargetName,
          settings: {
            anonName: uRow?.anon_name || "",
            anonBio: uRow?.anon_bio || "",
            anonWelcome: uRow?.anon_welcome || "",
            seenNotify: uRow && uRow.seen_notify === 0 ? false : true,
            receiveMode: uRow?.receive_mode || "instant",
            anonChannel: uRow?.anon_channel || "",
            anonSignature: uRow?.anon_signature || ""
          },
          stats: {
            recv: uRow?.recv_count || 0,
            sent: uRow?.sent_count || 0,
            pending: pendingCount,
            blocked: myBlockedCount
          },
          linkAdmins
        }
      };

      if (isAdmin) {
        const [usersCount, blocksCount, queueCount, activeRandomCount, autoReply, welcomeText, usersRes, blocksRes] = await Promise.all([
          safeCount("SELECT COUNT(*) as c FROM users"),
          safeCount("SELECT COUNT(*) as c FROM blocks"),
          safeCount("SELECT COUNT(*) as c FROM random_queue"),
          safeCount("SELECT COUNT(*) as c FROM random_sessions WHERE active = 1"),
          getSetting(db, "auto_reply", ""),
          getSetting(db, "welcome_text", ""),
          db.prepare("SELECT user_id, first_name, username, lang FROM users ORDER BY created_at DESC LIMIT 150").all().catch(() => ({ results: [] })),
          db.prepare("SELECT user_id FROM blocks ORDER BY blocked_at DESC LIMIT 150").all().catch(() => ({ results: [] }))
        ]);

        data.admin = {
          botUsername,
          stats: {
            users: usersCount,
            blocks: blocksCount,
            queue: queueCount,
            activeRandom: activeRandomCount
          },
          autoReply,
          welcomeText,
          users: usersRes.results || [],
          blocks: (blocksRes.results || []).map(b => b.user_id)
        };
      }
      return jsonRes(data);
    }

    if (path === "/api/lang") {
      const newLang = body.lang === "en" ? "en" : "fa";
      await db.prepare("UPDATE users SET lang = ? WHERE user_id = ?").bind(newLang, userId).run();
      return jsonRes({ ok: true, lang: newLang });
    }

    if (path === "/api/clear-target") {
      await clearUserStates(db, userId, uRow);
      return jsonRes({ ok: true });
    }

    // --- User Settings & Tools APIs (for Mini App) ---
    if (path === "/api/user/settings") {
      const anonName = String(body.anonName || "").trim().slice(0, 64);
      const anonBio = String(body.anonBio || "").trim().slice(0, 300);
      const anonWelcome = String(body.anonWelcome || "").trim().slice(0, 300);
      const anonChannel = String(body.anonChannel || "").trim().slice(0, 120);
      const anonSignature = String(body.anonSignature || "").trim().slice(0, 120);
      const seenNotify = body.seenNotify === false ? 0 : 1;
      const receiveMode = ["instant", "queue", "text_only", "paused"].includes(body.receiveMode) ? body.receiveMode : "instant";

      if (anonChannel && !formatChannelUrl(anonChannel)) {
        return jsonRes({ ok: false, error: "فرمت کانال نامعتبر است (مثلاً @MyChannel یا لینک تلگرام)." }, 400);
      }

      await db.prepare(
        `UPDATE users
         SET anon_name = ?, anon_bio = ?, anon_welcome = ?, seen_notify = ?, receive_mode = ?, anon_channel = ?, anon_signature = ?
         WHERE user_id = ?`
      ).bind(anonName, anonBio, anonWelcome, seenNotify, receiveMode, anonChannel, anonSignature, userId).run();

      return jsonRes({ ok: true });
    }

    if (path === "/api/user/regen-link") {
      const newCode = genAnonCode();
      await db.prepare("UPDATE users SET anon_code = ? WHERE user_id = ?").bind(newCode, userId).run();
      return jsonRes({ ok: true, anonCode: newCode });
    }

    if (path === "/api/user/unblock-all") {
      const del = await db.prepare("DELETE FROM user_blocks WHERE blocker_id = ?").bind(userId).run();
      const count = del.meta ? del.meta.changes : 0;
      return jsonRes({ ok: true, count });
    }

    if (path === "/api/user/find-target") {
      const found = await lookupUserByQuery(db, body.query || "");
      if (!found) {
        return jsonRes({ ok: false, error: "متأسفانه این کاربر عضو ربات نیست 😕" }, 404);
      }
      if (String(found.user_id) === userId) {
        return jsonRes({ ok: false, error: "نمی‌تونی به خودت پیام ناشناس بفرستی!" }, 400);
      }
      await db.prepare("UPDATE users SET anon_target = ?, reply_target = '', input_state = '' WHERE user_id = ?")
        .bind(String(found.user_id), userId).run();
      return jsonRes({
        ok: true,
        targetId: String(found.user_id),
        targetName: found.anon_name || found.first_name || "کاربر"
      });
    }

    if (path === "/api/user/link-admin") {
      if (body.action === "remove") {
        const aid = String(body.adminId || "").trim();
        if (aid) {
          await db.prepare("DELETE FROM link_admins WHERE owner_id = ? AND admin_user_id = ?").bind(userId, aid).run();
        }
        const admins = await getLinkAdmins(db, userId);
        return jsonRes({ ok: true, linkAdmins: admins });
      }
      const found = await lookupUserByQuery(db, body.query || "");
      if (!found) {
        return jsonRes({ ok: false, error: "این کاربر هنوز عضو ربات نشده است 😕" }, 404);
      }
      if (String(found.user_id) === userId) {
        return jsonRes({ ok: false, error: "خودت مالک لینک هستی!" }, 400);
      }
      const existingAdmins = await getLinkAdmins(db, userId);
      if (existingAdmins.length >= MAX_LINK_ADMINS) {
        return jsonRes({ ok: false, error: `حداکثر ${MAX_LINK_ADMINS} ادمین مجاز است.` }, 400);
      }
      await db.prepare("INSERT OR REPLACE INTO link_admins (owner_id, admin_user_id, created_at) VALUES (?, ?, ?)")
        .bind(userId, String(found.user_id), Date.now()).run();
      const updated = await getLinkAdmins(db, userId);
      return jsonRes({ ok: true, linkAdmins: updated });
    }

    if (path === "/api/user/receive-pending") {
      const lang = uRow?.lang === "en" ? "en" : "fa";
      const delivered = await deliverPendingMessages(db, userId, uRow, lang, true);
      return jsonRes({ ok: true, delivered });
    }

    if (path === "/api/send") {
      if (!isAdmin && await isBlocked(db, userId)) return jsonRes({ ok: false, error: "دسترسی شما مسدود شده است." }, 403);
      if (!isAdmin && isRateLimited(userId, 1500)) return jsonRes({ ok: false, error: "لطفاً کمی صبر کنید." }, 429);

      const text = (body.text || "").trim();
      if (!text) return jsonRes({ ok: false, error: "متن پیام خالی است." }, 400);
      const spoiler = !!body.spoiler;
      const formatted = spoiler ? `<tg-spoiler>${escapeHtml(text)}</tg-spoiler>` : escapeHtml(text);

      const personalTarget = (!isAdmin && uRow && uRow.anon_target) ? String(uRow.anon_target) : "";
      if (personalTarget) {
        if (await isUserBlockedBy(db, personalTarget, userId)) {
          return jsonRes({ ok: false, error: "امکان ارسال پیام به این کاربر برای شما مسدود است." }, 403);
        }
        const recvRow = await getUserRow(db, personalTarget);
        const recvLang = recvRow?.lang === "en" ? "en" : "fa";
        const recvMode = recvRow?.receive_mode || "instant";
        const seenOn = recvRow && recvRow.seen_notify === 0 ? false : true;

        if (recvMode === "paused") {
          return jsonRes({ ok: false, error: "این کاربر دریافت پیام را موقتاً متوقف کرده است." }, 403);
        }

        if (recvMode === "queue") {
          await db.prepare(
            `INSERT INTO pending_anon_msgs (receiver_id, sender_id, from_chat_id, message_id, text_html, delivered, created_at)
             VALUES (?, ?, '', 0, ?, 0, ?)`
          ).bind(personalTarget, userId, formatted, Date.now()).run();
          await db.batch([
            db.prepare("UPDATE users SET sent_count = COALESCE(sent_count, 0) + 1 WHERE user_id = ?").bind(userId),
            db.prepare("UPDATE users SET recv_count = COALESCE(recv_count, 0) + 1 WHERE user_id = ?").bind(personalTarget)
          ]).catch(() => {});
          await tg("sendMessage", {
            chat_id: personalTarget,
            text: recvLang === "en"
              ? "📩 <b>You have a new anonymous message!</b> Tap <b>📥 Receive Messages</b> to open it."
              : "📩 <b>یک پیام ناشناس جدید داری!</b> برای دیدنش دکمه <b>📥 دریافت پیام</b> رو بزن.",
            parse_mode: "HTML"
          });
          return jsonRes({ ok: true });
        }

        const ins = await db.prepare(
          "INSERT INTO anon_msg_map (receiver_id, receiver_msg_id, sender_id, seen, created_at) VALUES (?, 0, ?, 0, ?)"
        ).bind(personalTarget, userId, Date.now()).run();
        const mapId = ins.meta ? ins.meta.last_row_id : 0;

        const sent = await tg("sendMessage", {
          chat_id: personalTarget,
          text: formatted,
          parse_mode: "HTML",
          reply_markup: buildAnonButtons(mapId, recvLang, seenOn)
        });
        if (!sent.ok) {
          if (mapId) await db.prepare("DELETE FROM anon_msg_map WHERE id = ?").bind(mapId).run().catch(() => {});
          return jsonRes({ ok: false, error: sent.description || "خطا در ارسال پیام" }, 500);
        }
        if (mapId && sent.result?.message_id) {
          await db.batch([
            db.prepare("UPDATE anon_msg_map SET receiver_msg_id = ? WHERE id = ?").bind(sent.result.message_id, mapId),
            db.prepare("UPDATE users SET sent_count = COALESCE(sent_count, 0) + 1 WHERE user_id = ?").bind(userId),
            db.prepare("UPDATE users SET recv_count = COALESCE(recv_count, 0) + 1 WHERE user_id = ?").bind(personalTarget)
          ]).catch(() => {});
        }
        await forwardTextToLinkAdmins(db, personalTarget, userId, formatted);
        return jsonRes({ ok: true });
      }

      if (!isAdmin && (await getSetting(db, "paused", "0")) === "1") {
        return jsonRes({ ok: false, error: "دریافت پیام موقتاً متوقف است." }, 403);
      }

      const sent = await tg("sendMessage", {
        chat_id: adminId,
        text: formatted,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[
            { text: "👤 کیه؟", callback_data: `who:${userId}` },
            { text: "🚫 بلاک", callback_data: `block:${userId}` }
          ]]
        }
      });

      if (!sent.ok) return jsonRes({ ok: false, error: sent.description || "خطا در ارسال پیام" }, 500);
      if (sent.result?.message_id) {
        await db.prepare("INSERT OR REPLACE INTO msg_map (admin_msg_id, user_id, created_at) VALUES (?, ?, ?)")
          .bind(sent.result.message_id, userId, Date.now()).run();
      }
      return jsonRes({ ok: true });
    }

    if (path === "/api/start-random") {
      const lang = uRow?.lang === "en" ? "en" : "fa";
      await startRandomSearch(db, userId, lang);
      return jsonRes({ ok: true });
    }

    // Admin-only endpoints
    if (!isAdmin) return jsonRes({ ok: false, error: "Forbidden" }, 403);

    if (path === "/api/admin/settings") {
      if (typeof body.paused === "boolean") await setSetting(db, "paused", body.paused ? "1" : "0");
      if (typeof body.randomEnabled === "boolean") await setSetting(db, "random_enabled", body.randomEnabled ? "1" : "0");
      if (typeof body.autoReply === "string") await setSetting(db, "auto_reply", body.autoReply.trim());
      if (typeof body.welcomeText === "string") await setSetting(db, "welcome_text", body.welcomeText.trim());
      return jsonRes({ ok: true });
    }

    if (path === "/api/admin/block") {
      const uid = String(body.userId || "").trim();
      if (!uid) return jsonRes({ ok: false, error: "آیدی نامعتبر" }, 400);
      if (body.action === "unblock") {
        await db.prepare("DELETE FROM blocks WHERE user_id = ?").bind(uid).run();
      } else {
        await db.prepare("INSERT OR REPLACE INTO blocks (user_id, blocked_at) VALUES (?, ?)").bind(uid, Date.now()).run();
      }
      return jsonRes({ ok: true });
    }

    if (path === "/api/admin/reply") {
      const uid = String(body.userId || "").trim();
      const text = (body.text || "").trim();
      if (!uid || !text) return jsonRes({ ok: false, error: "آیدی و متن الزامی است." }, 400);
      const res = await tg("sendMessage", { chat_id: uid, text });
      return jsonRes(res.ok ? { ok: true } : { ok: false, error: res.description || "ارسال ناموفق بود." });
    }

    if (path === "/api/admin/broadcast") {
      const text = (body.text || "").trim();
      if (!text) return jsonRes({ ok: false, error: "متن پیام همگانی خالی است." }, 400);
      const offset = Math.max(0, Number(body.offset || 0));
      const chunkSize = 25;
      const [totalRow, rows] = await Promise.all([
        db.prepare("SELECT COUNT(*) as c FROM users WHERE user_id != ?").bind(adminId).first(),
        db.prepare("SELECT user_id FROM users WHERE user_id != ? ORDER BY created_at ASC LIMIT ? OFFSET ?")
          .bind(adminId, chunkSize, offset).all()
      ]);
      const list = rows.results || [];
      const total = totalRow?.c || 0;
      let sent = 0, failed = 0;
      for (const r of list) {
        const res = await tg("sendMessage", { chat_id: r.user_id, text });
        if (res.ok) sent++; else failed++;
      }
      const nextOffset = offset + list.length;
      const done = list.length < chunkSize || nextOffset >= total;
      return jsonRes({ ok: true, sent, failed, nextOffset, total, done });
    }

    if (path === "/api/admin/random-logs") {
      const uid = String(body.userId || "").trim();
      if (!uid) return jsonRes({ ok: false, error: "کاربر انتخاب نشده" }, 400);
      const rows = await db.prepare(
        `SELECT id, session_id, sender_id, receiver_id, msg_type, content, file_id, created_at
         FROM random_messages
         WHERE sender_id = ? OR receiver_id = ?
         ORDER BY id DESC LIMIT 80`
      ).bind(uid, uid).all();
      return jsonRes({ ok: true, messages: (rows.results || []).reverse() });
    }

    if (path === "/api/admin/send-logged-media") {
      const { msgType, fileId, caption } = body;
      if (!fileId) return jsonRes({ ok: false, error: "فایل نامعتبر" }, 400);
      const map = {
        photo: ["sendPhoto", "photo"],
        voice: ["sendVoice", "voice"],
        video: ["sendVideo", "video"],
        video_note: ["sendVideoNote", "video_note"],
        sticker: ["sendSticker", "sticker"],
        animation: ["sendAnimation", "animation"],
        document: ["sendDocument", "document"],
        audio: ["sendAudio", "audio"]
      };
      const [method, field] = map[msgType] || ["sendDocument", "document"];
      const payload = { chat_id: adminId, [field]: fileId };
      if (caption && method !== "sendSticker" && method !== "sendVideoNote") payload.caption = caption;
      const res = await tg(method, payload);
      return jsonRes(res.ok ? { ok: true } : { ok: false, error: res.description || "خطا در ارسال فایل به تلگرام" });
    }

    return jsonRes({ ok: false, error: "Not found" }, 404);
  } catch (err) {
    return jsonRes({ ok: false, error: "خطای سرور: " + (err && err.message ? err.message : String(err)) }, 500);
  }
}

// ---
// ---
const MINI_APP_HTML = `<!DOCTYPE html>
<html lang="fa" dir="rtl" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>ناشناس | anony</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;500;600;700;800&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<style>
  :root[data-theme="dark"] {
    --bg: #050812;
    --orb1: rgba(56, 189, 248, 0.16);
    --orb2: rgba(124, 58, 237, 0.17);
    --orb3: rgba(59, 130, 246, 0.10);
    --card: linear-gradient(160deg, rgba(19, 27, 46, 0.78), rgba(11, 16, 29, 0.72));
    --card-solid: #0f1629;
    --card-border: rgba(255, 255, 255, 0.09);
    --card-border-hi: rgba(255, 255, 255, 0.15);
    --specular: inset 0 1px 0 rgba(255, 255, 255, 0.11);
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
    --text: #f8fafc;
    --muted: #94a3b8;
    --input: rgba(6, 10, 20, 0.76);
    --input-border: rgba(255, 255, 255, 0.08);
    --input-focus: rgba(56, 189, 248, 0.55);
    --pill-bg: rgba(255, 255, 255, 0.06);
    --pill-hover: rgba(255, 255, 255, 0.11);
    --accent1: #38bdf8;
    --accent2: #6366f1;
    --accent3: #8b5cf6;
    --grad: linear-gradient(135deg, #38bdf8 0%, #6366f1 55%, #8b5cf6 100%);
    --hero-bg: linear-gradient(135deg, rgba(56, 189, 248, 0.24) 0%, rgba(99, 102, 241, 0.28) 55%, rgba(139, 92, 246, 0.24) 100%);
    --hero-border: rgba(99, 102, 241, 0.38);
    --accent-txt: #ffffff;
    --accent-glow: 0 8px 24px rgba(99, 102, 241, 0.34);
    --danger: #f87171;
    --danger-bg: linear-gradient(160deg, rgba(45, 16, 26, 0.55), rgba(20, 10, 18, 0.65));
    --danger-border: rgba(248, 113, 113, 0.30);
    --dock-bg: rgba(11, 16, 30, 0.86);
    --toast-bg: rgba(15, 23, 42, 0.94);
    --toast-border: rgba(255, 255, 255, 0.14);
  }
  :root[data-theme="light"] {
    --bg: #eef2f9;
    --orb1: rgba(56, 189, 248, 0.20);
    --orb2: rgba(139, 92, 246, 0.18);
    --orb3: rgba(99, 102, 241, 0.12);
    --card: linear-gradient(160deg, rgba(255, 255, 255, 0.86), rgba(244, 247, 253, 0.78));
    --card-solid: #ffffff;
    --card-border: rgba(15, 23, 42, 0.08);
    --card-border-hi: rgba(15, 23, 42, 0.14);
    --specular: inset 0 1px 0 rgba(255, 255, 255, 0.95);
    --shadow: 0 10px 26px rgba(15, 23, 42, 0.07);
    --text: #0f172a;
    --muted: #64748b;
    --input: rgba(235, 240, 249, 0.82);
    --input-border: rgba(15, 23, 42, 0.08);
    --input-focus: rgba(59, 130, 246, 0.48);
    --pill-bg: rgba(15, 23, 42, 0.05);
    --pill-hover: rgba(15, 23, 42, 0.09);
    --accent1: #0ea5e9;
    --accent2: #4f46e5;
    --accent3: #7c3aed;
    --grad: linear-gradient(135deg, #0ea5e9 0%, #4f46e5 55%, #7c3aed 100%);
    --hero-bg: linear-gradient(135deg, rgba(14, 165, 233, 0.16) 0%, rgba(79, 70, 229, 0.18) 55%, rgba(124, 58, 237, 0.16) 100%);
    --hero-border: rgba(79, 70, 229, 0.28);
    --accent-txt: #ffffff;
    --accent-glow: 0 8px 20px rgba(79, 70, 229, 0.25);
    --danger: #dc2626;
    --danger-bg: linear-gradient(160deg, rgba(254, 242, 242, 0.88), rgba(254, 226, 226, 0.65));
    --danger-border: rgba(220, 38, 38, 0.26);
    --dock-bg: rgba(255, 255, 255, 0.90);
    --toast-bg: rgba(15, 23, 42, 0.92);
    --toast-border: rgba(255, 255, 255, 0.16);
  }

  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }

  body {
    margin: 0;
    padding: 14px 16px 0;
    min-height: 100vh;
    font-family: 'Vazirmatn', system-ui, -apple-system, sans-serif;
    background-color: var(--bg);
    color: var(--text);
    overflow-x: hidden;
    position: relative;
    transition: background-color 0.25s ease, color 0.25s ease;
  }

  .bg-canvas { position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; }
  .orb { position: absolute; border-radius: 50%; filter: blur(72px); will-change: transform; opacity: 0.9; }
  .orb-1 { width: 260px; height: 260px; top: -80px; right: -60px; background: var(--orb1); animation: drift1 18s ease-in-out infinite alternate; }
  .orb-2 { width: 280px; height: 280px; bottom: -80px; left: -70px; background: var(--orb2); animation: drift2 22s ease-in-out infinite alternate; }
  .orb-3 { width: 200px; height: 200px; top: 44%; right: 52%; background: var(--orb3); animation: drift3 20s ease-in-out infinite alternate; }
  @keyframes drift1 { 0% { transform: translate3d(0, 0, 0) scale(1); } 100% { transform: translate3d(-32px, 28px, 0) scale(1.08); } }
  @keyframes drift2 { 0% { transform: translate3d(0, 0, 0) scale(1); } 100% { transform: translate3d(32px, -28px, 0) scale(1.08); } }
  @keyframes drift3 { 0% { transform: translate3d(0, 0, 0) scale(0.96); } 100% { transform: translate3d(-20px, -24px, 0) scale(1.06); } }
  @media (prefers-reduced-motion: reduce) {
    .orb, .glass, .user-tab, .admin-tab { animation: none !important; transition: none !important; }
  }

  .wrap {
    position: relative;
    z-index: 1;
    max-width: 520px;
    margin: 0 auto;
    padding-bottom: calc(112px + env(safe-area-inset-bottom, 0px));
  }

  /* Shared Compact Header */
  .app-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 4px 2px 16px;
  }
  .brand-box {
    display: flex;
    align-items: center;
    gap: 11px;
    min-width: 0;
  }
  .brand-avatar {
    width: 42px;
    height: 42px;
    border-radius: 50%;
    background: var(--card);
    border: 1.5px solid rgba(56, 189, 248, 0.35);
    box-shadow: 0 0 18px rgba(99, 102, 241, 0.25), var(--specular);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text);
    flex-shrink: 0;
  }
  .brand-title {
    font-size: 16px;
    font-weight: 800;
    margin: 0;
    line-height: 1.3;
    letter-spacing: -0.2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .brand-sub {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 1px;
  }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-shrink: 0;
  }

  /* Cards */
  .glass {
    background: var(--card);
    backdrop-filter: blur(20px) saturate(150%);
    -webkit-backdrop-filter: blur(20px) saturate(150%);
    border: 1px solid var(--card-border);
    box-shadow: var(--specular), var(--shadow);
    border-radius: 24px;
    padding: 16px;
    margin-bottom: 16px;
    animation: cardIn 0.36s cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(var(--i, 0) * 45ms);
  }
  .glass-hero {
    background: var(--hero-bg);
    border-color: var(--hero-border);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 14px 34px rgba(56, 189, 248, 0.14);
  }
  .glass-danger {
    background: var(--danger-bg);
    border-color: var(--danger-border);
  }
  @keyframes cardIn {
    from { opacity: 0; transform: translateY(12px) scale(0.985); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .tab-panel-anim {
    animation: tabFade 0.24s cubic-bezier(0.22, 1, 0.36, 1) both;
  }
  @keyframes tabFade {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .row-start { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .muted { font-size: 12px; color: var(--muted); line-height: 1.6; }

  /* Section Headings (Settings / Stats) */
  .sec-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 2px 4px 14px;
  }
  .sec-title { font-size: 16px; font-weight: 800; margin: 0; }
  .sec-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }

  /* Icon Containers */
  .ico { width: 18px; height: 18px; display: inline-block; flex-shrink: 0; stroke: currentColor; fill: none; stroke-width: 1.85; stroke-linecap: round; stroke-linejoin: round; }
  .ico-sm { width: 15px; height: 15px; }
  .ico-lg { width: 21px; height: 21px; }
  .icon-badge {
    width: 38px;
    height: 38px;
    border-radius: 13px;
    background: var(--pill-bg);
    border: 1px solid var(--card-border);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--accent1);
    flex-shrink: 0;
  }
  .icon-badge-hero {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.24);
    color: #ffffff;
  }
  .icon-badge-purple { color: #a78bfa; background: rgba(139, 92, 246, 0.14); border-color: rgba(139, 92, 246, 0.24); }
  .icon-badge-amber { color: #fbbf24; background: rgba(251, 191, 36, 0.13); border-color: rgba(251, 191, 36, 0.24); }
  .icon-badge-danger { color: var(--danger); background: rgba(248, 113, 113, 0.14); border-color: rgba(248, 113, 113, 0.26); }

  /* Buttons */
  .btn {
    border: 1px solid var(--card-border);
    background: var(--pill-bg);
    box-shadow: var(--specular);
    color: var(--text);
    padding: 10px 14px;
    border-radius: 14px;
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    transition: transform 0.14s ease, opacity 0.16s ease, background 0.18s ease, box-shadow 0.2s ease;
    white-space: nowrap;
  }
  .btn:active { transform: scale(0.95); }
  .btn:disabled { opacity: 0.6; pointer-events: none; }
  .btn-primary {
    background: var(--grad);
    color: var(--accent-txt);
    border-color: rgba(255, 255, 255, 0.20);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.30), var(--accent-glow);
  }
  .btn-lg { padding: 13px 18px; border-radius: 16px; font-size: 14px; font-weight: 700; width: 100%; }
  .btn-sm { padding: 8px 12px; font-size: 12px; border-radius: 12px; }
  .btn-xs { padding: 6px 10px; font-size: 11.5px; border-radius: 11px; }
  .btn-icon { width: 36px; height: 36px; padding: 0; border-radius: 12px; }
  .btn-danger {
    background: rgba(248, 113, 113, 0.12);
    color: var(--danger);
    border-color: rgba(248, 113, 113, 0.34);
    box-shadow: none;
  }
  .btn-danger-solid {
    background: linear-gradient(135deg, #ef4444, #dc2626);
    color: #ffffff;
    border-color: rgba(255, 255, 255, 0.18);
    box-shadow: 0 8px 20px rgba(239, 68, 68, 0.28);
  }
  .btn-glass-dark {
    background: rgba(8, 12, 24, 0.48);
    border-color: rgba(255, 255, 255, 0.18);
    color: #f8fafc;
  }
  :root[data-theme="light"] .btn-glass-dark {
    background: rgba(255, 255, 255, 0.72);
    border-color: rgba(15, 23, 42, 0.12);
    color: #0f172a;
  }

  /* Spinner */
  .spinner {
    width: 15px;
    height: 15px;
    border: 2px solid rgba(255, 255, 255, 0.32);
    border-top-color: currentColor;
    border-radius: 50%;
    animation: spin 0.65s linear infinite;
    display: inline-block;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Form Controls */
  .field-group { margin-bottom: 14px; }
  .field-group:last-of-type { margin-bottom: 0; }
  .lbl {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 700;
    color: var(--text);
    margin: 0 2px 7px;
  }
  .lbl .ico { color: var(--muted); }
  textarea, input, select {
    width: 100%;
    padding: 12px 14px;
    border-radius: 15px;
    border: 1px solid var(--input-border);
    background: var(--input);
    color: var(--text);
    font-family: inherit;
    font-size: 13.5px;
    outline: none;
    transition: border-color 0.2s ease, box-shadow 0.2s ease;
  }
  textarea::placeholder, input::placeholder { color: var(--muted); opacity: 0.78; }
  textarea:focus, input:focus, select:focus {
    border-color: var(--input-focus);
    box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.12);
  }
  textarea { resize: vertical; min-height: 104px; line-height: 1.7; }

  .select-wrap { position: relative; }
  .select-wrap select {
    appearance: none;
    -webkit-appearance: none;
    padding-inline-end: 38px;
    cursor: pointer;
  }
  .select-chev {
    position: absolute;
    top: 50%;
    inset-inline-end: 13px;
    transform: translateY(-50%);
    pointer-events: none;
    color: var(--muted);
  }

  /* Composer Controls */
  .composer-tools {
    direction: ltr;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
    margin: 10px 0 12px;
    flex-wrap: wrap;
  }
  .pill-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 7px 12px;
    border-radius: 12px;
    background: var(--pill-bg);
    border: 1px solid var(--card-border);
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
    transition: all 0.18s ease;
  }
  .pill-toggle input { display: none; }
  .pill-toggle.on {
    background: rgba(56, 189, 248, 0.16);
    border-color: rgba(56, 189, 248, 0.45);
    color: var(--text);
  }

  /* Composer Bar for Admin Reply */
  .composer-bar {
    direction: ltr;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--card-border);
  }
  .composer-left { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .composer-right { display: flex; align-items: center; flex-shrink: 0; }

  .target-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 12px;
    border-radius: 14px;
    margin-bottom: 10px;
    background: rgba(56, 189, 248, 0.13);
    border: 1px solid rgba(56, 189, 248, 0.30);
    font-size: 12px;
    font-weight: 600;
  }
  .file-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    padding: 6px 11px;
    border-radius: 11px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.28);
    font-size: 12px;
  }

  /* Settings Preview Card */
  .preview-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 13px 14px;
    border-radius: 20px;
    background: var(--hero-bg);
    border: 1px solid var(--hero-border);
    margin-bottom: 16px;
  }
  .preview-avatar {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--grad);
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: var(--accent-glow);
    flex-shrink: 0;
  }
  .preview-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    background: rgba(8, 12, 24, 0.42);
    border: 1px solid rgba(255, 255, 255, 0.14);
    font-size: 11px;
    font-weight: 600;
    color: var(--text);
    flex-shrink: 0;
  }
  :root[data-theme="light"] .preview-tag {
    background: rgba(255, 255, 255, 0.72);
    border-color: rgba(15, 23, 42, 0.10);
  }

  /* Stats 2x2 Grid */
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
  .stat-card {
    background: var(--card);
    backdrop-filter: blur(20px) saturate(150%);
    -webkit-backdrop-filter: blur(20px) saturate(150%);
    border: 1px solid var(--card-border);
    box-shadow: var(--specular), var(--shadow);
    border-radius: 22px;
    padding: 16px 14px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    position: relative;
    animation: cardIn 0.36s cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(var(--i, 0) * 45ms);
  }
  .stat-card .stat-ico {
    position: absolute;
    top: 12px;
    inset-inline-start: 12px;
    width: 32px;
    height: 32px;
    border-radius: 10px;
  }
  .stat-card b {
    font-size: 28px;
    font-weight: 800;
    line-height: 1.2;
    margin: 18px 0 4px;
    letter-spacing: -0.5px;
  }
  .stat-card span { font-size: 12.5px; color: var(--muted); font-weight: 500; }

  /* Admin Tabs */
  .tabs {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 5px;
    border-radius: 18px;
    background: var(--card);
    border: 1px solid var(--card-border);
    margin-bottom: 14px;
  }
  .tab, .c-tab {
    white-space: nowrap;
    flex: 1;
    text-align: center;
    background: transparent;
    border-color: transparent;
    box-shadow: none;
    color: var(--muted);
  }
  .tab.active, .c-tab.active {
    background: var(--grad);
    color: var(--accent-txt);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 4px 14px rgba(99, 102, 241, 0.28);
  }

  /* Fixed Bottom Navigation Dock (User View) */
  .bottom-nav-wrap {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 800;
    padding: 10px 16px calc(12px + env(safe-area-inset-bottom, 0px));
    background: linear-gradient(to top, var(--bg) 42%, transparent 100%);
    pointer-events: none;
  }
  .bottom-nav {
    pointer-events: auto;
    position: relative;
    max-width: 520px;
    margin: 0 auto;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: 6px;
    border-radius: 22px;
    background: var(--dock-bg);
    backdrop-filter: blur(22px) saturate(165%);
    -webkit-backdrop-filter: blur(22px) saturate(165%);
    border: 1px solid var(--card-border-hi);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45), var(--specular);
  }
  .nav-slider {
    position: absolute;
    top: 6px;
    bottom: 6px;
    left: 0;
    width: 0;
    border-radius: 16px;
    background: var(--grad);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), var(--accent-glow);
    transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1), width 0.28s cubic-bezier(0.22, 1, 0.36, 1);
    z-index: 0;
  }
  .u-tab {
    position: relative;
    z-index: 1;
    border: none;
    background: transparent;
    color: var(--muted);
    padding: 11px 6px;
    border-radius: 16px;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 700;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: color 0.22s ease, transform 0.14s ease;
  }
  .u-tab:active { transform: scale(0.95); }
  .u-tab.active { color: #ffffff; }

  /* List Items & Empty States */
  .item {
    padding: 11px 13px;
    border-radius: 16px;
    background: var(--input);
    border: 1px solid var(--card-border);
    margin-top: 9px;
  }
  .empty-state {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 16px 10px;
    color: var(--muted);
    font-size: 12.5px;
    text-align: center;
  }
  .admin-avatar-mini {
    width: 34px;
    height: 34px;
    border-radius: 11px;
    background: var(--pill-bg);
    border: 1px solid var(--card-border);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 800;
    font-size: 13px;
    color: var(--accent1);
    flex-shrink: 0;
  }

  .hidden { display: none !important; }
  .chip { display: inline-flex; align-items: center; gap: 6px; background: var(--pill-bg); border: 1px solid var(--card-border); padding: 5px 10px; border-radius: 12px; font-size: 12px; margin: 4px 2px; }
  .badge-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: rgba(56, 189, 248, 0.18); color: var(--accent1); font-size: 11px; font-weight: 800; margin-inline-start: 6px; }

  /* Switch */
  .switch {
    width: 46px;
    height: 26px;
    appearance: none;
    -webkit-appearance: none;
    background: var(--pill-bg);
    border: 1px solid var(--card-border-hi);
    border-radius: 999px;
    position: relative;
    cursor: pointer;
    padding: 0;
    transition: background 0.22s ease, border-color 0.22s ease;
    flex-shrink: 0;
  }
  .switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
    transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .switch:checked { background: var(--grad); border-color: transparent; }
  .switch:checked::after { transform: translateX(20px); }

  /* Modals & Toast */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 950;
    background: rgba(3, 6, 18, 0.76);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    animation: tabFade 0.2s ease both;
  }
  .modal-card { width: 100%; max-width: 420px; max-height: 90vh; overflow-y: auto; margin-bottom: 0; }
  .card-preview { width: 100%; max-height: 46vh; object-fit: contain; border-radius: 18px; border: 1px solid var(--card-border); display: block; margin: 10px auto; background: #050812; }

  .toast {
    position: fixed;
    bottom: calc(92px + env(safe-area-inset-bottom, 0px));
    left: 50%;
    transform: translateX(-50%) translateY(12px);
    background: var(--toast-bg);
    color: #f8fafc;
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--toast-border);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.40);
    padding: 10px 18px;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 600;
    z-index: 999;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.22s ease, transform 0.22s ease;
    max-width: 90vw;
    text-align: center;
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

  .divider-row {
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--card-border);
  }
</style>
</head>
<body>

<div class="bg-canvas" aria-hidden="true">
  <div class="orb orb-1"></div>
  <div class="orb orb-2"></div>
  <div class="orb orb-3"></div>
</div>

<div class="wrap">
  <div id="loadingBox" class="glass" style="text-align:center; padding:36px 20px; margin-top:24px;">
    <div style="display:flex;justify-content:center;margin-bottom:12px;"><span class="spinner" style="width:24px;height:24px;color:var(--accent1);"></span></div>
    <div id="loadingText" style="font-weight:600;font-size:13.5px;">در حال بارگذاری...</div>
    <button id="retryBtn" class="btn btn-primary hidden" style="margin-top:16px;" onclick="init()">تلاش مجدد</button>
  </div>

  <div id="app" class="hidden">
    <!-- Unified Compact Header -->
    <header class="app-header">
      <div class="brand-box">
        <div class="brand-avatar" aria-hidden="true">
          <svg class="ico ico-lg" viewBox="0 0 24 24">
            <path d="M4 6.5C4 5.1 5.1 4 6.5 4h11C18.9 4 20 5.1 20 6.5v5.8c0 4.5-3.4 7.7-8 9.2-4.6-1.5-8-4.7-8-9.2V6.5z"/>
            <path d="M8.5 10.5c.8-.7 1.8-.7 2.5 0"/>
            <path d="M13 10.5c.8-.7 1.8-.7 2.5 0"/>
            <path d="M9.5 15c1.5 1 3.5 1 5 0"/>
          </svg>
        </div>
        <div style="min-width:0;">
          <h1 class="brand-title" id="appTitle">ناشناس | anony</h1>
          <div class="brand-sub" id="subTitle">امن، سریع و ناشناس</div>
        </div>
      </div>
      <div class="header-actions">
        <button class="btn btn-xs" id="langBtn" onclick="toggleLang()">EN</button>
        <button class="btn btn-icon" id="themeBtn" onclick="toggleTheme()" aria-label="تغییر تم"></button>
      </div>
    </header>

    <!-- ==================== USER VIEW ==================== -->
    <div id="userView" class="hidden">

      <!-- TAB 1: ارسال (Send) -->
      <div id="uTabSend" class="user-tab tab-panel-anim">
        <!-- 1. Hero Card: My Anonymous Link -->
        <div class="glass glass-hero" style="--i:0">
          <div class="row-start" style="margin-bottom:14px;">
            <div class="icon-badge icon-badge-hero">
              <svg class="ico" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
            </div>
            <div style="min-width:0;">
              <div style="font-weight:800;font-size:15px;" id="myLinkTitle">لینک ناشناس من</div>
              <div class="muted" id="myLinkSub">برای کانال و بیو تا بقیه بهت پیام ناشناس بدن</div>
            </div>
          </div>
          <div class="row" style="gap:10px;">
            <button class="btn btn-primary" style="flex:1;" id="copyMyLinkBtn" onclick="copyMyAnonLink()">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              <span id="copyMyLinkTxt">کپی لینک</span>
            </button>
            <button class="btn btn-glass-dark" style="flex:1;" id="storyCardBtn" onclick="openCardModal()">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
              <span id="storyCardTxt">کارت استوری</span>
            </button>
          </div>
        </div>

        <!-- 2. Anonymous Message Composer Card -->
        <div class="glass" style="--i:1">
          <div class="row-start" style="margin-bottom:12px;">
            <div class="icon-badge">
              <svg class="ico" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            </div>
            <div style="font-weight:800;font-size:15px;" id="composerTitle">پیام ناشناس</div>
          </div>

          <div id="targetBanner" class="target-banner hidden">
            <span id="targetBannerTxt"></span>
            <button class="btn btn-xs btn-danger" id="exitTargetBtn" onclick="clearAnonTarget()">لغو</button>
          </div>

          <textarea id="msgInput" placeholder="پیام ناشناست رو اینجا بنویس..."></textarea>

          <div id="fileInfoWrap" class="hidden">
            <span class="file-chip">
              <span id="fileInfo"></span>
              <span style="cursor:pointer;font-weight:800;padding:0 2px;" onclick="clearPickedFile()">×</span>
            </span>
          </div>

          <div class="composer-tools">
            <label class="pill-toggle" style="cursor:pointer;" onclick="haptic('light')">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
              <span id="fileLbl">فایل</span>
              <input type="file" id="fileInput" class="hidden" onchange="onFilePick()">
            </label>
            <label class="pill-toggle" id="spoilerPill">
              <input type="checkbox" id="spoilerCheck" onchange="onSpoilerToggle()">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
              <span id="spoilerLbl">تار</span>
            </label>
          </div>

          <button class="btn btn-primary btn-lg" id="sendBtn" onclick="sendUserMsg()">
            <svg class="ico ico-sm" id="sendBtnIco" viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            <span id="sendBtnTxt">ارسال ناشناس</span>
          </button>

          <div class="muted" id="sizeNote" style="margin-top:10px;font-size:11.5px;">فایل‌های تا ۲۰ مگابایت از همین‌جا ارسال می‌شوند؛ فایل‌های حجیم‌تر را مستقیم در چت ربات ارسال کنید.</div>
        </div>

        <!-- 3. Send Without Link -->
        <div class="glass" style="--i:2">
          <div class="row-start" style="margin-bottom:10px;">
            <div class="icon-badge">
              <svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14px;" id="noLinkTitle">ارسال بدون لینک</div>
              <div class="muted" id="noLinkSub">بدون نیاز به لینک مستقیم پیام بفرست</div>
            </div>
          </div>
          <div class="row" style="gap:8px;">
            <input id="noLinkInput" placeholder="@username یا آیدی عددی کاربر">
            <button class="btn btn-sm" id="noLinkBtn" onclick="findNoLinkTarget()">اتصال</button>
          </div>
        </div>

        <!-- 4. Random Chat -->
        <div class="glass row" style="--i:3">
          <div class="row-start">
            <div class="icon-badge icon-badge-purple">
              <svg class="ico" viewBox="0 0 24 24"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14px;" id="randTitle">چت تصادفی</div>
              <div class="muted" id="randSub">اتصال ناشناس به یکی از کاربران ربات</div>
            </div>
          </div>
          <button class="btn btn-primary btn-sm" id="randBtn" onclick="startRandomFromApp()">شروع</button>
        </div>

        <!-- 5. Receive Queued Messages -->
        <div class="glass row" style="--i:4">
          <div class="row-start">
            <div class="icon-badge">
              <svg class="ico" viewBox="0 0 24 24"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14px;display:flex;align-items:center;">
                <span id="inboxTitle">دریافت پیام‌های صف</span>
                <span id="pendingBadge" class="badge-pill hidden">0</span>
              </div>
              <div class="muted" id="inboxSub">ارسال پیام‌های نخوانده مستقیم به چت تلگرام</div>
            </div>
          </div>
          <button class="btn btn-sm" id="receiveBtn" onclick="receivePendingFromApp()">دریافت</button>
        </div>

        <!-- 6. Sent History -->
        <div class="glass" style="--i:5">
          <div class="row" style="margin-bottom:6px;">
            <div class="row-start" style="gap:8px;">
              <svg class="ico ico-sm" style="color:var(--muted);" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <div style="font-weight:700;font-size:14px;" id="histTitle">تاریخچه پیام‌های ارسالی من</div>
            </div>
            <button class="btn btn-xs" id="clearHistBtn" onclick="clearHistory()">پاک کردن</button>
          </div>
          <div id="userHistoryList"></div>
        </div>
      </div>

      <!-- TAB 2: تنظیمات (Settings) -->
      <div id="uTabSettings" class="user-tab tab-panel-anim hidden">
        <div class="sec-head">
          <div class="icon-badge">
            <svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </div>
          <div>
            <h2 class="sec-title" id="uSetTitle">تنظیمات لینک و پروفایل</h2>
            <div class="sec-sub" id="uSetSub">نمایش لینکت را به سلیقه خودت شخصی‌سازی کن</div>
          </div>
        </div>

        <!-- Live Profile Preview Card -->
        <div class="preview-card" style="--i:0">
          <div class="row-start">
            <div class="preview-avatar" aria-hidden="true">
              <svg class="ico ico-lg" viewBox="0 0 24 24">
                <path d="M4 6.5C4 5.1 5.1 4 6.5 4h11C18.9 4 20 5.1 20 6.5v5.8c0 4.5-3.4 7.7-8 9.2-4.6-1.5-8-4.7-8-9.2V6.5z"/>
                <path d="M8.5 10.5c.8-.7 1.8-.7 2.5 0"/>
                <path d="M13 10.5c.8-.7 1.8-.7 2.5 0"/>
                <path d="M9.5 15c1.5 1 3.5 1 5 0"/>
              </svg>
            </div>
            <div style="min-width:0;">
              <div style="font-weight:800;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" id="previewAnonName">نام نمایشی شما</div>
              <div class="muted" style="font-size:11.5px;" id="previewAnonBio">این نام برای بازدیدکنندگان لینکت نمایش داده می‌شود</div>
            </div>
          </div>
          <span class="preview-tag">
            <svg class="ico ico-sm" style="width:13px;height:13px;" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            <span id="previewTagTxt">پیش‌نمایش لینک</span>
          </span>
        </div>

        <!-- Settings Form Card -->
        <div class="glass" style="--i:1">
          <div class="field-group">
            <label class="lbl" for="uAnonName">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
              <span id="lblAnonName">نام ناشناس من</span>
            </label>
            <input id="uAnonName" placeholder="نام نمایشی برای بازدیدکنندگان لینکت" oninput="updateProfilePreview()">
          </div>

          <div class="field-group">
            <label class="lbl" for="uAnonBio">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
              <span id="lblAnonBio">بیو ناشناس</span>
            </label>
            <input id="uAnonBio" placeholder="یک توضیح کوتاه زیر نامت" oninput="updateProfilePreview()">
          </div>

          <div class="field-group">
            <label class="lbl" for="uAnonWelcome">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
              <span id="lblAnonWelcome">متن شروع ربات (اختصاصی لینک تو)</span>
            </label>
            <textarea id="uAnonWelcome" style="min-height:82px;" placeholder="متنی که وقتی کسی وارد لینکت می‌شه می‌بینه..."></textarea>
          </div>

          <div class="field-group">
            <label class="lbl" for="uAnonChannel">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M3 11l18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg>
              <span id="lblAnonChannel">کانال من</span>
            </label>
            <input id="uAnonChannel" placeholder="@MyChannel یا https://t.me/...">
          </div>

          <div class="field-group">
            <label class="lbl" for="uAnonSig">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 19l7-7 3 3-7 7-3-3z"/><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/></svg>
              <span id="lblAnonSig">امضای پیام‌ها</span>
            </label>
            <input id="uAnonSig" placeholder="امضای کوتاه زیر لینک و پاسخ‌ها">
          </div>

          <div class="field-group">
            <label class="lbl" for="uReceiveMode">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
              <span id="lblRecvMode">نحوه دریافت پیام‌ها</span>
            </label>
            <div class="select-wrap">
              <select id="uReceiveMode">
                <option id="optInstant" value="instant">فوری (همه پیام‌ها)</option>
                <option id="optQueue" value="queue">دستی (با دکمه دریافت پیام)</option>
                <option id="optTextOnly" value="text_only">فقط پیام متنی</option>
                <option id="optPaused" value="paused">توقف موقت دریافت پیام</option>
              </select>
              <svg class="ico ico-sm select-chev" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
            </div>
          </div>

          <div class="row divider-row">
            <div class="row-start" style="gap:9px;">
              <svg class="ico" style="color:var(--accent1);" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
              <div>
                <div style="font-size:13.5px;font-weight:700;" id="lblSeenNotify">اعلان دیده شدن پیام</div>
                <div class="muted" style="font-size:11.5px;" id="subSeenNotify">از خوانده شدن پیامت باخبر شو</div>
              </div>
            </div>
            <input type="checkbox" class="switch" id="uSeenNotify">
          </div>

          <button class="btn btn-primary btn-lg" id="saveUserSetBtn" style="margin-top:16px;" onclick="saveUserSettings()">
            <span id="saveUserSetTxt">ذخیره تنظیمات</span>
          </button>
        </div>

        <!-- Danger Card: Regenerate Anon Link -->
        <div class="glass glass-danger row" style="--i:2">
          <div class="row-start">
            <div class="icon-badge icon-badge-danger">
              <svg class="ico" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14px;" id="regenTitle">تغییر لینک ناشناس</div>
              <div class="muted" id="regenSub">لینک قبلی باطل و لینک جدید ساخته می‌شود</div>
            </div>
          </div>
          <button class="btn btn-danger btn-sm" id="regenBtn" onclick="confirmRegenLink()">تغییر لینک</button>
        </div>
      </div>

      <!-- TAB 3: آمار و ادمین (Stats & Admins) -->
      <div id="uTabStats" class="user-tab tab-panel-anim hidden">
        <div class="sec-head">
          <div class="icon-badge">
            <svg class="ico" viewBox="0 0 24 24"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
          </div>
          <div>
            <h2 class="sec-title" id="uStatsHead">آمار و ادمین</h2>
            <div class="sec-sub" id="uStatsSub">نمای کلی از فعالیت لینک ناشناس تو</div>
          </div>
        </div>

        <!-- 2x2 Stats Grid -->
        <div class="grid2">
          <div class="stat-card" style="--i:0">
            <div class="icon-badge stat-ico">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>
            </div>
            <b id="uStRecv">0</b>
            <span id="uStRecvLbl">دریافتی</span>
          </div>

          <div class="stat-card" style="--i:1">
            <div class="icon-badge icon-badge-purple stat-ico">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            </div>
            <b id="uStSent">0</b>
            <span id="uStSentLbl">ارسالی</span>
          </div>

          <div class="stat-card" style="--i:2">
            <div class="icon-badge icon-badge-amber stat-ico">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
            </div>
            <b id="uStPending">0</b>
            <span id="uStPendingLbl">در صف نخوانده</span>
          </div>

          <div class="stat-card" style="--i:3">
            <div class="icon-badge icon-badge-danger stat-ico">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>
            </div>
            <b id="uStBlocked">0</b>
            <span id="uStBlockedLbl">بلاک‌شده‌ها</span>
          </div>
        </div>

        <!-- Link Admins Card -->
        <div class="glass" style="--i:4">
          <div class="row-start" style="margin-bottom:12px;">
            <div class="icon-badge">
              <svg class="ico" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14.5px;" id="linkAdminsTitle">ادمین‌های لینک</div>
              <div class="muted" id="linkAdminsSub">افرادی که همزمان پیام‌های لینک تو رو دریافت و پاسخ می‌دن</div>
            </div>
          </div>

          <div class="row" style="gap:8px;margin-bottom:8px;">
            <input id="linkAdminInput" placeholder="@username یا آیدی عددی">
            <button class="btn btn-primary btn-sm" id="addLinkAdminBtn" onclick="addLinkAdmin()">
              <svg class="ico ico-sm" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              <span id="addLinkAdminTxt">افزودن</span>
            </button>
          </div>
          <div id="linkAdminsList"></div>
        </div>

        <!-- Danger Card: Unblock All -->
        <div class="glass glass-danger row" style="--i:5">
          <div class="row-start">
            <div class="icon-badge icon-badge-danger">
              <svg class="ico" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>
            </div>
            <div>
              <div style="font-weight:700;font-size:14px;" id="unblockAllTitle">حذف همه بلاک‌ها</div>
              <div class="muted" id="unblockAllSub">آزاد کردن تمام فرستنده‌های بلاک‌شده</div>
            </div>
          </div>
          <button class="btn btn-danger btn-sm" id="unblockAllBtn" onclick="confirmUnblockAll()">حذف همه</button>
        </div>
      </div>

      <!-- Fixed Bottom Navigation Bar -->
      <nav class="bottom-nav-wrap" aria-label="ناوبری اصلی">
        <div class="bottom-nav" id="uBottomNav">
          <div class="nav-slider" id="uNavSlider"></div>
          <button class="u-tab active" id="uTabBtnSend" onclick="openUserTab('uTabSend', this)">
            <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            <span id="uNavSendTxt">ارسال</span>
          </button>
          <button class="u-tab" id="uTabBtnSettings" onclick="openUserTab('uTabSettings', this)">
            <svg class="ico ico-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            <span id="uNavSetTxt">تنظیمات</span>
          </button>
          <button class="u-tab" id="uTabBtnStats" onclick="openUserTab('uTabStats', this)">
            <svg class="ico ico-sm" viewBox="0 0 24 24"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
            <span id="uNavStatsTxt">آمار و ادمین</span>
          </button>
        </div>
      </nav>
    </div>

    <!-- ==================== ADMIN VIEW ==================== -->
    <div id="adminView" class="hidden">
      <div class="tabs">
        <button class="btn btn-sm tab active" onclick="openTab('tabDash', this)">داشبورد</button>
        <button class="btn btn-sm tab" onclick="openTab('tabUsers', this)">کاربران</button>
        <button class="btn btn-sm tab" onclick="openTab('tabRandom', this)">تصادفی</button>
        <button class="btn btn-sm tab" onclick="openTab('tabTools', this)">ابزارها</button>
      </div>

      <div id="tabDash" class="admin-tab tab-panel-anim">
        <div class="grid2">
          <div class="stat-card" style="--i:0"><b id="stUsers">0</b><span>کاربران</span></div>
          <div class="stat-card" style="--i:1"><b id="stBlocks">0</b><span>بلاک‌ها</span></div>
          <div class="stat-card" style="--i:2"><b id="stQueue">0</b><span>در صف تصادفی</span></div>
          <div class="stat-card" style="--i:3"><b id="stActive">0</b><span>چت فعال</span></div>
        </div>
        <div class="glass" style="--i:4">
          <div class="row" style="margin-bottom:14px;">
            <span style="font-size:13.5px;font-weight:600;">توقف موقت دریافت پیام (قفل چت)</span>
            <input type="checkbox" class="switch" id="pauseToggle" onchange="saveSettings()">
          </div>
          <div class="row">
            <span style="font-size:13.5px;font-weight:600;">فعال بودن چت تصادفی</span>
            <input type="checkbox" class="switch" id="randomToggle" onchange="saveSettings()">
          </div>
        </div>
      </div>

      <div id="tabUsers" class="admin-tab tab-panel-anim hidden">
        <div class="glass" style="--i:0">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:10px;">ارسال پاسخ سریع به کاربر</div>
          <input id="replyUid" placeholder="آیدی عددی کاربر" style="margin-bottom:10px;">
          <textarea id="replyText" placeholder="متن پاسخ یا کپشن فایل..."></textarea>
          <div id="adminFileInfoWrap" class="hidden">
            <span class="file-chip">
              <span id="adminFileInfo"></span>
              <span style="cursor:pointer;font-weight:800;" onclick="clearAdminFile()">×</span>
            </span>
          </div>
          <div id="quickReplies" style="margin:6px 0;"></div>
          <div class="composer-bar">
            <div class="composer-left">
              <label class="btn btn-sm" style="cursor:pointer;" onclick="haptic('light')">
                <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
                <span>فایل</span>
                <input type="file" id="adminFileInput" class="hidden" onchange="onAdminFilePick()">
              </label>
              <button class="btn btn-sm" onclick="addQuickReply()">+ ذخیره آماده</button>
            </div>
            <div class="composer-right">
              <button class="btn btn-primary btn-sm" id="adminReplyBtn" onclick="sendAdminReply()">ارسال پاسخ</button>
            </div>
          </div>
        </div>

        <div class="glass" style="--i:1">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:10px;">لیست کاربران</div>
          <input id="userSearch" placeholder="جستجو بر اساس اسم یا آیدی..." oninput="renderUsersList()" style="margin-bottom:8px;">
          <div id="usersList"></div>
        </div>
      </div>

      <div id="tabRandom" class="admin-tab tab-panel-anim hidden">
        <div class="glass" style="--i:0">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:10px;">مشاهده مکالمات چت تصادفی</div>
          <div class="select-wrap">
            <select id="randomUserSelect" onchange="loadRandomLogs()"></select>
            <svg class="ico ico-sm select-chev" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
          </div>
          <div id="randomLogsBox" style="margin-top:10px;"></div>
        </div>
      </div>

      <div id="tabTools" class="admin-tab tab-panel-anim hidden">
        <div class="glass glass-hero" style="--i:0">
          <div style="font-weight:800;font-size:14.5px;">لینک ناشناس شخصی من</div>
          <div class="muted" style="margin:2px 0 12px;">برای قرار دادن در کانال، استوری یا بیو</div>
          <div class="row">
            <button class="btn btn-primary btn-sm" style="flex:1;" onclick="copyMyAnonLink()">کپی لینک</button>
            <button class="btn btn-glass-dark btn-sm" style="flex:1;" onclick="openCardModal()">کارت استوری</button>
          </div>
        </div>
        <div class="glass" style="--i:1">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:10px;">ارسال پیام همگانی (Broadcast)</div>
          <textarea id="broadcastInput" placeholder="متن پیام برای همه کاربران..."></textarea>
          <button class="btn btn-primary btn-lg" id="broadcastBtn" style="margin-top:10px;" onclick="sendBroadcast()">ارسال به همه</button>
        </div>
        <div class="glass" style="--i:2">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:10px;">منشی خودکار و خوش‌آمدگویی</div>
          <input id="autoReplyInput" placeholder="متن منشی خودکار (خالی = پیش‌فرض)" style="margin-bottom:10px;">
          <input id="welcomeInput" placeholder="متن خوش‌آمدگویی /start (خالی = پیش‌فرض)" style="margin-bottom:12px;">
          <button class="btn btn-primary btn-sm" onclick="saveSettings()">ذخیره تنظیمات</button>
        </div>
        <div class="glass" style="--i:3">
          <div style="font-weight:700;font-size:14.5px;margin-bottom:6px;">لینک‌های موضوعی</div>
          <div id="topicLinksBox" class="muted"></div>
        </div>
      </div>
    </div>
  </div>
</div>

<!-- Story Card Modal -->
<div id="cardModal" class="modal-backdrop hidden" onclick="onModalBackdrop(event)">
  <div class="glass modal-card">
    <div class="row" style="margin-bottom:10px;">
      <div style="font-weight:800;font-size:15px;" id="cardModalTitle">کارت استوری و کانال</div>
      <button class="btn btn-icon btn-sm" onclick="closeCardModal()" aria-label="بستن">
        <svg class="ico ico-sm" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div class="tabs" style="margin-bottom:10px;">
      <button class="btn btn-sm c-tab active" id="cTabStory" onclick="setCardRatio('story', this)">استوری (9:16)</button>
      <button class="btn btn-sm c-tab" id="cTabPost" onclick="setCardRatio('post', this)">پست (1:1)</button>
    </div>
    <canvas id="storyCanvas" class="card-preview"></canvas>
    <div class="row" style="margin-top:12px;">
      <button class="btn btn-primary" style="flex:1;" id="downloadCardBtn" onclick="sendCardToChat()">ارسال به تلگرام</button>
      <button class="btn" style="flex:1;" id="shareCardBtn" onclick="shareCardImage()">اشتراک‌گذاری</button>
    </div>
  </div>
</div>

<!-- Reusable Confirmation Modal -->
<div id="confirmModal" class="modal-backdrop hidden" onclick="onConfirmBackdrop(event)">
  <div class="glass modal-card" style="max-width:360px;">
    <div class="row-start" style="margin-bottom:10px;">
      <div class="icon-badge icon-badge-danger">
        <svg class="ico" viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
      </div>
      <div style="font-weight:800;font-size:15px;" id="confirmTitle">تأیید عملیات</div>
    </div>
    <div class="muted" id="confirmDesc" style="margin-bottom:16px;font-size:13px;"></div>
    <div class="row" style="gap:10px;">
      <button class="btn" style="flex:1;" id="confirmCancelBtn" onclick="closeConfirmModal()">انصراف</button>
      <button class="btn btn-danger-solid" style="flex:1;" id="confirmOkBtn" onclick="runConfirmAction()">تأیید</button>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
const tgApp = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
if (tgApp) { tgApp.ready(); tgApp.expand(); }

const SVG_SUN = '<svg class="ico ico-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
const SVG_MOON = '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

function haptic(type) {
  try {
    if (!tgApp || !tgApp.HapticFeedback) return;
    if (type === "success" || type === "error" || type === "warning") {
      tgApp.HapticFeedback.notificationOccurred(type);
    } else {
      tgApp.HapticFeedback.impactOccurred(type || "light");
    }
  } catch {}
}

let state = {
  lang: "fa", isAdmin: false, blocks: [], users: [],
  botUsername: "", botName: "ناشناس | anony", userId: "", maxLinkAdmins: 5,
  userName: "", anonName: "", anonBio: "", anonCode: "", anonTarget: "", anonTargetName: "", cardRatio: "story",
  linkAdmins: [],
  uStats: { recv: 0, sent: 0, pending: 0, blocked: 0 },
  pendingConfirmFn: null
};

function safeGet(k, def) { try { return localStorage.getItem(k) || def; } catch { return def; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  document.getElementById("themeBtn").innerHTML = t === "dark" ? SVG_SUN : SVG_MOON;
  safeSet("lg_theme", t);
  try {
    if (tgApp && tgApp.setHeaderColor) {
      tgApp.setHeaderColor(t === "dark" ? "#050812" : "#eef2f9");
    }
  } catch {}
}
applyTheme(safeGet("lg_theme", "dark"));

function toggleTheme() {
  haptic("light");
  const cur = document.documentElement.getAttribute("data-theme");
  applyTheme(cur === "dark" ? "light" : "dark");
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function() { el.classList.remove("show"); }, 2800);
}

function setBtnLoading(btnId, loading, label) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  if (loading) {
    btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>' + label + '</span>';
  } else {
    btn.disabled = false;
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }
}

async function api(path, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(function() { ctrl.abort(); }, 20000);
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ initData: tgApp ? tgApp.initData : "" }, payload || {})),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    const raw = await res.text();
    try {
      return JSON.parse(raw);
    } catch {
      return { ok: false, error: "پاسخ نامعتبر از سرور (کد " + res.status + ")" };
    }
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === "AbortError") {
      return { ok: false, error: "زمان اتصال به سرور تمام شد (VPN یا اینترنت را چک کنید)" };
    }
    return { ok: false, error: "خطا در ارتباط با سرور" };
  }
}

/* Sliding Bottom Navigation Indicator */
function positionNavSlider(activeEl) {
  const nav = document.getElementById("uBottomNav");
  const slider = document.getElementById("uNavSlider");
  const el = activeEl || (nav ? nav.querySelector(".u-tab.active") : null);
  if (!nav || !slider || !el) return;
  const w = el.offsetWidth;
  if (!w) return;
  slider.style.width = w + "px";
  slider.style.transform = "translate3d(" + el.offsetLeft + "px, 0, 0)";
}
window.addEventListener("resize", function() { positionNavSlider(); });

function openUserTab(id, el) {
  haptic("light");
  document.querySelectorAll(".user-tab").forEach(function(t) { t.classList.add("hidden"); });
  document.querySelectorAll(".u-tab").forEach(function(b) { b.classList.remove("active"); });
  const target = document.getElementById(id);
  if (target) target.classList.remove("hidden");
  if (el) el.classList.add("active");
  positionNavSlider(el);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openTab(id, el) {
  haptic("light");
  document.querySelectorAll(".admin-tab").forEach(function(t) { t.classList.add("hidden"); });
  document.querySelectorAll(".tab").forEach(function(b) { b.classList.remove("active"); });
  const target = document.getElementById(id);
  if (target) target.classList.remove("hidden");
  if (el) el.classList.add("active");
}

/* Confirmation Modal */
function openConfirmModal(title, desc, okText, onConfirm) {
  haptic("warning");
  document.getElementById("confirmTitle").textContent = title;
  document.getElementById("confirmDesc").textContent = desc;
  document.getElementById("confirmOkBtn").textContent = okText;
  document.getElementById("confirmCancelBtn").textContent = state.lang === "en" ? "Cancel" : "انصراف";
  state.pendingConfirmFn = onConfirm;
  document.getElementById("confirmModal").classList.remove("hidden");
}
function closeConfirmModal() {
  haptic("light");
  state.pendingConfirmFn = null;
  document.getElementById("confirmModal").classList.add("hidden");
}
function onConfirmBackdrop(e) {
  if (e && e.target && e.target.id === "confirmModal") closeConfirmModal();
}
function runConfirmAction() {
  const fn = state.pendingConfirmFn;
  closeConfirmModal();
  if (typeof fn === "function") fn();
}

function updateProfilePreview() {
  const nameVal = (document.getElementById("uAnonName").value || "").trim();
  const bioVal = (document.getElementById("uAnonBio").value || "").trim();
  const fallbackName = state.userName || (state.lang === "en" ? "Your Display Name" : "نام نمایشی شما");
  const fallbackBio = state.lang === "en"
    ? "Shown to visitors who open your link"
    : "این نام برای بازدیدکنندگان لینکت نمایش داده می‌شود";
  document.getElementById("previewAnonName").textContent = nameVal || fallbackName;
  document.getElementById("previewAnonBio").textContent = bioVal || fallbackBio;
}

function updateTargetBanner() {
  const b = document.getElementById("targetBanner");
  const t = document.getElementById("targetBannerTxt");
  if (state.anonTarget) {
    t.textContent = state.lang === "en"
      ? ("Sending anonymously to: " + (state.anonTargetName || "User"))
      : ("ارسال ناشناس به: " + (state.anonTargetName || "کاربر"));
    b.classList.remove("hidden");
  } else {
    b.classList.add("hidden");
  }
}

async function clearAnonTarget() {
  haptic("light");
  const res = await api("/api/clear-target", {});
  if (res.ok) {
    state.anonTarget = "";
    state.anonTargetName = "";
    updateTargetBanner();
    showToast(state.lang === "en" ? "Switched back to bot owner" : "برگشتی به حالت عادی");
  }
}

function updateUserStatsUI() {
  document.getElementById("uStRecv").textContent = state.uStats.recv || 0;
  document.getElementById("uStSent").textContent = state.uStats.sent || 0;
  document.getElementById("uStPending").textContent = state.uStats.pending || 0;
  document.getElementById("uStBlocked").textContent = state.uStats.blocked || 0;

  const badge = document.getElementById("pendingBadge");
  if ((state.uStats.pending || 0) > 0) {
    badge.textContent = state.uStats.pending;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderLinkAdmins() {
  const box = document.getElementById("linkAdminsList");
  if (!box) return;
  box.innerHTML = "";
  if (!state.linkAdmins.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>';
    const sp = document.createElement("span");
    sp.textContent = state.lang === "en" ? "No link admins added yet." : "هنوز ادمینی برای لینکت اضافه نکردی";
    empty.appendChild(sp);
    box.appendChild(empty);
    return;
  }
  state.linkAdmins.forEach(function(a) {
    const row = document.createElement("div");
    row.className = "item row";

    const left = document.createElement("div");
    left.className = "row-start";

    const av = document.createElement("div");
    av.className = "admin-avatar-mini";
    av.textContent = (a.first_name || a.admin_user_id || "?").slice(0, 1).toUpperCase();

    const info = document.createElement("div");
    const name = document.createElement("div");
    name.style.fontWeight = "700";
    name.style.fontSize = "13.5px";
    name.textContent = a.first_name || a.admin_user_id;
    const sub = document.createElement("div");
    sub.className = "muted";
    sub.textContent = a.username ? ("@" + a.username) : a.admin_user_id;
    info.appendChild(name);
    info.appendChild(sub);

    left.appendChild(av);
    left.appendChild(info);

    const btn = document.createElement("button");
    btn.className = "btn btn-xs btn-danger";
    btn.textContent = state.lang === "en" ? "Remove" : "حذف";
    btn.onclick = function() { removeLinkAdmin(a.admin_user_id); };

    row.appendChild(left);
    row.appendChild(btn);
    box.appendChild(row);
  });
}

function copyMyAnonLink() {
  haptic("light");
  if (!state.botUsername || !state.anonCode) return showToast("لینک هنوز آماده نیست؛ یک‌بار /setup بزنید");
  const link = "https://t.me/" + state.botUsername + "?start=m_" + state.anonCode;
  if (navigator.clipboard) navigator.clipboard.writeText(link).catch(function(){});
  haptic("success");
  showToast(state.lang === "en" ? "Personal anonymous link copied!" : "لینک ناشناس تو کپی شد");
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapCanvasText(ctx, text, x, y, maxWidth, lineHeight, maxLines) {
  const words = String(text || "").split(/\s+/);
  let line = "";
  let lines = [];
  for (let i = 0; i < words.length; i++) {
    const test = line ? (line + " " + words[i]) : words[i];
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = words[i];
      if (lines.length >= maxLines - 1) break;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  lines.forEach(function(ln, idx) {
    ctx.fillText(ln, x, y + idx * lineHeight);
  });
  return lines.length;
}

function renderStoryCard() {
  const canvas = document.getElementById("storyCanvas");
  if (!canvas) return;
  const isStory = state.cardRatio === "story";
  const W = 1080;
  const H = isStory ? 1920 : 1080;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  const isLight = document.documentElement.getAttribute("data-theme") === "light";

  const bg = ctx.createLinearGradient(0, 0, W, H);
  if (isLight) {
    bg.addColorStop(0, "#e2e8f4");
    bg.addColorStop(0.5, "#edf2fb");
    bg.addColorStop(1, "#dbe4f3");
  } else {
    bg.addColorStop(0, "#050812");
    bg.addColorStop(0.5, "#0b1124");
    bg.addColorStop(1, "#060914");
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const orbs = isLight
    ? [[220, H * 0.22, 420, "rgba(59,130,246,0.30)"], [860, H * 0.78, 460, "rgba(124,58,237,0.28)"], [780, H * 0.30, 320, "rgba(14,165,233,0.24)"]]
    : [[210, H * 0.22, 430, "rgba(56,189,248,0.28)"], [870, H * 0.78, 480, "rgba(139,92,246,0.28)"], [760, H * 0.34, 340, "rgba(99,102,241,0.22)"]];
  orbs.forEach(function(o) {
    const g = ctx.createRadialGradient(o[0], o[1], 10, o[0], o[1], o[2]);
    g.addColorStop(0, o[3]);
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(o[0], o[1], o[2], 0, Math.PI * 2);
    ctx.fill();
  });

  const cardW = 880;
  const cardH = isStory ? 960 : 760;
  const cardX = (W - cardW) / 2;
  const cardY = (H - cardH) / 2;

  ctx.save();
  ctx.shadowColor = isLight ? "rgba(15,23,42,0.14)" : "rgba(0,0,0,0.55)";
  ctx.shadowBlur = 50;
  ctx.shadowOffsetY = 22;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 64);
  const cardGrad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + cardH);
  if (isLight) {
    cardGrad.addColorStop(0, "rgba(255,255,255,0.86)");
    cardGrad.addColorStop(1, "rgba(235,241,252,0.68)");
  } else {
    cardGrad.addColorStop(0, "rgba(24,35,60,0.78)");
    cardGrad.addColorStop(1, "rgba(11,16,30,0.68)");
  }
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.restore();

  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 64);
  ctx.lineWidth = 3;
  ctx.strokeStyle = isLight ? "rgba(255,255,255,0.90)" : "rgba(255,255,255,0.16)";
  ctx.stroke();

  const textMain = isLight ? "#0f172a" : "#f8fafc";
  const textMuted = isLight ? "#475569" : "#94a3b8";
  const displayName = state.anonName || state.userName || (state.lang === "en" ? "Anonymous" : "ناشناس");
  const isEn = state.lang === "en";

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.font = "800 54px Vazirmatn, sans-serif";
  ctx.fillStyle = textMain;
  ctx.fillText(isEn ? "Send me an anonymous message!" : "حرف ناشناست رو بهم بگو!", W / 2, cardY + 210);

  ctx.font = "700 46px Vazirmatn, sans-serif";
  ctx.fillStyle = isLight ? "#2563eb" : "#38bdf8";
  ctx.fillText(displayName, W / 2, cardY + 315);

  const bioLine = state.anonBio || (isEn ? "100% private — I won't know who sent it" : "کاملاً محرمانه و ناشناس — هیچ‌کس نمی‌فهمه کی هستی");
  ctx.font = "400 34px Vazirmatn, sans-serif";
  ctx.fillStyle = textMuted;
  wrapCanvasText(ctx, bioLine, W / 2, cardY + 425, cardW - 120, 52, 3);

  const linkTxt = state.botUsername && state.anonCode
    ? ("t.me/" + state.botUsername + "?start=m_" + state.anonCode)
    : (state.botName || "ناشناس | anony");
  const pillW = cardW - 110;
  const pillH = 112;
  const pillX = (W - pillW) / 2;
  const pillY = cardY + cardH - 185;

  drawRoundedRect(ctx, pillX, pillY, pillW, pillH, 32);
  const pillGrad = ctx.createLinearGradient(pillX, pillY, pillX + pillW, pillY + pillH);
  pillGrad.addColorStop(0, isLight ? "#0ea5e9" : "#38bdf8");
  pillGrad.addColorStop(0.55, isLight ? "#4f46e5" : "#6366f1");
  pillGrad.addColorStop(1, isLight ? "#7c3aed" : "#8b5cf6");
  ctx.fillStyle = pillGrad;
  ctx.fill();

  ctx.font = "700 30px system-ui, -apple-system, sans-serif";
  ctx.fillStyle = "#ffffff";
  ctx.fillText(linkTxt, W / 2, pillY + pillH / 2);

  ctx.font = "600 26px Vazirmatn, sans-serif";
  ctx.fillStyle = textMuted;
  ctx.fillText(state.botName || "ناشناس | anony", W / 2, H - 70);
}

function onModalBackdrop(e) {
  if (e && e.target && e.target.id === "cardModal") closeCardModal();
}

function openCardModal() {
  haptic("light");
  if (!state.botUsername || !state.anonCode) {
    return showToast(state.lang === "en" ? "Link not ready yet" : "لینک هنوز آماده نیست؛ یک‌بار /setup بزنید");
  }
  document.getElementById("cardModal").classList.remove("hidden");
  renderStoryCard();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(renderStoryCard).catch(function() {});
  }
}

function closeCardModal() {
  haptic("light");
  document.getElementById("cardModal").classList.add("hidden");
}

function setCardRatio(ratio, el) {
  haptic("light");
  state.cardRatio = ratio;
  document.querySelectorAll(".c-tab").forEach(function(b) { b.classList.remove("active"); });
  if (el) el.classList.add("active");
  renderStoryCard();
}

function sendCardToChat() {
  const canvas = document.getElementById("storyCanvas");
  const btn = document.getElementById("downloadCardBtn");
  if (!canvas || !canvas.toBlob) return downloadCardImage();
  if (btn && btn.disabled) return;
  haptic("light");
  setBtnLoading("downloadCardBtn", true, state.lang === "en" ? "Sending..." : "در حال ارسال...");
  canvas.toBlob(async function(blob) {
    if (!blob) {
      setBtnLoading("downloadCardBtn", false);
      return showToast(state.lang === "en" ? "Could not generate image" : "خطا در ساخت تصویر");
    }
    const fd = new FormData();
    fd.append("initData", tgApp ? tgApp.initData : "");
    fd.append("file", blob, "anonymous-card.png");
    let res;
    try {
      const r = await fetch("/api/user/send-card", { method: "POST", body: fd });
      res = await r.json();
    } catch {
      res = { ok: false, error: "خطا در ارسال تصویر" };
    }
    setBtnLoading("downloadCardBtn", false);
    if (res.ok) {
      haptic("success");
      showToast(state.lang === "en" ? "Sent to your Telegram chat!" : "کارت به چت تلگرامت ارسال شد");
      closeCardModal();
    } else {
      haptic("error");
      showToast(res.error || "خطا در ارسال");
    }
  }, "image/png");
}

function downloadCardImage() {
  haptic("success");
  const canvas = document.getElementById("storyCanvas");
  if (!canvas) return;
  try {
    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = "anonymous-link-card.png";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    showToast(state.lang === "en" ? "Image downloaded!" : "عکس کارت دانلود شد");
  } catch {
    showToast(state.lang === "en" ? "Could not download" : "خطا در دانلود عکس");
  }
}

function shareCardImage() {
  haptic("light");
  const canvas = document.getElementById("storyCanvas");
  if (!canvas) return;
  if (navigator.share && canvas.toBlob) {
    canvas.toBlob(function(blob) {
      if (!blob) return sendCardToChat();
      const file = new File([blob], "anonymous-card.png", { type: "image/png" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        navigator.share({ files: [file], title: state.botName || "ناشناس | anony" }).catch(function() {});
      } else {
        sendCardToChat();
      }
    }, "image/png");
  } else {
    sendCardToChat();
  }
}

function setTxt(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function applyLang(l) {
  state.lang = l;
  const en = l === "en";
  document.documentElement.dir = en ? "ltr" : "rtl";
  setTxt("langBtn", en ? "FA" : "EN");
  setTxt("subTitle", en ? "Private, fast & anonymous" : "امن، سریع و ناشناس");

  // Bottom Nav
  setTxt("uNavSendTxt", en ? "Send" : "ارسال");
  setTxt("uNavSetTxt", en ? "Settings" : "تنظیمات");
  setTxt("uNavStatsTxt", en ? "Stats & Admin" : "آمار و ادمین");

  // Tab 1
  setTxt("myLinkTitle", en ? "My Anonymous Link" : "لینک ناشناس من");
  setTxt("myLinkSub", en ? "Put in your channel or bio to receive anon messages" : "برای کانال و بیو تا بقیه بهت پیام ناشناس بدن");
  setTxt("copyMyLinkTxt", en ? "Copy Link" : "کپی لینک");
  setTxt("storyCardTxt", en ? "Story Card" : "کارت استوری");
  setTxt("composerTitle", en ? "Anonymous Message" : "پیام ناشناس");
  document.getElementById("msgInput").placeholder = en ? "Write your anonymous message..." : "پیام ناشناست رو اینجا بنویس...";
  setTxt("spoilerLbl", en ? "Spoiler" : "تار");
  setTxt("fileLbl", en ? "Attach" : "فایل");
  setTxt("sendBtnTxt", en ? "Send Anonymously" : "ارسال ناشناس");
  setTxt("exitTargetBtn", en ? "Exit" : "لغو");
  setTxt("sizeNote", en
    ? "Files up to 20MB can be sent here; send larger files directly in the Telegram bot chat."
    : "فایل‌های تا ۲۰ مگابایت از همین‌جا ارسال می‌شوند؛ فایل‌های حجیم‌تر را مستقیم در چت ربات ارسال کنید.");
  setTxt("noLinkTitle", en ? "Send Without Link" : "ارسال بدون لینک");
  setTxt("noLinkSub", en ? "Message directly without needing a link" : "بدون نیاز به لینک مستقیم پیام بفرست");
  document.getElementById("noLinkInput").placeholder = en ? "@username or numeric ID" : "@username یا آیدی عددی کاربر";
  setTxt("noLinkBtn", en ? "Connect" : "اتصال");
  setTxt("randTitle", en ? "Random Chat" : "چت تصادفی");
  setTxt("randSub", en ? "Connect anonymously to another bot user" : "اتصال ناشناس به یکی از کاربران ربات");
  setTxt("randBtn", en ? "Start" : "شروع");
  setTxt("inboxTitle", en ? "Queued Messages" : "دریافت پیام‌های صف");
  setTxt("inboxSub", en ? "Send unread messages directly to your Telegram chat" : "ارسال پیام‌های نخوانده مستقیم به چت تلگرام");
  setTxt("receiveBtn", en ? "Receive" : "دریافت");
  setTxt("histTitle", en ? "My Sent History" : "تاریخچه پیام‌های ارسالی من");
  setTxt("clearHistBtn", en ? "Clear" : "پاک کردن");

  // Tab 2
  setTxt("uSetTitle", en ? "Link & Profile Settings" : "تنظیمات لینک و پروفایل");
  setTxt("uSetSub", en ? "Customize how visitors see your anonymous link" : "نمایش لینکت را به سلیقه خودت شخصی‌سازی کن");
  setTxt("previewTagTxt", en ? "Link Preview" : "پیش‌نمایش لینک");
  setTxt("lblAnonName", en ? "My Anonymous Name" : "نام ناشناس من");
  document.getElementById("uAnonName").placeholder = en ? "Display name for your link visitors" : "نام نمایشی برای بازدیدکنندگان لینکت";
  setTxt("lblAnonBio", en ? "Anonymous Bio" : "بیو ناشناس");
  document.getElementById("uAnonBio").placeholder = en ? "Short bio shown under your name" : "یک توضیح کوتاه زیر نامت";
  setTxt("lblAnonWelcome", en ? "Custom Start Text (Your Link)" : "متن شروع ربات (اختصاصی لینک تو)");
  document.getElementById("uAnonWelcome").placeholder = en ? "Welcome text for your link visitors..." : "متنی که وقتی کسی وارد لینکت می‌شه می‌بینه...";
  setTxt("lblAnonChannel", en ? "My Channel" : "کانال من");
  document.getElementById("uAnonChannel").placeholder = en ? "@MyChannel or https://t.me/..." : "@MyChannel یا https://t.me/...";
  setTxt("lblAnonSig", en ? "Message Signature" : "امضای پیام‌ها");
  document.getElementById("uAnonSig").placeholder = en ? "Short signature under your link & replies" : "امضای کوتاه زیر لینک و پاسخ‌ها";
  setTxt("lblRecvMode", en ? "Receive Mode" : "نحوه دریافت پیام‌ها");
  setTxt("optInstant", en ? "Instant (All Messages)" : "فوری (همه پیام‌ها)");
  setTxt("optQueue", en ? "Manual (Receive Button)" : "دستی (با دکمه دریافت پیام)");
  setTxt("optTextOnly", en ? "Text Only" : "فقط پیام متنی");
  setTxt("optPaused", en ? "Pause Receiving" : "توقف موقت دریافت پیام");
  setTxt("lblSeenNotify", en ? "Seen Notification" : "اعلان دیده شدن پیام");
  setTxt("subSeenNotify", en ? "Get notified when your message is read" : "از خوانده شدن پیامت باخبر شو");
  setTxt("saveUserSetTxt", en ? "Save Settings" : "ذخیره تنظیمات");
  setTxt("regenTitle", en ? "Change Anonymous Link" : "تغییر لینک ناشناس");
  setTxt("regenSub", en ? "Old link expires and a new link is created" : "لینک قبلی باطل و لینک جدید ساخته می‌شود");
  setTxt("regenBtn", en ? "Change Link" : "تغییر لینک");

  // Tab 3
  setTxt("uStatsHead", en ? "Stats & Admins" : "آمار و ادمین");
  setTxt("uStatsSub", en ? "Overview of your anonymous link activity" : "نمای کلی از فعالیت لینک ناشناس تو");
  setTxt("uStRecvLbl", en ? "Received" : "دریافتی");
  setTxt("uStSentLbl", en ? "Sent" : "ارسالی");
  setTxt("uStPendingLbl", en ? "Unread Queue" : "در صف نخوانده");
  setTxt("uStBlockedLbl", en ? "Blocked" : "بلاک‌شده‌ها");
  setTxt("linkAdminsTitle", en ? "Link Admins" : "ادمین‌های لینک");
  setTxt("linkAdminsSub", en ? "People who also receive & reply to your link messages" : "افرادی که همزمان پیام‌های لینک تو رو دریافت و پاسخ می‌دن");
  document.getElementById("linkAdminInput").placeholder = en ? "@username or numeric ID" : "@username یا آیدی عددی";
  setTxt("addLinkAdminTxt", en ? "Add" : "افزودن");
  setTxt("unblockAllTitle", en ? "Remove All Blocks" : "حذف همه بلاک‌ها");
  setTxt("unblockAllSub", en ? "Unblock all blocked senders" : "آزاد کردن تمام فرستنده‌های بلاک‌شده");
  setTxt("unblockAllBtn", en ? "Unblock All" : "حذف همه");

  // Story Modal
  setTxt("cardModalTitle", en ? "Story & Channel Card" : "کارت استوری و کانال");
  setTxt("cTabStory", en ? "Story (9:16)" : "استوری (9:16)");
  setTxt("cTabPost", en ? "Post (1:1)" : "پست (1:1)");
  setTxt("downloadCardBtn", en ? "Send to Telegram" : "ارسال به تلگرام");
  setTxt("shareCardBtn", en ? "Share" : "اشتراک‌گذاری");

  updateProfilePreview();
  updateTargetBanner();
  updateUserStatsUI();
  renderLinkAdmins();
  renderUserHistory();
  setTimeout(function() { positionNavSlider(); }, 30);
}

async function toggleLang() {
  haptic("light");
  const next = state.lang === "en" ? "fa" : "en";
  applyLang(next);
  await api("/api/lang", { lang: next });
}

// --- User Tab 1 Actions ---
async function findNoLinkTarget() {
  const q = document.getElementById("noLinkInput").value.trim();
  if (!q) { haptic("error"); return showToast(state.lang === "en" ? "Enter @username or ID" : "یوزرنیم یا آیدی را وارد کن"); }
  haptic("light");
  setBtnLoading("noLinkBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/user/find-target", { query: q });
  setBtnLoading("noLinkBtn", false);
  if (res.ok) {
    haptic("success");
    state.anonTarget = res.targetId;
    state.anonTargetName = res.targetName;
    document.getElementById("noLinkInput").value = "";
    updateTargetBanner();
    showToast(state.lang === "en" ? ("Connected to " + res.targetName) : ("متصل شدی به " + res.targetName));
    document.getElementById("msgInput").focus();
  } else {
    haptic("error");
    showToast(res.error || "کاربر پیدا نشد");
  }
}

async function receivePendingFromApp() {
  haptic("light");
  setBtnLoading("receiveBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/user/receive-pending", {});
  setBtnLoading("receiveBtn", false);
  if (res.ok) {
    if (res.delivered > 0) {
      haptic("success");
      state.uStats.pending = Math.max(0, (state.uStats.pending || 0) - res.delivered);
      updateUserStatsUI();
      showToast(state.lang === "en" ? ("Sent " + res.delivered + " message(s) to your chat") : (res.delivered + " پیام به چت تلگرامت ارسال شد"));
      if (tgApp) setTimeout(function() { tgApp.close(); }, 700);
    } else {
      showToast(state.lang === "en" ? "No unread queued messages" : "پیام نخوانده‌ای در صف نداری");
    }
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

// --- User Tab 2 Actions (Personal Settings) ---
async function saveUserSettings() {
  haptic("light");
  setBtnLoading("saveUserSetBtn", true, state.lang === "en" ? "Saving..." : "در حال ذخیره...");
  const res = await api("/api/user/settings", {
    anonName: document.getElementById("uAnonName").value,
    anonBio: document.getElementById("uAnonBio").value,
    anonWelcome: document.getElementById("uAnonWelcome").value,
    anonChannel: document.getElementById("uAnonChannel").value,
    anonSignature: document.getElementById("uAnonSig").value,
    receiveMode: document.getElementById("uReceiveMode").value,
    seenNotify: document.getElementById("uSeenNotify").checked
  });
  setBtnLoading("saveUserSetBtn", false);
  if (res.ok) {
    haptic("success");
    state.anonName = document.getElementById("uAnonName").value.trim();
    state.anonBio = document.getElementById("uAnonBio").value.trim();
    updateProfilePreview();
    showToast(state.lang === "en" ? "Settings saved successfully" : "تنظیمات با موفقیت ذخیره شد");
  } else {
    haptic("error");
    showToast(res.error || "خطا در ذخیره تنظیمات");
  }
}

function confirmRegenLink() {
  const en = state.lang === "en";
  openConfirmModal(
    en ? "Change Anonymous Link?" : "تغییر لینک ناشناس",
    en ? "Your old anonymous link will stop working permanently and a new link will be generated." : "لینک قبلی تو برای همیشه باطل می‌شه و یک لینک جدید برات ساخته می‌شه. مطمئنی؟",
    en ? "Yes, Change Link" : "بله، تغییر بده",
    regenMyLink
  );
}

async function regenMyLink() {
  setBtnLoading("regenBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/user/regen-link", {});
  setBtnLoading("regenBtn", false);
  if (res.ok && res.anonCode) {
    state.anonCode = res.anonCode;
    copyMyAnonLink();
  } else {
    haptic("error");
    showToast(res.error || "خطا در تغییر لینک");
  }
}

// --- User Tab 3 Actions (Unblock All & Link Admins) ---
function confirmUnblockAll() {
  const en = state.lang === "en";
  openConfirmModal(
    en ? "Remove All Blocks?" : "حذف همه بلاک‌ها",
    en ? "All senders you previously blocked will be able to message you again." : "تمام فرستنده‌هایی که قبلاً بلاک کرده بودی آزاد می‌شن و دوباره می‌تونن بهت پیام بدن. مطمئنی؟",
    en ? "Yes, Unblock All" : "بله، حذف کن",
    unblockAllSenders
  );
}

async function unblockAllSenders() {
  setBtnLoading("unblockAllBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/user/unblock-all", {});
  setBtnLoading("unblockAllBtn", false);
  if (res.ok) {
    haptic("success");
    state.uStats.blocked = 0;
    updateUserStatsUI();
    showToast(state.lang === "en" ? ("Unblocked " + res.count + " sender(s)") : (res.count + " نفر آنبلاک شدن"));
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

async function addLinkAdmin() {
  const q = document.getElementById("linkAdminInput").value.trim();
  if (!q) { haptic("error"); return showToast(state.lang === "en" ? "Enter @username or ID" : "یوزرنیم یا آیدی را وارد کن"); }
  haptic("light");
  setBtnLoading("addLinkAdminBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/user/link-admin", { action: "add", query: q });
  setBtnLoading("addLinkAdminBtn", false);
  if (res.ok) {
    haptic("success");
    state.linkAdmins = res.linkAdmins || [];
    document.getElementById("linkAdminInput").value = "";
    renderLinkAdmins();
    showToast(state.lang === "en" ? "Link admin added" : "ادمین لینک اضافه شد");
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

async function removeLinkAdmin(aid) {
  haptic("light");
  const res = await api("/api/user/link-admin", { action: "remove", adminId: aid });
  if (res.ok) {
    haptic("success");
    state.linkAdmins = res.linkAdmins || [];
    renderLinkAdmins();
    showToast(state.lang === "en" ? "Admin removed" : "ادمین حذف شد");
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

// --- Composer Helpers ---
function onSpoilerToggle() {
  haptic("light");
  const checked = document.getElementById("spoilerCheck").checked;
  document.getElementById("spoilerPill").classList.toggle("on", checked);
}

function onFilePick() {
  const f = document.getElementById("fileInput").files[0];
  const wrap = document.getElementById("fileInfoWrap");
  if (f) {
    document.getElementById("fileInfo").textContent = f.name + " (" + (f.size / 1048576).toFixed(1) + " MB)";
    wrap.classList.remove("hidden");
  } else {
    wrap.classList.add("hidden");
  }
}

function clearPickedFile() {
  haptic("light");
  document.getElementById("fileInput").value = "";
  document.getElementById("fileInfoWrap").classList.add("hidden");
}

function onAdminFilePick() {
  const f = document.getElementById("adminFileInput").files[0];
  const wrap = document.getElementById("adminFileInfoWrap");
  if (f) {
    document.getElementById("adminFileInfo").textContent = f.name + " (" + (f.size / 1048576).toFixed(1) + " MB)";
    wrap.classList.remove("hidden");
  } else {
    wrap.classList.add("hidden");
  }
}

function clearAdminFile() {
  haptic("light");
  document.getElementById("adminFileInput").value = "";
  document.getElementById("adminFileInfoWrap").classList.add("hidden");
}

function getHistory() {
  try { return JSON.parse(safeGet("lg_hist", "[]")); } catch { return []; }
}
function saveHistory(entry) {
  const arr = getHistory();
  arr.unshift(entry);
  if (arr.length > 25) arr.length = 25;
  safeSet("lg_hist", JSON.stringify(arr));
  renderUserHistory();
}
function clearHistory() {
  haptic("light");
  safeSet("lg_hist", "[]");
  renderUserHistory();
  showToast(state.lang === "en" ? "History cleared" : "تاریخچه پاک شد");
}
function renderUserHistory() {
  const box = document.getElementById("userHistoryList");
  if (!box) return;
  box.innerHTML = "";
  const arr = getHistory();
  if (!arr.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = state.lang === "en" ? "No messages sent yet." : "هنوز پیامی ارسال نکردی";
    box.appendChild(empty);
    return;
  }
  arr.forEach(function(item) {
    const d = document.createElement("div");
    d.className = "item";
    const t = document.createElement("div");
    t.style.fontSize = "13.5px";
    t.textContent = item.text;
    const m = document.createElement("div");
    m.className = "muted";
    m.style.marginTop = "4px";
    m.textContent = item.time;
    d.appendChild(t);
    d.appendChild(m);
    box.appendChild(d);
  });
}

async function sendUserMsg() {
  const text = document.getElementById("msgInput").value.trim();
  const file = document.getElementById("fileInput").files[0];
  const spoiler = document.getElementById("spoilerCheck").checked;
  if (!text && !file) {
    haptic("error");
    return showToast(state.lang === "en" ? "Write a message or pick a file" : "متن بنویس یا فایل انتخاب کن");
  }

  haptic("light");
  setBtnLoading("sendBtn", true, state.lang === "en" ? "Sending..." : "در حال ارسال...");
  let res;
  if (file) {
    if (file.size > 20 * 1024 * 1024) {
      setBtnLoading("sendBtn", false);
      haptic("error");
      return showToast(state.lang === "en" ? "Over 20MB! Send via Telegram chat." : "حجم بالای ۲۰ مگابایت است؛ از چت تلگرام بفرست.");
    }
    const fd = new FormData();
    fd.append("initData", tgApp ? tgApp.initData : "");
    fd.append("file", file);
    fd.append("caption", text);
    fd.append("spoiler", spoiler ? "1" : "0");
    try {
      const r = await fetch("/api/send-media", { method: "POST", body: fd });
      res = await r.json();
    } catch { res = { ok: false, error: "خطا در آپلود فایل" }; }
  } else {
    res = await api("/api/send", { text: text, spoiler: spoiler });
  }
  setBtnLoading("sendBtn", false);
  if (res.ok) {
    haptic("success");
    state.uStats.sent = (state.uStats.sent || 0) + 1;
    updateUserStatsUI();
    saveHistory({
      text: (file ? "[" + file.name + "]" + (text ? " — " + text : "") : text),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    });
    document.getElementById("msgInput").value = "";
    clearPickedFile();
    showToast(state.lang === "en" ? "Message sent anonymously" : "پیام با موفقیت ارسال شد");
  } else {
    haptic("error");
    showToast(res.error || "خطا در ارسال");
  }
}

async function startRandomFromApp() {
  haptic("light");
  setBtnLoading("randBtn", true, state.lang === "en" ? "..." : "...");
  const res = await api("/api/start-random", {});
  setBtnLoading("randBtn", false);
  if (res.ok) {
    haptic("success");
    showToast(state.lang === "en" ? "Started in Telegram chat" : "در چت تلگرام فعال شد");
    if (tgApp) tgApp.close();
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

// --- Admin View Functions ---
function renderUsersList() {
  const q = (document.getElementById("userSearch").value || "").trim().toLowerCase();
  const list = document.getElementById("usersList");
  list.innerHTML = "";
  const filtered = state.users.filter(function(u) {
    if (!q) return true;
    return String(u.user_id).includes(q)
      || (u.first_name || "").toLowerCase().includes(q)
      || (u.username || "").toLowerCase().includes(q);
  });
  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "کاربری پیدا نشد.";
    list.appendChild(empty);
    return;
  }
  filtered.forEach(function(u) {
    const isBlk = state.blocks.indexOf(u.user_id) !== -1;
    const div = document.createElement("div");
    div.className = "item row";

    const infoWrap = document.createElement("div");
    const nameEl = document.createElement("b");
    nameEl.style.fontSize = "13.5px";
    nameEl.textContent = u.first_name || "User";
    const metaEl = document.createElement("div");
    metaEl.className = "muted";
    metaEl.textContent = u.user_id + (u.username ? " (@" + u.username + ")" : "");
    infoWrap.appendChild(nameEl);
    infoWrap.appendChild(metaEl);

    const actions = document.createElement("div");
    actions.className = "row";

    const replyBtn = document.createElement("button");
    replyBtn.className = "btn btn-xs";
    replyBtn.textContent = "پاسخ";
    replyBtn.onclick = function() { pickUser(u.user_id); };

    const blkBtn = document.createElement("button");
    blkBtn.className = "btn btn-xs" + (isBlk ? "" : " btn-danger");
    blkBtn.textContent = isBlk ? "آنبلاک" : "بلاک";
    blkBtn.onclick = function() { toggleBlock(u.user_id, isBlk); };

    actions.appendChild(replyBtn);
    actions.appendChild(blkBtn);
    div.appendChild(infoWrap);
    div.appendChild(actions);
    list.appendChild(div);
  });
}

function renderTopicLinks() {
  const box = document.getElementById("topicLinksBox");
  box.innerHTML = "";
  const base = state.botUsername ? ("https://t.me/" + state.botUsername + "?start=") : "?start=";
  const items = [
    ["سوال", "question"],
    ["اعتراف", "confession"],
    ["پیشنهاد", "suggestion"],
    ["انتقاد", "critique"]
  ];
  items.forEach(function(pair) {
    const row = document.createElement("div");
    row.className = "item row";
    const lbl = document.createElement("span");
    lbl.style.fontWeight = "600";
    lbl.style.color = "var(--text)";
    lbl.textContent = pair[0];
    const btn = document.createElement("button");
    btn.className = "btn btn-xs";
    btn.textContent = "کپی لینک";
    btn.onclick = function() {
      const link = base + pair[1];
      if (navigator.clipboard) navigator.clipboard.writeText(link).catch(function(){});
      haptic("success");
      showToast("کپی شد: " + link);
    };
    row.appendChild(lbl);
    row.appendChild(btn);
    box.appendChild(row);
  });
}

function renderAdmin(admin) {
  state.users = admin.users || [];
  state.blocks = admin.blocks || [];
  state.botUsername = admin.botUsername || state.botUsername || "";
  document.getElementById("stUsers").textContent = admin.stats.users;
  document.getElementById("stBlocks").textContent = admin.stats.blocks;
  document.getElementById("stQueue").textContent = admin.stats.queue;
  document.getElementById("stActive").textContent = admin.stats.activeRandom;
  document.getElementById("autoReplyInput").value = admin.autoReply || "";
  document.getElementById("welcomeInput").value = admin.welcomeText || "";

  renderUsersList();
  renderTopicLinks();

  const sel = document.getElementById("randomUserSelect");
  sel.innerHTML = "";
  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = "-- انتخاب کاربر --";
  sel.appendChild(defOpt);
  state.users.forEach(function(u) {
    const opt = document.createElement("option");
    opt.value = u.user_id;
    opt.textContent = (u.first_name || "User") + " (" + u.user_id + ")";
    sel.appendChild(opt);
  });
  renderQuickReplies();
}

function pickUser(uid) {
  haptic("light");
  document.getElementById("replyUid").value = uid;
  document.getElementById("replyText").focus();
}

async function toggleBlock(uid, isBlk) {
  haptic("light");
  const res = await api("/api/admin/block", { userId: uid, action: isBlk ? "unblock" : "block" });
  if (res.ok) { haptic("success"); showToast(isBlk ? "آنبلاک شد" : "بلاک شد"); init(); }
  else { haptic("error"); showToast(res.error || "خطا"); }
}

async function saveSettings() {
  haptic("light");
  const res = await api("/api/admin/settings", {
    paused: document.getElementById("pauseToggle").checked,
    randomEnabled: document.getElementById("randomToggle").checked,
    autoReply: document.getElementById("autoReplyInput").value,
    welcomeText: document.getElementById("welcomeInput").value
  });
  haptic(res.ok ? "success" : "error");
  showToast(res.ok ? "تنظیمات ذخیره شد" : (res.error || "خطا در ذخیره"));
}

async function sendAdminReply() {
  const uid = document.getElementById("replyUid").value.trim();
  const text = document.getElementById("replyText").value.trim();
  const file = document.getElementById("adminFileInput").files[0];
  if (!uid || (!text && !file)) {
    haptic("error");
    return showToast("آیدی کاربر و متن یا فایل را وارد کن");
  }
  haptic("light");
  setBtnLoading("adminReplyBtn", true, "در حال ارسال...");

  let res;
  if (file) {
    if (file.size > 20 * 1024 * 1024) {
      setBtnLoading("adminReplyBtn", false);
      haptic("error");
      return showToast("حجم فایل بالای ۲۰ مگابایت است");
    }
    const fd = new FormData();
    fd.append("initData", tgApp ? tgApp.initData : "");
    fd.append("file", file);
    fd.append("caption", text);
    fd.append("targetUserId", uid);
    try {
      const r = await fetch("/api/send-media", { method: "POST", body: fd });
      res = await r.json();
    } catch { res = { ok: false, error: "خطا در ارسال فایل" }; }
  } else {
    res = await api("/api/admin/reply", { userId: uid, text: text });
  }
  setBtnLoading("adminReplyBtn", false);
  if (res.ok) {
    haptic("success");
    document.getElementById("replyText").value = "";
    clearAdminFile();
    showToast("پاسخ ارسال شد");
  } else {
    haptic("error");
    showToast(res.error || "خطا");
  }
}

async function sendBroadcast() {
  const text = document.getElementById("broadcastInput").value.trim();
  if (!text) { haptic("error"); return showToast("متن پیام همگانی را بنویس"); }
  const btn = document.getElementById("broadcastBtn");
  const origLabel = btn.textContent;
  btn.disabled = true;
  haptic("light");
  let offset = 0, totalSent = 0, totalFailed = 0, done = false;
  while (!done) {
    const res = await api("/api/admin/broadcast", { text: text, offset: offset });
    if (!res.ok) {
      btn.disabled = false;
      btn.textContent = origLabel;
      haptic("error");
      return showToast(res.error || "خطا در ارسال");
    }
    totalSent += (res.sent || 0);
    totalFailed += (res.failed || 0);
    offset = res.nextOffset || (offset + 25);
    done = !!res.done;
    btn.textContent = "در حال ارسال... (" + Math.min(offset, res.total || offset) + "/" + (res.total || offset) + ")";
  }
  btn.disabled = false;
  btn.textContent = origLabel;
  haptic("success");
  document.getElementById("broadcastInput").value = "";
  showToast("ارسال شد: " + totalSent + " موفق / " + totalFailed + " ناموفق");
}

async function loadRandomLogs() {
  const uid = document.getElementById("randomUserSelect").value;
  const box = document.getElementById("randomLogsBox");
  box.innerHTML = "";
  if (!uid) return;
  const loading = document.createElement("div");
  loading.className = "empty-state";
  loading.textContent = "در حال بارگذاری...";
  box.appendChild(loading);

  const res = await api("/api/admin/random-logs", { userId: uid });
  box.innerHTML = "";
  if (!res.ok) {
    const err = document.createElement("div");
    err.className = "empty-state";
    err.textContent = res.error || "خطا در دریافت";
    box.appendChild(err);
    return;
  }
  if (!res.messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "هیچ پیام چت تصادفی ثبت نشده.";
    box.appendChild(empty);
    return;
  }
  res.messages.forEach(function(m) {
    const d = document.createElement("div");
    d.className = "item";

    const header = document.createElement("div");
    header.className = "muted";
    header.textContent = (m.sender_id === uid ? "ارسالی به " + m.receiver_id : "دریافتی از " + m.sender_id) + " (جلسه #" + m.session_id + ")";
    d.appendChild(header);

    if (m.content) {
      const bodyEl = document.createElement("div");
      bodyEl.style.marginTop = "4px";
      bodyEl.textContent = m.content;
      d.appendChild(bodyEl);
    }
    if (m.file_id) {
      const mBtn = document.createElement("button");
      mBtn.className = "btn btn-xs btn-primary";
      mBtn.style.marginTop = "6px";
      mBtn.textContent = "ارسال " + m.msg_type + " به تلگرام من";
      mBtn.onclick = function() { sendLoggedMedia(m.msg_type, m.file_id, m.content || ""); };
      d.appendChild(mBtn);
    }
    box.appendChild(d);
  });
}

async function sendLoggedMedia(msgType, fileId, caption) {
  haptic("light");
  const res = await api("/api/admin/send-logged-media", { msgType: msgType, fileId: fileId, caption: caption });
  haptic(res.ok ? "success" : "error");
  showToast(res.ok ? "به تلگرامت ارسال شد" : (res.error || "خطا در ارسال فایل"));
}

function getQuickReplies() {
  try { return JSON.parse(safeGet("lg_qr", "[]")); } catch { return []; }
}
function renderQuickReplies() {
  const box = document.getElementById("quickReplies");
  box.innerHTML = "";
  getQuickReplies().forEach(function(txt, idx) {
    const span = document.createElement("span");
    span.className = "chip";
    const t = document.createElement("span");
    t.textContent = txt;
    t.style.cursor = "pointer";
    t.onclick = function() { haptic("light"); document.getElementById("replyText").value = txt; };
    const x = document.createElement("span");
    x.textContent = "×";
    x.style.cursor = "pointer";
    x.onclick = function() {
      haptic("light");
      const arr = getQuickReplies(); arr.splice(idx, 1);
      safeSet("lg_qr", JSON.stringify(arr)); renderQuickReplies();
    };
    span.appendChild(t); span.appendChild(x); box.appendChild(span);
  });
}
function addQuickReply() {
  const txt = document.getElementById("replyText").value.trim();
  if (!txt) { haptic("error"); return showToast("اول متن پاسخ را بنویس"); }
  haptic("success");
  const arr = getQuickReplies(); arr.push(txt);
  safeSet("lg_qr", JSON.stringify(arr)); renderQuickReplies();
}

async function init() {
  document.getElementById("retryBtn").classList.add("hidden");
  document.getElementById("loadingText").textContent = "در حال بارگذاری...";
  const res = await api("/api/bootstrap", {});
  if (!res.ok) {
    document.getElementById("loadingText").textContent = res.error || "خطا در اتصال";
    document.getElementById("retryBtn").classList.remove("hidden");
    return;
  }
  document.getElementById("loadingBox").classList.add("hidden");
  document.getElementById("app").classList.remove("hidden");

  state.isAdmin = !!res.isAdmin;
  state.botUsername = res.botUsername || "";
  state.botName = (res.botName && res.botName !== "ربات ناشناس") ? res.botName : "ناشناس | anony";
  document.getElementById("appTitle").textContent = state.botName;
  document.title = state.botName;
  state.maxLinkAdmins = res.maxLinkAdmins || 5;

  if (res.user) {
    state.userId = res.user.id || "";
    state.userName = res.user.name || "User";
    state.anonCode = res.user.anonCode || "";
    if (res.user.settings) {
      state.anonName = res.user.settings.anonName || "";
      state.anonBio = res.user.settings.anonBio || "";
    }
    state.anonTarget = res.user.anonTarget || "";
    state.anonTargetName = res.user.anonTargetName || "";
    state.linkAdmins = res.user.linkAdmins || [];
    state.uStats = res.user.stats || { recv: 0, sent: 0, pending: 0, blocked: 0 };

    if (res.user.settings) {
      document.getElementById("uAnonName").value = res.user.settings.anonName || "";
      document.getElementById("uAnonBio").value = res.user.settings.anonBio || "";
      document.getElementById("uAnonWelcome").value = res.user.settings.anonWelcome || "";
      document.getElementById("uAnonChannel").value = res.user.settings.anonChannel || "";
      document.getElementById("uAnonSig").value = res.user.settings.anonSignature || "";
      document.getElementById("uReceiveMode").value = res.user.settings.receiveMode || "instant";
      document.getElementById("uSeenNotify").checked = res.user.settings.seenNotify !== false;
    }
  }
  applyLang(res.lang || "fa");

  if (res.isAdmin && res.admin) {
    document.getElementById("adminView").classList.remove("hidden");
    document.getElementById("pauseToggle").checked = !!res.paused;
    document.getElementById("randomToggle").checked = !!res.randomEnabled;
    renderAdmin(res.admin);
  } else {
    document.getElementById("userView").classList.remove("hidden");
    renderUserHistory();
    requestAnimationFrame(function() { positionNavSlider(); });
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function() { positionNavSlider(); }).catch(function() {});
    }
  }
}
window.addEventListener("error", function(ev) {
  const box = document.getElementById("loadingBox");
  if (box && !box.classList.contains("hidden")) {
    const lt = document.getElementById("loadingText");
    const rb = document.getElementById("retryBtn");
    if (lt) lt.textContent = "خطا در اجرای صفحه: " + (ev && ev.message ? ev.message : "نامشخص");
    if (rb) rb.classList.remove("hidden");
  }
});
init().catch(function(err) {
  const lt = document.getElementById("loadingText");
  const rb = document.getElementById("retryBtn");
  if (lt) lt.textContent = "خطا در بارگذاری: " + (err && err.message ? err.message : "اتصال ناموفق");
  if (rb) rb.classList.remove("hidden");
});
</script>
</body>
</html>`;

// ---
// Main Worker Entrypoint
// ---
export default {
  async fetch(request, env) {
    try {
      bindEnvSecrets(env);
      const url = new URL(request.url);
      const origin = url.origin;

      if (url.pathname === "/setup") {
        const adm = CLEAN_ADMIN();
        const providedKey = (url.searchParams.get("key") || "").trim();
        if (adm && adm !== "YOUR_ADMIN_ID_HERE" && providedKey !== adm) {
          return jsonRes({ ok: false, error: "دسترسی غیرمجاز؛ لطفاً آدرس را به شکل /setup?key=آیدی_ادمین باز کنید." }, 403);
        }
        let d1Status = "❌ دیتابیس D1 متصل نیست";
        const d1Bound = !!env.DB;
        if (d1Bound) {
          await initDB(env.DB, true);
          await getBotInfo(env.DB, true);
          await cleanupOldRecords(env.DB);
        }
        const miniAppUrl = `${origin}/app`;
        const secretToken = await getWebhookSecret();
        const webhookPayload = secretToken
          ? { url: `${origin}/webhook`, secret_token: secretToken }
          : { url: `${origin}/webhook` };
        const [webhook, menu_button, user_commands, admin_commands] = await Promise.all([
          tg("setWebhook", webhookPayload),
          tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Open", web_app: { url: miniAppUrl } } }),
          tg("setMyCommands", {
            commands: [
              { command: "start", description: "شروع ربات" },
              { command: "mylink", description: "💌 لینک ناشناس من" },
              { command: "inbox", description: "📥 دریافت پیام" },
              { command: "settings", description: "⚙️ تنظیمات" },
              { command: "random", description: "🟣 چت تصادفی" },
              { command: "next", description: "🟡 نفر بعدی" },
              { command: "end", description: "🔴 پایان چت" },
              { command: "lang", description: "🟠 تغییر زبان" },
              { command: "help", description: "⚪ راهنمای سریع" }
            ]
          }),
          tg("setMyCommands", {
            scope: { type: "chat", chat_id: CLEAN_ADMIN() },
            commands: [
              { command: "start", description: "شروع" },
              { command: "mylink", description: "💌 لینک ناشناس من" },
              { command: "inbox", description: "📥 دریافت پیام" },
              { command: "settings", description: "⚙️ تنظیمات" },
              { command: "random", description: "🟣 چت تصادفی" }
            ]
          })
        ]);

        return jsonRes({
          d1_bound: d1Bound,
          d1_status: d1Status,
          admin_id_set: CLEAN_ADMIN() !== "YOUR_ADMIN_ID_HERE",
          webhook_secured: !!secretToken,
          mini_app_url: miniAppUrl,
          webhook,
          menu_button,
          user_commands,
          admin_commands
        });
      }

      if (url.pathname === "/app") {
        return new Response(MINI_APP_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      if (url.pathname === "/webhook" && request.method === "POST") {
        const expectedSecret = await getWebhookSecret();
        const gotSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
        if (expectedSecret && gotSecret !== expectedSecret) {
          return new Response("Unauthorized", { status: 403 });
        }
        try {
          const update = await request.json();
          await handleUpdate(update, env);
          if (env.DB && Math.random() < 0.01) {
            await cleanupOldRecords(env.DB);
          }
        } catch {}
        return new Response("OK");
      }

      if (url.pathname.startsWith("/api/")) {
        return handleApi(request, url, env);
      }

    } catch (err) {
      return jsonRes({ ok: false, error: "خطای داخلی ورکر: " + (err && err.message ? err.message : String(err)) }, 500);
    }
  }
};
