/**
 * 📡 MEME RADAR BOT — Cloudflare Workers সংস্করণ (সবসময় চালু)
 * ------------------------------------------------------------
 * - টেলিগ্রাম মেসেজ/বাটনের উত্তর সাথে সাথে দেয় (webhook)
 * - প্রতি মিনিটে: পুরনো কমান্ড/উত্তর মেসেজ ডিলিট করে
 * - প্রতি ১৫ মিনিটে: ভাইরাল জিনিস খুঁজে AI দিয়ে যাচাই করে সিগন্যাল পাঠায়
 * - সিগন্যাল মেসেজ কখনো ডিলিট হয় না
 *
 * দরকারি সেটিং (Cloudflare এ):
 *   Secrets : BOT_TOKEN, OWNER_ID, GEMINI_API_KEY, WEBHOOK_SECRET
 *   Binding : D1 database, নাম DB
 *   Cron    : * * * * *
 */

// ================= সেটিংস =================
const SCAN_EVERY_MIN = 15;     // কত মিনিট পরপর স্ক্যান
const MIN_SCORE = 7;           // এর কম স্কোর হলে সিগন্যাল যাবে না
const DELETE_AFTER_SEC = 60;   // কমান্ড/উত্তর কত সেকেন্ড পরে ডিলিট হবে
const MAX_SENDS_PER_SCAN = 12; // এক স্ক্যানে মোট কতটা মেসেজ (ফ্রি প্ল্যানের সীমার জন্য)

const GEMINI_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-flash-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
];
const TRENDS_COUNTRIES = ["US", "GB"];
const SUBREDDITS = ["memes", "wholesomememes", "aww", "AnimalsBeingDerps", "Damnthatsinteresting"];
const UA = "meme-radar-bot/2.0 (telegram alert bot)";

// ================= ছোট সাহায্যকারী =================
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const bn = (s) => String(s).replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[d]);
const LINE = "━━━━━━━━━━━━━━━━━━";

function ago(ms) {
  if (!ms) return "এখনো হয়নি";
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "এইমাত্র";
  if (m < 60) return `${bn(m)} মিনিট আগে`;
  return `${bn(Math.floor(m / 60))} ঘণ্টা ${bn(m % 60)} মিনিট আগে`;
}

function nextScanText(state) {
  if (state.forceScan) return "১ মিনিটের মধ্যে ⚡";
  const left = (state.lastScan || 0) + SCAN_EVERY_MIN * 60000 - Date.now();
  if (left <= 60000) return "১ মিনিটের মধ্যে";
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  return `${bn(m)} মিনিট ${bn(s)} সেকেন্ড`;
}

// ================= ডাটাবেস (D1) =================
async function initDb(env) {
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS trash (chat_id INTEGER, message_id INTEGER, delete_at INTEGER, PRIMARY KEY (chat_id, message_id))"),
  ]);
}

async function loadState(env) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'state'").first();
  let s = {};
  try { s = row ? JSON.parse(row.v) : {}; } catch { s = {}; }
  s.admins ??= [];
  s.seen ??= [];
  s.lastScan ??= 0;
  s.totalScans ??= 0;
  s.totalSignals ??= 0;
  s.awaitAdd ??= false;
  s.forceScan ??= false;
  return s;
}

async function saveState(env, s) {
  s.seen = s.seen.slice(-1000);
  await env.DB.prepare("INSERT INTO kv (k, v) VALUES ('state', ?1) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(JSON.stringify(s)).run();
}

// মেসেজকে "ডিলিট তালিকায়" রাখে
async function trash(env, chatId, messageId) {
  if (!chatId || !messageId) return;
  await env.DB.prepare(
    "INSERT INTO trash (chat_id, message_id, delete_at) VALUES (?1, ?2, ?3) " +
    "ON CONFLICT(chat_id, message_id) DO UPDATE SET delete_at = excluded.delete_at"
  ).bind(chatId, messageId, Date.now() + DELETE_AFTER_SEC * 1000).run();
}

async function cleanup(env, limit) {
  const { results } = await env.DB.prepare(
    "SELECT chat_id, message_id FROM trash WHERE delete_at <= ?1 LIMIT ?2"
  ).bind(Date.now(), limit).all();
  if (!results || !results.length) return;
  for (const r of results) {
    await tg(env, "deleteMessage", { chat_id: r.chat_id, message_id: r.message_id });
  }
  await env.DB.batch(results.map((r) =>
    env.DB.prepare("DELETE FROM trash WHERE chat_id = ?1 AND message_id = ?2").bind(r.chat_id, r.message_id)
  ));
}

// ================= টেলিগ্রাম =================
async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j.ok && !String(j.description || "").includes("not modified")) {
      console.log(`[telegram ${method}]`, JSON.stringify(j).slice(0, 200));
    }
    return j;
  } catch (e) {
    console.log(`[telegram ${method}] error`, e.message);
    return { ok: false };
  }
}

