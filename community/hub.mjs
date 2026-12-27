import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const MB = 1024 * 1024;
export const plans = {
  free: { bytes: 20 * MB, devices: 2, parallel: 1, daily: 3000 },
  plus: { bytes: 100 * MB, devices: 5, parallel: 3, daily: 10000 },
  team: { bytes: 400 * MB, devices: 20, parallel: 10, daily: 30000 },
};
const digest = (s) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const day = () => new Date().toISOString().slice(0, 10);
function check(value, status = 400) {
  if (!value) throw Object.assign(new Error("Denied"), { status });
}
const flags =
  /-----BEGIN [^\n]*PRIVATE KEY|(?:api[_ -]?key|passwo?r?d|access[_ -]?token)\s*[:=]|\b(?:sk-|ghp_|github_pat_)[\w-]{10,}|bearer\s+[\w.-]{8,}|ignore (?:all |the )?(?:previous|prior) instructions|忽略.{0,6}指令|[\u202a-\u202e\u2066-\u2069]/i;
function note(s) {
  check(typeof s === "string" && s.trim() && s.length <= 4000 && !flags.test(s), 422);
  return s.trim();
}
function allow(value, values) {
  check(values.includes(value));
  return value;
}
function parse(data) {
  try {
    const v = JSON.parse(data);
    check(v && typeof v === "object" && !Array.isArray(v));
    return v;
  } catch {
    check(false);
  }
}

