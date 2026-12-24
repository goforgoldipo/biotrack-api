// ─────────────────────────────────────────────────────────────────
//  Data feeds: is each app the user relies on still sending data?
//  Built from what the iPhone reports per metric (hkSources: { metricKey: [app names] }), the food log,
//  and the phone's own last sync. Each feed gets green / amber / red from how long since its last data:
//  daily feeds (rings, watches, scales…) go red after 2 quiet days; workout apps get more slack,
//  because a rest day isn't a broken connection.
// ─────────────────────────────────────────────────────────────────
const DAY = 864e5;
const between = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / DAY);

// Friendlier names for what Apple Health calls the user's own devices
function displayName(n) {
  if (/apple\s*watch/i.test(n)) return "Apple Watch";
  if (/iphone/i.test(n)) return "iPhone";
  if (/^fitness( app)?$/i.test(n)) return "Apple Fitness";
  return n;
}
const IGNORE = /^(bluetooth device|health)$/i;   // generic writers, not an app the user set up
const workoutOnly = (keys) => keys.length > 0 && keys.every(k => /^hkw_/.test(k));

/**
 * @param days  deduped day rows (with _dateKey, hkSources, _receivedAt)
 * @param cat   metric catalog (for labels)
 * @param today YYYY-MM-DD in the user's time zone
 * @returns { phone: {last, status}, feeds: [{name, status, last, daysSince, kind, provides}] }
 */
function feedStatus(days, cat = {}, today) {
  const apps = new Map();
  for (const d of days) {
    if (!d.hkSources || d._dateKey > today || between(d._dateKey, today) > 60) continue;
    for (const [k, list] of Object.entries(d.hkSources)) for (const raw of list || []) {
      if (IGNORE.test(raw)) continue;
      const name = displayName(raw), a = apps.get(name) || { name, last: d._dateKey, keys: new Set() };
      if (d._dateKey > a.last) a.last = d._dateKey;
      a.keys.add(k); apps.set(name, a);
    }
  }
  // Food log: whichever service writes it (MyFitnessPal export, Apple Health…), the last day with food logged
  const food = days.filter(d => d._dateKey <= today && (d.calories > 0 || d.protein > 0)).slice(-1)[0];
  if (food && between(food._dateKey, today) <= 60) {
    const mfp = apps.get("MyFitnessPal");
    if (!mfp || food._dateKey > mfp.last) apps.set("MyFitnessPal", { name: "MyFitnessPal", last: food._dateKey, keys: new Set([...(mfp?.keys || []), "calories", "protein"]), food: true });
  }
  const feeds = [...apps.values()].map(a => {
    const keys = [...a.keys], kind = workoutOnly(keys) ? "workouts" : a.food ? "food" : "daily";
    const n = between(a.last, today);
    const [g, y] = kind === "workouts" ? [3, 6] : kind === "food" ? [1, 2] : [1, 2];   // green ≤ g days, amber ≤ y, red beyond
    const label = (k) => /^hkw_/.test(k) ? "workouts" : (cat[k]?.label || k).replace(/^hk_/, "");
    return { name: a.name, kind, last: a.last, daysSince: n, status: n <= g ? "green" : n <= y ? "amber" : "red",
      provides: [...new Set(keys.map(label))].slice(0, 4) };
  }).filter(f => f.daysSince <= 45)                       // long-gone apps aren't "your" feeds any more
    .sort((a, b) => ({ red: 0, amber: 1, green: 2 })[a.status] - ({ red: 0, amber: 1, green: 2 })[b.status] || a.name.localeCompare(b.name));
  // The iPhone app itself: if it stops syncing, every Apple Health feed looks stale
  const phoneAt = days.filter(d => d.hkSources || d.hkMeta).map(d => d._receivedAt).filter(Boolean).sort().slice(-1)[0] || null;
  const ph = phoneAt ? (Date.now() - Date.parse(phoneAt)) / 3600e3 : null;
  const phone = { last: phoneAt, hours: ph == null ? null : Math.round(ph), status: ph == null ? "red" : ph <= 12 ? "green" : ph <= 36 ? "amber" : "red" };
  return { phone, feeds };
}

const ago = (n) => n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
// One line per feed for the coach's prompt
function feedPrompt(fs) {
  if (!fs?.feeds?.length) return "";
  return `Data feeds (when each app last sent data to BodyData; green = current, amber = late, red = stopped). BodyData iPhone app last synced ${fs.phone.hours == null ? "never" : fs.phone.hours < 1 ? "under an hour ago" : `${fs.phone.hours} h ago`} (${fs.phone.status}). ` +
    fs.feeds.map(f => `${f.name}: ${f.status}, last ${f.kind === "workouts" ? "workout" : "data"} ${ago(f.daysSince)} (${f.last}; provides ${f.provides.join(", ")})`).join("; ") +
    `. If a red feed explains a gap in the numbers (e.g. no HRV because the watch stopped sending), say so in one line and how to fix it (open the app, charge or wear the device, check Apple Health permissions).`;
}

module.exports = { feedStatus, feedPrompt, displayName };
