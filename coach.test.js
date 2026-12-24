const { dayTable, emailHtml } = require("./coach");
const cat = { steps: { label: "Steps", unit: "" }, hrv: { label: "HRV", unit: "ms" }, protein: { label: "Protein", unit: "g" } };
const day = (k, o) => ({ _dateKey: k, ...o });
test("compares today and yesterday with the 7 days before yesterday", () => {
  const days = [day("2026-12-18", { hrv: 50 }), day("2026-12-17", { steps: 12000 }),
    ...[10, 11, 12, 13, 14, 15, 16].map(n => day(`2026-12-${n}`, { steps: 8000, hrv: 60, protein: 150 })), day("2026-12-09", { steps: 1 })];
  const t = dayTable(days, cat, "2026-12-18");
  expect(t.text).toContain('steps "Steps": today — | yesterday 12000 (+50%) | 7-day avg 8000 (7d) | 4 weeks before 1 (1d)');
  expect(t.text).toContain('hrv "HRV" [ms]: today 50 (-17%) | yesterday — | 7-day avg 60 (7d) | 4 weeks before —');
  expect(t.text).toMatch(/No reading today or yesterday.*Protein/);   // stopped updating
  expect(t.text).not.toContain("protein \"Protein\"");
});
test("email escapes HTML and renders bold, headings and lists", () => {
  const h = emailHtml("**Today's tip:** eat <b>more</b>\n### Plan\n- one\n- two\nend", "Friday");
  expect(h).toContain("<strong>Today's tip:</strong> eat &lt;b&gt;more&lt;/b&gt;");
  expect(h).toMatch(/<h3[^>]*>Plan<\/h3><ul[^>]*><li[^>]*>one<\/li><li[^>]*>two<\/li><\/ul><p[^>]*>end<\/p>/);
});

test("APNs provider token is a valid ES256 JWT", () => {
  const crypto = require("crypto"), { token } = require("./push");
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const t = token({ key: privateKey.export({ type: "pkcs8", format: "pem" }), keyId: "ABC123", team: "TEAM1" }, 1e12);
  const [h, c, sig] = t.split(".");
  expect(JSON.parse(Buffer.from(h, "base64url"))).toEqual({ alg: "ES256", kid: "ABC123" });
  expect(JSON.parse(Buffer.from(c, "base64url"))).toEqual({ iss: "TEAM1", iat: 1e9 });
  expect(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
});

test("waits for this morning's data", () => {
  const { morningIn } = require("./coach");
  expect(morningIn([{ _dateKey: "2026-12-19", steps: 300 }], "2026-12-19")).toBe(false);
  expect(morningIn([{ _dateKey: "2026-12-19", hrv: 55 }], "2026-12-19")).toBe(false);
  expect(morningIn([{ _dateKey: "2026-12-19", sleepDuration: 7.2 }], "2026-12-19")).toBe(true);
  expect(morningIn([{ _dateKey: "2026-12-19", weight: 178 }], "2026-12-19")).toBe(true);
  expect(morningIn([{ _dateKey: "2026-12-18", sleepDuration: 7 }], "2026-12-19")).toBe(false);
});

describe("plan scoring", () => {
  const { score, tally, eveningLines, scoredOn } = require("./coach");
  const days = [
    { _dateKey: "2026-12-18", steps: 12000, protein: 150 },
    { _dateKey: "2026-12-19", steps: 6000, sleepDuration: 7.8 },
  ];
  const acts = [
    { text: "Walk 10k", metric: "steps", target: 10000, direction: "at_least" },
    { text: "180 g protein", metric: "protein", target: 180, direction: "at_least" },
    { text: "Sleep 7.5 h", metric: "sleepDuration", target: 7.5, direction: "at_least" },
  ];
  test("past day: done, missed, and sleep scored on the wake-up day", () => {
    expect(scoredOn(acts[2], "2026-12-18")).toBe("2026-12-19");
    const sc = score(acts, days, "2026-12-18", "2026-12-19");
    expect(sc.map(a => a.status)).toEqual(["done", "missed", "done"]);
    expect(tally(sc)).toEqual({ done: 2, scored: 3, total: 3 });
  });
  test("today stays open until met; manual check-off wins", () => {
    const sc = score([acts[0], { ...acts[1], done: true }, { text: "Stretch", metric: "", target: 0, direction: "none" }], days, "2026-12-19", "2026-12-19");
    expect(sc.map(a => a.status)).toEqual(["open", "done", "open"]);
  });
  test("evening lines only for measurable actions that are behind", () => {
    const sc = score(acts, days, "2026-12-19", "2026-12-19");
    const lines = eveningLines(sc, { steps: { label: "Steps" }, protein: { label: "Protein", unit: "g" } });
    expect(lines[0]).toMatch(/6,000 \/ 10,000 steps: a \d+-minute walk/);
    expect(lines.join(" ")).toMatch(/nothing logged for protein/);
    expect(lines.join(" ")).not.toMatch(/sleep/i);
  });
});

test("a reading repeated 3+ days is flagged stale", () => {
  const { dayTable } = require("./coach");
  const days = ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"].map((d, i) => ({ _dateKey: d, hrv: 51.84, steps: 9000 + i }));
  const t = dayTable(days, { hrv: { label: "HRV" }, steps: { label: "Steps" } }, "2026-12-19").text;
  expect(t).toMatch(/hrv "HRV".*STALE/);
  expect(t).not.toMatch(/steps "Steps".*STALE/);
});

describe("data feeds", () => {
  const { feedStatus } = require("./feeds");
  const today = "2026-12-24";
  const days = [
    ...["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"].map(d => ({ _dateKey: d, hkSources: { heartRateVariabilitySDNN: ["Brandon’s Apple Watch"] } })),
    { _dateKey: "2026-12-16", hkSources: { heartRateVariabilitySDNN: ["Brandon’s Apple Watch"], restingHeartRate: ["Brandon’s Apple Watch"] } },
    { _dateKey: "2026-12-12", hkSources: { hkw_count: ["Fitbod"], heartRate: ["Fitbod"] } },
    { _dateKey: "2026-12-19", hkSources: { hkw_count: ["Fitbod"], hkw_minutes: ["Fitbod"], activeEnergyBurned: ["Fitbod"] } },
    { _dateKey: "2026-12-23", calories: 2100, protein: 190 },
    { _dateKey: "2026-12-24", hkSources: { sleepDuration: ["Oura"], steps: ["Bluetooth Device"] }, _receivedAt: new Date().toISOString() },
  ];
  test("statuses by kind, friendly names, generic writers hidden", () => {
    const { feeds, phone } = feedStatus(days, { hrv: { label: "HRV" }, sleepDuration: { label: "Sleep" } }, today);
    const by = Object.fromEntries(feeds.map(f => [f.name, f]));
    expect(by["Apple Watch"].status).toBe("red");
    expect(by["Apple Watch"].provides).toContain("HRV");
    expect(by.Fitbod).toMatchObject({ kind: "workouts", status: "amber", daysSince: 5 });
    expect(by.Oura.status).toBe("green");
    expect(by.MyFitnessPal).toMatchObject({ kind: "food", status: "green", last: "2026-12-23" });
    expect(by["Bluetooth Device"]).toBeUndefined();
    expect(feeds[0].status).toBe("red");
    expect(phone.status).toBe("green");
  });
});
