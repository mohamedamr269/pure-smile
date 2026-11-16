// Unit tests for the copilot administrator-schedule seam (issue #186):
// parameter parsing for the `prepare_weekly_hours_draft` and
// `prepare_schedule_exception_draft` tools, the row mappers for the admin
// RPC reads, and the closure (no window) vs adjusted-hours window semantics.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  findWeeklyHoursRow,
  isValidScheduleDate,
  mapScheduleExceptionRows,
  mapWeeklyHoursRows,
  parseScheduleExceptionDraftParameters,
  parseWeeklyHoursDraftParameters,
  SCHEDULE_DATE_PATTERN,
  SCHEDULE_TIME_PATTERN,
  toScheduleExceptionItem,
  toWeeklyHoursItem,
} from '../../src/lib/copilotAdminSchedule.ts';

const hoursRow = () => toWeeklyHoursItem({
  id: '11111111-1111-1111-1111-111111111111',
  weekday: 0,
  starts_at_local: '09:00',
  ends_at_local: '17:00',
});
const selection = () => ({
  doctorSlug: 'dr-sara-hassan',
  doctorNameEn: 'Dr. Sara Hassan',
  weeklyHours: [hoursRow()],
});
const exceptionRow = () => toScheduleExceptionItem({
  id: '22222222-2222-2222-2222-222222222222',
  exception_date: '2026-12-25',
  kind: 'closed',
  starts_at_local: null,
  ends_at_local: null,
  reason_ar: 'عطلة',
  reason_en: 'Leave',
});
const hoursExceptionRow = () => toScheduleExceptionItem({
  id: '33333333-3333-3333-3333-333333333333',
  exception_date: '2026-12-24',
  kind: 'hours',
  starts_at_local: '10:00',
  ends_at_local: '14:00',
  reason_ar: '',
  reason_en: 'Short day',
});

describe('schedule time and date patterns match the server validators', () => {
  test('HH:MM clock times only, matching admin_is_local_time', () => {
    for (const good of ['00:00', '09:05', '17:30', '23:59']) assert.ok(SCHEDULE_TIME_PATTERN.test(good), good);
    for (const bad of ['9:00', '24:00', '09:60', '09:00:00', '', '17:30 ', '7:5']) assert.ok(!SCHEDULE_TIME_PATTERN.test(bad), bad);
  });

  test('YYYY-MM-DD calendar dates only', () => {
    for (const good of ['2026-01-01', '2026-12-31', '2027-02-28']) assert.ok(isValidScheduleDate(good), good);
    for (const bad of ['2026-1-1', '26-01-01', '2026-13-01', '2026-01-32', '2026-02-30']) assert.ok(!isValidScheduleDate(bad), bad);
  });
});

describe('weekly hours row mappers', () => {
  test('maps and drops malformed rows', () => {
    assert.equal(toWeeklyHoursItem({ id: 'x', weekday: 7, starts_at_local: '09:00', ends_at_local: '17:00' }), null);
    assert.equal(toWeeklyHoursItem({ ...hoursRow(), starts_at_local: '9:00' }), null);
    assert.equal(toWeeklyHoursItem({ ...hoursRow(), ends_at_local: 17 }), null);
    const row = hoursRow();
    assert.ok(row);
    assert.deepEqual(mapWeeklyHoursRows([row, { nope: 1 }, null]), [row]);
  });
});

describe('schedule exception row mappers', () => {
  test('closed rows keep null windows; adjusted-hours rows keep them', () => {
    const closed = exceptionRow();
    assert.ok(closed);
    assert.equal(closed.starts_at_local, null);
    assert.equal(closed.kind, 'closed');
    const adjusted = hoursExceptionRow();
    assert.ok(adjusted);
    assert.equal(adjusted.starts_at_local, '10:00');
    assert.equal(adjusted.ends_at_local, '14:00');
  });

  test('drops malformed rows', () => {
    assert.equal(toScheduleExceptionItem({ ...exceptionRow(), exception_date: '2026-02-30' }), null);
    assert.equal(toScheduleExceptionItem({ ...exceptionRow(), kind: 'leave' }), null);
    assert.equal(toScheduleExceptionItem({ ...hoursExceptionRow(), starts_at_local: null }), null);
    assert.equal(toScheduleExceptionItem({ ...exceptionRow(), starts_at_local: '09:00' }), null);
    const closed = exceptionRow();
    assert.deepEqual(mapScheduleExceptionRows([closed, undefined]), [closed]);
  });
});

