import { DurableObject } from "cloudflare:workers";

const MAX_PHOTO = 1.6 * 1024 * 1024;
const MAX_POSTS = 4000;
const PER_IP_HOUR = 600; // a whole party shares one wifi and guests upload photos in batches

export class Wall extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS posts(
      id TEXT PRIMARY KEY, name TEXT, msg TEXT, photo BLOB, ip TEXT, ts INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS album(name TEXT PRIMARY KEY, photo BLOB)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS roars(name TEXT PRIMARY KEY COLLATE NOCASE, n INTEGER, ts INTEGER)`);
    // One-time host request: set Samir's roar count to 13,700,450. Runs once, other names untouched.
    if (!this.sql.exec(`SELECT 1 FROM meta WHERE k='samir_roars_v1'`).toArray().length) {
      const has = this.sql.exec(`SELECT 1 FROM roars WHERE name='Samir'`).toArray().length;
      if (has) this.sql.exec(`UPDATE roars SET n=13700450 WHERE name='Samir'`);
      else this.sql.exec(`INSERT INTO roars(name,n,ts) VALUES('Samir',13700450,?)`, Date.now());
      this.sql.exec(`INSERT INTO meta(k,v) VALUES('samir_roars_v1','done')`);
    }
  }
  list() {
    return this.sql
      .exec(`SELECT id,name,msg,photo IS NOT NULL AS p,ts FROM posts ORDER BY ts DESC LIMIT 1000`)
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, msg: r.msg, photo: !!r.p, ts: r.ts }));
  }
  add({ name, msg, photo, ip }) {
    const now = Date.now();
    const total = this.sql.exec(`SELECT COUNT(*) c FROM posts`).one().c;
    if (total >= MAX_POSTS) return { error: "The wall is full!" };
    const recent = this.sql.exec(`SELECT COUNT(*) c FROM posts WHERE ip=? AND ts>?`, ip, now - 3600e3).one().c;
    if (recent >= PER_IP_HOUR) return { error: "Easy tiger. Try again in a bit." };
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    this.sql.exec(`INSERT INTO posts(id,name,msg,photo,ip,ts) VALUES(?,?,?,?,?,?)`, id, name, msg, photo ?? null, ip, now);
    return { id, name, msg, photo: !!photo, ts: now };
  }
  photo(id) {
    const rows = this.sql.exec(`SELECT photo FROM posts WHERE id=?`, id).toArray();
    return rows.length && rows[0].photo ? rows[0].photo : null;
  }
  roars() {
    const rows = this.sql.exec(`SELECT name,n FROM roars ORDER BY n DESC, ts ASC LIMIT 200`).toArray();
    const total = this.sql.exec(`SELECT COALESCE(SUM(n),0) t FROM roars`).one().t;
    return { total, who: rows.map((r) => ({ name: r.name, n: r.n })) };
  }
  roar(name, n) {
    const exists = this.sql.exec(`SELECT 1 FROM roars WHERE name=?`, name).toArray().length;
    if (!exists && this.sql.exec(`SELECT COUNT(*) c FROM roars`).one().c >= 500) return this.roars();
    this.sql.exec(`INSERT INTO roars(name,n,ts) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET n=n+excluded.n`, name, n, Date.now());
    return this.roars();
  }
  unroar(name) { this.sql.exec(`DELETE FROM roars WHERE name=?`, name); return this.roars(); }
  // The first caller gets the host key, once. After that it can never be read again.
  claim() {
    if (this.sql.exec(`SELECT v FROM meta WHERE k='key'`).toArray().length) return null;
    const key = crypto.randomUUID().replace(/-/g, "");
    this.sql.exec(`INSERT INTO meta(k,v) VALUES('key',?)`, key);
    return key;
  }
  isHost(key) {
    const r = this.sql.exec(`SELECT v FROM meta WHERE k='key'`).toArray();
    return !!key && r.length === 1 && r[0].v === key;
  }
  setAlbum(name, photo) {
    this.sql.exec(`INSERT OR REPLACE INTO album(name,photo) VALUES(?,?)`, name, photo);
    return true;
  }
  album(name) {
    const r = this.sql.exec(`SELECT photo FROM album WHERE name=?`, name).toArray();
    return r.length ? r[0].photo : null;
  }
  remove(id) {
    this.sql.exec(`DELETE FROM posts WHERE id=?`, id);
    return true;
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const clean = (s, max) =>
  String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);

function isJpeg(buf) {
  const b = new Uint8Array(buf, 0, 3);
  return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(req);
    const wall = env.WALL.get(env.WALL.idFromName("lara"));

    if (path === "/api/posts" && req.method === "GET") return json(await wall.list());

    if (path === "/api/posts" && req.method === "POST") {
      const len = Number(req.headers.get("content-length") || 0);
      if (len > MAX_PHOTO + 20000) return json({ error: "That photo is too big." }, 413);
      let form;
      try { form = await req.formData(); } catch { return json({ error: "Bad form." }, 400); }
      const name = clean(form.get("name"), 40) || "Mystery guest";
      const msg = clean(form.get("msg"), 600);
      const file = form.get("photo");
      let photo = null;
      if (file && typeof file !== "string" && file.size > 0) {
        if (file.size > MAX_PHOTO) return json({ error: "That photo is too big." }, 413);
        photo = await file.arrayBuffer();
        if (!isJpeg(photo)) return json({ error: "Photos only, please." }, 400);
      }
      if (!msg && !photo) return json({ error: "Write something or add a photo." }, 400);
      const ip = req.headers.get("cf-connecting-ip") || "local";
      const out = await wall.add({ name, msg, photo, ip });
      return json(out, out.error ? 429 : 201);
    }

    const key = req.headers.get("x-admin-key") || "";
    if (path === "/api/roars" && req.method === "GET") return json(await wall.roars());
    if (path === "/api/roars" && req.method === "POST") {
      let b; try { b = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
      const name = clean(b.name, 40); const n = Math.max(1, Math.min(40, Number(b.n) | 0));
      if (!name) return json({ error: "Name needed." }, 400);
      return json(await wall.roar(name, n));
    }
    if (path === "/api/roars" && req.method === "DELETE") {
      if (!(await wall.isHost(key))) return json({ error: "Nope." }, 403);
      return json(await wall.unroar(clean(url.searchParams.get("name"), 40)));
    }
    if (path === "/api/claim" && req.method === "POST") {
      const k = await wall.claim();
      return k ? json({ key: k }) : json({ error: "Already claimed." }, 403);
    }
    let a = path.match(/^\/api\/album\/([a-z]{2,12})\.jpg$/);
    if (a && req.method === "PUT") {
      if (!(await wall.isHost(key))) return json({ error: "Nope." }, 403);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > MAX_PHOTO || !isJpeg(buf)) return json({ error: "Bad photo." }, 400);
      await wall.setAlbum(a[1], buf);
      return json({ ok: true });
    }
    if (a && req.method === "GET") {
      const buf = await wall.album(a[1]);
      if (!buf) return new Response("Not found", { status: 404 });
      return new Response(buf, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" } });
    }
    let m = path.match(/^\/api\/photo\/([a-f0-9]{16})$/);
    if (m && req.method === "GET") {
      const cache = caches.default;
      const hit = await cache.match(req);
      if (hit) return hit;
      const buf = await wall.photo(m[1]);
      if (!buf) return new Response("Not found", { status: 404 });
      const res = new Response(buf, {
        headers: {
          "content-type": "image/jpeg",
          "cache-control": "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
      ctx.waitUntil(cache.put(req, res.clone()));
      return res;
    }

    m = path.match(/^\/api\/posts\/([a-f0-9]{16})$/);
    if (m && req.method === "DELETE") {
      if (!(await wall.isHost(key))) return json({ error: "Nope." }, 403);
      await wall.remove(m[1]);
      ctx.waitUntil(caches.default.delete(new Request(url.origin + "/api/photo/" + m[1])));
      return json({ ok: true });
    }
    return json({ error: "Not found" }, 404);
  },
};
