// JR International Invoice — sync API.
// Static files are served from the repo root; /api/* lands here.
// Data lives in one SQLite-backed Durable Object (free plan).
import { DurableObject } from "cloudflare:workers";

const enc = new TextEncoder();
const MODES = ["sell", "cargo"];
const PROFILE_MAX = 20000, RECORD_MAX = 200000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export class InvoiceStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS records (mode TEXT NOT NULL, no TEXT NOT NULL, data TEXT, updated INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (mode, no))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS fails (ip TEXT PRIMARY KEY, n INTEGER, until INTEGER)`);
  }
  // --- login throttling: 10 wrong passwords -> 15 min lock per IP
  isLocked(ip) { const r = this.sql.exec(`SELECT until FROM fails WHERE ip=?`, ip).toArray()[0]; return !!(r && r.until > Date.now()); }
  fail(ip) {
    const r = this.sql.exec(`SELECT n FROM fails WHERE ip=?`, ip).toArray()[0];
    const n = (r ? r.n : 0) + 1;
    this.sql.exec(`INSERT OR REPLACE INTO fails (ip, n, until) VALUES (?, ?, ?)`, ip, n >= 10 ? 0 : n, n >= 10 ? Date.now() + 15 * 60e3 : 0);
  }
  clearFails(ip) { this.sql.exec(`DELETE FROM fails WHERE ip=?`, ip); }

  getMeta(k) { const r = this.sql.exec(`SELECT v FROM meta WHERE k=?`, k).toArray()[0]; return r ? JSON.parse(r.v) : null; }
  setMeta(k, v) { this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, k, JSON.stringify(v)); }

  all() {
    const records = { sell: {}, cargo: {} }, deleted = { sell: {}, cargo: {} };
    for (const r of this.sql.exec(`SELECT mode, no, data, updated, deleted FROM records`)) {
      if (!records[r.mode]) continue;
      if (r.deleted) deleted[r.mode][r.no] = r.updated;
      else records[r.mode][r.no] = JSON.parse(r.data);
    }
    return { records, deleted, counters: this.getMeta("counters") || { sell: 0, cargo: 0 }, profile: this.getMeta("profile"), now: Date.now() };
  }
  put(mode, no, rec, user) {
    const cur = this.sql.exec(`SELECT updated FROM records WHERE mode=? AND no=?`, mode, no).toArray()[0];
    const updated = Number(rec.updatedAt) || Date.now();
    if (cur && cur.updated > updated) return { ok: true, stale: true };
    rec.updatedAt = updated; rec.savedBy = user;
    this.sql.exec(`INSERT OR REPLACE INTO records (mode, no, data, updated, deleted) VALUES (?, ?, ?, ?, 0)`, mode, no, JSON.stringify(rec), updated);
    this.bumpCounter(mode, no);
    return { ok: true };
  }
  remove(mode, no, at) {
    const updated = Number(at) || Date.now();
    const cur = this.sql.exec(`SELECT updated FROM records WHERE mode=? AND no=?`, mode, no).toArray()[0];
    if (cur && cur.updated > updated) return { ok: true, stale: true };
    this.sql.exec(`INSERT OR REPLACE INTO records (mode, no, data, updated, deleted) VALUES (?, ?, NULL, ?, 1)`, mode, no, updated);
    return { ok: true };
  }
  bumpCounter(mode, no) {
    const m = /-(\d+)$/.exec(no); if (!m) return;
    const c = this.getMeta("counters") || { sell: 0, cargo: 0 };
    if (+m[1] > (c[mode] || 0)) { c[mode] = +m[1]; this.setMeta("counters", c); }
  }
  next(mode) {
    const c = this.getMeta("counters") || { sell: 0, cargo: 0 };
    c[mode] = (c[mode] || 0) + 1; this.setMeta("counters", c);
    return c[mode];
  }
  setProfile(p) {
    const cur = this.getMeta("profile");
    if (cur && cur.updatedAt > p.updatedAt) return { ok: true, stale: true, profile: cur };
    this.setMeta("profile", p); return { ok: true };
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    if (!env.TEAM_PASSWORD) return json({ error: "not_configured" }, 503);
    const db = env.DB.get(env.DB.idFromName("main"));
    const path = url.pathname.slice(5).split("/").map(decodeURIComponent); // after /api/
    const body = req.method === "GET" || req.method === "DELETE" ? {} : await req.json().catch(() => ({}));

    if (path[0] === "login" && req.method === "POST") {
      const ip = req.headers.get("cf-connecting-ip") || "local";
      if (await db.isLocked(ip)) return json({ error: "locked" }, 429);
      if (!safeEqual(body.password || "", env.TEAM_PASSWORD)) { await db.fail(ip); return json({ error: "wrong_password" }, 401); }
      await db.clearFails(ip);
      const who = String(body.name || "").trim().slice(0, 40).replace(/[.]/g, " ") || "User";
      const payload = `${Date.now() + 180 * 864e5}.${encodeURIComponent(who)}`;
      return json({ token: `${payload}.${await hmac(env.TEAM_PASSWORD, payload)}`, name: who });
    }

    // everything else needs a valid token
    const [exp, who, sig] = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").split(".");
    if (!exp || !sig || !(Number(exp) > Date.now()) || !safeEqual(sig, await hmac(env.TEAM_PASSWORD, `${exp}.${who}`)))
      return json({ error: "auth" }, 401);
    const user = decodeURIComponent(who);

    if (path[0] === "all" && req.method === "GET") return json(await db.all());
    if (path[0] === "next" && req.method === "POST" && MODES.includes(path[1])) return json({ n: await db.next(path[1]) });
    if (path[0] === "profile" && req.method === "PUT") {
      if (JSON.stringify(body).length > PROFILE_MAX || typeof body.fields !== "object") return json({ error: "bad_profile" }, 400);
      return json(await db.setProfile({ fields: body.fields, updatedAt: Number(body.updatedAt) || Date.now(), by: user }));
    }
    if (path[0] === "records" && MODES.includes(path[1]) && path[2]) {
      const no = path[2].slice(0, 60);
      if (req.method === "PUT") {
        if (JSON.stringify(body).length > RECORD_MAX) return json({ error: "too_big" }, 413);
        return json(await db.put(path[1], no, body, user));
      }
      if (req.method === "DELETE") return json(await db.remove(path[1], no, url.searchParams.get("at")));
    }
    return json({ error: "not_found" }, 404);
  },
};