describe('findWeeklyHoursRow delete lookup', () => {
  test('finds by id, by weekday+times, and returns null otherwise', () => {
    assert.equal(findWeeklyHoursRow(selection(), { weeklyHoursId: '11111111-1111-1111-1111-111111111111', weekday: null, startsAtLocal: null, endsAtLocal: null })?.weekday, 0);
    assert.equal(findWeeklyHoursRow(selection(), { weeklyHoursId: null, weekday: 0, startsAtLocal: '09:00', endsAtLocal: '17:00' })?.id, '11111111-1111-1111-1111-111111111111');
    assert.equal(findWeeklyHoursRow(selection(), { weeklyHoursId: 'no-such-id', weekday: null, startsAtLocal: null, endsAtLocal: null }), null);
    assert.equal(findWeeklyHoursRow(selection(), { weeklyHoursId: null, weekday: 1, startsAtLocal: '09:00', endsAtLocal: '17:00' }), null);
    assert.equal(findWeeklyHoursRow(null, { weeklyHoursId: '11111111-1111-1111-1111-111111111111', weekday: null, startsAtLocal: null, endsAtLocal: null }), null);
  });
});

describe('parseWeeklyHoursDraftParameters', () => {
  test('create accepts a valid window', () => {
    const parsed = parseWeeklyHoursDraftParameters({
      action: 'create', doctor_slug: 'dr-sara-hassan', weekday: 6, starts_at_local: '10:00', ends_at_local: '14:00',
    }, selection());
    assert.deepEqual(parsed, {
      ok: true,
      value: { action: 'create', doctorSlug: 'dr-sara-hassan', weekday: 6, startsAtLocal: '10:00', endsAtLocal: '14:00' },
    });
  });

  test('create rejects bad slugs, weekdays, times, and inverted windows', () => {
    const good = { action: 'create', doctor_slug: 'dr-sara-hassan', weekday: 0, starts_at_local: '09:00', ends_at_local: '17:00' };
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'Dr Sara' }, null).code, 'invalid_slug');
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'dr-x', weekday: 7 }, null).code, 'invalid_weekday');
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'dr-x', weekday: 'sunday' }, null).code, 'invalid_weekday');
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'dr-x', starts_at_local: '9:00' }, null).code, 'invalid_time');
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'dr-x', ends_at_local: '25:00' }, null).code, 'invalid_time');
    assert.equal(parseWeeklyHoursDraftParameters({ ...good, doctor_slug: 'dr-x', ends_at_local: '09:00' }, null).code, 'invalid_window');
  });

  test('create rejects unknown fields', () => {
    const parsed = parseWeeklyHoursDraftParameters({
      action: 'create', doctor_slug: 'dr-x', weekday: 0, starts_at_local: '09:00', ends_at_local: '17:00', reason_en: 'x',
    }, null);
    assert.equal(parsed.code, 'unsupported_weekly_hours_field');
  });

  test('delete requires the searched doctor and a stored window', () => {
    assert.equal(parseWeeklyHoursDraftParameters({ action: 'delete' }, null).code, 'select_weekly_hours_first');
    assert.equal(parseWeeklyHoursDraftParameters({
      action: 'delete', doctor_slug: 'dr-other', weekly_hours_id: '11111111-1111-1111-1111-111111111111',
    }, selection()).code, 'select_weekly_hours_first');
    assert.equal(parseWeeklyHoursDraftParameters({
      action: 'delete', doctor_slug: 'dr-sara-hassan', weekly_hours_id: 'unknown',
    }, selection()).code, 'invalid_id');
    assert.equal(parseWeeklyHoursDraftParameters({
      action: 'delete', doctor_slug: 'dr-sara-hassan', weekday: 0, starts_at_local: '09:00', ends_at_local: '17:00',
    }, selection()).value.weeklyHours.id, '11111111-1111-1111-1111-111111111111');
    assert.equal(parseWeeklyHoursDraftParameters({
      action: 'delete', weekly_hours_id: '11111111-1111-1111-1111-111111111111',
    }, selection()).value.doctorSlug, 'dr-sara-hassan');
  });
});