const ownerId = (env) => Number(env.OWNER_ID);
const isOwner = (env, uid) => uid === ownerId(env);
const isAdmin = (env, s, uid) => isOwner(env, uid) || s.admins.includes(uid);
const receivers = (env, s) => [ownerId(env), ...s.admins.filter((a) => a !== ownerId(env))];

// ================= প্রিমিয়াম প্যানেল =================
function homeView(env, s, uid) {
  const owner = isOwner(env, uid);
  const text = [
    "📡 <b>MEME RADAR</b>  ·  <i>Premium</i>",
    LINE,
    "🟢 স্ট্যাটাস: <b>সক্রিয় · ২৪/৭</b>",
    `⏱ পরের স্ক্যান: <b>${nextScanText(s)}</b>`,
    `🕒 শেষ স্ক্যান: <b>${ago(s.lastScan)}</b>`,
    `🎯 ন্যূনতম স্কোর: <b>${bn(MIN_SCORE)}/১০</b>`,
    `📊 মোট সিগন্যাল: <b>${bn(s.totalSignals)}</b>  ·  স্ক্যান: <b>${bn(s.totalScans)}</b>`,
    `👥 অ্যাডমিন: <b>${bn(s.admins.length)}</b> জন`,
    LINE,
    owner ? "👑 আপনি: <b>ওনার</b>" : "🛡 আপনি: <b>অ্যাডমিন</b>",
    `<i>🧹 এই প্যানেল ${bn(DELETE_AFTER_SEC)} সেকেন্ড পর নিজে মুছে যাবে</i>`,
  ].join("\n");

  const kb = [
    [{ text: "🔄 রিফ্রেশ", callback_data: "home" }, { text: "⚡ এখনই স্ক্যান", callback_data: "scan" }],
  ];
  if (owner) kb.push([{ text: "👥 অ্যাডমিন তালিকা", callback_data: "admins" }, { text: "➕ অ্যাডমিন যোগ", callback_data: "add" }]);
  kb.push([{ text: "🆔 আমার আইডি", callback_data: "myid" }, { text: "❓ সাহায্য", callback_data: "help" }]);
  return { text, kb };
}

function adminsView(env, s) {
  const list = s.admins.length
    ? s.admins.map((a, i) => `${bn(i + 1)}. <code>${a}</code>`).join("\n")
    : "<i>এখনো কোনো অ্যাডমিন নেই</i>";
  const text = [
    "👥 <b>অ্যাডমিন তালিকা</b>",
    LINE,
    `👑 ওনার: <code>${ownerId(env)}</code>`,
    "",
    list,
    LINE,
    "<i>কাউকে বাদ দিতে নিচে তার বাটনে চাপুন</i>",
  ].join("\n");
  const kb = s.admins.map((a) => [{ text: `❌ বাদ দিন · ${a}`, callback_data: `rm:${a}` }]);
  kb.push([{ text: "➕ অ্যাডমিন যোগ", callback_data: "add" }, { text: "⬅️ ফিরে যান", callback_data: "home" }]);
  return { text, kb };
}

const addView = () => ({
  text: [
    "➕ <b>নতুন অ্যাডমিন যোগ</b>",
    LINE,
    "নতুন অ্যাডমিনের <b>টেলিগ্রাম আইডি</b> (শুধু নম্বর) এখানে পাঠান।",
    "",
    "উদাহরণ: <code>123456789</code>",
    "",
    "💡 আইডি জানতে উনি বটে /start দিলে বট ওনার আইডি দেখিয়ে দেবে।",
  ].join("\n"),
  kb: [[{ text: "✖️ বাতিল", callback_data: "home" }]],
});

