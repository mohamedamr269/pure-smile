// Pure domain logic for the copilot administrator-schedule seam (issue #186).
// No React, no network imports — directly runnable under the Node test
// runner, exactly like the copilot admin-catalog helpers.
//
// The copilot may READ a doctor's recurring weekly hours and dated schedule
// exceptions, and PREPARE an editable draft (a new recurring window, the
// removal of one, a dated closure/leave/adjusted-hours exception, or the
// deletion of one). Nothing is written from a tool call: the draft only
// becomes a write through the explicit in-page confirmation button, which
// calls the existing `admin_add_weekly_hours`, `admin_delete_weekly_hours`,
// `admin_set_schedule_exception`, and `admin_delete_schedule_exception`
// SECURITY DEFINER RPCs. Every one of those RPCs rechecks
// `is_clinic_administrator()` server-side, revalidates the time ranges,
// overlaps, exception rules, and doctor identity, and stamps the audit trail
// with the caller's identity, so receptionists and patients stay denied and
// attribution never depends on the browser.

export type WeeklyHoursItem = {
  id: string;
  weekday: number;
  starts_at_local: string;
  ends_at_local: string;
};

export type ScheduleExceptionItem = {
  id: string;
  exception_date: string;
  kind: 'closed' | 'hours';
  starts_at_local: string | null;
  ends_at_local: string | null;
  reason_ar: string;
  reason_en: string;
};

/** Weekly hours search selection: one doctor and its recurring windows. */
export type WeeklyHoursSelection = {
  doctorSlug: string;
  weeklyHours: WeeklyHoursItem[];
};

/** Schedule exceptions search selection: one doctor and its dated rows. */
export type ScheduleExceptionsSelection = {
  doctorSlug: string;
  exceptions: ScheduleExceptionItem[];
};

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The slug grammar the schedule RPCs enforce server-side. */
export const SCHEDULE_SLUG_PATTERN = SLUG;

/** Strict Cairo local clock time, exactly the `admin_is_local_time` grammar:
 *  `^([01][0-9]|2[0-3]):[0-5][0-9]$` (no seconds, no am/pm). */
export const SCHEDULE_TIME_PATTERN = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** Cairo-local calendar date, `YYYY-MM-DD`. */
export const SCHEDULE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 0 = Sunday … 6 = Saturday, matching the `doctor_weekly_hours` check. */

/** Bilingual weekday names keyed by the 0–6 numbering above. */
export const SCHEDULE_WEEKDAY_NAMES: ReadonlyArray<readonly [string, string]> = [
  ['الأحد', 'Sunday'],
  ['الاثنين', 'Monday'],
  ['الثلاثاء', 'Tuesday'],
  ['الأربعاء', 'Wednesday'],
  ['الخميس', 'Thursday'],
  ['الجمعة', 'Friday'],
  ['السبت', 'Saturday'],
];

const isInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && SCHEDULE_TIME_PATTERN.test(value);

const isReason = (value: unknown, max: number): boolean =>
  value === undefined || value === null
    || (typeof value === 'string' && value.trim().length <= max);

