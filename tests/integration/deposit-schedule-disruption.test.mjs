// Deposit reservations remain safe when a schedule exception moves a visit.
// Every write is restricted to the isolated loopback Supabase stack.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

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
const futureDay = (offset) => {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
};

describeIsolated('deposit appointments through schedule disruptions (#222)', () => {
  let service;
  let anon;
  const patientIds = [];
  const appointmentIds = [];
  const tokens = [];
  let paymentMethodSnapshot;
  let fixturePair;
  let fixtureDoctorSlugs = [];
  let fixtureServiceSlug;

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { persistSession: false } });
    fixtureDoctorSlugs = [`dr-deposit-source-${RUN_TAG}`, `dr-deposit-target-${RUN_TAG}`];
    fixtureServiceSlug = `deposit-disruption-${RUN_TAG}`;
    const doctors = await service.from('doctors').insert(fixtureDoctorSlugs.map((slug, index) => ({
      slug,
      name_ar: index ? 'طبيب بديل للاختبار' : 'طبيب اختبار التعطل',
      name_en: index ? `Alternate test doctor ${RUN_TAG}` : `Disruption test doctor ${RUN_TAG}`,
      specialty_ar: 'اختبار', specialty_en: 'Testing', bio_en: `Isolated issue #222 fixture ${RUN_TAG}`,
    })));
    assert.ifError(doctors.error);
    const testService = await service.from('services').insert({
      slug: fixtureServiceSlug,
      name_ar: 'خدمة اختبار العربون', name_en: `Deposit test ${RUN_TAG}`,
      description_en: `Isolated issue #222 fixture ${RUN_TAG}`,
      duration_minutes: 30, buffer_minutes: 5, price_egp: 200, deposit_percentage: 25,
    });
    assert.ifError(testService.error);
    assert.ifError((await service.from('doctor_services').insert(fixtureDoctorSlugs.map((doctor_slug) => ({
      doctor_slug, service_slug: fixtureServiceSlug,
    })))).error);
    const hours = fixtureDoctorSlugs.flatMap((doctor_slug) => Array.from({ length: 7 }, (_, weekday) => ({
      doctor_slug, weekday, starts_at_local: '09:00', ends_at_local: '17:00',
    })));
    assert.ifError((await service.from('doctor_weekly_hours').insert(hours)).error);
    fixturePair = { serviceSlug: fixtureServiceSlug, originalDoctor: fixtureDoctorSlugs[0], replacementDoctor: fixtureDoctorSlugs[1] };
    const payment = await service.from('clinic_info')
      .select('payment_method_name,payment_method_account,payment_instructions_ar,payment_instructions_en')
      .eq('id', 1).single();
    assert.ifError(payment.error);
    paymentMethodSnapshot = payment.data;
    assert.ifError((await service.from('clinic_info').update({
      payment_method_name: 'Test transfer',
      payment_method_account: `test-${RUN_TAG}`,
      payment_instructions_ar: 'تعليمات اختبار',
      payment_instructions_en: 'Test instructions',
    }).eq('id', 1)).error);
  });

  after(async () => {
    if (!service) return;
    for (const id of appointmentIds) {
      await service.from('appointment_notifications').delete().eq('appointment_id', id);
      await service.from('appointment_deposit_reconciliations').delete().eq('appointment_id', id);
      await service.from('appointment_deposit_reviews').delete().eq('appointment_id', id);
      await service.from('clinic_finance_entries').delete().eq('appointment_id', id);
      await service.from('appointment_access_tokens').delete().eq('appointment_id', id);
      await service.from('appointment_sessions').delete().eq('appointment_id', id);
      await service.from('appointment_quote_snapshots').delete().eq('appointment_id', id);
      await service.from('appointment_services').delete().eq('appointment_id', id);
      await service.from('appointments').delete().eq('id', id);
    }
    if (patientIds.length) await service.from('patient_records').delete().in('id', patientIds);
    if (paymentMethodSnapshot) await service.from('clinic_info').update(paymentMethodSnapshot).eq('id', 1);
    if (fixtureDoctorSlugs.length) {
      await service.from('doctor_weekly_hours').delete().in('doctor_slug', fixtureDoctorSlugs);
      await service.from('doctor_services').delete().in('doctor_slug', fixtureDoctorSlugs);
      await service.from('doctors').delete().in('slug', fixtureDoctorSlugs);
    }
    if (fixtureServiceSlug) await service.from('services').delete().eq('slug', fixtureServiceSlug);
    void tokens;
  });

  const doctorPair = async () => {
    if (fixturePair) return fixturePair;
    const [doctors, services, links] = await Promise.all([
      service.from('doctors').select('slug').eq('is_active', true),
      service.from('services').select('slug,deposit_percentage').eq('is_active', true),
      service.from('doctor_services').select('doctor_slug,service_slug'),
    ]);
    assert.ifError(doctors.error);
    assert.ifError(services.error);
    assert.ifError(links.error);
    const activeDoctors = new Set(doctors.data.map((row) => row.slug));
    const depositServices = new Set(services.data.map((row) => row.slug));
    const eligible = new Map();
    for (const row of links.data) {
      if (!activeDoctors.has(row.doctor_slug) || !depositServices.has(row.service_slug)) continue;
      const doctorsForService = eligible.get(row.service_slug) ?? [];
      doctorsForService.push(row.doctor_slug);
      eligible.set(row.service_slug, doctorsForService);
    }
    const pair = [...eligible.entries()].find(([, slugs]) => new Set(slugs).size > 1);
    assert.ok(pair, 'isolated fixture needs two active doctors offering a deposit-configured service');
    const uniqueDoctors = [...new Set(pair[1])];
    return { serviceSlug: pair[0], originalDoctor: uniqueDoctors[0], replacementDoctor: uniqueDoctors[1] };
  };

  const quote = async (doctor, services) => {
    const result = await service.rpc('booking_price_quote', { p_doctor: doctor, p_services: services });
    assert.ifError(result.error);
    assert.equal(result.data?.ok, true, JSON.stringify(result.data));
    assert.equal(result.data.deposit_configured, true);
    assert.ok(Number(result.data.total_price_egp) >= 0);
    assert.ok(Number(result.data.total_deposit_egp) >= 0);
    return result.data;
  };

  const slotFor = async (doctor, services) => {
    for (let offset = 4; offset <= 28; offset += 1) {
      const date = futureDay(offset);
      const result = await service.rpc('available_slots', {
        p_doctor: doctor, p_services: services, p_day: date,
      });
      assert.ifError(result.error);
      if (result.data?.ok && result.data.slots?.length) return result.data.slots[0];
    }
    assert.fail(`no published test slot for ${doctor}`);
  };

  const createDepositAppointment = async (label, { approved = false } = {}) => {
    const pair = await doctorPair();
    const services = [pair.serviceSlug];
    const originalQuote = await quote(pair.originalDoctor, services);
    const slot = await slotFor(pair.originalDoctor, services);
    const visitStart = new Date(slot.start);
    const dueAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const phone = `+2011${String(crypto.randomInt(10_000_000, 99_999_999))}`;
    const patient = await service.from('patient_records').insert({
      full_name: `Deposit disruption ${label} ${RUN_TAG}`,
      phone,
      email: `deposit-disruption-${label}-${RUN_TAG}@example.test`,
    }).select('id').single();
    assert.ifError(patient.error);
    patientIds.push(patient.data.id);

    const reference = bookingReference();
    const visitItem = originalQuote.items[0];
    const duration = Number(visitItem.duration_minutes) + Number(visitItem.buffer_minutes);
    const appointment = await service.from('appointments').insert({
      booking_reference: reference,
      patient_record_id: patient.data.id,
      doctor: pair.originalDoctor,
      service: pair.serviceSlug,
      status: approved ? 'confirmed' : 'pending',
      deposit_payment_state: approved ? 'not_required' : 'awaiting_payment',
      deposit_amount_egp: approved ? 0 : Number(originalQuote.total_deposit_egp),
      deposit_total_required_egp: Number(originalQuote.total_deposit_egp),
      payment_method_name_snapshot: 'Test transfer',
      payment_method_account_snapshot: `test-${RUN_TAG}`,
      payment_instructions_ar_snapshot: 'تعليمات اختبار',
      payment_instructions_en_snapshot: 'Test instructions',
      deposit_due_at: approved ? null : dueAt,
      payment_method_name_snapshot: approved ? null : originalQuote.payment_method_name,
      payment_method_account_snapshot: approved ? null : originalQuote.payment_method_account,
      payment_instructions_ar_snapshot: approved ? null : originalQuote.payment_instructions_ar,
      payment_instructions_en_snapshot: approved ? null : originalQuote.payment_instructions_en,
      full_name: `Deposit disruption ${label} ${RUN_TAG}`,
      phone,
      email: `deposit-disruption-${label}-${RUN_TAG}@example.test`,
      appointment_date: visitStart.toISOString().slice(0, 10),
      appointment_time: '10:00 AM',
      starts_at: slot.start,
      ends_at: new Date(visitStart.getTime() + duration * 60_000).toISOString(),
      duration_minutes: Number(visitItem.duration_minutes),
      buffer_minutes: Number(visitItem.buffer_minutes),
      total_price_egp: Number(originalQuote.total_price_egp),
    }).select('id,booking_reference,deposit_payment_cycle_id,deposit_due_at,deposit_amount_egp').single();
    assert.ifError(appointment.error);
    appointmentIds.push(appointment.data.id);

    const stamped = await service.from('appointment_services').insert({
      appointment_id: appointment.data.id,
      service: pair.serviceSlug,
      position: 0,
      duration_minutes: Number(visitItem.duration_minutes),
      buffer_minutes: Number(visitItem.buffer_minutes),
      price_egp: Number(visitItem.price_egp),
      deposit_percentage_snapshot: Number(visitItem.deposit_percentage),
      deposit_amount_egp: Number(visitItem.deposit_amount_egp),
    });
    assert.ifError(stamped.error);

    if (approved) {
      const state = await service.from('appointments').update({
        deposit_amount_egp: Number(originalQuote.total_deposit_egp), deposit_due_at: dueAt,
        payment_method_name_snapshot: originalQuote.payment_method_name,
        payment_method_account_snapshot: originalQuote.payment_method_account,
        payment_instructions_ar_snapshot: originalQuote.payment_instructions_ar,
        payment_instructions_en_snapshot: originalQuote.payment_instructions_en,
      }).eq('id', appointment.data.id);
      assert.ifError(state.error);
      const approvalPending = await service.from('appointments').update({
        status: 'pending', deposit_payment_state: 'awaiting_payment',
      }).eq('id', appointment.data.id);
      assert.ifError(approvalPending.error);
      const review = await service.rpc('review_appointment_deposit', {
        p_booking_reference: appointment.data.booking_reference,
        p_decision: 'approved',
        p_channel: 'n8n',
        p_actor_identity: `test:${RUN_TAG}`,
        p_deposit_payment_cycle_id: appointment.data.deposit_payment_cycle_id,
      });
      assert.ifError(review.error);
      assert.equal(review.data?.ok, true, JSON.stringify({
        result: review.data,
        appointmentId: appointment.data.id,
        requestedReference: appointment.data.booking_reference,
      }));
    }

    const token = crypto.randomBytes(32).toString('base64url');
    tokens.push(token);
    const tokenRow = await service.from('appointment_access_tokens').insert({
      token_hash: crypto.createHash('sha256').update(token).digest('hex'),
      appointment_id: appointment.data.id,
    });
    assert.ifError(tokenRow.error);

    const disrupted = await service.from('appointments').update({ status: 'reschedule_required' })
      .eq('id', appointment.data.id)
      .select('status,deposit_payment_state,deposit_due_at,deposit_paused_due_at,deposit_payment_cycle_id,disruption_cycle_id')
      .single();
    assert.ifError(disrupted.error);
    return { ...pair, services, originalQuote, slot, token, appointment: appointment.data, disrupted: disrupted.data };
  };

  const acceptReplacement = async (fixture, { start, targetQuote, acceptedTotal = targetQuote.total_price_egp,
    acceptedDeposit = targetQuote.total_deposit_egp } = {}) => service.rpc('self_service_accept_disrupted_replacement', {
    p_token: fixture.token,
    p_doctor: fixture.replacementDoctor,
    p_start: start,
    p_accepted_total_price_egp: acceptedTotal,
    p_accepted_deposit_egp: acceptedDeposit,
  });

  test('pauses the old deposit cycle on disruption and stale payment approval cannot accept it', async () => {
    const fixture = await createDepositAppointment('unpaid');
    assert.equal(fixture.disrupted.status, 'reschedule_required');
    assert.equal(fixture.disrupted.deposit_payment_state, 'paused_for_disruption');
    assert.equal(fixture.disrupted.deposit_due_at, null);
    assert.equal(fixture.disrupted.deposit_paused_due_at, fixture.appointment.deposit_due_at);
    assert.equal(fixture.disrupted.deposit_payment_cycle_id, fixture.appointment.deposit_payment_cycle_id,
      'pausing keeps the same quote identity so the old review is explicitly refused as paused');

    const oldReview = await service.rpc('review_appointment_deposit', {
      p_booking_reference: fixture.appointment.booking_reference,
      p_decision: 'approved', p_channel: 'n8n', p_actor_identity: `test:${RUN_TAG}`,
      p_deposit_payment_cycle_id: fixture.appointment.deposit_payment_cycle_id,
    });
    assert.ifError(oldReview.error);
    assert.equal(oldReview.data?.ok, false);
    assert.equal(oldReview.data?.code, 'paused_for_disruption');
    const ledger = await service.from('clinic_finance_entries').select('id')
      .eq('appointment_id', fixture.appointment.id).eq('category', 'appointment_deposit');
    assert.ifError(ledger.error);
    assert.deepEqual(ledger.data, []);

    const expirer = await service.rpc('expire_deposit_pending_appointments', { p_limit: 100 });
    assert.ifError(expirer.error);
    const stillPaused = await service.from('appointments').select('status,deposit_payment_state')
      .eq('id', fixture.appointment.id).single();
    assert.ifError(stillPaused.error);
    assert.deepEqual(stillPaused.data, { status: 'reschedule_required', deposit_payment_state: 'paused_for_disruption' });
  });

  test('patient explicitly accepts the alternate-doctor quote; a fresh cycle is reviewable once', async () => {
    const fixture = await createDepositAppointment('replacement');
    const targetQuote = await quote(fixture.replacementDoctor, fixture.services);
    const targetSlot = await slotFor(fixture.replacementDoctor, fixture.services);

    const priceChanged = await acceptReplacement(fixture, {
      start: targetSlot.start,
      targetQuote,
      acceptedTotal: Number(targetQuote.total_price_egp) + 1,
    });
    assert.ifError(priceChanged.error);
    assert.equal(priceChanged.data?.ok, false);
    assert.equal(priceChanged.data?.code, 'price_changed');
    const unchanged = await service.from('appointments').select('status,doctor,deposit_payment_state')
      .eq('id', fixture.appointment.id).single();
    assert.ifError(unchanged.error);
    assert.deepEqual(unchanged.data, {
      status: 'reschedule_required', doctor: fixture.originalDoctor, deposit_payment_state: 'paused_for_disruption',
    });

    const accepted = await acceptReplacement(fixture, { start: targetSlot.start, targetQuote });
    assert.ifError(accepted.error);
    assert.equal(accepted.data?.ok, true, JSON.stringify(accepted.data));
    assert.equal(accepted.data.doctor, fixture.replacementDoctor);
    assert.equal(accepted.data.status, Number(targetQuote.total_deposit_egp) > 0 ? 'pending' : 'confirmed');
    assert.equal(Number(accepted.data.total_price_egp), Number(targetQuote.total_price_egp));
    const currentCycleId = accepted.data.deposit_payment_cycle_id;
    assert.ok(currentCycleId && currentCycleId !== fixture.appointment.deposit_payment_cycle_id);

    const oldReview = await service.rpc('review_appointment_deposit', {
      p_booking_reference: fixture.appointment.booking_reference,
      p_decision: 'approved', p_channel: 'n8n', p_actor_identity: `test:${RUN_TAG}`,
      p_deposit_payment_cycle_id: fixture.appointment.deposit_payment_cycle_id,
    });
    assert.ifError(oldReview.error);
    assert.equal(oldReview.data?.code, 'stale_payment_cycle');

    if (Number(accepted.data.deposit_amount_egp) > 0) {
      const reviewed = await service.rpc('review_appointment_deposit', {
        p_booking_reference: fixture.appointment.booking_reference,
        p_decision: 'approved', p_channel: 'n8n', p_actor_identity: `test:${RUN_TAG}`,
        p_deposit_payment_cycle_id: currentCycleId,
      });
      assert.ifError(reviewed.error);
      assert.equal(reviewed.data?.ok, true, JSON.stringify(reviewed.data));
      const replay = await service.rpc('review_appointment_deposit', {
        p_booking_reference: fixture.appointment.booking_reference,
        p_decision: 'approved', p_channel: 'n8n', p_actor_identity: `test:${RUN_TAG}`,
        p_deposit_payment_cycle_id: currentCycleId,
      });
      assert.ifError(replay.error);
      assert.equal(replay.data?.replayed, true);
      const ledger = await service.from('clinic_finance_entries').select('id,amount')
        .eq('appointment_id', fixture.appointment.id).eq('category', 'appointment_deposit');
      assert.ifError(ledger.error);
      assert.equal(ledger.data.length, 1);
      assert.equal(Number(ledger.data[0].amount), Number(accepted.data.deposit_amount_egp));
    }

    const queue = await service.rpc('claim_appointment_notifications', {
      p_limit: 50, p_appointment_ids: [fixture.appointment.id], p_now: new Date().toISOString(),
    });
    assert.ifError(queue.error);
    const events = queue.data.items.filter((item) => item.type.startsWith('deposit_'));
    assert.ok(events.every((item) => item.deposit_payment_cycle_id === currentCycleId));
  });

  test('approved deposit follows the patient to a replacement as credit; only the shortfall is collected again', async () => {
    const fixture = await createDepositAppointment('paid', { approved: true });
    const originalCycle = fixture.appointment.deposit_payment_cycle_id;
    const paid = Number(fixture.originalQuote.total_deposit_egp);
    assert.ok(paid > 0);
    assert.equal(fixture.disrupted.deposit_payment_state, 'approved');

    const targetQuote = await quote(fixture.replacementDoctor, fixture.services);
    const targetSlot = await slotFor(fixture.replacementDoctor, fixture.services);
    const accepted = await acceptReplacement(fixture, { start: targetSlot.start, targetQuote });
    assert.ifError(accepted.error);
    assert.equal(accepted.data?.ok, true, JSON.stringify(accepted.data));
    const newRequired = Number(targetQuote.total_deposit_egp);
    const expectedApplied = Math.min(paid, newRequired);
    const expectedUnapplied = Math.max(0, paid - newRequired);
    const expectedDue = Math.max(0, newRequired - paid);
    assert.equal(Number(accepted.data.deposit_credit_applied_egp), expectedApplied);
    assert.equal(Number(accepted.data.deposit_unapplied_credit_egp), expectedUnapplied);
    assert.equal(Number(accepted.data.deposit_amount_egp), expectedDue);
    assert.equal(accepted.data.deposit_payment_state, expectedDue > 0 ? 'awaiting_payment' : 'approved');

    const ledgerBefore = await service.from('clinic_finance_entries').select('id,amount')
      .eq('appointment_id', fixture.appointment.id).eq('category', 'appointment_deposit');
    assert.ifError(ledgerBefore.error);
    assert.equal(ledgerBefore.data.length, 1);
    assert.equal(Number(ledgerBefore.data[0].amount), paid);

    if (expectedDue > 0) {
      const currentCycle = accepted.data.deposit_payment_cycle_id;
      const approved = await service.rpc('review_appointment_deposit', {
        p_booking_reference: fixture.appointment.booking_reference,
        p_decision: 'approved', p_channel: 'n8n', p_actor_identity: `test:${RUN_TAG}`,
        p_deposit_payment_cycle_id: currentCycle,
      });
      assert.ifError(approved.error);
      assert.equal(approved.data?.ok, true, JSON.stringify(approved.data));
      const ledgerAfter = await service.from('clinic_finance_entries').select('amount')
        .eq('appointment_id', fixture.appointment.id).eq('category', 'appointment_deposit');
      assert.ifError(ledgerAfter.error);
      assert.equal(ledgerAfter.data.length, 2);
      assert.equal(ledgerAfter.data.reduce((sum, row) => sum + Number(row.amount), 0), paid + expectedDue);
    }

    const selfService = await anon.rpc('self_service_get', { p_token: fixture.token, p_session_token: null });
    assert.ifError(selfService.error);
    assert.equal(selfService.data?.ok, true);
    assert.equal(selfService.data.appointment.doctor_slug, fixture.replacementDoctor);
  });
});

if (!tested) {
  test('deposit schedule disruption integration environment unavailable (hosted projects are never driven)', () => {
    throw new Error('Set SUPABASE_TEST_URL, SUPABASE_TEST_SERVICE_KEY, and SUPABASE_TEST_ANON_KEY to an isolated loopback Supabase stack.');
  });
}
