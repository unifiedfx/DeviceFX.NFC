import test from "node:test";
import assert from "node:assert/strict";
import { buildReportModel, isoWeekLabel, parseDate, pyRound } from "../src/report.js";
import { toRawDataset } from "../src/azure.js";
import { buildQueries } from "../src/queries.js";

test("pyRound matches Python round() including half-to-even ties", () => {
  assert.equal(pyRound(81.6123, 1), 81.6);
  assert.equal(pyRound(0.25, 1), 0.2); // exact tie -> even
  assert.equal(pyRound(0.75, 1), 0.8); // exact tie -> even
  assert.equal(pyRound(2.5, 0), 2);
  assert.equal(pyRound(3.5, 0), 4);
  assert.equal(pyRound(2.675, 2), 2.67); // binary value is below the tie
  assert.equal(pyRound(12.345678, 2), 12.35);
  assert.equal(pyRound(100, 1), 100);
});

test("isoWeekLabel follows ISO-8601, including year boundaries", () => {
  assert.equal(isoWeekLabel(parseDate("2026-05-11")), "2026-W20");
  assert.equal(isoWeekLabel(parseDate("2025-12-29")), "2026-W01");
  assert.equal(isoWeekLabel(parseDate("2020-12-28")), "2020-W53");
  assert.equal(isoWeekLabel(parseDate("2021-01-04")), "2021-W01");
});

function raw(rows, overrides = {}) {
  return {
    generated_at_utc: "2026-01-21T10:00:00Z", // a Wednesday
    range: { from: "2024-06-01", to: "2026-01-21" },
    weekly_rows: rows,
    bounds: { first_event_utc: "2025-12-29T08:00:00Z", last_event_utc: "2026-01-20T17:00:00Z" },
    excluded: { request_count: 7, min_time: null, max_time: null },
    failure_reasons: [{ event_type: "Inventory", message: "Tag not writable", count: 2 }],
    ...overrides,
  };
}

test("buildReportModel fills empty weeks, marks the current week partial and sums totals", () => {
  const model = buildReportModel(
    raw([
      { week_start: "2025-12-29", event_type: "Inventory", result: "Success", count: 3 },
      { week_start: "2025-12-29", event_type: "Inventory", result: "Failure", count: 1 },
      { week_start: "2025-12-29", event_type: "Onboarding:CUCM", result: "Success", count: 5 },
      { week_start: "2026-01-12", event_type: "Inventory", result: "Unknown", count: 2 },
    ]),
  );

  assert.deepEqual(
    model.weeks.map(w => [w.week_start, w.iso_week, w.total, w.is_partial_week]),
    [
      ["2025-12-29", "2026-W01", 9, false],
      ["2026-01-05", "2026-W02", 0, false],
      ["2026-01-12", "2026-W03", 2, false],
      ["2026-01-19", "2026-W04", 0, true], // current week, no data yet
    ],
  );
  assert.equal(model.weeks[2].unknown, 2);
  assert.equal(model.weeks[3].cumulative_total, 11);
  assert.equal(model.weeks[0].success_rate_pct, 88.9);
  assert.equal(model.weeks[1].success_rate_pct, null);

  // Ordered by total desc; known types keep their colour.
  assert.deepEqual(model.event_types.map(t => [t.event_type, t.total, t.color]), [
    ["Inventory", 6, "#d97706"],
    ["Onboarding:CUCM", 5, "#7c3aed"],
  ]);
  assert.equal(model.event_types[0].share_pct, 54.55);

  const s = model.summary;
  assert.equal(s.total_scans, 11);
  assert.equal(s.success_scans, 8);
  assert.equal(s.failure_scans, 1);
  assert.equal(s.success_rate_pct, 72.7);
  assert.equal(s.total_weeks, 4);
  assert.equal(s.complete_weeks, 3);
  assert.equal(s.active_weeks, 2);
  assert.equal(s.zero_weeks, 2);
  assert.equal(s.avg_per_complete_week, 3.7);
  assert.deepEqual(s.peak_week, { week_start: "2025-12-29", iso_week: "2026-W01", total: 9 });
  assert.equal(model.excluded_cda_proxy_requests.request_count, 7);
});

test("unknown event types get fallback colours and ties sort by name", () => {
  const model = buildReportModel(
    raw([
      { week_start: "2026-01-12", event_type: "Zeta", result: "Success", count: 1 },
      { week_start: "2026-01-12", event_type: "Alpha", result: "Success", count: 1 },
    ]),
  );
  assert.deepEqual(model.event_types.map(t => [t.event_type, t.color]), [
    ["Alpha", "#4f46e5"],
    ["Zeta", "#0891b2"],
  ]);
});

test("a range that ends in the past marks clipped weeks partial and stops there", () => {
  const model = buildReportModel(
    raw([{ week_start: "2025-12-29", event_type: "Inventory", result: "Success", count: 4 }], {
      range: { from: "2025-12-31", to: "2026-01-07" },
    }),
  );
  assert.deepEqual(
    model.weeks.map(w => [w.week_start, w.is_partial_week]),
    [
      ["2025-12-29", true], // starts before "from"
      ["2026-01-05", true], // ends after "to"
    ],
  );
});

test("an empty range returns null", () => {
  assert.equal(buildReportModel(raw([])), null);
});

test("toRawDataset maps Log Analytics columns and drops resource IDs", () => {
  const out = toRawDataset(
    {
      weekly: [{ WeekStart: "2026-01-12T00:00:00Z", EventType: "Inventory", Result: "Success", EventCount: 3 }],
      bounds: [{ EventCount: 3, MinTime: "2026-01-12T01:00:00Z", MaxTime: "2026-01-13T01:00:00Z" }],
      excluded: [{ RequestCount: 9, MinTime: null, MaxTime: null }],
      failures: [{ EventType: "Inventory", Message: "x", FailureCount: 1 }],
    },
    { from: "2026-01-01", to: "2026-01-21" },
    new Date("2026-01-21T10:00:00.123Z"),
  );
  assert.equal(out.generated_at_utc, "2026-01-21T10:00:00Z");
  assert.deepEqual(out.weekly_rows[0], { week_start: "2026-01-12", event_type: "Inventory", result: "Success", count: 3 });
  assert.equal(out.bounds.first_event_utc, "2026-01-12T01:00:00Z");
  assert.equal(out.excluded.request_count, 9);
  assert.equal(JSON.stringify(out).includes("_ResourceId"), false);
});

test("buildQueries rejects names that could alter the KQL", () => {
  assert.throws(() => buildQueries("app' or 1==1 //", "DeviceFX.Proxy.CDA"));
  assert.throws(() => buildQueries("ai-app", ""));
  assert.match(buildQueries("ai-app", "Role.X").weekly, /components\/ai-app'/);
});
