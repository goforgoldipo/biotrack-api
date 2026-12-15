const { learn, noteEffects, keywordTags, cleanTags, addDay } = require("./notes");
const today = "2026-12-15", T = (label, kind = "food") => ({ key: label.toLowerCase().replace(/ /g, "_"), label, kind });
// 120 days of steady weight loss with small repeatable noise
function base() {
  const idx = new Map();
  for (let i = 120; i >= 0; i--) idx.set(addDay(today, -i), { weight: 180 + i * 0.05 + [0.1, -0.2, 0.15, 0, -0.1][i % 5], sleepDur: 7.5 + [0.2, -0.3, 0.1, -0.1, 0.25, 0, -0.2][i % 7], calories: 2200 + [50, -80, 30][i % 3] });
  return idx;
}
const ate = [60, 49, 41, 33, 24, 16, 8].map(n => addDay(today, -n));

test("finds a real effect, with the right size and direction", () => {
  const idx = base();
  for (const d of ate) { idx.get(addDay(d, 1)).weight += 2; idx.get(addDay(d, 1)).sleepDur -= 1; }
  const { patterns } = learn(ate.map(day => ({ day, tags: [T("Ate out")] })), idx, today);
  const e = Object.fromEntries(patterns[0].effects.map(x => [x.key, x]));
  expect(e.weight.diff).toBeGreaterThan(1.5); expect(e.weight.diff).toBeLessThan(2.5);
  expect(e.weight).toMatchObject({ n: 7, hits: 7, strength: "consistent", tone: "neutral", when: "next day" });
  expect(e.sleepDur.diff).toBeCloseTo(-1, 0); expect(e.sleepDur.tone).toBe("bad");
  expect(e.calories).toBeUndefined();
});
test("a steady trend is not credited to a tag", () => {
  const { patterns, learning } = learn(ate.map(day => ({ day, tags: [T("Meditated", "mood")] })), base(), today);
  expect(patterns).toEqual([]); expect(learning[0]).toMatchObject({ days: 7, need: 0 });
});
test("needs three different days; several notes on one day count once", () => {
  const { patterns, learning } = learn([1, 2, 3, 4].map(() => ({ day: ate[0], tags: [T("Sweets")] })), base(), today);
  expect(patterns).toEqual([]); expect(learning[0]).toMatchObject({ days: 1, need: 2 });
});
test("nothing is claimed before the data exists", () => {
  expect(noteEffects(base(), today, today)).toEqual([]);                       // tomorrow hasn't happened; today's calories still growing
  expect(noteEffects(new Map(), ate[0], today)).toEqual([]);
  const idx = base(); idx.get(today).weight += 3;
  expect(noteEffects(idx, addDay(today, -1), today).find(e => e.key === "weight").diff).toBeGreaterThan(2);
});
test("tags: keyword fallback and reuse of existing labels", () => {
  expect(keywordTags("Today I ate out bad had 4 cookies and ate out to eat at Chilis").map(t => t.label)).toEqual(["Ate out", "Sweets"]);
  expect(keywordTags("Great day")).toEqual([]);
  expect(cleanTags([{ label: "ate OUT", kind: "other" }, { label: "Ate out", kind: "food" }, { label: "" }], [T("Ate out")])).toEqual([T("Ate out")]);
});
