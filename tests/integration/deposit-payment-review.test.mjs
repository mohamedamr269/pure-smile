// Deposit review state machine and finance-ledger integration against an
// isolated local Supabase stack only.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-deposit-review-password';
const host = (() => { try { return new globalThis.URL(URL ?? 'about:blank').hostname; } catch { return 'invalid'; } })();
const tested = Boolean(URL && SERVICE_KEY && ANON_KEY)
  && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
const describeIsolated = tested ? describe : describe.skip;
const RUN_TAG = crypto.randomBytes(6).toString('hex');
const BOOKING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const bookingReference = () => Array.from(crypto.randomBytes(8), (byte) => BOOKING_ALPHABET[byte % BOOKING_ALPHABET.length]).join('');

describeIsolated('deposit payment review and income (issue #220) on isolated Supabase', () => {
  let service;
  let receptionist;
  let administrator;
  let plain;
  const userIds = [];
  const appointmentIds = [];
  const patientIds = [];
  const reviewIds = [];
  const financeIds = [];
  const createdAppointments = [];

  const createActor = async (role, label) => {
    const email = `${label}-${RUN_TAG}@clinic-test.local`;
    const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
    assert.ifError(error);
    userIds.push(data.user.id);
    if (role) {
      const inserted = await service.from('staff_members').insert({
        user_id: data.user.id, display_name: `${label} test`, role, is_active: true,
      });
      assert.ifError(inserted.error);
    }
    const client = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    const signed = await client.auth.signInWithPassword({ email, password: PASSWORD });
    assert.ifError(signed.error);
    return client;
  };

  const createPendingDeposit = async (suffix) => {
    const { data: patient, error: patientError } = await service.from('patient_records').insert({
      full_name: `Deposit Review ${suffix} ${RUN_TAG}`,
      phone: `+2010${String(crypto.randomInt(10_000_000, 99_999_999))}`,
      email: `deposit-${suffix}-${RUN_TAG}@example.test`,
    }).select('id,phone').single();
    assert.ifError(patientError);
    patientIds.push(patient.id);

    const { data: doctor, error: doctorError } = await service.from('doctors')
      .select('slug').eq('is_active', true).limit(1).single();
    assert.ifError(doctorError);
    const reference = bookingReference();
    const startsAt = new Date(Date.now() + (4 + Number(suffix)) * 86400000);
    startsAt.setUTCHours(10, 0, 0, 0);
    const endsAt = new Date(startsAt.getTime() + 40 * 60000);
    const row = {
      booking_reference: reference,
      patient_record_id: patient.id,
      doctor: doctor.slug,
      service: 'teeth-cleaning',
      status: 'pending',
      full_name: `Deposit Review ${suffix} ${RUN_TAG}`,
      phone: patient.phone,
      email: `deposit-${suffix}-${RUN_TAG}@example.test`,
      appointment_date: startsAt.toISOString().slice(0, 10),
      appointment_time: '10:00 AM',
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      duration_minutes: 30,
      buffer_minutes: 10,
      deposit_payment_state: 'awaiting_payment',
      deposit_amount_egp: 125,
      deposit_due_at: new Date(Date.now() + 3600000).toISOString(),
      payment_method_name_snapshot: 'Test transfer',
      payment_method_account_snapshot: `test-${RUN_TAG}`,
      payment_instructions_ar_snapshot: 'تعليمات اختبار',
      payment_instructions_en_snapshot: 'Test instructions',
    };
    const { data: appointment, error: appointmentError } = await service.from('appointments')
      .insert(row).select('id,booking_reference,deposit_payment_cycle_id').single();
    assert.ifError(appointmentError);
    appointmentIds.push(appointment.id);
    createdAppointments.push(appointment);
    return appointment;
  };

  const review = (client, appointment, decision) => client.rpc('review_appointment_deposit', {
    p_booking_reference: appointment.booking_reference,
    p_decision: decision,
    p_channel: 'staff',
    p_actor_identity: null,
    p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
  });

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { persistSession: false } });
    receptionist = await createActor('receptionist', 'deposit-reception');
    administrator = await createActor('administrator', 'deposit-admin');
    plain = await createActor(null, 'deposit-plain');
  });

  after(async () => {
    if (!service) return;
    if (financeIds.length) await service.from('clinic_finance_entries').delete().in('id', financeIds);
    for (const appointment of createdAppointments) {
      await service.from('clinic_finance_entries').delete().eq('appointment_id', appointment.id);
      await service.from('appointment_deposit_reviews').delete().eq('appointment_id', appointment.id);
      await service.from('appointment_access_tokens').delete().eq('appointment_id', appointment.id);
      await service.from('appointment_sessions').delete().eq('appointment_id', appointment.id);
      await service.from('appointments').delete().eq('id', appointment.id);
    }
    if (patientIds.length) await service.from('patient_records').delete().in('id', patientIds);
    for (const userId of userIds) {
      await service.from('staff_members').delete().eq('user_id', userId);
      await service.auth.admin.deleteUser(userId);
    }
  });

  test('reception and admin can review; approved income is linked and idempotent; plain users are denied', async () => {
    const appointment = await createPendingDeposit('1');
    const denied = await plain.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(denied.error);
    assert.deepEqual(denied.data, { ok: false, code: 'forbidden' });
    const queueDenied = await plain.rpc('staff_deposit_review_queue', { p_limit: 20 });
    assert.ifError(queueDenied.error);
    assert.equal(queueDenied.data.ok, false);
    assert.equal(queueDenied.data.code, 'forbidden');

    const listed = await receptionist.rpc('staff_deposit_review_queue', { p_limit: 20 });
    assert.ifError(listed.error);
    assert.equal(listed.data.ok, true);
    assert.ok(listed.data.items.some((item) => item.booking_reference === appointment.booking_reference));
    const queueItem = listed.data.items.find((item) => item.booking_reference === appointment.booking_reference);
    assert.deepEqual(Object.keys(queueItem).sort(), [
      'appointment_id', 'appointment_status', 'booking_reference', 'deposit_amount_egp',
      'deposit_due_at', 'deposit_payment_state', 'doctor', 'doctor_name_ar', 'doctor_name_en',
      'deposit_payment_cycle_id', 'deposit_total_required_egp', 'deposit_credit_applied_egp', 'deposit_unapplied_credit_egp',
      'patient_name', 'patient_phone', 'service', 'service_name_ar', 'service_name_en', 'visit_starts_at',
    ].sort());

    const approved = await receptionist.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(approved.error);
    assert.equal(approved.data.ok, true);
    assert.equal(approved.data.outcome, 'approved');
    assert.equal(approved.data.replayed, false);
    const pastDeadline = await service.from('appointments')
      .update({ deposit_due_at: new Date(Date.now() - 1000).toISOString() }).eq('id', appointment.id);
    assert.ifError(pastDeadline.error);
    const replay = await administrator.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(replay.error);
    assert.equal(replay.data.ok, true);
    assert.equal(replay.data.replayed, true);
    assert.equal(replay.data.outcome, 'approved');

    const stored = await service.from('appointments').select('status,deposit_payment_state').eq('id', appointment.id).single();
    assert.ifError(stored.error);
    assert.deepEqual(stored.data, { status: 'confirmed', deposit_payment_state: 'approved' });
    const ledger = await service.from('clinic_finance_entries').select('id,kind,amount,appointment_id,category')
      .eq('appointment_id', appointment.id).eq('category', 'appointment_deposit');
    assert.ifError(ledger.error);
    assert.equal(ledger.data.length, 1);
    assert.equal(ledger.data[0].kind, 'revenue');
    assert.equal(Number(ledger.data[0].amount), 125);
    assert.equal(ledger.data[0].appointment_id, appointment.id);
    financeIds.push(ledger.data[0].id);
    const audits = await service.from('appointment_deposit_reviews').select('id,channel,actor_identity,outcome')
      .eq('appointment_id', appointment.id).in('outcome', ['approved', 'replayed']);
    assert.ifError(audits.error);
    assert.equal(audits.data.some((row) => row.channel === 'staff' && row.outcome === 'approved'), true);
    assert.equal(audits.data.some((row) => row.channel === 'staff' && row.outcome === 'replayed'), true);
  });

  test('explicit rejection cancels the appointment and a conflicting later approval cannot reverse it', async () => {
    const appointment = await createPendingDeposit('2');
    const rejected = await administrator.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'rejected', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(rejected.error);
    assert.equal(rejected.data.ok, true);
    assert.equal(rejected.data.outcome, 'rejected');
    const conflict = await receptionist.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(conflict.error);
    assert.equal(conflict.data.ok, false);
    assert.equal(conflict.data.code, 'conflicting_decision');
    const stored = await service.from('appointments').select('status,deposit_payment_state').eq('id', appointment.id).single();
    assert.ifError(stored.error);
    assert.deepEqual(stored.data, { status: 'cancelled', deposit_payment_state: 'rejected' });
    const ledger = await service.from('clinic_finance_entries').select('id').eq('appointment_id', appointment.id);
    assert.ifError(ledger.error);
    assert.deepEqual(ledger.data, []);
  });

  test('only service-role callers can use the n8n channel and the verified actor is audited', async () => {
    const appointment = await createPendingDeposit('4');
    const forged = await receptionist.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference,
      p_decision: 'approved',
      p_channel: 'n8n',
      p_actor_identity: 'forged-payment-sender',
      p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(forged.error);
    assert.deepEqual(forged.data, { ok: false, code: 'forbidden' });

    const approved = await service.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference,
      p_decision: 'approved',
      p_channel: 'n8n',
      p_actor_identity: 'verified-payment-staff-7',
      p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(approved.error);
    assert.equal(approved.data.ok, true);
    const audit = await service.from('appointment_deposit_reviews')
      .select('channel,actor_identity,outcome')
      .eq('appointment_id', appointment.id).eq('outcome', 'approved').single();
    assert.ifError(audit.error);
    assert.deepEqual(audit.data, {
      channel: 'n8n', actor_identity: 'verified-payment-staff-7', outcome: 'approved',
    });
    const ledger = await service.from('clinic_finance_entries').select('id')
      .eq('appointment_id', appointment.id).eq('category', 'appointment_deposit');
    assert.ifError(ledger.error);
    assert.equal(ledger.data.length, 1);
  });

  test('simultaneous approve and reject produce only one terminal decision and at most one income row', async () => {
    const appointment = await createPendingDeposit('5');
    const [approve, reject] = await Promise.all([
      receptionist.rpc('review_appointment_deposit', {
        p_booking_reference: appointment.booking_reference,
        p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
      }),
      administrator.rpc('review_appointment_deposit', {
        p_booking_reference: appointment.booking_reference,
        p_decision: 'rejected', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
      }),
    ]);
    assert.ifError(approve.error);
    assert.ifError(reject.error);
    assert.equal([approve.data.ok, reject.data.ok].filter(Boolean).length, 1);
    const loser = approve.data.ok ? reject.data : approve.data;
    assert.equal(loser.code, 'conflicting_decision');

    const stored = await service.from('appointments')
      .select('status,deposit_payment_state').eq('id', appointment.id).single();
    assert.ifError(stored.error);
    const acceptedDecision = approve.data.ok ? 'approved' : 'rejected';
    assert.equal(stored.data.deposit_payment_state, acceptedDecision);
    assert.equal(stored.data.status, approve.data.ok ? 'confirmed' : 'cancelled');
    const terminalAudits = await service.from('appointment_deposit_reviews')
      .select('id,outcome').eq('appointment_id', appointment.id)
      .in('outcome', ['approved', 'rejected']);
    assert.ifError(terminalAudits.error);
    assert.equal(terminalAudits.data.length, 1);
    const ledger = await service.from('clinic_finance_entries').select('id')
      .eq('appointment_id', appointment.id).eq('category', 'appointment_deposit');
    assert.ifError(ledger.error);
    assert.equal(ledger.data.length, approve.data.ok ? 1 : 0);
  });

  test('a review after expiry cancels under the appointment lock and never creates income', async () => {
    const appointment = await createPendingDeposit('3');
    const expiredAt = new Date(Date.now() - 1000).toISOString();
    const update = await service.from('appointments').update({ deposit_due_at: expiredAt }).eq('id', appointment.id);
    assert.ifError(update.error);

    const late = await receptionist.rpc('review_appointment_deposit', {
      p_booking_reference: appointment.booking_reference, p_decision: 'approved', p_channel: 'staff', p_actor_identity: null, p_deposit_payment_cycle_id: appointment.deposit_payment_cycle_id,
    });
    assert.ifError(late.error);
    assert.equal(late.data.ok, false);
    assert.equal(late.data.code, 'expired');
    const stored = await service.from('appointments').select('status,deposit_payment_state').eq('id', appointment.id).single();
    assert.ifError(stored.error);
    assert.deepEqual(stored.data, { status: 'cancelled', deposit_payment_state: 'expired' });
    const ledger = await service.from('clinic_finance_entries').select('id').eq('appointment_id', appointment.id);
    assert.ifError(ledger.error);
    assert.deepEqual(ledger.data, []);
    const expiryAudit = await service.from('appointment_deposit_reviews')
      .select('channel,actor_identity,outcome').eq('appointment_id', appointment.id)
      .eq('outcome', 'expired');
    assert.ifError(expiryAudit.error);
    assert.ok(expiryAudit.data.some((row) => row.channel === 'system'
      && row.actor_identity === 'system:deposit-deadline' && row.outcome === 'expired'));
    assert.ok(expiryAudit.data.some((row) => row.channel === 'staff'
      && row.outcome === 'expired'));
  });
});

if (!tested) {
  test('deposit review integration environment unavailable (hosted projects are never driven)', () => {
    throw new Error('Set SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_KEY, and SUPABASE_TEST_ANON_KEY to an isolated loopback Supabase stack.');
  });
}