const helpView = () => ({
  text: [
    "❓ <b>কীভাবে কাজ করে</b>",
    LINE,
    `📡 প্রতি ${bn(SCAN_EVERY_MIN)} মিনিটে Google Trends আর Reddit থেকে ভাইরাল জিনিস খোঁজে`,
    "🤖 Gemini AI প্রতিটা যাচাই করে স্কোর দেয়",
    `🔥 স্কোর ${bn(MIN_SCORE)}+ হলে সিগন্যাল আসে, সাথে টোকেনের নাম, টিকার, ডিসক্রিপশন আর X পোস্ট`,
    "🧹 কমান্ড আর উত্তর ১ মিনিট পর মুছে যায়",
    "📌 সিগন্যাল মেসেজ কখনো মোছে না",
    LINE,
    "⚠️ <i>AI-এর অনুমান মাত্র, গ্যারান্টি না।</i>",
  ].join("\n"),
  kb: [[{ text: "⬅️ ফিরে যান", callback_data: "home" }]],
});

async function sendView(env, chatId, view) {
  const r = await tg(env, "sendMessage", {
    chat_id: chatId, text: view.text, parse_mode: "HTML",
    reply_markup: { inline_keyboard: view.kb },
  });
  if (r.ok) await trash(env, chatId, r.result.message_id);
}

async function editView(env, chatId, messageId, view) {
  await tg(env, "editMessageText", {
    chat_id: chatId, message_id: messageId, text: view.text, parse_mode: "HTML",
    reply_markup: { inline_keyboard: view.kb },
  });
  await trash(env, chatId, messageId); // চাপ দিলে মোছার সময় আবার ৬০ সেকেন্ড বাড়ে
}

async function sendNote(env, chatId, text) {
  const r = await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
  if (r.ok) await trash(env, chatId, r.result.message_id);
}

// ================= মেসেজ আর বাটন হ্যান্ডেল =================
async function addAdmin(env, s, chatId, idText) {
  const id = Number(idText);
  if (!/^\d{5,15}$/.test(idText)) {
    await sendNote(env, chatId, "⚠️ সঠিক আইডি দিন, শুধু নম্বর। যেমন: <code>123456789</code>");
    return false;
  }
  if (id === ownerId(env) || s.admins.includes(id)) {
    await sendNote(env, chatId, "ℹ️ এই আইডি আগে থেকেই আছে।");
    return false;
  }
  s.admins.push(id);
  s.awaitAdd = false;
  await sendNote(env, chatId, `✅ অ্যাডমিন যোগ হয়েছে: <code>${id}</code>\n⚠️ উনি যেন একবার বটে /start দেন, না হলে টেলিগ্রাম সিগন্যাল পাঠাতে দেয় না।`);
  await tg(env, "sendMessage", { chat_id: id, text: "🎉 আপনাকে <b>Meme Radar</b>-এর অ্যাডমিন করা হয়েছে!\n/start চাপুন।", parse_mode: "HTML" });
  return true;
}

async function handleMessage(env, s, msg) {
  if (msg.chat?.type !== "private") return false;
  const uid = msg.from?.id;
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  await trash(env, chatId, msg.message_id); // ইউজারের মেসেজও মুছে যাবে

  if (!isAdmin(env, s, uid)) {
    await sendNote(env, chatId, `⛔ <b>অনুমতি নেই</b>\n${LINE}\nআপনার আইডি: <code>${uid}</code>\nঅনুমতি চাইলে আইডিটা বটের ওনারকে পাঠান।`);
    return false;
  }

  // ওনার আইডি পাঠাচ্ছে (➕ বাটনের পরে)
  if (isOwner(env, uid) && s.awaitAdd && /^\d+$/.test(text)) {
    const changed = await addAdmin(env, s, chatId, text);
    if (changed) await sendView(env, chatId, homeView(env, s, uid));
    return changed;
  }

  const [cmdRaw, arg = ""] = text.split(/\s+/);
  const cmd = (cmdRaw || "").split("@")[0].toLowerCase();

  if (cmd === "/addadmin" && isOwner(env, uid)) return addAdmin(env, s, chatId, arg);
  if (cmd === "/removeadmin" && isOwner(env, uid)) {
    const before = s.admins.length;
    s.admins = s.admins.filter((a) => a !== Number(arg));
    await sendNote(env, chatId, s.admins.length < before ? `🗑 বাদ দেওয়া হয়েছে: <code>${esc(arg)}</code>` : "এই আইডি তালিকায় নেই।");
    return s.admins.length < before;
  }
  if (cmd === "/admins" && isOwner(env, uid)) { await sendView(env, chatId, adminsView(env, s)); return false; }
  if (cmd === "/id") { await sendNote(env, chatId, `🆔 আপনার আইডি: <code>${uid}</code>`); return false; }

  // /start, /status, /help বা অন্য যেকোনো কিছু → মূল প্যানেল
  await sendView(env, chatId, homeView(env, s, uid));
  return false;
}

