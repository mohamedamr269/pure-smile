// Deposit reminders, database-clock expiry, and notification-worker replay.
// All database effects are restricted to an isolated loopback Supabase stack.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const host = (() => { try { return new globalThis.URL(URL ?? 'about:blank').hostname; } catch { return 'invalid'; } })();
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY)
  && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const describeIsolated = tested ? describe : describe.skip;
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const bookingReference = () => Array.from(crypto.randomBytes(8), (byte) => ALPHABET[byte % ALPHABET.length]).join('');

describeIsolated('deposit reminder/expiry queue (#221) against isolated Supabase', () => {
  let service;
  const patientIds = [];
  const appointmentIds = [];

  let fixtureOrdinal = 0;
  const createPendingDeposit = async (label, { startsAt: requestedStart } = {}) => {
    const phone = `+2011${String(crypto.randomInt(10_000_000, 99_999_999))}`;
    const { data: patient, error: patientError } = await service.from('patient_records').insert({
      full_name: `Deposit Queue ${label} ${RUN_TAG}`, phone,
      email: `deposit-queue-${label}-${RUN_TAG}@example.test`,
    }).select('id').single();
    assert.ifError(patientError);
    patientIds.push(patient.id);

    const { data: doctor, error: doctorError } = await service.from('doctors')
      .select('slug').eq('is_active', true).limit(1).single();
    assert.ifError(doctorError);
    const ordinal = fixtureOrdinal++;
    const startsAt = requestedStart ?? new Date(Date.now() + (120 + ordinal) * 86400000);
    startsAt.setUTCHours(10, 0, 0, 0);
    const endsAt = new Date(startsAt.getTime() + 40 * 60000);
    const appointment = {
      booking_reference: bookingReference(),
      patient_record_id: patient.id,
      doctor: doctor.slug,
      service: 'teeth-cleaning',
      status: 'confirmed',
      full_name: `Deposit Queue ${label} ${RUN_TAG}`,
      phone,
      email: `deposit-queue-${label}-${RUN_TAG}@example.test`,
      appointment_date: startsAt.toISOString().slice(0, 10),
      appointment_time: '10:00 AM',
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      duration_minutes: 30,
      buffer_minutes: 10,
    };
    const { data, error } = await service.from('appointments').insert(appointment)
      .select('id,booking_reference,created_at,deposit_due_at,doctor,starts_at,deposit_payment_cycle_id').single();
    assert.ifError(error);
    appointmentIds.push(data.id);
    const depositUpdate = await service.from('appointments').update({
      status: 'pending',
      deposit_payment_state: 'awaiting_payment',
      deposit_amount_egp: 125,
      deposit_due_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      payment_method_name_snapshot: 'Test transfer',
      payment_method_account_snapshot: `test-${RUN_TAG}`,
      payment_instructions_ar_snapshot: 'تعليمات اختبار',
      payment_instructions_en_snapshot: 'Test instructions',
    }).eq('id', data.id);
    assert.ifError(depositUpdate.error);
    const { data: created, error: createdError } = await service.from('appointments')
      .select('id,booking_reference,created_at,deposit_due_at,doctor,starts_at,deposit_payment_cycle_id').eq('id', data.id).single();
    assert.ifError(createdError);
    return created;
  };

  const claim = (appointment, now) => service.rpc('claim_appointment_notifications', {
    p_limit: 50,
    p_appointment_ids: [appointment.id],
    p_now: now.toISOString(),
  });

  const report = (notification, ok, now) => service.rpc('report_appointment_notification', {
    p_notification_id: notification.id,
    p_ok: ok,
    p_reason: ok ? null : 'provider_unavailable',
    p_max_attempts: 5,
    p_now: now.toISOString(),
  });

  const review = (appointment, decision) => service.rpc('review_appointment_deposit', {
    p_booking_reference: appointment.booking_reference,
    p_decision: decision,
    p_channel: 'n8n',
    p_actor_identity: `test:${RUN_TAG}`,
    p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
  });

  before(() => { service = createClient(URL, SERVICE_KEY, { auth: { persistSession: false } }); });

  after(async () => {
    if (!service) return;
    if (appointmentIds.length) {
      await service.from('appointment_notifications').delete().in('appointment_id', appointmentIds);
      await service.from('appointment_deposit_reviews').delete().in('appointment_id', appointmentIds);
      await service.from('appointment_access_tokens').delete().in('appointment_id', appointmentIds);
      await service.from('appointment_sessions').delete().in('appointment_id', appointmentIds);
      await service.from('appointments').delete().in('id', appointmentIds);
    }
    if (patientIds.length) await service.from('patient_records').delete().in('id', patientIds);
  });

  test('queues booking instructions and group review now, patient reminder at +30m, and retries with one delivery ID', async () => {
    const appointment = await createPendingDeposit('schedule');
    const { data: rows, error } = await service.from('appointment_notifications')
      .select('id,type,scheduled_for,status').eq('appointment_id', appointment.id)
      .in('type', ['deposit_payment_instructions', 'deposit_payment_reminder', 'deposit_review_request']);
    assert.ifError(error);
    assert.equal(rows.length, 3);
    const byType = Object.fromEntries(rows.map((row) => [row.type, row]));
    const createdAt = Date.parse(appointment.created_at);
    assert.ok(
      Math.abs(Date.parse(byType.deposit_payment_instructions.scheduled_for) - createdAt) < 1_000,
      'the instruction event is queued immediately when payment becomes required',
    );
    assert.ok(
      Math.abs(Date.parse(byType.deposit_review_request.scheduled_for) - createdAt) < 1_000,
      'the payment-review event is queued immediately when payment becomes required',
    );
    assert.ok(
      Math.abs(Date.parse(byType.deposit_payment_reminder.scheduled_for) - (createdAt + 30 * 60_000)) < 1_000,
      'the reminder is scheduled 30 minutes after the booking timestamp',
    );

    const freshNow = new Date();
    const nowForQueue = new Date(Date.now() + 60_000);
    const freshClaim = await claim(appointment, nowForQueue);
    assert.ifError(freshClaim.error);
    assert.deepEqual(freshClaim.data.items.map((item) => item.type).sort(), [
      'deposit_payment_instructions', 'deposit_review_request',
    ]);
    for (const item of freshClaim.data.items) assert.ifError((await report(item, true, nowForQueue)).error);

    // Verify it is not eligible before the 30-minute schedule. Then advance
    // this isolated fixture's due timestamp to just before the DB clock.
    const at30 = new Date();
    const beforeReminder = await claim(appointment, new Date(at30.getTime() + 60_000));
    assert.ifError(beforeReminder.error);
    assert.deepEqual(beforeReminder.data.items, []);
    const dueAt = new Date(Date.now() - 1_000);
    assert.ifError((await service.from('appointment_notifications')
      .update({ scheduled_for: dueAt.toISOString() }).eq('appointment_id', appointment.id)
      .eq('type', 'deposit_payment_reminder')).error);
    const dueReminder = await claim(appointment, new Date(Date.now() + 60_000));
    assert.ifError(dueReminder.error);
    assert.deepEqual(dueReminder.data.items.map((item) => item.type), ['deposit_payment_reminder']);
    const reminder = dueReminder.data.items[0];
    assert.equal(reminder.deposit_due_at, appointment.deposit_due_at);
    assert.equal(reminder.deposit_amount_egp, 125);

    const reportAt = new Date();
    assert.ifError((await report(reminder, false, reportAt)).error);
    const stateAfterFailure = await service.from('appointments')
      .select('status,deposit_payment_state,deposit_due_at').eq('id', appointment.id).single();
    assert.ifError(stateAfterFailure.error);
    assert.deepEqual(stateAfterFailure.data, {
      status: 'pending', deposit_payment_state: 'awaiting_payment', deposit_due_at: appointment.deposit_due_at,
    }, 'delivery failure must not alter payment state, slot hold, or deadline');

    const retryAt = new Date(reportAt.getTime() + 11 * 60_000);
    const retry = await claim(appointment, retryAt);
    assert.ifError(retry.error);
    assert.equal(retry.data.items.length, 1);
    assert.equal(retry.data.items[0].id, reminder.id, 'at-least-once retries preserve delivery identity');
    assert.ifError((await report(retry.data.items[0], true, retryAt)).error);
  });

  test('database expiry cancels and releases the slot, records audit, and queues one retry-safe patient outcome', async () => {
    const startsAt = new Date(Date.now() + 150 * 86400000);
    startsAt.setUTCHours(11, 0, 0, 0);
    const appointment = await createPendingDeposit('expiry', { startsAt });
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    const changed = await service.from('appointments').update({ deposit_due_at: expiredAt }).eq('id', appointment.id);
    assert.ifError(changed.error);

    const expiry = await service.rpc('expire_deposit_pending_appointments', { p_limit: 100 });
    assert.ifError(expiry.error);
    assert.equal(expiry.data.expired_count, 1);
    const state = await service.from('appointments')
      .select('status,deposit_payment_state').eq('id', appointment.id).single();
    assert.ifError(state.error);
    assert.deepEqual(state.data, { status: 'cancelled', deposit_payment_state: 'expired' });
    const audit = await service.from('appointment_deposit_reviews').select('decision,channel,actor_identity,outcome')
      .eq('appointment_id', appointment.id).single();
    assert.ifError(audit.error);
    assert.deepEqual(audit.data, {
      decision: 'expired', channel: 'system', actor_identity: 'system:deposit-deadline', outcome: 'expired',
    });

    // Since the expired booking is cancelled, its exact capacity can be held
    // by another booking at the same doctor/time.
    const second = await createPendingDeposit('slot-release', { startsAt: new Date(startsAt) });
    assert.ok(second.id !== appointment.id);

    const now = new Date();
    const claimed = await claim(appointment, new Date(now.getTime() + 60_000));
    assert.ifError(claimed.error);
    assert.deepEqual(claimed.data.items.map((item) => item.type), ['deposit_expired']);
    assert.equal(claimed.data.items[0].booking_reference, appointment.booking_reference);
    const eventId = claimed.data.items[0].id;
    assert.ifError((await report(claimed.data.items[0], false, now)).error);
    const retry = await claim(appointment, new Date(now.getTime() + 6 * 60_000));
    assert.ifError(retry.error);
    assert.equal(retry.data.items.length, 1);
    assert.equal(retry.data.items[0].id, eventId);
  });

  test('approval, rejection, patient cancellation, and disruption pause cannot leak stale deposit reminders', async () => {
    const approved = await createPendingDeposit('approved');
    const approvedResult = await review(approved, 'approved');
    assert.ifError(approvedResult.error);
    assert.equal(approvedResult.data?.ok, true);
    const approvedEvents = await service.from('appointment_notifications')
      .select('id,type,status,scheduled_for,deposit_payment_cycle_id')
      .eq('appointment_id', approved.id).like('type', 'deposit_%');
    assert.ifError(approvedEvents.error);
    const approvedClaim = await claim(approved, new Date());
    assert.ifError(approvedClaim.error);
    assert.deepEqual(approvedClaim.data.items.map((item) => item.type), ['deposit_approved'], JSON.stringify({
      cycle: approved.deposit_payment_cycle_id, events: approvedEvents.data,
      response: approvedClaim.data,
    }));

    const rejected = await createPendingDeposit('rejected');
    const rejectedResult = await review(rejected, 'rejected');
    assert.ifError(rejectedResult.error);
    assert.equal(rejectedResult.data?.ok, true);
    const rejectedClaim = await claim(rejected, new Date());
    assert.ifError(rejectedClaim.error);
    assert.deepEqual(rejectedClaim.data.items.map((item) => item.type), ['deposit_rejected']);

    const cancelled = await createPendingDeposit('patient-cancelled');
    const cancelUpdate = await service.from('appointments').update({
      status: 'cancelled', deposit_payment_state: 'cancelled',
    }).eq('id', cancelled.id);
    assert.ifError(cancelUpdate.error);
    const cancelledClaim = await claim(cancelled, new Date(Date.now() + 45 * 60_000));
    assert.ifError(cancelledClaim.error);
    assert.deepEqual(cancelledClaim.data.items, []);

    const paused = await createPendingDeposit('paused', {
      startsAt: new Date(Date.now() + 180 * 86400000),
    });
    const pauseUpdate = await service.from('appointments').update({
      status: 'reschedule_required', deposit_payment_state: 'paused_for_disruption',
      disruption_cycle_id: crypto.randomUUID(),
    }).eq('id', paused.id);
    assert.ifError(pauseUpdate.error);
    const pausedClaim = await service.rpc('claim_appointment_notifications', {
      p_limit: 50, p_appointment_ids: [paused.id], p_now: new Date().toISOString(),
    });
    assert.ifError(pausedClaim.error);
    assert.deepEqual(
      pausedClaim.data.items.map((item) => item.type),
      ['schedule_disruption'],
      'payment reminders are suppressed; only the independent disruption notice remains eligible',
    );
    const pausedState = await service.from('appointments').select('status,deposit_payment_state')
      .eq('id', paused.id).single();
    assert.ifError(pausedState.error);
    assert.deepEqual(pausedState.data, { status: 'reschedule_required', deposit_payment_state: 'paused_for_disruption' });
  });
});

if (!tested) {
  test('deposit notification integration environment unavailable (hosted projects are never driven)', () => {
    throw new Error('Set SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_KEY, and SUPABASE_TEST_ANON_KEY to an isolated loopback Supabase stack.');
  });
}
