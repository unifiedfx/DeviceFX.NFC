// Builds the dashboard's report model from query rows.
// Port of build_report_model() in scripts/generate_nfc_scan_report.py: the output has the
// same shape as the REPORT object the page renders, minus Azure resource identifiers.

export const TYPE_COLORS = {
  "Onboarding:Activation": "#2563eb",
  "Provision:MacAddress": "#0d9488",
  "Inventory": "#d97706",
  "Onboarding:CUCM": "#7c3aed",
  "Provision:ActivationCode": "#db2777",
  "Onboarding:Cloud": "#0284c7",
  "Onboarding:Priority": "#65a30d",
  "Onboarding:Wifi": "#ea580c",
  "n/a": "#64748b",
};
export const FALLBACK_PALETTE = ["#4f46e5", "#0891b2", "#059669", "#ca8a04", "#dc2626", "#9333ea", "#475569"];

const DAY_MS = 86_400_000;

/** Python's round(x, n): round half to even on the exact binary value. */
export function pyRound(x, n) {
  if (!Number.isFinite(x)) return x;
  const exact = Math.abs(x).toFixed(100); // exact decimal expansion for the magnitudes used here
  const dot = exact.indexOf(".");
  const tail = exact.slice(dot + 1 + n);
  if (/^50*$/.test(tail)) {
    const kept = exact.slice(0, n === 0 ? dot : dot + 1 + n);
    const lastDigit = Number(kept[kept.length - 1]);
    const truncated = Number(kept);
    const rounded = lastDigit % 2 === 0 ? truncated : truncated + 10 ** -n;
    return Math.sign(x) * Number(rounded.toFixed(n));
  }
  return Math.sign(x) * Number(Math.abs(x).toFixed(n));
}

export function parseDate(iso) {
  const ms = Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
  if (!/^\d{4}-\d{2}-\d{2}/.test(iso) || Number.isNaN(ms)) throw new Error(`Invalid date: ${iso}`);
  return ms;
}
export const formatDate = ms => new Date(ms).toISOString().slice(0, 10);
export const addDays = (ms, days) => ms + days * DAY_MS;
export const mondayOf = ms => addDays(ms, -((new Date(ms).getUTCDay() + 6) % 7));

/** ISO-8601 week label, e.g. "2026-W20". */
export function isoWeekLabel(ms) {
  const thursday = addDays(mondayOf(ms), 3);
  const year = new Date(thursday).getUTCFullYear();
  const week = 1 + Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY_MS));
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function colorForType(eventType, idx) {
  return Object.hasOwn(TYPE_COLORS, eventType) ? TYPE_COLORS[eventType] : FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length];
}

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {object} raw
 * @param {string} raw.generated_at_utc   e.g. "2026-12-15T17:27:33Z"
 * @param {{from: string, to: string}} raw.range  inclusive dates (YYYY-MM-DD)
 * @param {Array<{week_start: string, event_type: string, result: string, count: number}>} raw.weekly_rows
 * @param {{first_event_utc: ?string, last_event_utc: ?string}} raw.bounds
 * @param {{request_count: number, min_time: ?string, max_time: ?string}} raw.excluded
 * @param {Array<{event_type: string, message: string, count: number}>} raw.failure_reasons
 * @returns {object|null} the report model, or null when the range has no events
 */
