const { dayTable, emailHtml } = require("./coach");
const cat = { steps: { label: "Steps", unit: "" }, hrv: { label: "HRV", unit: "ms" }, protein: { label: "Protein", unit: "g" } };
const day = (k, o) => ({ _dateKey: k, ...o });
test("compares today and yesterday with the 7 days before yesterday", () => {
  const days = [day("2026-12-18", { hrv: 50 }), day("2026-12-17", { steps: 12000 }),
    ...[10, 11, 12, 13, 14, 15, 16].map(n => day(`2026-12-${n}`, { steps: 8000, hrv: 60, protein: 150 })), day("2026-12-09", { steps: 1 })];
  const t = dayTable(days, cat, "2026-12-18");
  expect(t.text).toContain('steps "Steps": today — | yesterday 12000 (+50%) | 7-day avg 8000 (7d)');
  expect(t.text).toContain('hrv "HRV" [ms]: today 50 (-17%) | yesterday — | 7-day avg 60 (7d)');
  expect(t.text).toMatch(/No reading today or yesterday.*Protein/);   // stopped updating
  expect(t.text).not.toContain("protein \"Protein\"");
});
test("email escapes HTML and renders bold, headings and lists", () => {
  const h = emailHtml("**Today's tip:** eat <b>more</b>\n### Plan\n- one\n- two\nend", "Friday");
  expect(h).toContain("<strong>Today's tip:</strong> eat &lt;b&gt;more&lt;/b&gt;");
  expect(h).toMatch(/<h3[^>]*>Plan<\/h3><ul[^>]*><li[^>]*>one<\/li><li[^>]*>two<\/li><\/ul><p[^>]*>end<\/p>/);
});
