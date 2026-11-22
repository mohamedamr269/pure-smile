// Integration tests for issue #34: appointment reminder & feedback-request
// tracking.
//
//   * Every visit owes EXACTLY one reminder and one feedback request — one
//     row per message in `appointment_notifications`, duplicates blocked by a
//     unique (appointment_id, type) index at the storage layer.
//   * Scheduling an active anchored visit through the PUBLIC booking seam
//     creates both rows: the reminder due 2 hours before the visit, the
//     feedback request due 2 hours after the visit's scheduled end.
//   * Reschedule (staff RPC) updates the PENDING rows' scheduled times in the
//     same transaction as the appointment change; delivered history is
//     untouched.
//   * Cancellation revokes still-owed rows (`cancelled` with a business-safe
//     reason) while a `sent` row keeps its full sent history.
//   * Deliverability gates live inside the atomic claim RPC: a reminder is
//     claimable only while the visit is active; a feedback request only for
//     a COMPLETED visit (staff completion is the gate) and only when due.
//     Failure reports de-schedule stepped retries (attempt counting,
//     next_retry_at) until attempts are exhausted (`failed`).
//   * Concurrent claims are exclusive: SKIP LOCKED plus the status
//     transition makes a due row claimable by at most one worker, and a
//     crashed worker's in-flight row is recovered once its 10-minute lease
//     expires.
//
// They exercise the public API boundary (anon role), the staff panel APIs
// (authenticated employees), and service-role worker seam against an
// isolated Supabase stack.
//
// STATE-PRESERVATION CONTRACT (identical in spirit to the sibling suites):
// the suite snapshots everything it may touch (fixture service duration/
// buffer, doctor_services eligibility, doctor_weekly_hours rows) and
// restores it in `after()`, row-addressed; appointments, tracking rows
// (via FK cascade) and patient records are scoped to this run's UNIQUE phone
// prefix; auth users live under the per-run clinic-test.local namespace.
//
// The stack URL must be a loopback host; a hosted or malformed URL fails the
// suite before a single client is created. No remote project is touched and
// no migration is ever applied to a hosted project.
//
// Configuration:
//   SUPABASE_TEST_URL            e.g. http://127.0.0.1:54321 (`supabase start`)
//   SUPABASE_TEST_SERVICE_KEY    the stack's service key
//   SUPABASE_TEST_ANON_KEY       the stack's anon key
//   SUPABASE_TEST_STAFF_PASSWORD password for the staff user the suite creates
//
// Missing configuration reports the suite as UNAVAILABLE through a failing
// test — never a silent pass.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const STACK_HOST = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(STACK_HOST);

const tested = Boolean(URL && SERVICE_KEY && ANON_KEY) && loopback;

const CAIRO_TZ = 'Africa/Cairo';
const cairoToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

const addDays = (isoDate, n) => {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().split('T')[0];
};

/**
 * Absolute instant whose Africa/Cairo wall clock reads exactly
 * dateStr@hh:mm (same helper the sibling suites use).
 */