async function handleCallback(env, s, cq) {
  const uid = cq.from?.id;
  const chatId = cq.message?.chat?.id;
  const mid = cq.message?.message_id;
  const data = cq.data || "";
  const answer = (text, alert = false) => tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text, show_alert: alert });

  if (!isAdmin(env, s, uid)) { await answer("⛔ অনুমতি নেই", true); return false; }
  const owner = isOwner(env, uid);

  if (data === "home") {
    const changed = s.awaitAdd && owner;
    if (changed) s.awaitAdd = false;
    await editView(env, chatId, mid, homeView(env, s, uid));
    await answer("🔄 আপডেট হয়েছে");
    return changed;
  }
  if (data === "scan") {
    if (Date.now() - s.lastScan < 2 * 60000) { await answer("⏳ একটু আগেই স্ক্যান হয়েছে, ২ মিনিট পরে চেষ্টা করুন", true); return false; }
    s.forceScan = true;
    await editView(env, chatId, mid, homeView(env, s, uid));
    await answer("⚡ ১ মিনিটের মধ্যে স্ক্যান শুরু হবে");
    return true;
  }
  if (data === "myid") { await answer(`🆔 আপনার আইডি: ${uid}`, true); return false; }
  if (data === "help") { await editView(env, chatId, mid, helpView()); await answer(""); return false; }

  if (!owner) { await answer("⛔ এটা শুধু ওনারের জন্য", true); return false; }

  if (data === "admins") { await editView(env, chatId, mid, adminsView(env, s)); await answer(""); return false; }
  if (data === "add") {
    s.awaitAdd = true;
    await editView(env, chatId, mid, addView());
    await answer("✍️ আইডি পাঠান");
    return true;
  }
  if (data.startsWith("rm:")) {
    const id = Number(data.slice(3));
    s.admins = s.admins.filter((a) => a !== id);
    await editView(env, chatId, mid, adminsView(env, s));
    await answer(`🗑 ${id} বাদ দেওয়া হয়েছে`);
    return true;
  }
  await answer("");
  return false;
}

// ================= ভাইরাল জিনিস খোঁজা =================
function decodeXml(t) {
  return t.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
}
function tagText(block, name) {
  const m = block.match(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`));
  return m ? decodeXml(m[1]) : "";
}

async function fetchTrends() {
  const items = [];
  for (const geo of TRENDS_COUNTRIES) {
    try {
      const r = await fetch(`https://trends.google.com/trending/rss?geo=${geo}`, { headers: { "user-agent": UA } });
      const xml = await r.text();
      for (const block of xml.split("<item>").slice(1).map((b) => b.split("</item>")[0])) {
        const title = tagText(block, "title");
        if (!title) continue;
        items.push({
          id: `gt:${title.toLowerCase()}`,
          source: `Google Trends (${geo})`,
          title,
          extra: `সার্চ: ${tagText(block, "approx_traffic")}; খবর: ${tagText(block, "news_item_title")}`,
          link: tagText(block, "news_item_url") || `https://www.google.com/search?q=${encodeURIComponent(title)}`,
        });
      }
    } catch (e) { console.log(`[trends ${geo}]`, e.message); }
  }
  return items;
}

