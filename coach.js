// ─────────────────────────────────────────────────────────────────
//  Daily coaching brief: every morning (7:00 in USER_TZ; waits hourly until 10:00 for last night's sleep/HRV/weigh-in to sync) the coach compares yesterday's full day and
//  this morning's readings (sleep, HRV, weigh-in) with the 7 days before, checks the user's goals and
//  notes, and sends one brief by push (ntfy) and email. Numbers are computed here, not by the AI.
//    POST /coaching/run {send?}   write one now (send:false = preview only)
//    GET  /coaching/briefs        recent briefs
//    POST /coaching/targets {text} the user's own daily targets (steps, protein…), used in every brief
//    POST /coaching/actions {day, index, done}  check off one of a brief's 3 actions by hand
//  Each brief's "Today's plan" is 3 structured actions; ones tied to a metric are scored from the data
//  (sleep/morning metrics on the next day's row), the next brief opens with how yesterday's plan went,
//  and at 18:00 an evening check-in push goes out only if a measurable action is behind.
// ─────────────────────────────────────────────────────────────────
const cron = require("node-cron");
const { currentUser, runAs, OWNER } = require("./tenancy");
const { feedStatus, feedPrompt } = require("./feeds");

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
    brief: { type: "string", description: "The brief in markdown, without the Today's plan section." },
    actions: { type: "array", description: "Today's plan: exactly 3 specific actions.", items: {
      type: "object", additionalProperties: false, required: ["text", "metric", "target", "direction"],
      properties: {
        text: { type: "string", description: "The action with its target, under 110 characters, e.g. \"Walk to 10,000 steps (two 20-minute walks)\"." },
        metric: { type: "string", description: "The metric key from the table that measures this action (e.g. steps, protein, sleepDuration), or \"\" if no metric measures it." },
        target: { type: "number", description: "The target value in the metric's unit, or 0 if metric is \"\"." },
        direction: { type: "string", enum: ["at_least", "at_most", "none"] },
      } } },
  },
};

// Metrics recorded on the day you wake up: an action for tonight's sleep is scored on tomorrow's row
const NEXT_DAY = /^(sleep|deepSleep|remSleep|lightSleep|awake|hrv|restingHR|readiness|weight|bodyFat|spo2|respiratoryRate|wristTemp)/i;
const scoredOn = (a, day) => a.metric && NEXT_DAY.test(a.metric) ? addDay(day, 1) : day;
const fmt = (v) => Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : String(r2(v));

// Status of each action: done / missed / open (day not over or no reading yet) / manual check-offs win
function score(actions, days, day, today = ymd()) {
  const at = (d) => days.find(x => x._dateKey === d) || {};
  return (actions || []).map(a => {
    if (typeof a.done === "boolean") return { ...a, status: a.done ? "done" : "missed", by: "you" };
    if (!a.metric || a.direction === "none") return { ...a, status: "open" };
    const d = scoredOn(a, day), v = at(d)[a.metric], over = d < today;
    if (typeof v !== "number") return { ...a, status: over ? "no data" : "open", value: null };
    const met = a.direction === "at_most" ? v <= a.target : v >= a.target;
    return { ...a, value: r2(v), status: met ? (a.direction === "at_most" && !over ? "open" : "done") : over ? "missed" : "open" };
  });
}
const tally = (sc) => ({ done: sc.filter(a => a.status === "done").length, scored: sc.filter(a => a.status === "done" || a.status === "missed").length, total: sc.length });

