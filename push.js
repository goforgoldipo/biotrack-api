// ─────────────────────────────────────────────────────────────────
//  Native iPhone push (APNs). The app registers its device token; the server sends alerts that open a
//  screen in the app through `link` (e.g. bodydata://brief?day=2026-12-19).
//  Needs Railway variables APNS_KEY (the .p8 file's contents), APNS_KEY_ID, and optionally APNS_TEAM_ID
//  (default BELNJU2NMR) and APNS_TOPIC (default ai.bodydata.app). Without them, send() returns 0 and
//  callers fall back to ntfy.
//    POST /push/register {token, env: "sandbox"|"production"}   POST /push/unregister {token}   GET /push/status
// ─────────────────────────────────────────────────────────────────
const http2 = require("http2");
const crypto = require("crypto");
const { currentUser } = require("./tenancy");

const HOSTS = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" };
const b64u = (b) => Buffer.from(b).toString("base64url");

function config() {
  const key = (process.env.APNS_KEY || "").replace(/\\n/g, "\n").trim(), keyId = (process.env.APNS_KEY_ID || "").trim();
  return key && keyId ? { key, keyId, team: (process.env.APNS_TEAM_ID || "BELNJU2NMR").trim(), topic: (process.env.APNS_TOPIC || "ai.bodydata.app").trim() } : null;
}

// Provider token (ES256 JWT), reused for 40 minutes as Apple asks (it rejects tokens refreshed too often)
let jwt = null;
function token(c, now = Date.now()) {
  if (jwt && jwt.kid === c.keyId && now - jwt.at < 40 * 60e3) return jwt.value;
  const head = b64u(JSON.stringify({ alg: "ES256", kid: c.keyId })), claims = b64u(JSON.stringify({ iss: c.team, iat: Math.floor(now / 1000) }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), { key: c.key, dsaEncoding: "ieee-p1363" });
  jwt = { kid: c.keyId, at: now, value: `${head}.${claims}.${b64u(sig)}` };
  return jwt.value;
}

function post(host, path, headers, body) {
  return new Promise((resolve) => {
    const s = http2.connect(host);
    s.on("error", (e) => resolve({ status: 0, reason: e.message }));
    const req = s.request({ ":method": "POST", ":path": path, "content-type": "application/json", ...headers });
    let status = 0, data = "";
    req.setTimeout(15000, () => { req.close(); resolve({ status: 0, reason: "timeout" }); });
    req.on("response", (h) => { status = h[":status"]; });
    req.on("data", (c) => { data += c; });
    req.on("end", () => { s.close(); let reason = ""; try { reason = JSON.parse(data).reason || ""; } catch {} resolve({ status, reason }); });
    req.on("error", (e) => { s.close(); resolve({ status: 0, reason: e.message }); });
    req.end(JSON.stringify(body));
  });
}

module.exports = function push(app, { auth, pool }) {
  let ready = null;
  const migrate = () => (ready ||= pool.query(`CREATE TABLE IF NOT EXISTS push_devices (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, env TEXT NOT NULL DEFAULT 'production', platform TEXT NOT NULL DEFAULT 'ios',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices (user_id);`).catch(e => { ready = null; throw e; }));

  // Alert every device of the current user. Returns how many accepted it.
  async function send({ title, body, link, thread = "bodydata" }) {
    const c = config(); if (!c) return 0;
    await migrate();
    const { rows } = await pool.query(`SELECT token, env FROM push_devices WHERE user_id = $1`, [currentUser()]);
    let ok = 0;
    for (const d of rows) {
      const r = await post(HOSTS[d.env] || HOSTS.production, `/3/device/${d.token}`,
        { authorization: `bearer ${token(c)}`, "apns-topic": c.topic, "apns-push-type": "alert", "apns-priority": "10" },
        { aps: { alert: { title: String(title).slice(0, 120), body: String(body).slice(0, 1000) }, sound: "default", "thread-id": thread }, link });
      if (r.status === 200) ok++;
      else {
        console.warn(`[push] ${d.env} ${d.token.slice(0, 8)}…: ${r.status} ${r.reason}`);
        if (r.status === 410 || ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].includes(r.reason)) await pool.query(`DELETE FROM push_devices WHERE token = $1`, [d.token]);
      }
    }
    return ok;
  }

  // Silent push: wakes the BodyData app in the background to re-read Apple Health and sync (no banner).
  async function wake(extra = {}) {
    const c = config(); if (!c) return 0;
    await migrate();
    const { rows } = await pool.query(`SELECT token, env FROM push_devices WHERE user_id = $1`, [currentUser()]);
    let ok = 0;
    for (const d of rows) {
      const r = await post(HOSTS[d.env] || HOSTS.production, `/3/device/${d.token}`,
        { authorization: `bearer ${token(c)}`, "apns-topic": c.topic, "apns-push-type": "background", "apns-priority": "5" },
        { aps: { "content-available": 1 }, bodydata: "sync", ...extra });
      if (r.status === 200) ok++; else console.warn(`[push] wake ${d.token.slice(0, 8)}…: ${r.status} ${r.reason}`);
    }
    return ok;
  }

  app.post("/push/register", auth, async (req, res) => {
    const t = String(req.body?.token || "").toLowerCase(), env = req.body?.env === "sandbox" ? "sandbox" : "production";
    if (!/^[0-9a-f]{64,200}$/.test(t)) return res.status(400).json({ error: "Invalid device token." });
    await migrate();
    await pool.query(`INSERT INTO push_devices (token, user_id, env) VALUES ($1, $2, $3)
      ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, env = EXCLUDED.env, updated_at = NOW()`, [t, currentUser(), env]);
    res.json({ ok: true, configured: !!config() });
  });
  app.post("/push/unregister", auth, async (req, res) => {
    await migrate(); await pool.query(`DELETE FROM push_devices WHERE token = $1 AND user_id = $2`, [String(req.body?.token || "").toLowerCase(), currentUser()]);
    res.json({ ok: true });
  });
  app.get("/push/status", auth, async (req, res) => {
    await migrate(); const { rows } = await pool.query(`SELECT env, updated_at FROM push_devices WHERE user_id = $1 ORDER BY updated_at DESC`, [currentUser()]);
    res.json({ configured: !!config(), devices: rows.map(r => ({ env: r.env, updatedAt: r.updated_at })) });
  });

  const devices = async () => { if (!config()) return 0; await migrate(); return (await pool.query(`SELECT COUNT(*)::int AS n FROM push_devices WHERE user_id = $1`, [currentUser()])).rows[0].n; };
  return { send, wake, devices, configured: () => !!config(), migrate };
};
module.exports.token = token;