async function fetchReddit() {
  const items = [];
  for (const sub of SUBREDDITS) {
    try {
      const r = await fetch(`https://www.reddit.com/r/${sub}/top.json?t=day&limit=6`, { headers: { "user-agent": UA } });
      if (!r.ok) { console.log(`[reddit ${sub}] ${r.status}`); continue; }
      const j = await r.json();
      for (const p of j?.data?.children || []) {
        const d = p.data || {};
        if (d.over_18 || d.stickied) continue;
        items.push({
          id: `rd:${d.id}`,
          source: `Reddit r/${sub}`,
          title: String(d.title || "").slice(0, 200),
          extra: `আপভোট: ${d.ups || 0}; কমেন্ট: ${d.num_comments || 0}`,
          link: `https://www.reddit.com${d.permalink || ""}`,
        });
      }
    } catch (e) { console.log(`[reddit ${sub}]`, e.message); }
  }
  return items;
}

// ================= AI বিশ্লেষণ =================
const PROMPT = `You are a meme-culture analyst. Below is a list of things trending right now.
Judge each one: could it be presented well as a Solana meme token that people would enjoy and share on X?

Score high (8-10) for: cute or funny animals, relatable everyday-life humor, wholesome viral moments,
fresh internet trends, funny AI/tech moments — things already spreading fast.
Score LOW (0-3) for: deaths, tragedies, disasters, war, crime, illness, politics that could cause hate,
private ordinary people who did not choose fame, minors, and anything sexual.
If the meme is someone's original drawing/character or a brand, mention copyright risk.

Return ONLY a JSON array. One object per item, with these keys:
"id" (copy exactly), "score" (0-10 integer), "category" (dog/cat/animal/trend/AI/other),
"why_bn" (1-2 sentences in Bengali: why it can go viral),
"token_name" (English), "ticker" (like $WORD, max 8 letters),
"description_en" (1-2 funny English sentences for the token),
"x_post_en" (a short funny first X post in English, max 240 chars),
"image_idea_bn" (Bengali: idea for an ORIGINAL image, not copying the real photo),
"risk_bn" (Bengali: risks like copyright or sensitivity; empty string if none).

Items:
`;

async function askGemini(env, items) {
  const listing = items.map((it) => `- id: ${it.id} | source: ${it.source} | title: ${it.title} | ${it.extra}`).join("\n");
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: PROMPT + listing }] }],
    generationConfig: { responseMimeType: "application/json" },
  });
  const models = [env.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean);
  for (const model of models) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body,
      });
      if (!r.ok) { console.log(`[gemini ${model}] ${r.status}`, (await r.text()).slice(0, 200)); continue; }
      const j = await r.json();
      const parts = j?.candidates?.[0]?.content?.parts || [];
      let text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
      text = text.replace(/^```(?:json)?/, "").replace(/```$/, "").trim();
      const result = JSON.parse(text);
      console.log(`[gemini] মডেল কাজ করেছে: ${model}`);
      return Array.isArray(result) ? result : null;
    } catch (e) { console.log(`[gemini ${model}]`, e.message); }
  }
  return null;
}

const scoreOf = (a) => { const n = parseInt(String(a?.score ?? 0), 10); return Number.isFinite(n) ? n : 0; };

// ================= সিগন্যাল মেসেজ (কখনো ডিলিট হয় না) =================
function signalMessage(item, a) {
  const score = scoreOf(a);
  const bar = "🟩".repeat(Math.min(score, 10)) + "⬜".repeat(Math.max(0, 10 - score));
  const lines = [
    "🚨 <b>MEME RADAR SIGNAL</b>",
    LINE,
    `🔥 স্কোর: <b>${bn(score)}/১০</b>`,
    bar,
    "",
    `📌 <b>কী:</b> ${esc(item.title)}`,
    `📊 ${esc(item.source)} — ${esc(item.extra)}`,
    `🏷 ক্যাটাগরি: <b>${esc(a.category)}</b>`,
    "",
    `💡 <b>কেন ভাইরাল হতে পারে:</b>\n${esc(a.why_bn)}`,
    LINE,
    "🪙 <b>TOKEN IDEA</b>",
    `Name: <b>${esc(a.token_name)}</b>`,
    `Ticker: <b>${esc(a.ticker)}</b>`,
    `📝 <i>${esc(a.description_en)}</i>`,
    "",
    `🐦 <b>First X post:</b>\n<code>${esc(a.x_post_en)}</code>`,
    "",
    `🎨 <b>ছবির আইডিয়া:</b> ${esc(a.image_idea_bn)}`,
  ];
  if (a.risk_bn) lines.push("", `⚠️ <b>ঝুঁকি:</b> ${esc(a.risk_bn)}`);
  lines.push(LINE, "<i>AI-এর অনুমান মাত্র, গ্যারান্টি না। নিজে যাচাই করে সিদ্ধান্ত নিন।</i>");

  const kb = [[{ text: "🔗 সোর্স দেখুন", url: item.link }]];
  if (a.x_post_en) kb[0].push({ text: "🐦 X-এ পোস্ট করুন", url: `https://x.com/intent/post?text=${encodeURIComponent(a.x_post_en)}` });
  return { text: lines.join("\n"), kb };
}