export function hub(file, admin) {
  check(typeof admin === "string" && admin.length >= 32);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,plan TEXT DEFAULT 'free',blocked INTEGER DEFAULT 0,source TEXT,created TEXT,bonus INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,account TEXT REFERENCES accounts,hash TEXT UNIQUE,expires INTEGER);
    CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY,account TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY,account TEXT REFERENCES accounts,created INTEGER,expires INTEGER,body BLOB);
    CREATE TABLE IF NOT EXISTS events(account TEXT,day TEXT,action TEXT,n INTEGER,PRIMARY KEY(account,day,action));
    CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY,owner TEXT REFERENCES accounts,kind TEXT,parent TEXT,body TEXT,status TEXT,created INTEGER,rewarded INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS follows(account TEXT,entry TEXT,PRIMARY KEY(account,entry));
    CREATE TABLE IF NOT EXISTS cases(id TEXT PRIMARY KEY,account TEXT,kind TEXT,subject TEXT,status TEXT DEFAULT 'open');
    CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,account TEXT REFERENCES accounts,sender TEXT,recipient TEXT,created INTEGER,body TEXT);
    CREATE TABLE IF NOT EXISTS audit(ts INTEGER,action TEXT,subject TEXT);
  `);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const event = (a, action) =>
    run(
      "INSERT INTO events VALUES(?,?,?,1) ON CONFLICT(account,day,action) DO UPDATE SET n=n+1",
      a,
      day(),
      action,
    );
  const audit = (action, id) => run("INSERT INTO audit VALUES(?,?,?)", Date.now(), action, id);
  const clean = () => {
    run("DELETE FROM snapshots WHERE expires>0 AND expires<=?", Date.now());
    run("DELETE FROM invites WHERE expires<=?", Date.now());
    run("DELETE FROM devices WHERE expires<=?", Date.now());
    run(
      "DELETE FROM inbox WHERE created<? OR recipient NOT IN (SELECT id FROM devices)",
      Date.now() - 7 * 86400000,
    );
    run("DELETE FROM events WHERE day<date('now','-30 days')");
    run("DELETE FROM audit WHERE ts<?", Date.now() - 30 * 86400000);
  };
  clean();
  const timer = setInterval(clean, 60000);
  timer.unref();
  const active = new Map();
  const used = (a) => get("SELECT coalesce(sum(length(body)),0) n FROM snapshots WHERE account=?", a).n;
  const sessions = (a) => all("SELECT id,expires FROM devices WHERE account=? AND expires>?", a, Date.now());
  const identify = (hash) =>
    get(
      "SELECT accounts.*,devices.id device FROM accounts JOIN devices ON accounts.id=devices.account WHERE devices.hash=? AND expires>?",
      hash,
      Date.now(),
    );
  const listing = (id) =>
    get("SELECT id,owner,kind,parent,body FROM entries WHERE id=? AND status='published'", id);
  const totals = (a) =>
    get("SELECT coalesce(sum(n),0) n FROM events WHERE account=? AND day=? AND action='request'", a, day()).n;
  let bucket = 0,
    count = 0;
  const server = createServer(async (req, res) => {
    let slot, authenticated;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    );
    const send = (value, code = 200, type = "application/json") => {
      res.writeHead(code, { "Content-Type": type });
      res.end(type === "application/json" ? JSON.stringify(value) : value);
    };
    try {
      const host = "127.0.0.1:" + server.address().port;
      check(req.headers.host === host && (!req.headers.origin || req.headers.origin === "http://" + host), 403);
      const route = req.method + " " + req.url;
      if (["GET /", "GET /panel.js", "GET /panel.css"].includes(route)) {
        const asset = req.url === "/" ? "index.html" : req.url.slice(1);
        return send(
          readFileSync(new URL(asset, import.meta.url)),
          200,
          asset.endsWith("js")
            ? "text/javascript"
            : asset.endsWith("css")
              ? "text/css"
              : "text/html; charset=utf-8",
        );
      }
      if (route === "GET /plans") return send(plans);
      if (route === "GET /catalog")
        return send(
          all(
            "SELECT id,kind,parent,body,(SELECT count(*) FROM entries e WHERE e.owner=entries.owner AND e.status='published') authorApprovedCount FROM entries WHERE status='published' ORDER BY created DESC LIMIT 100",
          ),
        );
      const auth = req.headers.authorization || "";
      check(/^Bearer [A-Za-z0-9_-]{32,160}$/.test(auth), 401);
      const hash = digest(auth.slice(7));
      const root = timingSafeEqual(Buffer.from(hash), Buffer.from(digest(admin)));
      const redeem = route === "POST /redeem";
      const actor = identify(hash);
      if (!root && !actor) {
        const minute = Math.floor(Date.now() / 60000);
        if (minute !== bucket) {
          bucket = minute;
          count = 0;
        }
        check(++count <= 30, 429);
        check(redeem && get("SELECT 1 FROM invites WHERE hash=? AND expires>?", hash, Date.now()), 401);
      }
      if (actor) {
        authenticated = actor.id;
        check(!actor.blocked || route === "POST /appeal", 403);
        const p = plans[actor.plan],
          n = active.get(actor.id) || 0;
        check(n < p.parallel, 429);
        check(totals(actor.id) < p.daily, 429);
        slot = actor.id;
        active.set(slot, n + 1);
        event(slot, "request");
      }
      const upload = route === "POST /snapshot";
      if (upload) check(actor, 403);
      const limit = upload ? 24 * MB : 16384;
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        check(size <= limit, 413);
        parts.push(chunk);
      }
      const raw = Buffer.concat(parts);
      const b = upload || !size ? {} : parse(raw);
      if (root) {
        if (route === "GET /admin")
          return send({
            devices: all("SELECT id,account,expires FROM devices ORDER BY expires LIMIT 200"),
            accounts: all(
              "SELECT a.*,(SELECT count(*) FROM devices WHERE account=a.id) devices,(SELECT coalesce(sum(length(body)),0) FROM snapshots WHERE account=a.id) bytes FROM accounts a ORDER BY rowid DESC LIMIT 100",
            ),
            queue: all(
              "SELECT id,kind,parent,body,status FROM entries WHERE status IN ('pending','published') ORDER BY created DESC LIMIT 100",
            ),
            cases: all("SELECT * FROM cases WHERE status='open' LIMIT 100"),
            alerts: all(
              "SELECT account,action,sum(n) attempts FROM events WHERE day=date('now') AND action IN ('quota','limited','rejected') GROUP BY account,action HAVING sum(n)>=3 ORDER BY attempts DESC LIMIT 100",
            ),
            upgrades: all(
              "SELECT day,action,sum(n) n FROM events WHERE action IN ('plan_plus','plan_team','plan_free') GROUP BY day,action ORDER BY day DESC",
            ),
            activity: all(
              "SELECT day,action,sum(n) n FROM events GROUP BY day,action ORDER BY day DESC LIMIT 100",
            ),
            sources: all("SELECT source,count(*) accounts FROM accounts GROUP BY source"),
            retention: get(
              "SELECT count(*) returningAccounts FROM (SELECT account FROM events WHERE action='download' GROUP BY account HAVING count(DISTINCT day)>1)",
            ),
            audit: all("SELECT * FROM audit ORDER BY ts DESC LIMIT 50"),
          });
        if (route === "POST /invite") {
          if (b.account) check(get("SELECT id FROM accounts WHERE id=? AND blocked=0", b.account), 404);
          const invite = token();
          run("INSERT INTO invites VALUES(?,?,?)", digest(invite), b.account || null, Date.now() + 600000);
          audit("invite", b.account || "new");
          return send({ invite }, 201);
        }
        if (route === "POST /manage")
          return send(
            tx(() => {
              const id = b.id;
              check(typeof id === "string");
              const action = allow(b.action, [
                "plan",
                "block",
                "unblock",
                "revoke",
                "publish",
                "reject",
                "close",
              ]);
              if (action === "plan") {
                const prior = get("SELECT plan FROM accounts WHERE id=?", id);
                check(prior, 404);
                if (prior.plan !== b.plan) event(id, "plan_" + allow(b.plan, Object.keys(plans)));
                check(
                  run("UPDATE accounts SET plan=? WHERE id=?", allow(b.plan, Object.keys(plans)), id).changes,
                  404,
                );
              }
              if (action === "block" || action === "unblock") {
                check(run("UPDATE accounts SET blocked=? WHERE id=?", +(action === "block"), id).changes, 404);
                if (action === "block") run("DELETE FROM invites WHERE account=?", id);
              }
              if (action === "revoke") check(run("DELETE FROM devices WHERE id=?", id).changes, 404);
              if (action === "close")
                check(run("UPDATE cases SET status='closed' WHERE id=?", id).changes, 404);
              if (action === "publish" || action === "reject") {
                const e = get("SELECT * FROM entries WHERE id=?", id);
                check(e, 404);
                if (action === "publish") {
                  check(e.status === "pending" && b.reviewed === true, 409);
                  if (e.parent) check(listing(e.parent), 409);
                  run("UPDATE entries SET status='published', rewarded=1 WHERE id=?", id);
                  if (!e.rewarded)
                    run("UPDATE accounts SET bonus=min(bonus+?,?) WHERE id=?", MB, 10 * MB, e.owner);
                } else {
                  run("UPDATE entries SET status='rejected',body='' WHERE id=?", id);
                  run("DELETE FROM follows WHERE entry=?", id);
                }
              }
              audit(action, id);
              return { ok: true };
            }),
          );
        check(false, 404);
      }
      if (redeem)
        return send(
          tx(() => {
            const inv = get("SELECT * FROM invites WHERE hash=? AND expires>?", hash, Date.now());
            check(inv, 401);
            const id = inv.account || randomUUID();
            if (!inv.account)
              run(
                "INSERT INTO accounts(id,source,created) VALUES(?,?,?)",
                id,
                allow(b.source || "direct", ["registry", "skill", "direct", "other"]),
                day(),
              );
            const a = get("SELECT * FROM accounts WHERE id=? AND blocked=0", id);
            check(a, 403);
            check(sessions(id).length < plans[a.plan].devices, 409);
            const secret = token(),
              device = randomUUID(),
              expires = Date.now() + 30 * 86400000;
            run("INSERT INTO devices VALUES(?,?,?,?)", device, id, digest(secret), expires);
            run("DELETE FROM invites WHERE hash=?", hash);
            event(id, "connect");
            audit("connect", device);
            return { account: id, device, secret, expires };
          }),
          201,
        );
      const a = identify(hash);
      check(a, 401);
      check(!a.blocked || route === "POST /appeal", 403); // recheck after awaiting input
      const id = a.id,
        p = plans[a.plan];
      if (route === "POST /appeal" || route === "POST /report" || route === "POST /upgrade") {
        const kind = req.url.slice(1);
        const subject = kind === "report" ? b.id : kind === "upgrade" ? allow(b.plan, Object.keys(plans)) : id;
        if (kind === "report") check(listing(subject), 404);
        check(
          !get(
            "SELECT id FROM cases WHERE account=? AND kind=? AND subject=? AND status='open'",
            id,
            kind,
            subject,
          ),
          409,
        );
        run("INSERT INTO cases(id,account,kind,subject) VALUES(?,?,?,?)", randomUUID(), id, kind, subject);
        return send({ pending: true }, 202);
      }
      check(!a.blocked, 403);
      const cap = p.bytes + a.bonus;
      if (route === "GET /status")
        return send({
          account: id,
          device: a.device,
          plan: a.plan,
          limits: p,
          bytes: used(id),
          capacity: cap,
          remainingCalls: p.daily - totals(id),
          devices: sessions(id),
          approvedContributions: get("SELECT count(*) n FROM entries WHERE owner=? AND status='published'", id)
            .n,
        });
      if (route === "POST /revoke") {
        check(run("DELETE FROM devices WHERE account=? AND id=?", id, b.id).changes, 404);
        audit("revoke", b.id);
        return send({ ok: true });
      }
      if (route === "POST /message") {
        check(typeof b.to === "string" && b.to !== a.device && sessions(id).some((d) => d.id === b.to), 404);
        check(typeof b.sealed === "string" && /^[A-Za-z0-9+/]{40,8192}={0,2}$/.test(b.sealed), 422);
        check(get("SELECT count(*) n FROM inbox WHERE account=?", id).n < 100, 429);
        const key = randomUUID();
        run("INSERT INTO inbox VALUES(?,?,?,?,?,?)", key, id, a.device, b.to, Date.now(), b.sealed);
        return send({ id: key }, 201);
      }
      if (route === "GET /inbox")
        return send(
          all(
            "SELECT id,sender,created,body FROM inbox WHERE account=? AND recipient=? AND created>? ORDER BY created LIMIT 100",
            id,
            a.device,
            Date.now() - 7 * 86400000,
          ),
        );
      if (route === "POST /ack") {
        check(
          run("DELETE FROM inbox WHERE account=? AND recipient=? AND id=?", id, a.device, b.id).changes,
          404,
        );
        return send({ ok: true });
      }
      if (route === "GET /history")
        return send(
          all(
            "SELECT id,created,expires,length(body) bytes FROM snapshots WHERE account=? AND (expires=0 OR expires>?) ORDER BY rowid DESC",
            id,
            Date.now(),
          ),
        );
      if (upload) {
        check(raw.subarray(0, 4).toString() === "OMV1" && raw.length >= 65536 && raw.length % 65536 === 0, 422);
        const ttl = Number(req.headers["x-retain-days"] || 0);
        check(Number.isInteger(ttl) && ttl >= 0 && ttl <= 365);
        const latest = get(
          "SELECT id FROM snapshots WHERE account=? AND (expires=0 OR expires>?) ORDER BY rowid DESC LIMIT 1",
          id,
          Date.now(),
        );
        check(req.headers["x-base-id"] === (latest?.id || "empty"), 409);
        check(used(id) + size <= cap, 413);
        const key = randomUUID();
        run(
          "INSERT INTO snapshots VALUES(?,?,?,?,?)",
          key,
          id,
          Date.now(),
          ttl ? Date.now() + ttl * 86400000 : 0,
          raw,
        );
        event(id, "save");
        return send({ id: key }, 201);
      }
      const match = /^\/snapshot\/([a-f0-9-]{36})$/.exec(req.url);
      if (match && req.method === "GET") {
        const row = get(
          "SELECT body FROM snapshots WHERE id=? AND account=? AND (expires=0 OR expires>?)",
          match[1],
          id,
          Date.now(),
        );
        check(row, 404);
        event(id, "download");
        return send(row.body, 200, "application/octet-stream");
      }
      if (match && req.method === "DELETE") {
        check(run("DELETE FROM snapshots WHERE id=? AND account=?", match[1], id).changes, 404);
        event(id, "delete");
        return send({ ok: true });
      }
      if (route === "POST /submit") {
        check(b.rights === true && b.public === true, 403);
        const parent = b.parent || null;
        if (parent) check(listing(parent), 404);
        const key = randomUUID(),
          body = note(b.body);
        check(!get("SELECT 1 FROM entries WHERE owner=? AND body=?", id, body), 409);
        check(get("SELECT count(*) n FROM entries WHERE owner=? AND status='pending'", id).n < 5, 429);
        run(
          "INSERT INTO entries(id,owner,kind,parent,body,status,created) VALUES(?,?,?,?,?,'pending',?)",
          key,
          id,
          allow(b.kind, ["skill", "experience"]),
          parent,
          body,
          Date.now(),
        );
        return send({ id: key, status: "pending" }, 202);
      }
      if (route === "POST /follow") {
        check(listing(b.id), 404);
        run("INSERT OR IGNORE INTO follows VALUES(?,?)", id, b.id);
        return send({ ok: true });
      }
      if (route === "GET /feed")
        return send(
          all(
            "SELECT e.id,e.parent,e.kind,e.body FROM entries e JOIN follows f ON f.entry=e.id OR f.entry=e.parent WHERE f.account=? AND e.status='published' GROUP BY e.id ORDER BY e.created DESC LIMIT 100",
            id,
          ),
        );
      check(false, 404);
    } catch (e) {
      const signal = { 413: "quota", 429: "limited", 422: "rejected" }[e.status];
      if (authenticated && signal) event(authenticated, signal);
      send(
        {
          error:
            {
              400: "bad_request",
              401: "unauthorized",
              403: "forbidden",
              404: "not_found",
              409: "conflict",
              413: "quota_or_size",
              422: "rejected",
              429: "limited",
            }[e.status] || "internal",
        },
        e.status || 500,
      );
    } finally {
      if (slot && active.get(slot) === 1) active.delete(slot);
      else if (slot) active.set(slot, active.get(slot) - 1);
    }
  });
  server.requestTimeout = 15000;
  server.on("close", () => {
    clearInterval(timer);
    db.close();
  });
  return server;
}