const instantForCairoWall = (dateStr, hh, mm) => {
  const padded = (n) => String(n).padStart(2, '0');
  const matchesCairoWall = (ms) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: CAIRO_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}` === dateStr
      && Number(parts.hour) === hh && Number(parts.minute) === mm;
  };
  for (const offsetMinutes of [120, 180]) {
    const ms = Date.parse(`${dateStr}T${padded(hh)}:${padded(mm)}:00Z`) - offsetMinutes * 60_000;
    if (matchesCairoWall(ms)) return new Date(ms).toISOString();
  }
  throw new Error(`cannot resolve Cairo wall time ${dateStr} ${padded(hh)}:${padded(mm)}`);
};

const addMinutes = (isoInstant, minutes) =>
  new Date(new Date(isoInstant).getTime() + minutes * 60_000).toISOString();

// Skipped run means the suite's fixtures never execute; the missing
// environment is separately reported as a failing test below so the command
// never exits zero on an unconfigured stack.
const describeHelper = tested ? describe : describe.skip;

describeHelper('appointment notification tracking (issue #34) on isolated Supabase', () => {
  let service;
  let anon;
  let staff;
  let administrator;
  const DOCTOR = 'dr-mariam-ahmed';
  const SERVICE = 'teeth-cleaning';
  const SPAN = 40; // fixture service duration (30) + fixture buffer (10)

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  // Keep every generated phone a valid 12-digit E.164 Egypt number
  // (+20 plus ten national digits) while retaining a per-run prefix.
  const PHONE_PREFIX = `+2012${String(Date.now() % 100_000).padStart(5, '0')}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(3, '0')}`;
  const STAFF_EMAIL = `notify-staff-${RUN_TAG}@clinic-test.local`;

  const createdUserIds = [];
  const testExceptionDates = new Set();
  let suiteErrors = [];
  let snapshot = null;
  let administratorUserId = null;

  const snapshotState = async () => {
    const [svc, elig, weekly] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').eq('slug', SERVICE).maybeSingle(),
      service.from('doctor_services').select('*').eq('doctor_slug', DOCTOR),
      service.from('doctor_weekly_hours').select('*').eq('doctor_slug', DOCTOR),
    ]);
    assert.ifError(svc.error);
    assert.ifError(elig.error);
    assert.ifError(weekly.error);
    return {
      serviceRow: svc.data,
      eligibility: elig.data ?? [],
      weeklyHours: weekly.data ?? [],
    };
  };

  const cleanupOwnedAppointments = async () => {
    const { data: owned, error } = await service
      .from('appointments')
      .select('id')
      .like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(error);
    const ids = (owned ?? []).map((r) => r.id);
    if (ids.length > 0) {
      const tok = await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      assert.ifError(tok.error);
    }
    const appt = await service.from('appointments').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(appt.error);
  };

  const cleanupOwnedPatientRecords = async () => {
    const del = await service.from('patient_records').delete().like('phone', `${PHONE_PREFIX}%`);
    assert.ifError(del.error);
  };

  const cleanupOwnedScheduleExceptions = async () => {
    for (const date of testExceptionDates) {
      const del = await service.from('schedule_exceptions').delete()
        .eq('doctor_slug', DOCTOR).eq('exception_date', date);
      assert.ifError(del.error);
    }
  };

  const restoreWeeklyHours = async () => {
    const keep = new Set((snapshot?.weeklyHours ?? []).map((r) => r.id));
    const { data: current, error } = await service
      .from('doctor_weekly_hours')
      .select('id')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(error);
    const removeIds = (current ?? []).map((r) => r.id).filter((id) => !keep.has(id));
    if (removeIds.length > 0) {
      const del = await service.from('doctor_weekly_hours').delete().in('id', removeIds);
      assert.ifError(del.error);
    }
  };

  const restoreEligibility = async () => {
    const prior = new Set((snapshot?.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`));
    const { data: current, error } = await service
      .from('doctor_services')
      .select('doctor_slug, service_slug')
      .eq('doctor_slug', DOCTOR);
    assert.ifError(error);
    for (const row of current ?? []) {
      if (!prior.has(`${row.doctor_slug}|${row.service_slug}`)) {
        const del = await service.from('doctor_services')
          .delete()
          .match({ doctor_slug: row.doctor_slug, service_slug: row.service_slug });
        assert.ifError(del.error);
      }
    }
  };

  const restoreService = async () => {
    const original = snapshot?.serviceRow;
    const upd = await service.from('services')
      .update({
        duration_minutes: original ? original.duration_minutes : null,
        buffer_minutes: original ? original.buffer_minutes : null,
        price_egp: original ? original.price_egp : null,
      })
      .eq('slug', SERVICE);
    assert.ifError(upd.error);
  };

  async function createStaffAccount() {
    const created = await service.auth.admin.createUser({
      email: STAFF_EMAIL, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: 'Notify Test Reception', is_active: true, role: 'receptionist',
    });
    assert.ifError(roster.error);
  }

  async function createAdministratorAccount() {
    const email = `notify-admin-${RUN_TAG}@clinic-test.local`;
    const created = await service.auth.admin.createUser({
      email, password: STAFF_PASSWORD, email_confirm: true,
    });
    assert.ifError(created.error);
    administratorUserId = created.data.user.id;
    createdUserIds.push(created.data.user.id);
    const roster = await service.from('staff_members').upsert({
      user_id: created.data.user.id, display_name: 'Notify Test Administrator',
      is_active: true, role: 'administrator',
    });
    assert.ifError(roster.error);
    administrator = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const signedIn = await administrator.auth.signInWithPassword({
      email, password: STAFF_PASSWORD,
    });
    assert.ifError(signedIn.error);
  }

  const assertRestorationAudit = async (appointmentId) => {
    const audit = await service.from('clinic_admin_audit')
      .select('actor_user_id,action,entity_type,entity_id,changes')
      .eq('action', 'schedule_exception.restore_appointments')
      .eq('entity_id', appointmentId)
      .single();
    assert.ifError(audit.error);
    assert.equal(audit.data.actor_user_id, administratorUserId);
    assert.equal(audit.data.entity_type, 'appointment');
    assert.deepEqual(audit.data.changes, [{
      field: 'status', before: 'reschedule_required', after: 'confirmed',
    }]);
  };

  /** Book a visit through the exact public RPC the patient browser calls. */
  const bookPublicly = async (n, dayOffset, hh, mm) => {
    const day = addDays(cairoToday(), dayOffset);
    const start = instantForCairoWall(day, hh, mm);
    const res = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR, p_service: SERVICE, p_start: start,
      p_full_name: `Notify Patient ${n}`, p_phone: FIXTURE_PHONE(n),
      p_email: `notify-patient-${n}-${RUN_TAG}@example.test`,
    });
    assert.ifError(res.error);
    assert.equal(res.data.ok, true, JSON.stringify(res.data));
    return { id: res.data.id, start, end: addMinutes(start, SPAN) };
  };

  /** The two tracking rows of one appointment, keyed by type. */
  const notificationsOf = async (appointmentId) => {
    const { data, error } = await service
      .from('appointment_notifications')
      .select('*')
      .eq('appointment_id', appointmentId)
      .order('type');
    assert.ifError(error);
    const byType = new Map((data ?? []).map((r) => [r.type, r]));
    return { byType, rows: data ?? [] };
  };

  const claim = async (ids, nowIso) => {
    const res = await service.rpc('claim_appointment_notifications', {
      p_limit: 50, p_appointment_ids: ids, p_now: nowIso ?? null,
    });
    assert.ifError(res.error);
    assert.equal(res.data.ok, true, JSON.stringify(res.data));
    return res.data.items;
  };

  const report = async (notificationId, ok, extra = {}) => {
    const res = await service.rpc('report_appointment_notification', {
      p_notification_id: notificationId, p_ok: ok, ...extra,
    });
    assert.ifError(res.error);
    return res.data;
  };

  /**
   * Staff completion goes through the same seam as the staff panel's status
   * change: a direct, RLS-guarded `appointments` update that carries the
   * visit from an active status into `completed` (the tracking trigger rides
   * this exact path in production too).
   */
  const completeVisit = async (appointmentId) => {
    const upd = await service.from('appointments')
      .update({ status: 'completed' })
      .eq('id', appointmentId);
    assert.ifError(upd.error);
  };

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    staff = createClient(URL, ANON_KEY, { auth: { persistSession: false } });

    snapshot = await snapshotState();

    // Per-run accounts live in the per-run namespace; pre-existing accounts
    // from previously crashed runs share exact prefixes and get removed.
    const users = await service.auth.admin.listUsers();
    for (const u of users.data?.users ?? []) {
      if (/^notify-(staff|admin)-[a-z0-9]+@clinic-test\.local$/.test(u.email ?? '')) {
        await service.auth.admin.deleteUser(u.id);
      }
    }

    await createStaffAccount();
    await createAdministratorAccount();
    const { error: signInError } = await staff.auth.signInWithPassword({
      email: STAFF_EMAIL, password: STAFF_PASSWORD,
    });
    assert.ifError(signInError);

    // Fixture service values (explicit duration, buffer, and a free price;
    // online booking now intentionally refuses an unset price).
    const up = await service.from('services').update({ duration_minutes: 30, buffer_minutes: 10, price_egp: 0 }).eq('slug', SERVICE);
    assert.ifError(up.error);
    const elig = await service.from('doctor_services').upsert(
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' },
    );
    assert.ifError(elig.error);
    for (let weekday = 0; weekday < 7; weekday++) {
      const ins = await service.from('doctor_weekly_hours').upsert(
        { doctor_slug: DOCTOR, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00' },
        { ignoreDuplicates: true, onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' },
      );
      assert.ifError(ins.error);
    }
  });

  after(async () => {
    suiteErrors = [];
    const track = (name, fn) => fn().catch((e) => suiteErrors.push(`${name}: ${e?.message ?? e}`));
    if (service) {
      await track('appointments+tokens', () => cleanupOwnedAppointments());
      await track('patient records', () => cleanupOwnedPatientRecords());
      await track('schedule exceptions', () => cleanupOwnedScheduleExceptions());
      await track('weekly hours', () => restoreWeeklyHours());
      await track('eligibility', () => restoreEligibility());
      await track(`service ${SERVICE}`, () => restoreService());
      for (const id of createdUserIds) {
        await track(`auth user ${id}`, () => service.auth.admin.deleteUser(id));
      }
    }
    if (suiteErrors.length > 0) {
      console.error(`[appointment-notifications tests] restoration problems (fixture phone ${PHONE_PREFIX} / ${RUN_TAG}):`, suiteErrors);
    }
  });

  test('public scheduling creates exactly one pending reminder and one pending feedback request', async () => {
    const visit = await bookPublicly(1, 3, 9, 0);
    const { byType, rows } = await notificationsOf(visit.id);

    assert.equal(rows.length, 2, 'exactly one reminder + one feedback request row');
    const reminder = byType.get('reminder');
    const feedback = byType.get('feedback_request');
    assert.ok(reminder && feedback);

    assert.equal(reminder.status, 'pending');
    assert.equal(feedback.status, 'pending');
    assert.equal(new Date(reminder.scheduled_for).toISOString(),
      new Date(addMinutes(visit.start, -120)).toISOString(),
      'the reminder is due 2 hours before the visit starts');
    assert.equal(new Date(feedback.scheduled_for).toISOString(),
      new Date(addMinutes(visit.end, 120)).toISOString(),
      'the feedback request is due 2 hours after the scheduled end of the visit');
    for (const row of [reminder, feedback]) {
      assert.equal(row.attempt_count, 0);
      assert.equal(row.sent_at, null);
      assert.equal(row.next_retry_at, null);
      assert.equal(row.claimed_at, null);
      assert.equal(row.last_reason, null);
      assert.ok(row.created_at, 'the row records when it was created');
    }

    // Duplicates are impossible at the storage layer, not by sender
    // discipline: a second row per (appointment, type) is rejected.
    for (const type of ['reminder', 'feedback_request']) {
      const dup = await service.from('appointment_notifications').insert({
        appointment_id: visit.id, type, scheduled_for: visit.start,
      });
      assert.ok(dup.error, `a duplicate ${type} row is rejected`);
      assert.equal(dup.error.code, '23505', `duplicate ${type} hits the unique constraint`);
      const { rows } = await notificationsOf(visit.id);
      assert.equal(rows.length, 2, 'the duplicate never materialized');
    }
  });

  test('#211 queues one disruption notice through the existing claim/report seam', async () => {
    const visit = await bookPublicly(21, 4, 10, 0);
    const disruption = await service.from('appointments')
      .update({ status: 'reschedule_required' })
      .eq('id', visit.id)
      .select('id,status,disruption_cycle_id')
      .single();
    assert.ifError(disruption.error);
    assert.equal(disruption.data.status, 'reschedule_required');
    assert.ok(disruption.data.disruption_cycle_id, 'the first disruption gets a cycle identity');

    let { byType, rows } = await notificationsOf(visit.id);
    const notice = byType.get('schedule_disruption');
    assert.ok(notice, 'the appointment status change enqueues the notice transactionally');
    assert.equal(notice.disruption_cycle_id, disruption.data.disruption_cycle_id);
    assert.equal(notice.status, 'pending');
    assert.equal(rows.filter((row) => row.type === 'schedule_disruption').length, 1);
    assert.equal(byType.get('reminder').status, 'pending', 'the existing reminder stays pending while disrupted');
    assert.equal(byType.get('feedback_request').status, 'pending', 'feedback stays pending and gated');

    const claimed = await claim([visit.id]);
    assert.deepEqual(claimed.map((item) => item.type), ['schedule_disruption']);
    assert.equal(claimed[0].disruption_cycle_id, disruption.data.disruption_cycle_id);

    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const storedLink = await service.rpc('store_schedule_disruption_link', {
      p_notification_id: notice.id,
      p_token_hash: tokenHash,
      p_token_envelope: 'v1.YWJj.ZGVm',
    });
    assert.ifError(storedLink.error);
    assert.equal(storedLink.data.ok, true, JSON.stringify(storedLink.data));
    assert.equal(storedLink.data.token_envelope, 'v1.YWJj.ZGVm');
    const accessToken = await service.from('appointment_access_tokens')
      .select('appointment_id,token_hash,is_primary')
      .eq('token_hash', tokenHash)
      .single();
    assert.ifError(accessToken.error);
    assert.equal(accessToken.data.appointment_id, visit.id);
    assert.equal(accessToken.data.is_primary, false);

    const delivered = await report(notice.id, true);
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.notification.status, 'sent');

    const replay = await claim([visit.id]);
    assert.deepEqual(replay, [], 'a successful report prevents another claim of the same delivery id');
    ({ byType, rows } = await notificationsOf(visit.id));
    assert.equal(byType.get('schedule_disruption').status, 'sent');
    assert.equal(byType.get('schedule_disruption').self_service_token_envelope, null,
      'terminal delivery removes the encrypted token copy while preserving the hash-only access token');
    const linkHash = await service.from('appointment_access_tokens')
      .select('token_hash').eq('token_hash', tokenHash).maybeSingle();
    assert.ifError(linkHash.error);
    assert.equal(linkHash.data?.token_hash, tokenHash);
    assert.equal(rows.filter((row) => row.type === 'schedule_disruption').length, 1);
  });

  test('#211 restoration cancels an unclaimed notice and corrects a possibly delivered one', async () => {
    let dayOffset = 20;
    let date;
    for (; dayOffset < 30; dayOffset++) {
      const candidate = addDays(cairoToday(), dayOffset);
      const [exception, appointments] = await Promise.all([
        service.from('schedule_exceptions').select('id')
          .eq('doctor_slug', DOCTOR).eq('exception_date', candidate),
        service.from('appointments').select('id')
          .eq('doctor', DOCTOR)
          .gte('starts_at', instantForCairoWall(candidate, 0, 0))
          .lt('starts_at', instantForCairoWall(addDays(candidate, 1), 0, 0)),
      ]);
      assert.ifError(exception.error);
      assert.ifError(appointments.error);
      if ((exception.data ?? []).length === 0 && (appointments.data ?? []).length === 0) {
        date = candidate;
        break;
      }
    }
    assert.ok(date, 'find an unused future fixture date for exception lifecycle coverage');
    testExceptionDates.add(date);
    const insertException = async () => {
      const inserted = await service.from('schedule_exceptions').insert({
        doctor_slug: DOCTOR, exception_date: date, kind: 'closed',
        starts_at_local: null, ends_at_local: null,
        reason_ar: 'سبب عام للاختبار', reason_en: 'Test closure',
      });
      assert.ifError(inserted.error);
    };
    const disrupt = async (n) => {
      const visit = await bookPublicly(n, dayOffset, n === 22 ? 10 : 11, 0);
      await insertException();
      const changed = await service.from('appointments')
        .update({ status: 'reschedule_required' }).eq('id', visit.id).select('disruption_cycle_id').single();
      assert.ifError(changed.error);
      return { ...visit, cycleId: changed.data.disruption_cycle_id };
    };
    const restore = async () => {
      const deleted = await administrator.rpc('admin_delete_schedule_exception', {
        p_doctor: DOCTOR, p_date: date,
      });
      assert.ifError(deleted.error);
      assert.equal(deleted.data.ok, true, JSON.stringify(deleted.data));
      assert.equal(deleted.data.restored_count, 1);
    };

    // Before the first delivery claim, restoring the appointment cancels the
    // queued notice without sending a correction to a patient who heard none.
    const neverSent = await disrupt(22);
    await restore();
    let rows = (await notificationsOf(neverSent.id)).rows;
    assert.equal(rows.find((row) => row.type === 'schedule_disruption')?.status, 'cancelled');
    assert.equal(rows.filter((row) => row.type === 'schedule_disruption_correction').length, 0);
    const restored = await service.from('appointments').select('status')
      .eq('id', neverSent.id).single();
    assert.ifError(restored.error);
    assert.equal(restored.data.status, 'confirmed');
    await assertRestorationAudit(neverSent.id);
    // Once the original notice has been reported sent, a later restoration
    // enqueues one generic correction and keeps it in the same cycle.
    const mayHaveHeard = await disrupt(23);
    const original = (await notificationsOf(mayHaveHeard.id)).byType.get('schedule_disruption');
    assert.ok(original);
    assert.deepEqual((await claim([mayHaveHeard.id])).map((item) => item.id), [original.id]);
    assert.equal((await report(original.id, true)).notification.status, 'sent');
    await restore();
    rows = (await notificationsOf(mayHaveHeard.id)).rows;
    const correction = rows.find((row) => row.type === 'schedule_disruption_correction');
    assert.ok(correction);
    assert.equal(correction.status, 'pending');
    assert.equal(correction.disruption_cycle_id, mayHaveHeard.cycleId);
    assert.equal(rows.filter((row) => row.type === 'schedule_disruption_correction').length, 1);
    const claimed = await claim([mayHaveHeard.id]);
    assert.deepEqual(claimed.map((item) => item.type), ['schedule_disruption_correction']);
    assert.equal(claimed[0].disruption_cycle_id, mayHaveHeard.cycleId);
  });

  test('#209 narrowing restores only unresolved visits and records the acting administrator', async () => {
    let dayOffset = 20;
    let date;
    for (; dayOffset < 30; dayOffset++) {
      const candidate = addDays(cairoToday(), dayOffset);
      const [exception, appointments] = await Promise.all([
        service.from('schedule_exceptions').select('id')
          .eq('doctor_slug', DOCTOR).eq('exception_date', candidate),
        service.from('appointments').select('id')
          .eq('doctor', DOCTOR)
          .gte('starts_at', instantForCairoWall(candidate, 0, 0))
          .lt('starts_at', instantForCairoWall(addDays(candidate, 1), 0, 0)),
      ]);
      assert.ifError(exception.error);
      assert.ifError(appointments.error);
      if ((exception.data ?? []).length === 0 && (appointments.data ?? []).length === 0) {
        date = candidate;
        break;
      }
    }
    assert.ok(date, 'find a clean future fixture date for reconciliation');
    testExceptionDates.add(date);
    const visits = await Promise.all([
      bookPublicly(31, dayOffset, 10, 0),
      bookPublicly(32, dayOffset, 12, 0),
      bookPublicly(33, dayOffset, 14, 0),
    ]);
    const prepare = (patch) => administrator.rpc('admin_prepare_schedule_exception', {
      p_doctor: DOCTOR, p_date: date, p_patch: patch,
    });
    const confirm = (previewId) => administrator.rpc('admin_confirm_schedule_exception', {
      p_doctor: DOCTOR, p_date: date, p_preview_id: previewId,
    });

    const closedPreview = await prepare({ kind: 'closed', reason_en: 'Emergency closure' });
    assert.ifError(closedPreview.error);
    assert.equal(closedPreview.data.affected.length, 3);
    const unsafeLegacyClose = await administrator.rpc('admin_set_schedule_exception', {
      p_doctor: DOCTOR, p_date: date,
      p_patch: { kind: 'closed', reason_en: 'Emergency closure' },
    });
    assert.ifError(unsafeLegacyClose.error);
    assert.equal(unsafeLegacyClose.data.code, 'preview_required',
      'the legacy setter still refuses a change that would newly affect active visits');
    const closed = await confirm(closedPreview.data.preview_id);
    assert.ifError(closed.error);
    assert.equal(closed.data.ok, true, JSON.stringify(closed.data));
    for (const visit of visits) {
      const row = await service.from('appointments').select('status').eq('id', visit.id).single();
      assert.ifError(row.error);
      assert.equal(row.data.status, 'reschedule_required');
    }

    // These are resolved by the patient before the exception is narrowed.
    const patientCancelled = await service.from('appointments').update({ status: 'cancelled' })
      .eq('id', visits[1].id);
    assert.ifError(patientCancelled.error);
    const newPatientStart = instantForCairoWall(addDays(date, 1), 10, 0);
    const patientRescheduled = await service.from('appointments').update({
      status: 'confirmed', starts_at: newPatientStart, ends_at: addMinutes(newPatientStart, SPAN),
      appointment_date: addDays(date, 1), appointment_time: '10:00 AM',
    }).eq('id', visits[2].id);
    assert.ifError(patientRescheduled.error);

    const narrowed = await administrator.rpc('admin_set_schedule_exception', {
      p_doctor: DOCTOR,
      p_date: date,
      p_patch: { kind: 'hours', starts_at_local: '09:00', ends_at_local: '22:00', reason_en: 'Leave shortened' },
    });
    assert.ifError(narrowed.error);
    assert.equal(narrowed.data.ok, true, JSON.stringify(narrowed.data));
    assert.equal(narrowed.data.restored_count, 1);

    const states = await service.from('appointments').select('id,status,starts_at')
      .in('id', visits.map((visit) => visit.id));
    assert.ifError(states.error);
    const byId = new Map(states.data.map((row) => [row.id, row]));
    assert.equal(byId.get(visits[0].id).status, 'confirmed', 'unresolved visit is restored');
    assert.equal(byId.get(visits[1].id).status, 'cancelled', 'patient cancellation is never undone');
    assert.equal(byId.get(visits[2].id).status, 'confirmed', 'patient reschedule remains confirmed');
    assert.equal(new Date(byId.get(visits[2].id).starts_at).toISOString(), newPatientStart,
      'the patient-selected time is preserved');

    await assertRestorationAudit(visits[0].id);
    const pendingNotice = (await notificationsOf(visits[0].id)).byType.get('schedule_disruption');
    assert.equal(pendingNotice.status, 'cancelled', 'a not-yet-sent notice is revoked on restoration');
  });

  test('#209 removing one overlapping exception does not restore a cross-midnight visit early', async () => {
    let dayOffset = 20;
    let date;
    for (; dayOffset < 30; dayOffset++) {
      const candidate = addDays(cairoToday(), dayOffset);
      const [exceptions, appointments] = await Promise.all([
        service.from('schedule_exceptions').select('id')
          .eq('doctor_slug', DOCTOR).in('exception_date', [candidate, addDays(candidate, 1)]),
        service.from('appointments').select('id')
          .eq('doctor', DOCTOR)
          .gte('starts_at', instantForCairoWall(candidate, 0, 0))
          .lt('starts_at', instantForCairoWall(addDays(candidate, 2), 0, 0)),
      ]);
      assert.ifError(exceptions.error);
      assert.ifError(appointments.error);
      if ((exceptions.data ?? []).length === 0 && (appointments.data ?? []).length === 0) {
        date = candidate;
        break;
      }
    }
    assert.ok(date, 'find consecutive fixture dates without existing appointments or exceptions');
    const nextDate = addDays(date, 1);
    testExceptionDates.add(date);
    testExceptionDates.add(nextDate);
    const visit = await bookPublicly(34, dayOffset, 21, 0);
    const overnightStart = instantForCairoWall(date, 23, 45);
    const overnightEnd = addMinutes(overnightStart, 45);
    const moved = await service.from('appointments').update({
      starts_at: overnightStart, ends_at: overnightEnd, appointment_date: date,
      appointment_time: '11:45 PM', duration_minutes: 45,
    }).eq('id', visit.id);
    assert.ifError(moved.error);
    const itemized = await service.from('appointment_services').update({ duration_minutes: 45 })
      .eq('appointment_id', visit.id);
    assert.ifError(itemized.error);

    const prepareAndConfirm = async (exceptionDate) => {
      const prepared = await administrator.rpc('admin_prepare_schedule_exception', {
        p_doctor: DOCTOR, p_date: exceptionDate,
        p_patch: { kind: 'closed', reason_en: 'Overlapping closure' },
      });
      assert.ifError(prepared.error);
      const applied = await administrator.rpc('admin_confirm_schedule_exception', {
        p_doctor: DOCTOR, p_date: exceptionDate, p_preview_id: prepared.data.preview_id,
      });
      assert.ifError(applied.error);
      assert.equal(applied.data.ok, true, JSON.stringify(applied.data));
      return applied.data;
    };
    await prepareAndConfirm(date);
    const secondException = await prepareAndConfirm(nextDate);
    assert.equal(secondException.affected_count, 0,
      'the cross-midnight visit starts on the prior date, so the next-date exception is not a newly affected visit');

    const firstRemoved = await administrator.rpc('admin_delete_schedule_exception', {
      p_doctor: DOCTOR, p_date: date,
    });
    assert.ifError(firstRemoved.error);
    assert.equal(firstRemoved.data.restored_count, 0,
      'the exception on the next date still overlaps the full visit interval');
    let current = await service.from('appointments').select('status').eq('id', visit.id).single();
    assert.ifError(current.error);
    assert.equal(current.data.status, 'reschedule_required');

    const finalRemoved = await administrator.rpc('admin_delete_schedule_exception', {
      p_doctor: DOCTOR, p_date: nextDate,
    });
    assert.ifError(finalRemoved.error);
    assert.equal(finalRemoved.data.restored_count, 1);
    current = await service.from('appointments').select('status').eq('id', visit.id).single();
    assert.ifError(current.error);
    assert.equal(current.data.status, 'confirmed');
  });

  test('anonymous callers cannot read tracking rows or use the worker seam', async () => {
    const read = await anon.from('appointment_notifications').select('*');
    assert.ok(read.error || (Array.isArray(read.data) && read.data.length === 0),
      'anonymous direct reads stay denied or empty');

    const claimAttempt = await anon.rpc('claim_appointment_notifications', { p_limit: 5 });
    assert.ok(claimAttempt.error, 'the claim RPC is not granted to anon');
    const reportAttempt = await anon.rpc('report_appointment_notification', {
      p_notification_id: crypto.randomUUID(), p_ok: true,
    });
    assert.ok(reportAttempt.error, 'the report RPC is not granted to anon');
    const storeAttempt = await anon.rpc('store_schedule_disruption_link', {
      p_notification_id: crypto.randomUUID(),
      p_token_hash: 'a'.repeat(64),
      p_token_envelope: 'v1.YWJj.ZGVm',
    });
    assert.ok(storeAttempt.error, 'the disruption-link storage RPC is not granted to anon');
  });

  test('reschedule re-times pending rows transactionally; sent rows never move', async () => {
    const visit = await bookPublicly(2, 5, 10, 0);
    const { byType } = await notificationsOf(visit.id);
    assert.ok(byType.get('reminder') && byType.get('feedback_request'));

    // The staff re-times the visit through the staff reschedule RPC; the
    // trigger seam keeps the tracking rows aligned inside the same
    // committed transaction as the appointment change itself.
    const day = addDays(cairoToday(), 6); // a different day, no neighbor collision
    const newStart = instantForCairoWall(day, 11, 0);
    const res = await staff.rpc('staff_reschedule', { p_id: visit.id, p_start: newStart });
    assert.ifError(res.error);
    assert.equal(res.data.ok, true, JSON.stringify(res.data));

    const after = await notificationsOf(visit.id);
    const reminder = after.byType.get('reminder');
    const feedback = after.byType.get('feedback_request');
    assert.equal(new Date(reminder.scheduled_for).toISOString(), new Date(addMinutes(newStart, -120)).toISOString(),
      'the pending reminder rides the new start time (2 hours before it)');
    assert.equal(new Date(feedback.scheduled_for).toISOString(),
      new Date(addMinutes(newStart, SPAN + 120)).toISOString(),
      'the pending feedback request rides the new scheduled end (2 hours after it)');
    assert.equal(reminder.status, 'pending');
    assert.equal(feedback.status, 'pending');
    assert.equal(reminder.attempt_count, 0, 'a reschedule is not a delivery attempt');
    assert.equal(feedback.sent_at, null);
  });

  test('cancellation revokes owed rows but preserves sent history', async () => {
    const visit = await bookPublicly(3, 7, 9, 0);
    let { byType } = await notificationsOf(visit.id);

    // One message already lived its delivery before the cancellation: the
    // reminder is stamped sent (service-role stamps exactly what a delivered
    // row looks like) — cancellation must preserve that verbatim.
    const sentStamp = '2026-01-01T00:00:00Z';
    const stamp = await service.from('appointment_notifications')
      .update({ status: 'sent', sent_at: sentStamp })
      .eq('id', byType.get('reminder').id);
    assert.ifError(stamp.error);

    const res = await staff.rpc('staff_cancel_appointment', { p_id: visit.id });
    assert.ifError(res.error);
    assert.equal(res.data.ok, true, JSON.stringify(res.data));

    ({ byType } = await notificationsOf(visit.id));
    const reminder = byType.get('reminder');
    const feedback = byType.get('feedback_request');
    assert.equal(reminder.status, 'sent', 'the delivered reminder keeps its status');
    assert.equal(new Date(reminder.sent_at).toISOString(), new Date(sentStamp).toISOString(),
      'the delivered reminder keeps its sent time');
    assert.equal(reminder.last_reason, null, 'a sent row gains no cancellation reason');
    assert.equal(feedback.status, 'cancelled',
      'the still-owed feedback request becomes non-deliverable');
    assert.equal(feedback.last_reason, 'appointment_cancelled',
      'the revocation carries a safe business reason');
    assert.equal(feedback.sent_at, null);

    // After cancellation nothing is claimable anymore: the reminder is not
    // pending (delivered), the feedback request is non-deliverable.
    const items = await claim([visit.id], new Date(Date.now() + 30 * 86400_000).toISOString());
    assert.deepEqual(items, [], 'a cancelled visit owes nothing deliverable');
  });

  test('feedback is deliverable only for a completed visit; retries count attempts', async () => {
    const visit = await bookPublicly(4, 8, 9, 0);
    let { byType } = await notificationsOf(visit.id);
    const feedbackScheduled = addMinutes(visit.end, 120);
    const due = addMinutes(feedbackScheduled, 10);

    // The visit is active, and the simulated worker time is just after the
    // reminder due time but still before the visit starts.
    // Claim the reminder just after its two-hour-before due time, but before
    // the appointment starts. It must not be deliverable after the start.
    let items = await claim([visit.id], addMinutes(visit.start, -110));
    assert.deepEqual(items.map((i) => i.type), ['reminder'],
      'an unfinished active visit owes only its reminder');
    assert.equal(items[0].type, 'reminder');

    // Staff mark the visit completed.
    await completeVisit(visit.id);
    ({ byType } = await notificationsOf(visit.id));

    // The pre-visit reminder is revoked by the completion...
    assert.equal(byType.get('reminder').status, 'cancelled');
    assert.equal(byType.get('reminder').last_reason, 'appointment_completed');
    // ...while the feedback request stays owed and becomes claimable.
    assert.equal(byType.get('feedback_request').status, 'pending');

    // Not eligible before it is due, either.
    assert.deepEqual(await claim([visit.id], addMinutes(visit.end, 60)), [],
      'a completed visit does not owe feedback before 2 hours past its end');

    items = await claim([visit.id], due);
    assert.deepEqual(items.map((i) => i.type), ['feedback_request'],
      'the completed visit now owes exactly its feedback request');
    assert.equal(items[0].attempt_count, 1);
    const row = byType.get('feedback_request');

    // A failed report de-schedules a stepped retry and keeps a business-safe
    // reason; the retry clock holds the row back until it passes.
    const fail = await report(row.id, false, {
      p_reason: 'no_email_on_file',
      p_max_attempts: 3,
      p_now: due,
    });
    assert.equal(fail.ok, true, JSON.stringify(fail));
    assert.equal(fail.notification.status, 'pending');
    assert.equal(fail.notification.attempt_count, 1);
    assert.ok(fail.notification.next_retry_at, 'a failed report schedules the next retry');
    const nextRetry = new Date(fail.notification.next_retry_at).toISOString();
    assert.equal(nextRetry, addMinutes(due, 5), 'the first retry waits 5 minutes');

    ({ byType } = await notificationsOf(visit.id));
    assert.equal(byType.get('feedback_request').last_reason, 'no_email_on_file');
    assert.equal(byType.get('feedback_request').status, 'pending');

    assert.deepEqual(await claim([visit.id], addMinutes(due, 4)), [],
      'the retry clock holds the row back');
    items = await claim([visit.id], addMinutes(due, 5.5));
    assert.deepEqual(items.map((i) => i.type), ['feedback_request']);
    assert.equal(items[0].attempt_count, 2, 'the retry counts as a new attempt');

    // Attempts exhausted -> failed; failed rows stop being claimable.
    const exhausted = await report(items[0].id, false, {
      p_reason: 'provider error for patient +201234567890: notify-patient@example.test',
      p_max_attempts: 2,
      p_now: addMinutes(due, 6),
    });
    assert.equal(exhausted.notification.status, 'failed');
    assert.equal(exhausted.notification.next_retry_at, null);
    ({ byType } = await notificationsOf(visit.id));
    assert.equal(byType.get('feedback_request').status, 'failed');
    assert.equal(byType.get('feedback_request').last_reason, null,
      'unknown provider text is not persisted as a diagnostic reason');
    assert.deepEqual(await claim([visit.id], addMinutes(due, 30)), []);
  });

  test('cancelling a completed visit revokes its pending feedback request', async () => {
    const visit = await bookPublicly(7, 11, 9, 0);
    await completeVisit(visit.id);
    let { byType } = await notificationsOf(visit.id);
    assert.equal(byType.get('feedback_request').status, 'pending');

    const cancelled = await service.from('appointments')
      .update({ status: 'cancelled' })
      .eq('id', visit.id);
    assert.ifError(cancelled.error);

    ({ byType } = await notificationsOf(visit.id));
    assert.equal(byType.get('feedback_request').status, 'cancelled');
    assert.equal(byType.get('feedback_request').last_reason, 'appointment_cancelled');
  });

  test('an unclaimed reminder expires when the appointment start passes', async () => {
    const visit = await bookPublicly(8, 12, 9, 0);
    const pastStart = new Date(Date.now() - 60 * 60_000).toISOString();
    const pastEnd = addMinutes(pastStart, SPAN);
    const movedIntoPast = await service.from('appointments')
      .update({ starts_at: pastStart, ends_at: pastEnd })
      .eq('id', visit.id);
    assert.ifError(movedIntoPast.error);

    const items = await claim([visit.id], new Date().toISOString());
    assert.deepEqual(items, [], 'a reminder is not sent after its appointment has started');
    const { byType } = await notificationsOf(visit.id);
    assert.equal(byType.get('reminder').status, 'cancelled');
    assert.equal(byType.get('reminder').last_reason, 'appointment_already_started');
  });

  test('concurrent claims are exclusive; a crashed worker is recovered after its lease', async () => {
    const visit = await bookPublicly(5, 9, 9, 0);
    await completeVisit(visit.id);
    const feedback = (await notificationsOf(visit.id)).byType.get('feedback_request');
    assert.ok(feedback.id);
    const when = addMinutes(addMinutes(visit.end, 120), 1);

    // Two workers racing for the same due row: at most one claim wins.
    const race = await Promise.allSettled([claim([visit.id], when), claim([visit.id], when)]);
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 2, 'both calls resolve');
    const delivered = race.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const totalClaimed = delivered.reduce((sum, items) => sum + items.length, 0);
    assert.equal(totalClaimed, 1, 'exactly one worker won the row');
    assert.ok(delivered.flat().every((i) => i.appointment_id === visit.id));

    let { byType: after } = await notificationsOf(visit.id);
    assert.equal(after.get('feedback_request').status, 'sending');
    assert.equal(after.get('feedback_request').attempt_count, 1);

    // A crashed worker never reported: once its 10-minute lease expires the
    // row is claimable again and the recovery counts as the next attempt.
    const recovered = await claim([visit.id], addMinutes(when, 11));
    assert.equal(recovered.length, 1, 'the expired claim is recovered');
    assert.equal(recovered[0].id, feedback.id);
    assert.equal(recovered[0].attempt_count, 2, 'recovery counts as a new attempt');

    const reportRes = await report(feedback.id, true, { p_now: addMinutes(when, 12) });
    assert.equal(reportRes.ok, true, JSON.stringify(reportRes));
    assert.equal(reportRes.notification.status, 'sent');
    ({ byType: after } = await notificationsOf(visit.id));
    assert.equal(new Date(after.get('feedback_request').sent_at).toISOString(),
      new Date(addMinutes(when, 12)).toISOString(),
      'the delivered row records when it was sent');
  });

  test('report guards: unknown rows, unclaimed rows, non-deliverable rows', async () => {
    const reportRes = await report(crypto.randomUUID(), true);
    assert.equal(reportRes.ok, false);
    assert.equal(reportRes.code, 'not_found');

    const visit = await bookPublicly(6, 10, 9, 0);
    const { byType } = await notificationsOf(visit.id);
    const reminderId = byType.get('reminder').id;
    const feedbackId = byType.get('feedback_request').id;

    // A sent row remains in the tracking table and cannot be reported again.
    const stamped = await service.from('appointment_notifications')
      .update({ status: 'sent', sent_at: '2026-01-01T00:00:00Z' })
      .eq('id', reminderId);
    assert.ifError(stamped.error);
    const again = await report(reminderId, true);
    assert.equal(again.ok, false);
    assert.equal(again.code, 'not_claimed');

    const cancelled = await staff.rpc('staff_cancel_appointment', { p_id: visit.id });
    assert.ifError(cancelled.error);
    assert.equal(cancelled.data.ok, true, JSON.stringify(cancelled.data));

    // A revoked row refuses the report as non-deliverable: the worker cannot
    // resurrect a row the cancellation revoked.
    const revoked = await report(feedbackId, true);
    assert.equal(revoked.ok, false);
    assert.equal(revoked.code, 'non_deliverable');
    assert.equal(revoked.notification.status, 'cancelled');
  });

  // -- Issue #35: the delivery worker boundary stamps the provider's message
  //    id through its own narrow service-role RPC; the claim/report seam of
  //    issue #34 keeps its exact signatures and semantics.

  const readProviderId = async (notificationId) => {
    const { data, error } = await service
      .from('appointment_notifications')
      .select('provider_message_id, status, sent_at')
      .eq('id', notificationId)
      .maybeSingle();
    assert.ifError(error);
    return data?.provider_message_id ?? null;
  };

  test('the boundary records the provider message id with its report (issue #35)', async () => {
    // The additive migration must be present on the isolated stack first;
    // missing schema fails HERE with the fix, never as a confusing column error.
    const probe = await service.from('appointment_notifications').select('provider_message_id').limit(1);
    if (probe.error) {
      assert.fail(
        'provider_message_id column unavailable — apply migration '
        + '20261101000000_appointment_notification_provider_message_id.sql to the isolated stack '
        + `(isolated stack: \`supabase db reset\`): ${probe.error.message}`,
      );
    }

    const visit = await bookPublicly(9, 13, 9, 0);
    await completeVisit(visit.id);
    let { byType } = await notificationsOf(visit.id);
    const feedback = byType.get('feedback_request');
    const when = addMinutes(addMinutes(visit.end, 120), 1);

    const items = await claim([visit.id], when);
    assert.deepEqual(items.map((i) => i.type), ['feedback_request']);

    const res = await report(feedback.id, true, { p_now: when });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.notification.status, 'sent');

    // Exactly the boundary's second step: only a row the worker already
    // reported sent can gain the provider's bounded identifier.
    const providerMessageId = `wamid.${crypto.randomBytes(16).toString('hex')}`;
    const stamp = await service.rpc('record_appointment_notification_provider_id', {
      p_notification_id: feedback.id,
      p_provider_message_id: providerMessageId,
    });
    assert.ifError(stamp.error, JSON.stringify(stamp.error));
    assert.equal(stamp.data.ok, true, JSON.stringify(stamp.data));
    assert.equal(stamp.data.provider_message_id, providerMessageId);
    assert.equal(await readProviderId(feedback.id), providerMessageId);
  });

  test('provider ids: only bounded shapes on sent rows ever get stored', async () => {
    const visit = await bookPublicly(10, 14, 9, 0);
    let { byType } = await notificationsOf(visit.id);
    const reminder = byType.get('reminder');

    // Raw provider error text (with patient contact) can never be stored,
    // however the worker calls the stamp.
    const bad = await service.rpc('record_appointment_notification_provider_id', {
      p_notification_id: reminder.id,
      p_provider_message_id: `provider error for +201234567890: ${'x'.repeat(150)}`,
    });
    assert.ifError(bad.error);
    assert.equal(bad.data.ok, false, JSON.stringify(bad.data));
    assert.equal(bad.data.code, 'invalid_message_id');
    assert.equal(await readProviderId(reminder.id), null, 'the raw text never reached the row');

    // A pending (not yet reported sent) row is refused entirely.
    const unsent = await service.rpc('record_appointment_notification_provider_id', {
      p_notification_id: reminder.id,
      p_provider_message_id: 'wamid.not-sent-yet',
    });
    assert.ifError(unsent.error);
    assert.equal(unsent.data.ok, false, JSON.stringify(unsent.data));
    assert.equal(unsent.data.code, 'not_sent');
    assert.equal(await readProviderId(reminder.id), null);

    // A sent row takes the id...
    const stamp = await service.from('appointment_notifications')
      .update({ status: 'sent', sent_at: '2026-11-01T00:00:00Z' })
      .eq('id', reminder.id);
    assert.ifError(stamp.error);
    const ok = await service.rpc('record_appointment_notification_provider_id', {
      p_notification_id: reminder.id,
      p_provider_message_id: `wamid.${crypto.randomBytes(8).toString('hex')}==`,
    });
    assert.ifError(ok.error);
    assert.equal(ok.data.ok, true, JSON.stringify(ok.data));
    assert.ok(await readProviderId(reminder.id), 'the sent row carries its provider id');
  });
});

if (!tested) {
  // MISSING ENVIRONMENT MUST FAIL, not skip: a skipped suite could be mistaken
  // for a passing one. With the local stack unavailable the suite is simply
  // UNAVAILABLE — the command must exit non-zero so this is unmistakable.
  // Never point the variables below at a production project: only an isolated
  // local/test stack (`supabase start`, Docker) is supported.
  test(
    'integration environment not configured -> UNAVAILABLE (reported as a failure, never a skip or pass). '
      + 'Prerequisites: an isolated local Supabase stack (`supabase start`, Docker) plus '
      + 'SUPABASE_TEST_URL (e.g. http://127.0.0.1:54321), SUPABASE_TEST_SERVICE_KEY (that stack service_role), '
      + 'SUPABASE_TEST_ANON_KEY (that stack anon key).',
    () => {
      throw new Error(
        'Integration environment unavailable: SUPABASE_TEST_URL / SUPABASE_TEST_SERVICE_KEY / '
          + 'SUPABASE_TEST_ANON_KEY are not set (requires an isolated Supabase stack; Docker daemon '
          + 'appears unavailable in this run). Nothing connected anywhere.',
      );
    },
  );
}