// Plain-language evening nudge for measurable actions that are behind (no AI call)
function eveningLines(sc, cat) {
  const out = [];
  for (const a of sc) {
    if (a.status !== "open" || !a.metric || a.direction !== "at_least" || typeof a.value !== "number" || a.value >= a.target) continue;
    const gap = a.target - a.value, u = cat?.[a.metric]?.unit || "", label = (cat?.[a.metric]?.label || a.metric).toLowerCase();
    if (/^steps$/i.test(a.metric)) out.push(`${fmt(a.value)} / ${fmt(a.target)} steps: a ${Math.max(5, Math.ceil(gap / 110 / 5) * 5)}-minute walk closes it`);
    else out.push(`${fmt(a.value)} / ${fmt(a.target)}${u ? " " + u : ""} ${label}: ${fmt(gap)}${u ? " " + u : ""} to go`);
  }
  for (const a of sc) if (a.metric && a.direction === "at_least" && a.status === "open" && a.value == null && !NEXT_DAY.test(a.metric))
    out.push(`nothing logged for ${(cat?.[a.metric]?.label || a.metric).toLowerCase()} yet`);
  return out;
}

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
    // The same exact reading 3+ days running is a device repeating an old value, not a measurement
    const recent = days.filter(x => x._dateKey <= today && num(x[k])).slice(-4), lastV = recent[recent.length - 1]?.[k];
    let run = 0; for (let i = recent.length - 1; i >= 0 && recent[i][k] === lastV; i--) run++;
    const frozen = run >= 3 && !Number.isInteger(lastV) ? ` [STALE: identical reading on ${run} days since ${recent[recent.length - run]._dateKey}; treat as not measured]` : "";
    lines.push(`${k}${cat[k].label ? ` "${cat[k].label}"` : ""}${cat[k].unit ? ` [${cat[k].unit}]` : ""}: ` +
      `today ${num(T[k]) ? r2(T[k]) + pct(T[k]) : "—"} | yesterday ${num(Y[k]) ? r2(Y[k]) + pct(Y[k]) : "—"} | 7-day avg ${avg != null ? `${r2(avg)} (${bn}d)` : "—"} | 4 weeks before ${M.avg != null ? `${r2(M.avg)} (${M.n}d)` : "—"}${frozen}`);
  }
  return { y, b0, m0, text: `Metric table. "today" = ${today} so far (last night's sleep, morning readings and weigh-in are stored on the day you wake up), "yesterday" = ${y} (full day), "7-day avg" = ${b0} to ${addDay(y, -1)}, "4 weeks before" = ${m0} to ${addDay(b0, -1)}; averages are over days with data (d). % = versus the 7-day average.\n${lines.slice(0, 260).join("\n") || "(no readings today or yesterday)"}` +
    (stale.length ? `\nNo reading today or yesterday (but had data in the 7 days before): ${stale.slice(0, 40).join(", ")}` : "") };
}

// Has this morning's data arrived (last night's sleep or a weigh-in on today's row)? HRV isn't used:
// older app builds repeated the last HRV reading every day, so it doesn't prove a fresh sync.
const morningIn = (days, today) => { const t = days.find(x => x._dateKey === today) || {}; return ["sleepDur", "sleepDuration", "weight"].some(k => typeof t[k] === "number"); };

