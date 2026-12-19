// ─────────────────────────────────────────────────────────────────
//  Daily coaching brief: every morning (7:00 in USER_TZ; waits hourly until 10:00 for last night's sleep/HRV/weigh-in to sync) the coach compares yesterday's full day and
//  this morning's readings (sleep, HRV, weigh-in) with the 7 days before, checks the user's goals and
//  notes, and sends one brief by push (ntfy) and email. Numbers are computed here, not by the AI.
//    POST /coaching/run {send?}   write one now (send:false = preview only)
//    GET  /coaching/briefs        recent briefs
//    POST /coaching/targets {text} the user's own daily targets (steps, protein…), used in every brief
// ─────────────────────────────────────────────────────────────────
const cron = require("node-cron");
const { currentUser, runAs, OWNER } = require("./tenancy");

const TZ = () => process.env.USER_TZ || "America/New_York";
const ymd = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addDay = (s, n) => new Date(Date.parse(s + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const r2 = (x) => Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 10) / 10;

// The owner's daily targets from the original coach; other users write their own
const OWNER_TARGETS = `Body fat 10% (primary goal). Steps 10,000+ every day. Protein 180 g+ per day (vegan). Calories about 2,200 on deficit days, 2,600 on maintenance days. Sleep 7.5 h+. Training 5 sessions a week with progressive overload. HRV above 60 ms (below = recovery day). Water 100+ oz. Lose 0.5 to 1 lb a week while keeping muscle.`;

const SCHEMA = {
  type: "object", additionalProperties: false, required: ["push", "subject", "brief"],
  properties: {
    push: { type: "string", description: "The single most useful coaching tip for today, under 140 characters, with one number." },
    subject: { type: "string", description: "Email subject, under 70 characters." },
    brief: { type: "string", description: "The brief in markdown." },
  },
};

// Every metric with a reading today or yesterday, against the 7 days before yesterday
function dayTable(days, cat, today) {
  const y = addDay(today, -1), b0 = addDay(y, -7), m0 = addDay(b0, -28);
  const at = (d) => days.find(x => x._dateKey === d) || {};
  const T = at(today), Y = at(y), base = days.filter(x => x._dateKey >= b0 && x._dateKey < y), month = days.filter(x => x._dateKey >= m0 && x._dateKey < b0);
  const num = (v) => typeof v === "number" && isFinite(v);
  const lines = [], stale = [];
  for (const k of Object.keys(cat).sort()) {
    const mean = (rows) => { const v = rows.map(r => r[k]).filter(num); return { n: v.length, avg: v.length ? v.reduce((a, c) => a + c, 0) / v.length : null }; };
    const { n: bn, avg } = mean(base), M = mean(month);
    if (!num(T[k]) && !num(Y[k])) { if (bn >= 4) stale.push(cat[k].label || k); continue; }
    const pct = (v) => num(v) && avg ? ` (${v >= avg ? "+" : ""}${Math.round((v - avg) / Math.abs(avg) * 100)}%)` : "";
    lines.push(`${k}${cat[k].label ? ` "${cat[k].label}"` : ""}${cat[k].unit ? ` [${cat[k].unit}]` : ""}: ` +
      `today ${num(T[k]) ? r2(T[k]) + pct(T[k]) : "—"} | yesterday ${num(Y[k]) ? r2(Y[k]) + pct(Y[k]) : "—"} | 7-day avg ${avg != null ? `${r2(avg)} (${bn}d)` : "—"} | 4 weeks before ${M.avg != null ? `${r2(M.avg)} (${M.n}d)` : "—"}`);
  }
  return { y, b0, m0, text: `Metric table. "today" = ${today} so far (last night's sleep, morning readings and weigh-in are stored on the day you wake up), "yesterday" = ${y} (full day), "7-day avg" = ${b0} to ${addDay(y, -1)}, "4 weeks before" = ${m0} to ${addDay(b0, -1)}; averages are over days with data (d). % = versus the 7-day average.\n${lines.slice(0, 260).join("\n") || "(no readings today or yesterday)"}` +
    (stale.length ? `\nNo reading today or yesterday (but had data in the 7 days before): ${stale.slice(0, 40).join(", ")}` : "") };
}

// Has this morning's data arrived (last night's sleep or a weigh-in on today's row)? HRV isn't used:
// older app builds repeated the last HRV reading every day, so it doesn't prove a fresh sync.
const morningIn = (days, today) => { const t = days.find(x => x._dateKey === today) || {}; return ["sleepDur", "sleepDuration", "weight"].some(k => typeof t[k] === "number"); };

// Small, safe markdown → email HTML (bold, headings, bullets, paragraphs)
function emailHtml(md, date) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  let html = "", list = false;
  for (const raw of md.split("\n")) {
    const l = raw.trim(), li = l.match(/^[-*•]\s+(.*)/) || l.match(/^\d+[.)]\s+(.*)/), h = l.match(/^#{1,4}\s+(.*)/);
    if (!li && list) { html += "</ul>"; list = false; }
    if (!l) continue;
    if (h) html += `<h3 style="margin:22px 0 8px;font-size:15px;color:#101828">${inline(h[1])}</h3>`;
    else if (li) { if (!list) { html += `<ul style="margin:0 0 12px;padding-left:20px">`; list = true; } html += `<li style="margin:0 0 6px">${inline(li[1])}</li>`; }
    else html += `<p style="margin:0 0 12px">${inline(l)}</p>`;
  }
  if (list) html += "</ul>";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#f4f5f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#344054;font-size:15px;line-height:1.6">
<div style="max-width:600px;margin:0 auto;padding:28px 16px">
  <div style="font-size:12px;font-weight:700;letter-spacing:1.5px;color:#4f6bff;text-transform:uppercase;margin-bottom:4px">BodyData daily brief</div>
  <div style="font-size:13px;color:#667085;margin-bottom:16px">${esc(date)}</div>
  <div style="background:#ffffff;border:1px solid #e4e7ec;border-radius:14px;padding:22px 24px">${html}</div>
  <div style="text-align:center;font-size:12px;color:#98a2b3;margin-top:18px"><a href="https://bodydata.ai/dashboard" style="color:#4f6bff;text-decoration:none">Open your dashboard</a> · Coaching from your own data, not medical advice.</div>
</div></body></html>`;
}

module.exports = function coach(app, d) {
  const { auth, pool, dbGetMeta, dbSetMeta, loadDays, catalog, extraPrompt, settings, getKey, Usage, model, push, appPush, email, allUsers } = d;
  const list = (m) => (Array.isArray(m.daily_briefs) ? m.daily_briefs : []);
  const targetsOf = (m) => typeof m.coach_targets === "string" ? m.coach_targets : currentUser() === OWNER ? OWNER_TARGETS : "";

  async function write(today = ymd()) {
    const key = await getKey(); if (!key) throw new Error("No Anthropic API key configured.");
    await Usage.checkBudget();
    const days = await loadDays(), cat = catalog(days), m = await dbGetMeta();
    const t = dayTable(days, cat, today);
    if (!days.some(x => x._dateKey >= t.b0)) throw new Error("No data in the last 8 days yet.");
    const targets = targetsOf(m);
    const pretty = new Date(today + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
    const system = `You are BodyData's coach: direct, specific and encouraging, like a good personal trainer who has read all of the person's data. Every claim uses a number from the data. Never invent a number, a workout or a meal that isn't in the data; if something important is missing (for example last night's sleep hasn't synced or no food was logged), say so in one line instead of guessing. You are not a doctor: for anything that looks like a medical problem, suggest they talk to one.${await extraPrompt()}`;
    const user = `Write my daily coaching brief for ${pretty}. Use yesterday's full day, this morning's readings, and how my last 7 days went against the 4 weeks before, then give me the full recommendation for today to move toward my goals.\n\n` +
      (targets ? `My daily targets: ${targets}\n\n` : "") + t.text + `\n\n` +
      `Brief format (markdown, 180 to 320 words, no title, no preamble, no tables):\n` +
      `**Today's tip:** the one change that would help most today, with a concrete target.\n` +
      `### Yesterday vs your last 7 days\n3 to 5 bullets, each with the number and the 7-day average (wins and misses).\n` +
      `### This morning\n1 to 2 bullets on last night's sleep, HRV, resting heart rate or weigh-in, and what they mean for today's training (push, moderate or recover).\n` +
      `### Your week\n2 to 3 bullets: the last 7 days against the 4 weeks before (training, nutrition, sleep, steps): what is trending the right way and what is slipping.\n` +
      `### Goal check\n1 to 2 bullets: where the main goal stands and whether the last week moved it.\n` +
      `### Today's plan\nExactly 3 specific actions with targets.\n` +
      `Use only the metrics in the table, my goals, targets and notes. If a note explains a change (a meal out, travel, a late night), connect them.`;
    const client = Usage.client(key, "daily_brief");
    const msg = await client.messages.create({ model, max_tokens: 8000, thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } }, system, messages: [{ role: "user", content: user }] });
    const txt = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
    let o; try { o = JSON.parse(txt); } catch { throw new Error("The brief didn't finish."); }
    if (!o.brief?.trim()) throw new Error("The brief came back empty.");
    const r = { day: today, push: String(o.push || "").trim().slice(0, 240), subject: String(o.subject || `Your brief for ${pretty}`).trim().slice(0, 120), text: o.brief.trim(), at: new Date().toISOString() };
    await dbSetMeta({ daily_briefs: [r, ...list(await dbGetMeta()).filter(x => x.day !== today)].slice(0, 30), last_coaching_brief: r.text, last_coaching_date: r.at });
    return { ...r, pretty };
  }

  async function deliver(r) {
    const cfg = await settings(), sent = [];
    const link = `bodydata://brief?day=${r.day}`;
    const n = await appPush({ title: "Your daily brief", body: r.push, link, thread: "brief" }).catch(e => { console.warn("[coach] app push:", e.message); return 0; });
    if (n) sent.push(`app push (${n})`);
    else if (cfg.ntfyTopic) { await push("Your daily brief", r.push, cfg.ntfyTopic, link); sent.push("ntfy"); }
    if (cfg.email) { await email(r.subject, emailHtml(r.text, r.pretty), `${r.push}\n\n${r.text}\n\nhttps://bodydata.ai/dashboard`, cfg); sent.push("email"); }
    return sent;
  }

  // One brief per user per day, even if two servers run the job (the claim is a single atomic row update)
  async function claim(day) {
    const { rows } = await pool.query(`INSERT INTO meta (user_id, key, value) VALUES ($1, 'coach_brief_day', $2)
      ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value WHERE meta.value IS DISTINCT FROM EXCLUDED.value RETURNING key`, [currentUser(), JSON.stringify(day)]);
    return rows.length > 0;
  }

  async function daily() {
    for (const uid of await allUsers().catch(() => [])) await runAs(uid, async () => {
      try {
        const cfg = await settings();
        if (!cfg.enabled || (!cfg.ntfyTopic && !cfg.email)) return;
        const day = ymd(), hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ(), hour: "numeric", hourCycle: "h23" }).format(new Date()));
        if (hour < 10 && !morningIn(await loadDays(), day)) return;      // wait (hourly, up to 10:00) for last night's data to sync
        if (!(await claim(day))) return;
        const r = await write(day), sent = await deliver(r);
        console.log(`[coach] ${uid}: ${day} sent by ${sent.join(" + ") || "nothing"}`);
      } catch (e) { console.error(`[coach] ${uid}: ${e.message}`); }
    });
  }

  app.post("/coaching/run", auth, async (req, res) => {
    try {
      const r = await write(), sent = req.body?.send === false ? [] : await deliver(r);
      res.json({ ok: true, brief: r.text, push: r.push, subject: r.subject, day: r.day, sent });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });
  app.get("/coaching/briefs", auth, async (req, res) => {
    const m = await dbGetMeta(); res.json({ briefs: list(m).slice(0, 14), targets: targetsOf(m) });
  });
  app.post("/coaching/targets", auth, async (req, res) => {
    const text = String(req.body?.text ?? "").trim().slice(0, 1500);
    await dbSetMeta({ coach_targets: text }); res.json({ ok: true, targets: text });
  });

  cron.schedule("0 7-10 * * *", daily, { timezone: TZ() });
  return { write, deliver, daily, dayTable, emailHtml };
};
module.exports.dayTable = dayTable;
module.exports.emailHtml = emailHtml;
module.exports.morningIn = morningIn;
