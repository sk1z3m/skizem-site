// Long Burn content API (projects.skizem.com/longburn/api/...)
//
// The game reads GET /longburn/api/content on load. The admin page
// (/longburn/admin/) signs in with the LONGBURN_ADMIN_PASSWORD secret and
// saves edits here. Edits live in the LONGBURN KV namespace:
//   content        current edits { tx: {id: text}, lists: {id: [..]} }
//   hist:<time>    earlier versions, newest 25 kept
//   fail:<ip>      failed sign-in counter (expires after 15 minutes)

const MAX_BYTES = 1_500_000;
const KEEP_HISTORY = 25;
const MAX_FAILS = 8;

export async function longburnApi(request, env, path) {
  const method = request.method;
  const kv = env.LONGBURN;

  if (path === "/content" && method === "GET") {
    if (!kv) return json({ tx: {}, lists: {} }, 200, "public, max-age=15");
    const c = await kv.get("content", "json");
    return json(c || { tx: {}, lists: {} }, 200, "public, max-age=15");
  }

  // Everything below is for the admin page.
  if (!kv || !env.LONGBURN_ADMIN_PASSWORD) {
    return json({ error: "The content store isn't set up yet." }, 503);
  }
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const failKey = "fail:" + ip;
  const fails = parseInt((await kv.get(failKey)) || "0", 10);
  if (fails >= MAX_FAILS) {
    return json({ error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  }
  const key = request.headers.get("x-admin-key") || "";
  if (!(await sameText(key, env.LONGBURN_ADMIN_PASSWORD))) {
    await kv.put(failKey, String(fails + 1), { expirationTtl: 900 });
    await new Promise((r) => setTimeout(r, 600));
    return json({ error: "Wrong password." }, 401);
  }

  if (path === "/login" && method === "POST") return json({ ok: true });

  if (path === "/content" && method === "PUT") {
    const raw = await request.text();
    if (raw.length > MAX_BYTES) return json({ error: "That's too much text to save at once." }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: "Not valid JSON." }, 400); }
    const clean = cleanContent(body);
    const note = String(body.note || "").slice(0, 200);
    const now = Date.now();
    const prev = await kv.get("content");
    if (prev) {
      const prevMeta = (await kv.getWithMetadata("content")).metadata || {};
      await kv.put("hist:" + String(prevMeta.updated || now - 1).padStart(15, "0"), prev, { metadata: prevMeta });
    }
    const meta = { updated: now, note, edits: Object.keys(clean.tx).length + Object.keys(clean.lists).length };
    await kv.put("content", JSON.stringify(clean), { metadata: meta });
    // trim history
    const list = await kv.list({ prefix: "hist:" });
    const keys = list.keys.map((k) => k.name).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_HISTORY))) await kv.delete(k);
    return json({ ok: true, ...meta });
  }

  if (path === "/history" && method === "GET") {
    const list = await kv.list({ prefix: "hist:" });
    const cur = await kv.getWithMetadata("content");
    const items = list.keys.map((k) => ({ id: k.name.slice(5), ...(k.metadata || {}) })).sort((a, b) => (b.updated || 0) - (a.updated || 0));
    return json({ current: cur.metadata || null, items });
  }

  const m = path.match(/^\/history\/(\d{1,15})$/);
  if (m && method === "GET") {
    const v = await kv.get("hist:" + m[1].padStart(15, "0"), "json");
    return v ? json(v) : json({ error: "That version is gone." }, 404);
  }

  return json({ error: "Not found." }, 404);
}

function cleanContent(body) {
  const tx = {}, lists = {};
  for (const [k, v] of Object.entries(body.tx || {})) {
    if (/^[a-z0-9]{1,12}$/.test(k) && typeof v === "string" && v.trim()) tx[k] = v.slice(0, 5000);
  }
  for (const [k, v] of Object.entries(body.lists || {})) {
    if (/^list:[\w.]{1,40}$/.test(k) && Array.isArray(v)) {
      const items = v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 60)).slice(0, 300);
      if (items.length) lists[k] = items;
    }
  }
  return { tx, lists };
}

async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0 && a.length > 0;
}

function json(obj, status = 200, cache = "no-store") {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache },
  });
}
