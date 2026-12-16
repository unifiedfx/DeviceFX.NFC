// Made-up data for local development (`USE_SAMPLE_DATA=true` in .dev.vars, localhost only).
// Deterministic, so the page looks the same on every reload. Contains no real telemetry.

import { addDays, formatDate, mondayOf, parseDate } from "./report.js";

const TYPES = [
  ["Onboarding:Activation", 40],
  ["Provision:MacAddress", 25],
  ["Inventory", 18],
  ["Onboarding:CUCM", 10],
  ["Provision:ActivationCode", 6],
  ["Onboarding:Wifi", 3],
];
const MESSAGES = [
  "Tag not writable",
  "NFC session timed out",
  "Phone did not respond",
  "Invalid activation code",
  "(no message)",
];

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Made-up daily store downloads in the shape fetchAppleDaily/fetchGoogleDaily return. */
export function sampleDownloadSeries(range, now = new Date()) {
  const rand = rng(7);
  const today = parseDate(now.toISOString());
  const end = Math.min(parseDate(range.to), addDays(today, -1));
  const ios = new Map();
  const android = new Map();
  for (let d = parseDate(range.from), i = 0; d <= end; d = addDays(d, 1), i++) {
    const trend = 1 + 0.5 * Math.sin(i / 40) + i / 400;
    ios.set(formatDate(d), Math.round(3 * trend * rand()));
    android.set(formatDate(d), Math.round(2 * trend * rand()));
  }
  return { ios: { daily: ios, estimated: new Set() }, android: { daily: android, estimated: new Set() } };
}

export function sampleRawDataset(range, now = new Date()) {
  const rand = rng(42);
  const today = parseDate(now.toISOString());
  const end = Math.min(parseDate(range.to), today);
  const start = Math.max(parseDate(range.from), addDays(mondayOf(end), -7 * 39));
  const weeklyRows = [];
  const failureCounts = new Map();

  for (let w = mondayOf(start), i = 0; w <= end; w = addDays(w, 7), i++) {
    const trend = 0.6 + 0.4 * Math.sin(i / 5) + i / 60;
    for (const [type, weight] of TYPES) {
      const total = Math.round(weight * trend * (0.5 + rand()));
      const failure = Math.round(total * (0.08 + rand() * 0.15));
      if (total - failure > 0) weeklyRows.push({ week_start: formatDate(w), event_type: type, result: "Success", count: total - failure });
      if (failure > 0) {
        weeklyRows.push({ week_start: formatDate(w), event_type: type, result: "Failure", count: failure });
        const key = `${type}\u0000${MESSAGES[Math.floor(rand() * MESSAGES.length)]}`;
        failureCounts.set(key, (failureCounts.get(key) ?? 0) + failure);
      }
    }
  }

  const failureReasons = [...failureCounts]
    .map(([key, count]) => {
      const [event_type, message] = key.split("\u0000");
      return { event_type, message, count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 25);

  return {
    generated_at_utc: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    range: { from: range.from, to: range.to },
    weekly_rows: weeklyRows,
    bounds: { first_event_utc: `${formatDate(mondayOf(start))}T09:00:00Z`, last_event_utc: now.toISOString() },
    excluded: { request_count: 1234, min_time: null, max_time: null },
    failure_reasons: failureReasons,
  };
}
