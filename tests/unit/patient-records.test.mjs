import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePhone,
  phonesMatch,
  emailsMatch,
  findClearPatientMatch,
  validatePatientContact,
  isAmbiguousMatch,
  categorizeAppointments,
  normalizeReadableIdQuery,
  isPatientIdCandidate,
  isBookingReferenceCandidate,
  appointmentMatchesContactQuery,
} from '../../src/lib/patientRecords.ts';

describe('patient records unit tests (issue #15)', () => {
  describe('contact details validation (booking details only; no clinical fields)', () => {
    test('valid contact details pass validation', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '+20 100 123 4567',
        email: 'nour@example.com',
      });
      assert.equal(res.valid, true);
    });

    test('valid without optional email', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '01001234567',
      });
      assert.equal(res.valid, true);
    });

    test('email matching ignores case and surrounding whitespace but not empty values', () => {
      assert.equal(emailsMatch(' Patient@Example.com ', 'patient@example.COM'), true);
      assert.equal(emailsMatch(null, ''), false);
      assert.equal(emailsMatch('one@example.com', 'two@example.com'), false);
    });

    test('rejects full names shorter than 2 characters', () => {
      const res = validatePatientContact({
        fullName: 'N',
        phone: '01001234567',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_name');
    });

    test('rejects phone numbers shorter than 6 characters', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '123',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_phone');
    });

    test('rejects placeholder, repeated-digit, and non-phone values while accepting formatted real-length numbers', () => {
      for (const phone of ['12345', '0000000000', 'abcdefghij', "' OR 1=1 --"]) {
        const res = validatePatientContact({ fullName: 'Nour El-Sherif', phone });
        assert.equal(res.valid, false, `${phone} must be rejected`);
        assert.equal(res.code, 'invalid_phone');
      }
      assert.equal(validatePatientContact({ fullName: 'Nour El-Sherif', phone: '+20 (100) 123-4567' }).valid, true);
    });

    test('rejects invalid email formats', () => {
      const res = validatePatientContact({
        fullName: 'Nour El-Sherif',
        phone: '01001234567',
        email: 'not-an-email',
      });
      assert.equal(res.valid, false);
      assert.equal(res.code, 'invalid_email');
    });

    test('rejects malformed domains and accepts optional empty email', () => {
      for (const email of ['x@localhost', 'x@-bad.example', 'x@example..com', 'x..y@example.com']) {
        assert.equal(validatePatientContact({ fullName: 'Nour El-Sherif', phone: '01001234567', email }).code, 'invalid_email');
      }
      assert.equal(validatePatientContact({ fullName: 'Nour El-Sherif', phone: '01001234567', email: '' }).valid, true);
    });

    test('scope boundary: patient record shape contains booking contact details only', () => {
      const contactKeys = ['fullName', 'phone', 'email'];
      const record = {
        fullName: 'Ahmed Hassan',
        phone: '+201001234567',
        email: 'ahmed@example.com',
      };
      // Clinical history, diagnoses, treatment plans, and notes are not part of patient records
      assert.deepEqual(Object.keys(record).sort(), contactKeys.sort());
      assert.equal('diagnosis' in record, false);
      assert.equal('clinical_history' in record, false);
      assert.equal('treatment_plan' in record, false);
      assert.equal('notes' in record, false);
    });
  });

  describe('duplicate patient detection and safe reuse unit tests (issue #48)', () => {
    test('normalizes diverse Egyptian phone number representations to canonical format', () => {
      const canonical = '01012345678';
      const variants = [
        '+20 10 1234 5678',
        '+201012345678',
        '201012345678',
        '010-1234-5678',
        '010 1234 5678',
        '+20 (10) 1234-5678',
        '01012345678',
      ];
      for (const variant of variants) {
        assert.equal(
          normalizePhone(variant),
          canonical,
          `variant ${variant} must normalize to canonical ${canonical}`,
        );
      }
      for (let i = 0; i < variants.length; i++) {
        for (let j = 0; j < variants.length; j++) {
          assert.equal(
            phonesMatch(variants[i], variants[j]),
            true,
            `${variants[i]} and ${variants[j]} must match as identical identities`,
          );
        }
      }
    });

    test('isAmbiguousMatch identifies clear same-person matches across phone variants', () => {
      const records = [
        {
          id: 'p-1',
          full_name: 'Layla Mourad',
          phone: '+20 10 1234 5678',
          email: 'layla@example.com',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ];
      const match1 = isAmbiguousMatch(records, '01012345678', 'Layla Mourad');
      assert.equal(match1.isUnambiguous, true);
      assert.equal(match1.isAmbiguous, false);
      assert.equal(match1.isNew, false);

      const match2 = isAmbiguousMatch(records, '201012345678', 'layla mourad');
      assert.equal(match2.isUnambiguous, true);

      // Differing name with matching phone variant -> ambiguous
      const match3 = isAmbiguousMatch(records, '010-1234-5678', 'Farid Al-Atrash');
      assert.equal(match3.isAmbiguous, true);
      assert.equal(match3.isUnambiguous, false);
    });

    test('clear reuse requires one normalized-phone match and the same name', () => {
      const first = {
        id: 'p-1',
        full_name: 'Layla Mourad',
        phone: '+20 10 1234 5678',
        email: 'layla@example.com',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      };
      assert.equal(findClearPatientMatch([first], '01012345678', ' layla mourad '), first);
      assert.equal(findClearPatientMatch([first], '01012345678', 'Someone Else'), null);
      assert.equal(findClearPatientMatch([first, { ...first, id: 'p-2' }], '01012345678', 'Layla Mourad'), null);
    });
  });

  describe('phone normalization', () => {
    test('strips non-digits and canonicalizes Egyptian numbers', () => {
      assert.equal(normalizePhone('+20 100 123 4567'), '01001234567');
      assert.equal(normalizePhone('0100-123-4567'), '01001234567');
      assert.equal(normalizePhone('+20 100 123 4567'), normalizePhone('01001234567'));
      assert.equal(phonesMatch('+20 100 123 4567', '01001234567'), true);
      assert.equal(phonesMatch('01001234567', '+20 100 123 4567'), true);
      assert.equal(phonesMatch('', ''), false, 'empty phone values never count as a match');
      assert.equal(normalizePhone('+20 100'), '0100', 'partial international prefixes normalize for phone search');
      assert.equal(normalizePhone('(0100) 123 4567'), '01001234567');
      assert.equal(normalizePhone(''), '');
    });
  });

  describe('ambiguous match detection and resolution logic', () => {
    const existingPatients = [
      {
        id: 'patient-1',
        full_name: 'Mona Zaki',
        phone: '+20 100 555 1234',
        email: 'mona@example.com',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'patient-2',
        full_name: 'Ahmed Helmy',
        phone: '+20 100 555 9999',
        email: 'ahmed@example.com',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    test('no phone match -> identified as new patient', () => {
      const result = isAmbiguousMatch(existingPatients, '+20 100 000 0000', 'New Patient');
      assert.equal(result.isNew, true);
      assert.equal(result.isAmbiguous, false);
      assert.equal(result.isUnambiguous, false);
      assert.equal(result.matchingRecords.length, 0);
    });

    test('phone matches and name matches -> unambiguous match', () => {
      const result = isAmbiguousMatch(existingPatients, '01005551234', 'Mona Zaki');
      assert.equal(result.isNew, false);
      assert.equal(result.isAmbiguous, false);
      assert.equal(result.isUnambiguous, true);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].id, 'patient-1');
    });

    test('phone matches but name is different -> ambiguous match (requires explicit selection, never auto-merged)', () => {
      const result = isAmbiguousMatch(existingPatients, '+20 100 555 1234', 'Youssef Chahine');
      assert.equal(result.isNew, false);
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.isUnambiguous, false);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].full_name, 'Mona Zaki');
    });

    test('equivalent local and +20 phone formats still surface an ambiguous candidate', () => {
      const result = isAmbiguousMatch(existingPatients, '01005551234', 'Different Person');
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.matchingRecords.length, 1);
      assert.equal(result.matchingRecords[0].phone, '+20 100 555 1234');
    });

    test('multiple records share the phone -> ambiguous match (never auto-merged)', () => {
      const withSharedPhone = [
        ...existingPatients,
        {
          id: 'patient-3',
          full_name: 'Salma Helmy',
          phone: '+20 100 555 9999', // Same phone as Ahmed Helmy
          email: 'salma@example.com',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ];
      const result = isAmbiguousMatch(withSharedPhone, '+20 100 555 9999', 'Ahmed Helmy');
      assert.equal(result.isAmbiguous, true);
      assert.equal(result.matchingRecords.length, 2);
    });
  });

  describe('appointment categorization (upcoming vs past)', () => {
    const referenceNow = '2026-10-28T12:00:00Z';

    test('categorizes future confirmed appointments as upcoming', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-28T14:00:00Z',
          appointment_date: '2026-10-28',
          status: 'confirmed',
        },
        {
          id: '2',
          starts_at: '2026-10-29T10:00:00Z',
          appointment_date: '2026-10-29',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 2);
      assert.equal(past.length, 0);
    });

    test('categorizes past starts_at as past', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-28T09:00:00Z',
          appointment_date: '2026-10-28',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 0);
      assert.equal(past.length, 1);
    });

    test('categorizes completed or cancelled appointments as past even if in future', () => {
      const appts = [
        {
          id: '1',
          starts_at: '2026-10-30T10:00:00Z',
          appointment_date: '2026-10-30',
          status: 'cancelled',
        },
        {
          id: '2',
          starts_at: '2026-10-30T12:00:00Z',
          appointment_date: '2026-10-30',
          status: 'completed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 0);
      assert.equal(past.length, 2);
    });

    test('handles legacy appointments without starts_at using appointment_date', () => {
      const appts = [
        {
          id: '1',
          starts_at: null,
          appointment_date: '2026-10-30',
          status: 'confirmed',
        },
        {
          id: '2',
          starts_at: null,
          appointment_date: '2026-10-20',
          status: 'confirmed',
        },
      ];
      const { upcoming, past } = categorizeAppointments(appts, referenceNow);
      assert.equal(upcoming.length, 1);
      assert.equal(upcoming[0].id, '1');
      assert.equal(past.length, 1);
      assert.equal(past[0].id, '2');
    });
  });

  describe('readable patient IDs (issue #25)', () => {
    test('query cleaning strips separators and uppercases for readable-ID matching', () => {
      assert.equal(normalizeReadableIdQuery('p-7kq 2xh'), 'P7KQ2XH');
      assert.equal(normalizeReadableIdQuery('7kq2xh'), '7KQ2XH');
      assert.equal(normalizeReadableIdQuery(''), '');
    });

    test('patient-ID candidate detection keeps phone and name fragments out', () => {
      assert.equal(isPatientIdCandidate('P7KQ2X'), true, 'explicit P prefix is a patient-ID query');
      assert.equal(isPatientIdCandidate('p 7kq'), true, 'lowercase/separated P prefix normalizes');
      assert.equal(isPatientIdCandidate('7KQ2XH'), true, 'letters+digits mix without prefix still matches');
      assert.equal(isPatientIdCandidate('01001234'), false, 'digit-only fragments stay phone searches');
      assert.equal(isPatientIdCandidate('Ahmed Helmy'), false, 'letter-only fragments stay name searches');
      assert.equal(isPatientIdCandidate('P'), false, 'a lone P is too broad to be a live patient-ID search');
      assert.equal(isPatientIdCandidate(''), false);
    });
  });

  describe('readable booking references (issue #26)', () => {
    test('candidate detection covers live partial reference fragments', () => {
      assert.equal(isBookingReferenceCandidate('7KQ2XH3M'), true);
      assert.equal(isBookingReferenceCandidate('7kq2'), true, 'lowercase and short fragments stay live-searchable');
      assert.equal(isBookingReferenceCandidate(''), false);
      assert.equal(isBookingReferenceCandidate('7KQ2XH3M1234'), false, 'longer than the fixed reference length is not a reference');
    });

    test('roster filter matches partial booking references case-insensitively', () => {
      const appointment = {
        full_name: 'Mona Zaki',
        phone: '01005551234',
        email: 'mona@example.com',
        booking_reference: '7KQ2XH3M',
      };
      assert.equal(appointmentMatchesContactQuery(appointment, '7kq2'), true);
      assert.equal(appointmentMatchesContactQuery(appointment, 'H3M'), true);
      assert.equal(appointmentMatchesContactQuery(appointment, 'ZZZZ'), false);
    });
  });

  describe('appointment roster filter (issue #26; name/phone/email preserved)', () => {
    const appointment = {
      full_name: 'Mona Zaki',
      phone: '+20 100 555 1234',
      email: 'Mona@Example.com',
      booking_reference: '7KQ2XH3M',
    };

    test('empty query matches everything', () => {
      assert.equal(appointmentMatchesContactQuery(appointment, ''), true);
      assert.equal(appointmentMatchesContactQuery(appointment, '   '), true);
    });

    test('name, raw, and normalized phone fragments match', () => {
      assert.equal(appointmentMatchesContactQuery(appointment, 'mona'), true);
      assert.equal(appointmentMatchesContactQuery(appointment, 'zaki m'), false);
      assert.equal(appointmentMatchesContactQuery(appointment, '0100 555'), true, 'normalized phone containment');
      assert.equal(appointmentMatchesContactQuery(appointment, '+20 100 555 1234'), true, 'raw phone containment');
    });

    test('e-mail fragments match', () => {
      assert.equal(appointmentMatchesContactQuery(appointment, 'mona@example.com'), true);
      assert.equal(appointmentMatchesContactQuery(appointment, '@example'), true);
    });

    test('appointments without a booking reference still filter by contact fields', () => {
      const legacy = { full_name: 'Mona Zaki', phone: '01005551234', email: null, booking_reference: null };
      assert.equal(appointmentMatchesContactQuery(legacy, 'mona'), true);
      assert.equal(appointmentMatchesContactQuery(legacy, '7KQ'), false);
    });
  });
});
