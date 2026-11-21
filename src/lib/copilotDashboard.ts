// Pure validation for the voice copilot's dashboard summary tools.
// Mirrors src/lib/copilotWaitlist.ts doctrine: no React, no network.
// The server-side aggregate RPCs recheck role and inputs; this only guards
// what the copilot is allowed to ask for before a call is made.

export const DASHBOARD_TOOL_FIELDS = new Set(['date_from', 'date_to', 'service', 'doctor', 'status']);

export const RECEPTION_DASHBOARD_STATUSES = ['pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'] as const;

export type DashboardFilterParseResult =
  | { ok: true; value: Record<string, string> }
  | { ok: false; code: 'unsupported_dashboard_field' | 'invalid_dashboard_filters' };

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const asTrimmedString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

// Validates raw tool parameters for either dashboard tool. `allowStatus` is
// true for the reception dashboard; the feedback dashboard has no status
// dimension. Dates must be YYYY-MM-DD when supplied.
export function parseDashboardFilterParameters(
  parameters: Record<string, unknown> | null | undefined,
  options: { allowStatus: boolean },
): DashboardFilterParseResult {
  const params = parameters ?? {};
  const allowed = new Set(DASHBOARD_TOOL_FIELDS);
  if (!options.allowStatus) allowed.delete('status');
  if (Object.keys(params).some((key) => !allowed.has(key))) {
    return { ok: false, code: 'unsupported_dashboard_field' };
  }
  const value: Record<string, string> = {};
  for (const key of ['date_from', 'date_to', 'service', 'doctor', ...(options.allowStatus ? ['status'] : [])]) {
    if (params[key] !== undefined && typeof params[key] !== 'string') {
      return { ok: false, code: 'invalid_dashboard_filters' };
    }
    const trimmed = asTrimmedString(params[key]);
    if (trimmed !== null) value[key] = trimmed;
  }
  for (const key of ['date_from', 'date_to']) {
    if (value[key] !== undefined && !DATE_PATTERN.test(value[key])) {
      return { ok: false, code: 'invalid_dashboard_filters' };
    }
  }
  if (options.allowStatus && value.status !== undefined && !RECEPTION_DASHBOARD_STATUSES.includes(value.status as (typeof RECEPTION_DASHBOARD_STATUSES)[number])) {
    return { ok: false, code: 'invalid_dashboard_filters' };
  }
  return { ok: true, value };
}