describe('parseScheduleExceptionDraftParameters', () => {
  const setClosed = { action: 'set', doctor_slug: 'dr-sara-hassan', exception_date: '2026-12-25', kind: 'closed', reason_en: 'Leave' };

  test('set accepts a full-day closure with optional bilingual reasons', () => {
    const parsed = parseScheduleExceptionDraftParameters(setClosed);
    assert.deepEqual(parsed, {
      ok: true,
      value: {
        action: 'set', doctorSlug: 'dr-sara-hassan', exceptionDate: '2026-12-25',
        kind: 'closed', startsAtLocal: null, endsAtLocal: null, reasonAr: '', reasonEn: 'Leave',
      },
    });
  });

  test('set accepts adjusted hours and trims reasons', () => {
    const parsed = parseScheduleExceptionDraftParameters({
      action: 'set', doctor_slug: 'dr-sara-hassan', exception_date: '2026-12-24', kind: 'hours',
      starts_at_local: '10:00', ends_at_local: '14:00', reason_ar: '  اجازة  ',
    });
    assert.deepEqual(parsed, {
      ok: true,
      value: {
        action: 'set', doctorSlug: 'dr-sara-hassan', exceptionDate: '2026-12-24',
        kind: 'hours', startsAtLocal: '10:00', endsAtLocal: '14:00', reasonAr: 'اجازة', reasonEn: '',
      },
    });
  });

  test('set rejects invalid identity, dates, kinds, windows, and reasons', () => {
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, doctor_slug: 'Dr X' }).code, 'invalid_slug');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, exception_date: '2026-02-30' }).code, 'invalid_date');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, exception_date: '25-12-2026' }).code, 'invalid_date');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, kind: 'leave' }).code, 'invalid_kind');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, kind: undefined }).code, 'invalid_kind');
    assert.equal(parseScheduleExceptionDraftParameters({
      ...setClosed, kind: 'closed', starts_at_local: '09:00',
    }).code, 'invalid_window');
    assert.equal(parseScheduleExceptionDraftParameters({
      action: 'set', doctor_slug: 'dr-sara-hassan', exception_date: '2026-12-24', kind: 'hours', ends_at_local: '14:00',
    }).code, 'invalid_time');
    assert.equal(parseScheduleExceptionDraftParameters({
      action: 'set', doctor_slug: 'dr-sara-hassan', exception_date: '2026-12-24', kind: 'hours',
      starts_at_local: '14:00', ends_at_local: '10:00',
    }).code, 'invalid_window');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, reason_en: 'x'.repeat(501) }).code, 'invalid_reason');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, reason_ar: 7 }).code, 'invalid_reason');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, nope: 1 }).code, 'unsupported_schedule_exception_field');
  });

  test('delete targets one doctor + date exactly', () => {
    const parsed = parseScheduleExceptionDraftParameters({
      action: 'delete', doctor_slug: 'dr-sara-hassan', exception_date: '2026-12-25',
    });
    assert.deepEqual(parsed, {
      ok: true,
      value: { action: 'delete', doctorSlug: 'dr-sara-hassan', exceptionDate: '2026-12-25' },
    });
    assert.equal(parseScheduleExceptionDraftParameters({ action: 'delete', doctor_slug: 'dr-sara-hassan' }).code, 'invalid_date');
    assert.equal(parseScheduleExceptionDraftParameters({ action: 'delete' }).code, 'invalid_slug');
    assert.equal(parseScheduleExceptionDraftParameters({ ...setClosed, action: 'delete', kind: undefined, reason_en: undefined }).ok, true);
  });
});
