// Fixed KQL used by the dashboard, ported from scripts/generate_nfc_scan_report.py.
// The browser can never supply KQL: only these templates run, and the two names they
// embed come from Worker configuration and are validated before use.

const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

function checkName(label, value) {
  if (typeof value !== "string" || !SAFE_NAME.test(value)) {
    throw new Error(`${label} is missing or contains unsupported characters`);
  }
  return value;
}

export function buildQueries(appInsightsName, excludedRoleName) {
  const app = checkName("APP_INSIGHTS_NAME", appInsightsName);
  const role = checkName("EXCLUDED_ROLE_NAME", excludedRoleName);
  const resource = `| where _ResourceId endswith '/providers/microsoft.insights/components/${app}'`;

  return {
    // Weekly counts per event type and result. Weeks start on Monday.
    weekly: `AppEvents
${resource}
| where AppRoleName != '${role}'
| extend WeekStart = startofweek(TimeGenerated - 1d) + 1d
| extend Result = iff(isempty(tostring(Properties.Result)), 'Unknown', tostring(Properties.Result))
| summarize EventCount = sum(ItemCount) by WeekStart, EventType = Name, Result
| order by WeekStart asc, EventType asc, Result asc`,

    // First and last event in range (the script also grouped by _ResourceId; not needed here).
    bounds: `AppEvents
${resource}
| where AppRoleName != '${role}'
| summarize EventCount = sum(ItemCount), MinTime = min(TimeGenerated), MaxTime = max(TimeGenerated)`,

    // Web requests from the excluded role, reported as a single count.
    excluded: `AppRequests
${resource}
| where AppRoleName == '${role}'
| summarize RequestCount = sum(ItemCount), MinTime = min(TimeGenerated), MaxTime = max(TimeGenerated)`,

    // Most frequent failure messages.
    failures: `AppEvents
${resource}
| where AppRoleName != '${role}'
| extend Result = tostring(Properties.Result), Message = tostring(Properties.Message)
| where Result == 'Failure'
| summarize FailureCount = sum(ItemCount) by EventType = Name, Message = iff(isempty(Message), '(no message)', Message)
| order by FailureCount desc
| take 25`,
  };
}