/** True when `value` is a real Cairo-local calendar date, `YYYY-MM-DD`. */
export function isValidScheduleDate(value: unknown): value is string {
  if (typeof value !== 'string' || !SCHEDULE_DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map((part) => Number(part));
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year
    && probe.getUTCMonth() === month - 1
    && probe.getUTCDate() === day;
}

const isDate = (value: unknown): value is string => isValidScheduleDate(value);

const slugFrom = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length <= 120 && SLUG.test(value.trim())
    ? value.trim()
    : null;

/** Map one `admin_list_weekly_hours` snapshot row. Malformed rows are dropped
 *  rather than rendered. */
export function toWeeklyHoursItem(item: Record<string, unknown>): WeeklyHoursItem | null {
  if (typeof item?.id !== 'string' || item.id.length === 0
      || !isInteger(item?.weekday, 0, 6)
      || !isTime(item?.starts_at_local) || !isTime(item?.ends_at_local)) return null;
  return {
    id: item.id,
    weekday: item.weekday,
    starts_at_local: item.starts_at_local,
    ends_at_local: item.ends_at_local,
  };
}

/** Map one `admin_list_schedule_exceptions` snapshot row. */
export function toScheduleExceptionItem(item: Record<string, unknown>): ScheduleExceptionItem | null {
  if (typeof item?.id !== 'string' || item.id.length === 0
      || !isDate(item?.exception_date)
      || (item?.kind !== 'closed' && item?.kind !== 'hours')) return null;
  const hours = item.kind === 'hours';
  if (hours && (!isTime(item?.starts_at_local) || !isTime(item?.ends_at_local))) return null;
  if (!hours && (item?.starts_at_local !== null || item?.ends_at_local !== null)) return null;
  return {
    id: item.id,
    exception_date: item.exception_date,
    kind: item.kind,
    starts_at_local: hours ? item.starts_at_local as string : null,
    ends_at_local: hours ? item.ends_at_local as string : null,
    reason_ar: typeof item.reason_ar === 'string' ? item.reason_ar : '',
    reason_en: typeof item.reason_en === 'string' ? item.reason_en : '',
  };
}

export function mapWeeklyHoursRows(rows: readonly unknown[]): WeeklyHoursItem[] {
  return rows
    .map((row) => toWeeklyHoursItem(row as Record<string, unknown>))
    .filter((row): row is WeeklyHoursItem => row !== null);
}

export function mapScheduleExceptionRows(rows: readonly unknown[]): ScheduleExceptionItem[] {
  return rows
    .map((row) => toScheduleExceptionItem(row as Record<string, unknown>))
    .filter((row): row is ScheduleExceptionItem => row !== null);
}

/** Look up a doctor's stored windows from the latest search selection, used
 *  by `prepare_weekly_hours_draft` delete drafts so the administrator reviews
 *  the exact stored window before confirming. The match spec is either an id
 *  or a weekday + both times, as spoken back from the snapshot. */
export type WeeklyHoursMatchSpec = {
  weeklyHoursId: unknown;
  weekday: unknown;
  startsAtLocal: unknown;
  endsAtLocal: unknown;
};

export function findWeeklyHoursRow(
  selection: WeeklyHoursSelection | null,
  match: WeeklyHoursMatchSpec,
): WeeklyHoursItem | null {
  if (!selection) return null;
  const rows = selection.weeklyHours;
  if (typeof match.weeklyHoursId === 'string' && match.weeklyHoursId.length > 0) {
    return rows.find((row) => row.id === match.weeklyHoursId) ?? null;
  }
  if (isInteger(match.weekday, 0, 6) && isTime(match.startsAtLocal) && isTime(match.endsAtLocal)) {
    return rows.find((row) => row.weekday === match.weekday
      && row.starts_at_local === match.startsAtLocal
      && row.ends_at_local === match.endsAtLocal) ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Weekly-hours draft
// ---------------------------------------------------------------------------

const WEEKLY_HOURS_DRAFT_FIELDS = new Set([
  'action', 'doctor_slug', 'weekday', 'starts_at_local', 'ends_at_local', 'weekly_hours_id',
]);

export type WeeklyHoursDraftSpec =
  | { action: 'create'; doctorSlug: string; weekday: number; startsAtLocal: string; endsAtLocal: string }
  | { action: 'delete'; doctorSlug: string; weeklyHours: WeeklyHoursItem };

export type DraftParseResult<T> = { ok: true; value: T } | { ok: false; code: string };

/**
 * Validate one `prepare_weekly_hours_draft` tool call. A create draft adds a
 * recurring window (weekday 0–6 where 0 is Sunday, strict HH:MM local times,
 * end strictly after start — adjacency to other windows is allowed, overlap
 * is rejected server-side). A delete draft removes one stored window and is
 * anchored to the latest search selection so the administrator reviews the
 * exact stored values, not a re-spoken approximation. Nothing here touches
 * the network or the database.
 */
export function parseWeeklyHoursDraftParameters(
  parameters: Record<string, unknown>,
  selection: WeeklyHoursSelection | null,
): DraftParseResult<WeeklyHoursDraftSpec> {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !WEEKLY_HOURS_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_weekly_hours_field' };
  }
  if (parameters.action !== 'create' && parameters.action !== 'delete') {
    return { ok: false, code: 'invalid_action' };
  }
  const doctorSlug = slugFrom(parameters.doctor_slug);

  if (parameters.action === 'create') {
    if (!doctorSlug) return { ok: false, code: 'invalid_slug' };
    if (!isInteger(parameters.weekday, 0, 6)) return { ok: false, code: 'invalid_weekday' };    if (!isTime(parameters.starts_at_local)) return { ok: false, code: 'invalid_time' };
    if (!isTime(parameters.ends_at_local)) return { ok: false, code: 'invalid_time' };
    if (parameters.ends_at_local <= parameters.starts_at_local) {
      return { ok: false, code: 'invalid_window' };
    }
    return {
      ok: true,
      value: {
        action: 'create',
        doctorSlug,
        weekday: parameters.weekday,
        startsAtLocal: parameters.starts_at_local,
        endsAtLocal: parameters.ends_at_local,
      },
    };
  }

  // delete: anchor to the searched doctor's stored windows.
  if (!selection || (doctorSlug !== null && doctorSlug !== selection.doctorSlug)) {
    return { ok: false, code: 'select_weekly_hours_first' };
  }
  const row = findWeeklyHoursRow(selection, {
    weeklyHoursId: parameters.weekly_hours_id,
    weekday: parameters.weekday,
    startsAtLocal: parameters.starts_at_local,
    endsAtLocal: parameters.ends_at_local,
  });
  if (!row) return { ok: false, code: 'invalid_id' };
  return { ok: true, value: { action: 'delete', doctorSlug: selection.doctorSlug, weeklyHours: row } };
}

// ---------------------------------------------------------------------------
// Schedule-exception draft
// ---------------------------------------------------------------------------

const SCHEDULE_EXCEPTION_DRAFT_FIELDS = new Set([
  'action', 'doctor_slug', 'exception_date', 'kind', 'starts_at_local', 'ends_at_local',
  'reason_ar', 'reason_en',
]);

const REASON_MAX = 500;

export type ScheduleExceptionDraftSpec =
  | {
      action: 'set';
      doctorSlug: string;
      exceptionDate: string;
      kind: 'closed' | 'hours';
      startsAtLocal: string | null;
      endsAtLocal: string | null;
      reasonAr: string;
      reasonEn: string;
    }
  | { action: 'delete'; doctorSlug: string; exceptionDate: string };

/**
 * Validate one `prepare_schedule_exception_draft` tool call. A set draft is
 * the upsert the server performs for one Cairo-local date: `closed` marks the
 * whole day off (closures and leave) and must carry no window, while `hours`
 * keeps the doctor reachable with adjusted start/end times. Reasons are
 * optional bilingual notes up to 500 characters. A delete draft targets one
 * doctor + date exactly and is not idempotent server-side. The server
 * revalidates every rule again on confirmation.
 */
export function parseScheduleExceptionDraftParameters(
  parameters: Record<string, unknown>,
): DraftParseResult<ScheduleExceptionDraftSpec> {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !SCHEDULE_EXCEPTION_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_schedule_exception_field' };
  }
  if (parameters.action !== 'set' && parameters.action !== 'delete') {
    return { ok: false, code: 'invalid_action' };
  }
  const doctorSlug = slugFrom(parameters.doctor_slug);
  if (!doctorSlug) return { ok: false, code: 'invalid_slug' };
  if (!isDate(parameters.exception_date)) return { ok: false, code: 'invalid_date' };

  if (parameters.action === 'delete') {
    return { ok: true, value: { action: 'delete', doctorSlug, exceptionDate: parameters.exception_date } };
  }

  if (parameters.kind !== 'closed' && parameters.kind !== 'hours') {
    return { ok: false, code: 'invalid_kind' };
  }
  if (parameters.kind === 'hours') {
    if (!isTime(parameters.starts_at_local)) return { ok: false, code: 'invalid_time' };
    if (!isTime(parameters.ends_at_local)) return { ok: false, code: 'invalid_time' };
    if (parameters.ends_at_local <= parameters.starts_at_local) {
      return { ok: false, code: 'invalid_window' };
    }
  } else if ((parameters.starts_at_local ?? null) !== null
      || (parameters.ends_at_local ?? null) !== null) {
    return { ok: false, code: 'invalid_window' };
  }
  if (!isReason(parameters.reason_ar, REASON_MAX)) return { ok: false, code: 'invalid_reason' };
  if (!isReason(parameters.reason_en, REASON_MAX)) return { ok: false, code: 'invalid_reason' };

  return {
    ok: true,
    value: {
      action: 'set',
      doctorSlug,
      exceptionDate: parameters.exception_date,
      kind: parameters.kind,
      startsAtLocal: parameters.kind === 'hours' ? parameters.starts_at_local as string : null,
      endsAtLocal: parameters.kind === 'hours' ? parameters.ends_at_local as string : null,
      reasonAr: (parameters.reason_ar ?? '').toString().trim(),
      reasonEn: (parameters.reason_en ?? '').toString().trim(),
    },
  };
}