// Small, safe markdown → email HTML (bold, headings, bullets, paragraphs)
function emailHtml(md, date, day = "", fs = null) {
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
  // Which apps are sending data (green / amber / red)
  const dot = { green: "#1F9D6B", amber: "#E8A317", red: "#D64545" };
  const when = (n) => n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
  const feeds = fs?.feeds?.length ? `<div style="background:#ffffff;border:1px solid #e4e7ec;border-radius:14px;padding:14px 18px;margin-top:12px">
    <div style="font-size:13px;font-weight:700;color:#101828;margin-bottom:6px">Your data feeds</div>
    ${fs.feeds.map(f => `<div style="font-size:13px;margin:3px 0"><span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${dot[f.status]};margin-right:8px"></span><b style="color:#101828">${esc(f.name)}</b> <span style="color:#667085">· last ${f.kind === "workouts" ? "workout" : f.kind === "weigh-ins" ? "weigh-in" : "data"} ${when(f.daysSince)}</span></div>`).join("")}</div>` : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#f4f5f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#344054;font-size:15px;line-height:1.6">
<div style="max-width:600px;margin:0 auto;padding:28px 16px">
  <div style="font-size:12px;font-weight:700;letter-spacing:1.5px;color:#4f6bff;text-transform:uppercase;margin-bottom:4px">BodyData daily brief</div>
  <div style="font-size:13px;color:#667085;margin-bottom:16px">${esc(date)}</div>
  <div style="background:#ffffff;border:1px solid #e4e7ec;border-radius:14px;padding:22px 24px">${html}</div>${feeds}
  <div style="text-align:center;font-size:12px;color:#98a2b3;margin-top:18px"><a href="https://bodydata.ai/dashboard?tab=brief&amp;day=${esc(day)}" style="color:#4f6bff;text-decoration:none">Open this brief and check off your plan</a> · Coaching from your own data, not medical advice.</div>
</div></body></html>`;
}

module.exports = function coach(app, d) {
  const { auth, pool, dbGetMeta, dbSetMeta, loadDays, catalog, extraPrompt, settings, getKey, Usage, model, push, appPush, email, allUsers } = d;
  const appDevices = d.appDevices || (async () => 0);
  const list = (m) => (Array.isArray(m.daily_briefs) ? m.daily_briefs : []);
  const targetsOf = (m) => typeof m.coach_targets === "string" ? m.coach_targets : currentUser() === OWNER ? OWNER_TARGETS : "";

  async function write(today = ymd()) {
    const key = await getKey(); if (!key) throw new Error("No Anthropic API key configured.");
    await Usage.checkBudget();
    const days = await loadDays(), cat = catalog(days), m = await dbGetMeta();
    const t = dayTable(days, cat, today), fs = feedStatus(days, cat, today);
    if (!days.some(x => x._dateKey >= t.b0)) throw new Error("No data in the last 8 days yet.");
    const targets = targetsOf(m);
    // How yesterday's plan went (scored from the data, plus anything checked off by hand)
    const prev = list(m).find(x => x.day === addDay(today, -1));
    const pSc = prev?.actions?.length ? score(prev.actions, days, prev.day, today) : null;
    const streak = streakOf(list(m), days, today);
    const plan = pSc ? `Yesterday's plan (${prev.day}): ` + pSc.map((a, i) => `${i + 1}. ${a.text} → ${a.status}${a.value != null ? ` (${fmt(a.value)} vs ${fmt(a.target)})` : ""}`).join("; ") +
      `. ${tally(pSc).done} of ${pSc.length} done.${streak > 1 ? ` Plan streak: ${streak} days in a row with at least 2 of 3 done.` : ""}\n\n` : "";
    const pretty = new Date(today + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
    const system = `You are BodyData's coach: direct, specific and encouraging, like a good personal trainer who has read all of the person's data. Every claim uses a number from the data. Never invent a number, a workout or a meal that isn't in the data; if something important is missing (for example last night's sleep hasn't synced or no food was logged), say so in one line instead of guessing. You are not a doctor: for anything that looks like a medical problem, suggest they talk to one.${await extraPrompt()}`;
    const user = `Write my daily coaching brief for ${pretty}. Use yesterday's full day, this morning's readings, and how my last 7 days went against the 4 weeks before, then give me the full recommendation for today to move toward my goals.\n\n` +
      (targets ? `My daily targets: ${targets}\n\n` : `I haven't set daily targets yet: pick 3 to 4 sensible daily targets from my goal, profile and recent averages, and state them in the Goal check.\n\n`) + plan + t.text + `\n\n` + (feedPrompt(fs) ? feedPrompt(fs) + `\n\n` : "") +
      `Brief format (markdown, 180 to 320 words, no title, no preamble, no tables):\n` +
      `**Today's tip:** the one change that would help most today, with a concrete target.\n` +
      (pSc ? `### Yesterday's plan\nOne line: how many of yesterday's 3 actions got done (use the statuses above; "open" or "no data" means it couldn't be checked), with the numbers, and what to adjust.\n` : "") +
      `### Yesterday vs your last 7 days\n3 to 5 bullets, each with the number and the 7-day average (wins and misses).\n` +
      `### This morning\n1 to 2 bullets on last night's sleep, HRV, resting heart rate or weigh-in, and what they mean for today's training (push, moderate or recover).\n` +
      `### Your week\n2 to 3 bullets: the last 7 days against the 4 weeks before (training, nutrition, sleep, steps): what is trending the right way and what is slipping.\n` +
      `### Goal check\n1 to 2 bullets: where the main goal stands, its pace (per week, projected date vs the target date, on track or behind) and whether the last week moved it.\n` +
      `Don't write a Today's plan section in the brief: put exactly 3 specific actions in "actions" instead, each tied to a metric from the table when one measures it (steps, protein, calories, sleepDuration, workout minutes…), so they can be checked automatically tonight. Each target must agree with my daily targets above (never looser), and a metric marked STALE can't measure an action.\n` +
      `Use only the metrics in the table, my goals, targets and notes. If a note explains a change (a meal out, travel, a late night), connect them.`;
    const client = Usage.client(key, "daily_brief");
    const msg = await client.messages.create({ model, max_tokens: 8000, thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } }, system, messages: [{ role: "user", content: user }] });
    const txt = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
    let o; try { o = JSON.parse(txt); } catch { throw new Error("The brief didn't finish."); }
    if (!o.brief?.trim()) throw new Error("The brief came back empty.");
    const actions = (Array.isArray(o.actions) ? o.actions : []).slice(0, 3).map(a => {
      const metric = cat[a.metric] ? a.metric : "", direction = metric && ["at_least", "at_most"].includes(a.direction) ? a.direction : "none";
      return { text: String(a.text || "").trim().slice(0, 160), metric: direction === "none" ? "" : metric, target: direction === "none" ? 0 : Number(a.target) || 0, direction };
    }).filter(a => a.text);
    const body = o.brief.trim().replace(/\n#{1,4}\s*Today's plan[\s\S]*$/i, "").trim() +
      (actions.length ? `\n\n### Today's plan\n${actions.map((a, i) => `${i + 1}. ${a.text}`).join("\n")}` : "");
    const r = { day: today, push: String(o.push || "").trim().slice(0, 240), subject: String(o.subject || `Your brief for ${pretty}`).trim().slice(0, 120), text: body, actions, at: new Date().toISOString() };
    await dbSetMeta({ daily_briefs: [r, ...list(await dbGetMeta()).filter(x => x.day !== today)].slice(0, 30), last_coaching_brief: r.text, last_coaching_date: r.at });
    return { ...r, pretty, feeds: fs };
  }

  async function deliver(r) {
    const cfg = await settings(), sent = [];
    const link = `bodydata://brief?day=${r.day}`;
    const n = await appPush({ title: "Your daily brief", body: r.push, link, thread: "brief" }).catch(e => { console.warn("[coach] app push:", e.message); return 0; });
    if (n) sent.push(`app push (${n})`);
    else if (cfg.ntfyTopic) { await push("Your daily brief", r.push, cfg.ntfyTopic, link); sent.push("ntfy"); }
    if (cfg.email) { await email(r.subject, emailHtml(r.text, r.pretty, r.day, r.feeds), `${r.push}\n\n${r.text}\n\nhttps://bodydata.ai/dashboard?tab=brief&day=${r.day}`, cfg); sent.push("email"); }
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
        if (!cfg.enabled || (!cfg.ntfyTopic && !cfg.email && !(await appDevices()))) return;
        const day = ymd(), hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ(), hour: "numeric", hourCycle: "h23" }).format(new Date()));
        if (hour < 10 && !morningIn(await loadDays(), day)) return;      // wait (hourly, up to 10:00) for last night's data to sync
        if (!(await claim(day))) return;
        const r = await write(day), sent = await deliver(r);
        console.log(`[coach] ${uid}: ${day} sent by ${sent.join(" + ") || "nothing"}`);
      } catch (e) { console.error(`[coach] ${uid}: ${e.message}`); }
    });
  }

  // Days in a row (ending yesterday) where at least 2 of the plan's 3 actions got done
  function streakOf(briefs, days, today) {
    let n = 0;
    for (let dd = addDay(today, -1); ; dd = addDay(dd, -1)) {
      const b = briefs.find(x => x.day === dd); if (!b?.actions?.length) break;
      if (tally(score(b.actions, days, dd, today)).done >= 2) n++; else break;
    }
    return n;
  }

  // 18:00 check-in: only when a measurable action from today's plan is behind
  async function evening() {
    for (const uid of await allUsers().catch(() => [])) await runAs(uid, async () => {
      try {
        const cfg = await settings(); if (!cfg.enabled) return;
        const day = ymd(), m = await dbGetMeta(), b = list(m).find(x => x.day === day);
        if (!b?.actions?.length || m.coach_evening_day === day) return;
        const days = await loadDays(), row = days.find(x => x._dateKey === day); if (!row) return;
        const lines = eveningLines(score(b.actions, days, day), catalog(days)); if (!lines.length) return;
        const { rows } = await pool.query(`INSERT INTO meta (user_id, key, value) VALUES ($1, 'coach_evening_day', $2)
          ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value WHERE meta.value IS DISTINCT FROM EXCLUDED.value RETURNING key`, [uid, JSON.stringify(day)]);
        if (!rows.length) return;
        const asOf = row._receivedAt && Date.now() - Date.parse(row._receivedAt) > 3 * 3600e3
          ? ` (as of ${new Date(row._receivedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ() })}; open BodyData to update)` : "";
        const body = lines.slice(0, 3).map(l => l[0].toUpperCase() + l.slice(1)).join(". ") + "." + asOf;
        const link = `bodydata://brief?day=${day}`;
        const n = await appPush({ title: "Evening check-in", body, link, thread: "brief" }).catch(() => 0);
        if (!n && cfg.ntfyTopic) await push("Evening check-in", body, cfg.ntfyTopic, link);
        console.log(`[coach] ${uid}: evening check-in (${lines.length} behind)`);
      } catch (e) { console.error(`[coach] evening ${uid}: ${e.message}`); }
    });
  }

  app.post("/coaching/actions", auth, async (req, res) => {
    const { day, index, done } = req.body || {};
    const m = await dbGetMeta(), all = list(m), b = all.find(x => x.day === day);
    if (!b?.actions?.[index]) return res.status(404).json({ error: "No such action." });
    b.actions[index] = { ...b.actions[index] }; if (typeof done === "boolean") b.actions[index].done = done; else delete b.actions[index].done;
    await dbSetMeta({ daily_briefs: all });
    res.json({ ok: true, actions: score(b.actions, await loadDays(), b.day) });
  });

  app.post("/coaching/run", auth, async (req, res) => {
    try {
      const r = await write(), sent = req.body?.send === false ? [] : await deliver(r);
      res.json({ ok: true, brief: r.text, push: r.push, subject: r.subject, day: r.day, sent });
    } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
  });
  app.get("/coaching/briefs", auth, async (req, res) => {
    const m = await dbGetMeta(), days = await loadDays(), today = ymd(), briefs = list(m).slice(0, 14);
    res.json({ briefs: briefs.map(b => b.actions?.length ? { ...b, actions: score(b.actions, days, b.day, today) } : b),
      targets: targetsOf(m), streak: streakOf(list(m), days, today), feeds: feedStatus(days, catalog(days), today) });
  });
  app.post("/coaching/targets", auth, async (req, res) => {
    const text = String(req.body?.text ?? "").trim().slice(0, 1500);
    await dbSetMeta({ coach_targets: text }); res.json({ ok: true, targets: text });
  });

  cron.schedule("0 7-10 * * *", daily, { timezone: TZ() });
  cron.schedule("0 18 * * *", evening, { timezone: TZ() });
  // For Ask AI: the latest brief and how its plan is going, so "why skip Fitbod today?" has context
  async function promptBlock() {
    const m = await dbGetMeta(), b = list(m)[0], days = await loadDays();
    const feeds = feedPrompt(feedStatus(days, catalog(days), ymd()));
    if (!b) return feeds ? `\n\n${feeds}` : "";
    const sc = b.actions?.length ? score(b.actions, days, b.day) : [];
    return (feeds ? `\n\n${feeds}` : "") + `\n\nThe user's latest daily coaching brief (${b.day}), which you wrote earlier:\n${b.text.slice(0, 3000)}` +
      (sc.length ? `\nPlan status so far: ${sc.map((a, i) => `${i + 1}. ${a.text}: ${a.status}${a.value != null ? ` (${fmt(a.value)} of ${fmt(a.target)})` : ""}`).join("; ")}.` : "");
  }
  return { write, deliver, daily, evening, promptBlock, dayTable, emailHtml };
};
module.exports.dayTable = dayTable;
module.exports.emailHtml = emailHtml;
module.exports.morningIn = morningIn;
Object.assign(module.exports, { score, tally, eveningLines, scoredOn });