export function buildReportModel(raw) {
  const rows = raw.weekly_rows;
  if (!rows.length) return null;

  const today = parseDate(raw.generated_at_utc);
  const rangeFrom = parseDate(raw.range.from);
  const rangeTo = parseDate(raw.range.to);

  const typeTotals = new Map();
  const weekData = new Map();
  for (const row of rows) {
    const res = row.result === "Success" || row.result === "Failure" ? row.result : "Unknown";
    const cnt = Number(row.count) || 0;
    const t = typeTotals.get(row.event_type) ?? { total: 0, Success: 0, Failure: 0, Unknown: 0 };
    t.total += cnt;
    t[res] += cnt;
    typeTotals.set(row.event_type, t);

    const week = weekData.get(row.week_start) ?? new Map();
    const wt = week.get(row.event_type) ?? { Success: 0, Failure: 0, Unknown: 0 };
    wt[res] += cnt;
    week.set(row.event_type, wt);
    weekData.set(row.week_start, week);
  }

  // Event types by descending total, then name.
  const orderedTypes = [...typeTotals.keys()].sort(
    (a, b) => typeTotals.get(b).total - typeTotals.get(a).total || byCodePoint(a, b),
  );
  const typeColors = new Map(orderedTypes.map((t, i) => [t, colorForType(t, i)]));

  // Continuous Monday-start weeks from the first week with data to the latest week
  // (or the week containing the end of the range, so recent quiet weeks still show).
  const weekKeys = [...weekData.keys()].sort(byCodePoint);
  const firstWeek = parseDate(weekKeys[0]);
  const lastDataWeek = parseDate(weekKeys[weekKeys.length - 1]);
  const lastWeek = Math.max(lastDataWeek, mondayOf(Math.min(today, rangeTo)));

  const weeks = [];
  let cumTotal = 0;
  let cumSuccess = 0;
  let cumFailure = 0;
  for (let cur = firstWeek; cur <= lastWeek; cur = addDays(cur, 7)) {
    const wStart = formatDate(cur);
    const wEndMs = addDays(cur, 6);
    // Partial: still in progress, or cut off by the requested range.
    const isPartial = wEndMs >= today || wEndMs > rangeTo || cur < rangeFrom;
    const week = weekData.get(wStart);

    const byType = {};
    let total = 0;
    let success = 0;
    let failure = 0;
    let unknown = 0;
    for (const t of orderedTypes) {
      const c = week?.get(t) ?? { Success: 0, Failure: 0, Unknown: 0 };
      const tot = c.Success + c.Failure + c.Unknown;
      byType[t] = { total: tot, success: c.Success, failure: c.Failure, unknown: c.Unknown };
      total += tot;
      success += c.Success;
      failure += c.Failure;
      unknown += c.Unknown;
    }
    cumTotal += total;
    cumSuccess += success;
    cumFailure += failure;

    weeks.push({
      week_start: wStart,
      week_end: formatDate(wEndMs),
      iso_week: isoWeekLabel(cur),
      is_partial_week: isPartial,
      total,
      success,
      failure,
      unknown,
      success_rate_pct: total ? pyRound((success / total) * 100, 1) : null,
      failure_rate_pct: total ? pyRound((failure / total) * 100, 1) : null,
      cumulative_total: cumTotal,
      cumulative_success: cumSuccess,
      cumulative_failure: cumFailure,
      by_type: byType,
    });
  }

  const grandTotal = weeks.reduce((s, w) => s + w.total, 0);
  const grandSuccess = weeks.reduce((s, w) => s + w.success, 0);
  const grandFailure = weeks.reduce((s, w) => s + w.failure, 0);
  const completeWeeks = weeks.filter(w => !w.is_partial_week);
  const activeWeeks = weeks.filter(w => w.total > 0);
  const peakWeek = weeks.reduce((best, w) => (w.total > best.total ? w : best), weeks[0]);

  const eventTypes = orderedTypes.map(t => {
    const { total, Success, Failure } = typeTotals.get(t);
    return {
      event_type: t,
      color: typeColors.get(t),
      total,
      success: Success,
      failure: Failure,
      share_pct: grandTotal ? pyRound((total / grandTotal) * 100, 2) : 0,
      success_rate_pct: total ? pyRound((Success / total) * 100, 1) : 0,
      failure_rate_pct: total ? pyRound((Failure / total) * 100, 1) : 0,
    };
  });

  return {
    generated_at_utc: raw.generated_at_utc,
    range: { from: raw.range.from, to: raw.range.to },
    excluded_cda_proxy_requests: raw.excluded,
    summary: {
      total_scans: grandTotal,
      success_scans: grandSuccess,
      failure_scans: grandFailure,
      success_rate_pct: grandTotal ? pyRound((grandSuccess / grandTotal) * 100, 1) : 0,
      failure_rate_pct: grandTotal ? pyRound((grandFailure / grandTotal) * 100, 1) : 0,
      total_weeks: weeks.length,
      complete_weeks: completeWeeks.length,
      active_weeks: activeWeeks.length,
      zero_weeks: weeks.length - activeWeeks.length,
      avg_per_complete_week: completeWeeks.length
        ? pyRound(completeWeeks.reduce((s, w) => s + w.total, 0) / completeWeeks.length, 1)
        : 0,
      peak_week: { week_start: peakWeek.week_start, iso_week: peakWeek.iso_week, total: peakWeek.total },
      first_event_utc: raw.bounds.first_event_utc ?? null,
      last_event_utc: raw.bounds.last_event_utc ?? null,
    },
    event_types: eventTypes,
    failure_reasons: raw.failure_reasons,
    weeks,
  };
}
