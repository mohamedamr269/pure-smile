// Integration test suite for Issue #48:
// "Detect duplicates and safely reuse Patient Records"
//
// Acceptance criteria covered:
//   - Normalize phone formatting consistently across online and receptionist booking.
//   - Staff see matches before creating a patient and explicitly select the intended existing record when clear.
//   - Online booking reuses only a clear same-identity record; ambiguous/shared phones or differing identity must not auto-merge and should create/follow the candidate-review path.
//   - Anonymous visitors never receive existing patient profile details and never trigger silent merging of distinct people.
//   - Repeated/concurrent booking requests recheck identity on the server and avoid duplicate patient records for a clear same-person match.
//   - Keep operations behind the shared authorized API used by the website and future authenticated agent.
//   - Isolated-Supabase integration coverage for normalized phone variants, clear matches, shared phones, differing names, explicit selection, concurrent requests, and anonymous privacy.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const URL = process.env.SUPABASE_TEST_URL;
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_KEY;
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY;
const DB_URL = process.env.SUPABASE_TEST_DB_URL;
const STAFF_PASSWORD = process.env.SUPABASE_TEST_STAFF_PASSWORD ?? 'test-staff-password-1';

const STACK_HOST = (() => {
  try {
    return new globalThis.URL(URL ?? 'about:blank').hostname;
  } catch {
    return 'invalid';
  }
})();
const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(STACK_HOST);

const supabaseConfigPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/config.toml');
const supabaseConfig = readFileSync(supabaseConfigPath, 'utf8');
const configSectionPort = (section) => {
  const sectionStart = supabaseConfig.indexOf(`[${section}]`);
  if (sectionStart < 0) return null;
  const nextSectionStart = supabaseConfig.indexOf('\n[', sectionStart + section.length + 2);
  const sectionText = supabaseConfig.slice(sectionStart, nextSectionStart < 0 ? undefined : nextSectionStart);
  const port = sectionText?.match(/^port\s*=\s*(\d+)/m)?.[1];
  return port ? Number(port) : null;
};
const supabaseApiPort = configSectionPort('api');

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

const describeHelper = tested ? describe : describe.skip;