// ================= স্ক্যান =================
async function runScan(env) {
  // আগে "স্ক্যান চলছে" চিহ্ন সেভ, যেন দুবার না চলে
  const s = await loadState(env);
  s.lastScan = Date.now();
  s.forceScan = false;
  s.totalScans += 1;
  await saveState(env, s);

  const seen = new Set(s.seen);
  const all = [...(await fetchTrends()), ...(await fetchReddit())];
  const unique = new Map();
  for (const it of all) if (!seen.has(it.id) && !unique.has(it.id)) unique.set(it.id, it);
  const candidates = [...unique.values()].slice(0, 30);
  console.log(`নতুন জিনিস: ${candidates.length}`);
  if (!candidates.length) return;

  const results = await askGemini(env, candidates);
  if (!results) { console.log("AI উত্তর দেয়নি, পরের স্ক্যানে আবার"); return; }

  const byId = new Map(candidates.map((c) => [c.id, c]));
  const good = results.filter((a) => a && byId.has(a.id) && scoreOf(a) >= MIN_SCORE)
    .sort((x, y) => scoreOf(y) - scoreOf(x));

  const fresh = await loadState(env); // স্ক্যানের সময় অ্যাডমিন বদলালে সেটা যেন হারিয়ে না যায়
  const rec = receivers(env, fresh);
  const maxAlerts = Math.max(1, Math.min(3, Math.floor(MAX_SENDS_PER_SCAN / rec.length)));
  let sent = 0;
  for (const a of good.slice(0, maxAlerts)) {
    const v = signalMessage(byId.get(a.id), a);
    for (const chatId of rec) {
      await tg(env, "sendMessage", {
        chat_id: chatId, text: v.text, parse_mode: "HTML",
        reply_markup: { inline_keyboard: v.kb }, disable_web_page_preview: true,
      });
    }
    sent += 1;
  }
  fresh.seen = fresh.seen.concat(candidates.map((c) => c.id));
  fresh.totalSignals += sent;
  await saveState(env, fresh);
  console.log(`সিগন্যাল পাঠানো: ${sent}`);
}

// ================= এন্ট্রি পয়েন্ট =================
export default {
  // টেলিগ্রাম আর ব্রাউজার থেকে আসা রিকোয়েস্ট
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // একবার চালাতে হবে: https://<worker>.workers.dev/setup?key=WEBHOOK_SECRET
    if (url.pathname === "/setup") {
      if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) return new Response("⛔ ভুল key", { status: 403 });
      await initDb(env);
      const hook = await tg(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      await tg(env, "setMyCommands", {
        commands: [
          { command: "start", description: "📡 রাডার প্যানেল খুলুন" },
          { command: "id", description: "🆔 নিজের আইডি দেখুন" },
        ],
      });
      const ok = hook.ok ? "✅ সেটআপ সম্পূর্ণ! এখন টেলিগ্রামে বটে /start দিন।" : `❌ সমস্যা: ${hook.description}`;
      return new Response(ok, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      await initDb(env);
      const s = await loadState(env);
      let changed = false;
      if (update.message) changed = await handleMessage(env, s, update.message);
      else if (update.callback_query) changed = await handleCallback(env, s, update.callback_query);
      if (changed) await saveState(env, s);
      return new Response("ok");
    }

    return new Response("📡 Meme Radar চালু আছে", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },

  // প্রতি মিনিটে Cloudflare নিজে এটা চালায়
  async scheduled(event, env, ctx) {
    await initDb(env);
    const s = await loadState(env);
    const scanDue = s.forceScan || Date.now() - s.lastScan >= SCAN_EVERY_MIN * 60000 - 30000;
    await cleanup(env, scanDue ? 5 : 20);
    if (scanDue) await runScan(env);
  },
};