describeHelper('duplicate patient detection and safe reuse (issue #48) on isolated Supabase', () => {
  let service;
  let anon;
  let staffClient;
  const DOCTOR = 'dr-mariam-ahmed';
  const DOCTOR2 = 'dr-omar-hassan';
  const SERVICE = 'teeth-cleaning';
  const SERVICE2 = 'cosmetic-dentistry';

  const RUN_TAG = crypto.randomBytes(6).toString('hex');
  const PHONE_PREFIX = `+2012${String(Date.now() % 1_000_000).padStart(6, '0')}`;
  const STORED_PHONE_PREFIX = `0${PHONE_PREFIX.replace(/\D/g, '').slice(2)}`;
  const FIXTURE_PHONE = (n) => `${PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const STORED_FIXTURE_PHONE = (n) => `${STORED_PHONE_PREFIX}${String(n).padStart(2, '0')}`;
  const STAFF_EMAIL = `staff-48-${RUN_TAG}@clinic-test.local`;

  const createdUserIds = [];
  let snapshot = null;
  let targetDay = null;

  const snapshotState = async () => {
    const [services, elig, weekly] = await Promise.all([
      service.from('services').select('slug, duration_minutes, buffer_minutes, price_egp').in('slug', [SERVICE, SERVICE2]),
      service.from('doctor_services').select('*').in('doctor_slug', [DOCTOR, DOCTOR2]),
      service.from('doctor_weekly_hours').select('*').in('doctor_slug', [DOCTOR, DOCTOR2]),
    ]);
    assert.ifError(services.error);
    assert.ifError(elig.error);
    assert.ifError(weekly.error);
    return {
      services: services.data ?? [],
      eligibility: elig.data ?? [],
      weeklyHours: weekly.data ?? [],
    };
  };

  const cleanupOwnedAppointments = async () => {
    for (const prefix of [PHONE_PREFIX, STORED_PHONE_PREFIX]) {
      const { data: owned } = await service.from('appointments').select('id').like('phone', `${prefix}%`);
      const ids = (owned ?? []).map((r) => r.id);
      if (ids.length > 0) {
        await service.from('appointment_access_tokens').delete().in('appointment_id', ids);
      }
      await service.from('appointments').delete().like('phone', `${prefix}%`);
    }
  };

  const cleanupOwnedPatientRecords = async () => {
    await service.from('patient_records').delete().like('phone', `${STORED_PHONE_PREFIX}%`);
  };

  before(async () => {
    service = createClient(URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    anon = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    snapshot = await snapshotState();

    // Ensure staff account exists for authorized staff actions
    const staffUser = await service.auth.admin.createUser({
      email: STAFF_EMAIL,
      password: STAFF_PASSWORD,
      email_confirm: true,
      user_metadata: { role: 'receptionist' },
    });
    assert.ifError(staffUser.error);
    createdUserIds.push(staffUser.data.user.id);

    const staffRoster = await service.from('staff_members').insert({
      user_id: staffUser.data.user.id,
      display_name: `Staff 48 ${RUN_TAG}`,
      role: 'receptionist',
      is_active: true,
    });
    assert.ifError(staffRoster.error);

    staffClient = createClient(URL, ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const signIn = await staffClient.auth.signInWithPassword({
      email: STAFF_EMAIL,
      password: STAFF_PASSWORD,
    });
    assert.ifError(signIn.error);

    // Prepare fixture services with explicit durations, buffers, and an
    // effective price — the pricing migration refuses unpriced bookings.
    await service.from('services').update({ duration_minutes: 30, buffer_minutes: 15, price_egp: 50 }).eq('slug', SERVICE);
    await service.from('services').update({ duration_minutes: 30, buffer_minutes: 15, price_egp: 50 }).eq('slug', SERVICE2);
    for (const pair of [
      { doctor_slug: DOCTOR, service_slug: SERVICE },
      { doctor_slug: DOCTOR, service_slug: SERVICE2 },
      { doctor_slug: DOCTOR2, service_slug: SERVICE },
      { doctor_slug: DOCTOR2, service_slug: SERVICE2 },
    ]) {
      await service.from('doctor_services').upsert(pair, {
        ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug',
      });
    }

    targetDay = addDays(cairoToday(), 7);

    // Weekly hours across doctors for all weekdays to guarantee grid availability
    for (const doctorSlug of [DOCTOR, DOCTOR2]) {
      for (let weekday = 0; weekday < 7; weekday++) {
        await service.from('doctor_weekly_hours').upsert(
          { doctor_slug: doctorSlug, weekday, starts_at_local: '06:00:00', ends_at_local: '23:59:00' },
          { ignoreDuplicates: true, onConflict: 'doctor_slug,weekday,starts_at_local,ends_at_local' },
        );
      }
    }

    await cleanupOwnedAppointments();
    await cleanupOwnedPatientRecords();
  });

  after(async () => {
    await cleanupOwnedAppointments();
    await cleanupOwnedPatientRecords();

    for (const uid of createdUserIds) {
      await service.from('staff_members').delete().eq('user_id', uid);
      await service.auth.admin.deleteUser(uid);
    }

    if (snapshot) {
      // Restore service durations/buffers/prices to pre-test values.
      for (const svcRow of snapshot.services ?? []) {
        await service.from('services')
          .update({
            duration_minutes: svcRow.duration_minutes,
            buffer_minutes: svcRow.buffer_minutes,
            price_egp: svcRow.price_egp,
          })
          .eq('slug', svcRow.slug);
      }

      // Restore doctor_services eligibility: remove rows added by this suite,
      // re-add any that were present before but removed.
      const priorEligKeys = new Set(
        (snapshot.eligibility ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`),
      );
      const { data: currentElig } = await service
        .from('doctor_services')
        .select('doctor_slug, service_slug')
        .in('doctor_slug', [DOCTOR, DOCTOR2]);
      for (const row of currentElig ?? []) {
        const key = `${row.doctor_slug}|${row.service_slug}`;
        if (!priorEligKeys.has(key)) {
          await service.from('doctor_services').delete()
            .match({ doctor_slug: row.doctor_slug, service_slug: row.service_slug });
        }
      }
      const currentEligKeys = new Set((currentElig ?? []).map((r) => `${r.doctor_slug}|${r.service_slug}`));
      for (const row of snapshot.eligibility ?? []) {
        const key = `${row.doctor_slug}|${row.service_slug}`;
        if (!currentEligKeys.has(key)) {
          await service.from('doctor_services').upsert(row, { ignoreDuplicates: true, onConflict: 'doctor_slug,service_slug' });
        }
      }

      // Restore weekly hours: remove rows added by this suite, re-add any removed.
      const priorHourIds = new Set((snapshot.weeklyHours ?? []).map((r) => r.id));
      const { data: currentHours } = await service
        .from('doctor_weekly_hours')
        .select('id')
        .in('doctor_slug', [DOCTOR, DOCTOR2]);
      const toDelete = (currentHours ?? []).map((r) => r.id).filter((id) => !priorHourIds.has(id));
      if (toDelete.length > 0) {
        await service.from('doctor_weekly_hours').delete().in('id', toDelete);
      }
      const currentHourIds = new Set((currentHours ?? []).map((r) => r.id));
      const toRestore = (snapshot.weeklyHours ?? []).filter((r) => !currentHourIds.has(r.id));
      for (const row of toRestore) {
        const { id: _id, ...rest } = row;
        await service.from('doctor_weekly_hours').insert(rest);
      }
    }
  });

  // -------------------------------------------------------------------------
  // 1. Normalized phone variants consistency
  // -------------------------------------------------------------------------
  test('normalize phone formatting consistently across storage and search', async () => {
    const rawVariant = `+20 12 ${PHONE_PREFIX.slice(5, 7)} ${PHONE_PREFIX.slice(7)} 01`;
    const canonicalStored = STORED_FIXTURE_PHONE(1);

    // Direct insert with spaced +20 international format
    const inserted = await service.from('patient_records').insert({
      full_name: `Patient PhoneVar ${RUN_TAG}`,
      phone: rawVariant,
      email: `phonevar-${RUN_TAG}@example.com`,
    }).select('*').single();
    assert.ifError(inserted.error);

    // Storage trigger canonicalizes to Egyptian national form 01...
    assert.equal(inserted.data.phone, canonicalStored, 'stored phone is canonicalized to 01... format by trigger');

    // Search via authorized RPC search_patient_records works for all equivalent forms
    const searchVariants = [
      rawVariant,
      canonicalStored,
      `012-${PHONE_PREFIX.slice(5)}-01`,
      `2012${PHONE_PREFIX.slice(5)}01`,
    ];
    for (const query of searchVariants) {
      const searchRes = await staffClient.rpc('search_patient_records', { p_query: query });
      assert.ifError(searchRes.error);
      assert.ok(searchRes.data.some((p) => p.id === inserted.data.id), `query "${query}" must find patient record`);
    }
  });

  // -------------------------------------------------------------------------
  // 2. Clear same-identity match reuse (online booking)
  // -------------------------------------------------------------------------
  test('online booking reuses existing record for clear same-identity match without duplicating', async () => {
    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    assert.ifError(slots.error);
    assert.ok(slots.data.slots.length >= 6, 'at least 6 slots available');

    const patientName = `Layla Mourad ${RUN_TAG}`;
    const internationalPhone = FIXTURE_PHONE(10); // +2012...10
    const localPhone = STORED_FIXTURE_PHONE(10); // 012...10

    // Booking 1: booked with international format (+20...)
    const booking1 = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: slots.data.slots[0].start,
      p_full_name: patientName,
      p_phone: internationalPhone,
      p_email: `layla-${RUN_TAG}@example.com`,
    });
    assert.ifError(booking1.error);
    assert.equal(booking1.data.ok, true);

    const appt1 = await service.from('appointments').select('id, patient_record_id').eq('id', booking1.data.id).single();
    assert.ifError(appt1.error);
    const initialPatientId = appt1.data.patient_record_id;
    assert.ok(initialPatientId, 'first appointment is linked to a patient record');

    // Booking 2: same patient books another visit on disjoint slot with local format (01...)
    // Service duration + buffer is 45 min (3 slots), so slot[4] (60 min ahead) is completely disjoint.
    const booking2 = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: slots.data.slots[4].start,
      p_full_name: `  ${patientName.toLowerCase()}  `, // case-insensitive and whitespace trimmed
      p_phone: localPhone,
      p_email: null,
    });
    assert.ifError(booking2.error);
    assert.equal(booking2.data.ok, true);

    const appt2 = await service.from('appointments').select('id, patient_record_id').eq('id', booking2.data.id).single();
    assert.ifError(appt2.error);
    assert.equal(appt2.data.patient_record_id, initialPatientId, 'second appointment reuses the existing patient record');

    // Exactly one patient record exists for this phone
    const patientRows = await service.from('patient_records').select('id').eq('phone', localPhone);
    assert.ifError(patientRows.error);
    assert.equal(patientRows.data.length, 1, 'no duplicate patient record was created');

    // No pending candidate review row exists because the match was completely clear
    const reviews = await service.from('patient_candidate_reviews').select('id').eq('patient_record_id', initialPatientId);
    assert.ifError(reviews.error);
    assert.equal(reviews.data.length, 0, 'no candidate reviews for a clear match');
  });

  // -------------------------------------------------------------------------
  // 3. Shared phones & differing names (candidate-review path, never auto-merge)
  // -------------------------------------------------------------------------
  test('online booking on shared phone with differing name creates separate record and pending review', async () => {
    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE2, p_day: targetDay });
    assert.ifError(slots.error);
    assert.ok(slots.data.slots.length >= 2, 'slots available');

    const sharedPhone = FIXTURE_PHONE(20);
    const storedSharedPhone = STORED_FIXTURE_PHONE(20);
    const primaryName = `Ahmed El-Gendy ${RUN_TAG}`;
    const secondaryName = `Salma El-Gendy ${RUN_TAG}`;

    // Seed primary record via first booking
    const primaryBooking = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE2],
      p_start: slots.data.slots[0].start,
      p_full_name: primaryName,
      p_phone: sharedPhone,
    });
    assert.ifError(primaryBooking.error);
    assert.equal(primaryBooking.data.ok, true);

    const primaryAppt = await service.from('appointments').select('patient_record_id').eq('id', primaryBooking.data.id).single();
    const primaryPatientId = primaryAppt.data.patient_record_id;

    // Second booking: family member sharing same phone but differing name
    const secondaryBooking = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR2,
      p_services: [SERVICE2],
      p_start: slots.data.slots[0].start, // disjoint doctor
      p_full_name: secondaryName,
      p_phone: sharedPhone,
    });
    assert.ifError(secondaryBooking.error);
    assert.equal(secondaryBooking.data.ok, true);

    const secondaryAppt = await service.from('appointments').select('patient_record_id').eq('id', secondaryBooking.data.id).single();
    const secondaryPatientId = secondaryAppt.data.patient_record_id;

    // Verified: NOT auto-merged! Two distinct records exist.
    assert.notEqual(secondaryPatientId, primaryPatientId, 'differing identity on shared phone must NOT auto-merge');

    const bothPatients = await service.from('patient_records').select('id, full_name, phone').eq('phone', storedSharedPhone);
    assert.ifError(bothPatients.error);
    assert.equal(bothPatients.data.length, 2, 'two distinct patient records exist for the shared phone');

    // Verified: Pending candidate review created for receptionist review
    const review = await service.from('patient_candidate_reviews')
      .select('id, status, patient_record_id, candidate_patient_record_id')
      .eq('patient_record_id', secondaryPatientId)
      .eq('candidate_patient_record_id', primaryPatientId)
      .single();
    assert.ifError(review.error);
    assert.equal(review.data.status, 'pending', 'candidate review is pending for staff');

    // Receptionist review resolution: staff can dismiss as different person
    const dismissRes = await staffClient.rpc('resolve_patient_candidate_review', {
      p_review_id: review.data.id,
      p_resolution: 'dismissed_different',
    });
    assert.ifError(dismissRes.error);
    assert.equal(dismissRes.data.ok, true);

    const afterDismiss = await service.from('patient_candidate_reviews').select('status').eq('id', review.data.id).single();
    assert.equal(afterDismiss.data.status, 'dismissed_different');

    // Both patient records remain separate after dismissal
    const patientsStillSeparate = await service.from('patient_records').select('id').eq('phone', storedSharedPhone);
    assert.equal(patientsStillSeparate.data.length, 2, 'dismissed review keeps distinct patient records');
  });

  // -------------------------------------------------------------------------
  // 4. Multiple pre-existing records sharing a phone
  // -------------------------------------------------------------------------
  test('online booking with multiple pre-existing phone matches surfaces reviews for all without merging', async () => {
    const multiPhone = FIXTURE_PHONE(30);
    const storedMultiPhone = STORED_FIXTURE_PHONE(30);

    // Create 2 pre-existing records directly
    const p1 = await service.from('patient_records').insert({
      full_name: `Family Member One ${RUN_TAG}`,
      phone: multiPhone,
    }).select('id').single();
    const p2 = await service.from('patient_records').insert({
      full_name: `Family Member Two ${RUN_TAG}`,
      phone: multiPhone,
    }).select('id').single();
    assert.ifError(p1.error);
    assert.ifError(p2.error);

    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    const slotStart = slots.data.slots[1].start;

    // Third person books online with same phone
    const booking = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: slotStart,
      p_full_name: `Family Member Three ${RUN_TAG}`,
      p_phone: multiPhone,
    });
    assert.ifError(booking.error);
    assert.equal(booking.data.ok, true);

    const appt = await service.from('appointments').select('patient_record_id').eq('id', booking.data.id).single();
    const newRecordId = appt.data.patient_record_id;

    assert.notEqual(newRecordId, p1.data.id);
    assert.notEqual(newRecordId, p2.data.id);

    // Candidate reviews must exist linking newRecordId to BOTH p1 and p2
    const reviews = await service.from('patient_candidate_reviews')
      .select('candidate_patient_record_id, status')
      .eq('patient_record_id', newRecordId);
    assert.ifError(reviews.error);
    assert.equal(reviews.data.length, 2, 'reviews surfaced for both existing matches');
    assert.ok(reviews.data.every((r) => r.status === 'pending'));

    const candidateIds = reviews.data.map((r) => r.candidate_patient_record_id);
    assert.ok(candidateIds.includes(p1.data.id));
    assert.ok(candidateIds.includes(p2.data.id));
  });

  // -------------------------------------------------------------------------
  // 5. Explicit staff selection
  // -------------------------------------------------------------------------
  test('staff explicit selection reuses existing patient record', async () => {
    const explicitPhone = FIXTURE_PHONE(40);
    const existing = await service.from('patient_records').insert({
      full_name: `Explicit Patient ${RUN_TAG}`,
      phone: explicitPhone,
    }).select('id').single();
    assert.ifError(existing.error);

    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    const start = slots.data.slots[0].start;

    // Typed details must never silently reuse a clear match; staff must
    // select the existing record in the UI and pass its ID to the RPC.
    const unselected = await staffClient.rpc('staff_create_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: start,
      p_patient_record_id: null,
      p_full_name: `Explicit Patient ${RUN_TAG}`,
      p_phone: explicitPhone,
    });
    assert.ifError(unselected.error);
    assert.equal(unselected.data.ok, false);
    assert.equal(unselected.data.code, 'patient_selection_required');

    // Staff booking explicitly providing p_patient_record_id
    const staffBooking = await staffClient.rpc('staff_create_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: start,
      p_patient_record_id: existing.data.id,
    });
    assert.ifError(staffBooking.error);
    assert.equal(staffBooking.data.ok, true);

    const appt = await service.from('appointments').select('patient_record_id').eq('id', staffBooking.data.id).single();
    assert.equal(appt.data.patient_record_id, existing.data.id, 'appointment links directly to selected patient record');
  });

  test('staff patient-profile creation blocks duplicate phone or email contacts atomically', async () => {
    const phone = FIXTURE_PHONE(41);
    const localPhone = STORED_FIXTURE_PHONE(41);
    const name = `Concurrent Profile ${RUN_TAG}`;

    const [first, second] = await Promise.all([
      staffClient.rpc('staff_create_patient_record', {
        p_full_name: name,
        p_phone: phone,
        p_email: null,
      }),
      staffClient.rpc('staff_create_patient_record', {
        p_full_name: ` ${name.toLowerCase()} `,
        p_phone: localPhone,
        p_email: null,
      }),
    ]);
    assert.ifError(first.error);
    assert.ifError(second.error);
    assert.deepEqual([first.data.ok, second.data.ok].sort(), [false, true]);
    const selection = first.data.ok ? second.data : first.data;
    const created = first.data.ok ? first.data : second.data;
    assert.equal(selection.code, 'duplicate_contact');
    assert.equal(selection.matches[0].id, created.record.id);

    const records = await service.from('patient_records').select('id').eq('phone', localPhone);
    assert.ifError(records.error);
    assert.equal(records.data.length, 1, 'concurrent matching profile requests create only one record');

    const legacyDuplicates = await Promise.all([2, 3].map((n) => service.from('patient_records').insert({
      full_name: `Legacy Shared Phone ${n} ${RUN_TAG}`,
      phone: localPhone,
      email: `legacy-shared-${n}-${RUN_TAG}@clinic-test.local`,
    }).select('id').single()));
    for (const duplicate of legacyDuplicates) assert.ifError(duplicate.error);

    const blockedPhoneDuplicate = await staffClient.rpc('staff_create_patient_record', {
      p_full_name: `New Person Same Phone ${RUN_TAG}`,
      p_phone: phone,
      p_email: `new-phone-${RUN_TAG}@clinic-test.local`,
    });
    assert.ifError(blockedPhoneDuplicate.error);
    assert.equal(blockedPhoneDuplicate.data.ok, false, 'any existing normalized phone blocks direct profile creation');
    assert.equal(blockedPhoneDuplicate.data.code, 'duplicate_contact');
    assert.equal(blockedPhoneDuplicate.data.matches.length, 3, 'all existing records sharing the phone are returned for explicit selection');
    const phoneRows = await service.from('patient_records').select('id').eq('phone', localPhone);
    assert.ifError(phoneRows.error);
    assert.equal(phoneRows.data.length, 3, 'a blocked phone duplicate does not create another patient record');

    const sharedEmail = `Shared-Email-${RUN_TAG}@clinic-test.local`;
    const emailOwner = await staffClient.rpc('staff_create_patient_record', {
      p_full_name: `Email Owner ${RUN_TAG}`,
      p_phone: FIXTURE_PHONE(42),
      p_email: sharedEmail,
    });
    assert.ifError(emailOwner.error);
    assert.equal(emailOwner.data.ok, true);
    const blockedEmailDuplicate = await staffClient.rpc('staff_create_patient_record', {
      p_full_name: `New Person Same Email ${RUN_TAG}`,
      p_phone: FIXTURE_PHONE(43),
      p_email: sharedEmail.toLowerCase(),
    });
    assert.ifError(blockedEmailDuplicate.error);
    assert.equal(blockedEmailDuplicate.data.ok, false, 'a case-insensitive email match also blocks direct profile creation');
    assert.equal(blockedEmailDuplicate.data.code, 'duplicate_contact');
    assert.equal(blockedEmailDuplicate.data.matches[0].id, emailOwner.data.record.id);
    const emailRows = await service.from('patient_records').select('id').ilike('email', sharedEmail);
    assert.ifError(emailRows.error);
    assert.equal(emailRows.data.length, 1, 'a blocked email duplicate does not create another patient record');

    const raceEmail = `profile-race-${RUN_TAG}@clinic-test.local`;
    const [raceOne, raceTwo] = await Promise.all([44, 45].map((n) => staffClient.rpc('staff_create_patient_record', {
      p_full_name: `Email Race ${n} ${RUN_TAG}`,
      p_phone: FIXTURE_PHONE(n),
      p_email: raceEmail,
    })));
    assert.ifError(raceOne.error);
    assert.ifError(raceTwo.error);
    assert.deepEqual([raceOne.data.ok, raceTwo.data.ok].sort(), [false, true], 'email advisory locking prevents concurrent duplicate profiles');
    const raceCreated = raceOne.data.ok ? raceOne.data : raceTwo.data;
    const raceBlocked = raceOne.data.ok ? raceTwo.data : raceOne.data;
    assert.equal(raceBlocked.code, 'duplicate_contact');
    assert.equal(raceBlocked.matches[0].id, raceCreated.record.id);
    const racedRows = await service.from('patient_records').select('id').ilike('email', raceEmail);
    assert.ifError(racedRows.error);
    assert.equal(racedRows.data.length, 1, 'simultaneous requests sharing an email produce exactly one record');
  });

  // -------------------------------------------------------------------------
  // 6. Concurrent booking requests recheck identity under lock
  // -------------------------------------------------------------------------
  test('concurrent booking requests recheck identity and avoid duplicate patient records', async () => {
    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    assert.ifError(slots.error);
    assert.ok(slots.data.slots.length >= 6, 'at least 6 slots available');

    const concurrentPhone = FIXTURE_PHONE(50);
    const storedConcurrentPhone = STORED_FIXTURE_PHONE(50);
    const patientName = `Concurrent Patient ${RUN_TAG}`;

    // Two bookings sent simultaneously for the SAME patient at TWO DISJOINT slots (0 and 4)
    const slotA = slots.data.slots[0].start;
    const slotB = slots.data.slots[4].start;

    const [res1, res2] = await Promise.all([
      anon.rpc('book_appointment', {
        p_doctor: DOCTOR,
        p_services: [SERVICE],
        p_start: slotA,
        p_full_name: patientName,
        p_phone: concurrentPhone,
      }),
      anon.rpc('book_appointment', {
        p_doctor: DOCTOR,
        p_services: [SERVICE],
        p_start: slotB,
        p_full_name: patientName,
        p_phone: concurrentPhone,
      }),
    ]);

    assert.ifError(res1.error);
    assert.ifError(res2.error);
    assert.equal(res1.data.ok, true, 'booking 1 succeeds');
    assert.equal(res2.data.ok, true, 'booking 2 succeeds');

    const appts = await service.from('appointments')
      .select('id, patient_record_id')
      .in('id', [res1.data.id, res2.data.id]);
    assert.ifError(appts.error);
    assert.equal(appts.data.length, 2);

    // Both appointments linked to the EXACT same patient record!
    assert.equal(appts.data[0].patient_record_id, appts.data[1].patient_record_id, 'both concurrent bookings share the same patient record');

    // Exactly one patient record exists in the database
    const patientRows = await service.from('patient_records').select('id').eq('phone', storedConcurrentPhone);
    assert.ifError(patientRows.error);
    assert.equal(patientRows.data.length, 1, 'only one patient record was created under concurrency');
  });

  // -------------------------------------------------------------------------
  // 7. Anonymous privacy guarantees
  // -------------------------------------------------------------------------
  test('anonymous visitors never receive patient profiles or candidate reviews and cannot trigger silent merges', async () => {
    const privacyPhone = FIXTURE_PHONE(60);
    const seeded = await service.from('patient_records').insert({
      full_name: `Privacy Patient ${RUN_TAG}`,
      phone: privacyPhone,
      email: `secret-${RUN_TAG}@private.clinic`,
    }).select('*').single();
    assert.ifError(seeded.error);

    // 1. Anonymous direct read on patient_records is denied by RLS
    const anonPatientRead = await anon.from('patient_records').select('*').eq('id', seeded.data.id);
    assert.ok(anonPatientRead.error || anonPatientRead.data.length === 0, 'anonymous caller cannot read patient_records');

    // 2. Anonymous read on patient_candidate_reviews is denied by RLS
    const anonReviewRead = await anon.from('patient_candidate_reviews').select('*');
    assert.ok(anonReviewRead.error || anonReviewRead.data.length === 0, 'anonymous caller cannot read candidate reviews');

    // 3. Anonymous booking returns only public confirmation fields
    const slots = await anon.rpc('available_slots', { p_doctor: DOCTOR, p_service: SERVICE, p_day: targetDay });
    const bookingRes = await anon.rpc('book_appointment', {
      p_doctor: DOCTOR,
      p_services: [SERVICE],
      p_start: slots.data.slots[0].start,
      p_full_name: `Privacy Patient ${RUN_TAG}`,
      p_phone: privacyPhone,
    });
    assert.ifError(bookingRes.error);
    assert.equal(bookingRes.data.ok, true);

    const keys = Object.keys(bookingRes.data);
    assert.ok(!keys.includes('patient_record_id'), 'patient_record_id is never leaked in anonymous response');
    assert.ok(!keys.includes('patient_code'), 'patient_code is never leaked in anonymous response');
    assert.ok(!keys.includes('email'), 'existing patient email is never leaked to anonymous visitor');
  });
});

if (!tested) {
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
