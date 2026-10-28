// Pure domain logic for reusable patient records (issue #15).
// No React, no network imports - directly runnable under Node 22 test runner.

export type PatientRecord = {
  id: string;
  full_name: string;
  phone: string;
  email: string | null;
  created_at: string;
  updated_at: string;
};

export type PatientCandidateReview = {
  id: string;
  patient_record_id: string;
  candidate_patient_record_id: string;
  status: 'pending' | 'confirmed_match' | 'dismissed_different';
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
};

/**
 * Normalizes phone numbers by stripping non-digits and canonicalizing
 * Egyptian mobile formats (e.g. +20100... -> 0100...).
 */
export function normalizePhone(phone: string): string {
  const digits = (phone || '').replace(/\D/g, '');
  // Treat valid full numbers and partial international prefixes alike so a
  // receptionist can search with either +20… or the local 0… form.
  if (digits.startsWith('20') && digits.length >= 5 && digits.length <= 12) {
    return '0' + digits.slice(2);
  }
  return digits;
}

export function phonesMatch(leftPhone: string, rightPhone: string): boolean {
  const normalizedLeft = normalizePhone(leftPhone);
  return normalizedLeft !== '' && normalizedLeft === normalizePhone(rightPhone);
}

/**
 * Validates booking contact details.
 * Patient records strictly store contact details only:
 * full_name, phone, optional email.
 * No clinical history, diagnoses, treatment plans, or staff notes.
 */
export function validatePatientContact(input: {
  fullName: string;
  phone: string;
  email?: string | null;
}): { valid: boolean; code?: string } {
  if (!input.fullName || input.fullName.trim().length < 2) {
    return { valid: false, code: 'invalid_name' };
  }
  if (!input.phone || input.phone.trim().length < 6) {
    return { valid: false, code: 'invalid_phone' };
  }
  if (input.email && input.email.trim() !== '') {
    if (!/^[^@]+@[^@]+\.[^@]+$/.test(input.email.trim())) {
      return { valid: false, code: 'invalid_email' };
    }
  }
  return { valid: true };
}

/**
 * Checks for ambiguous phone matches against existing patient records.
 *
 * Rules:
 *  - No existing record with matching phone -> isNew: true
 *  - Exactly one matching record with identical name -> isUnambiguous: true
 *  - Matching record with different name, or multiple matching records -> isAmbiguous: true
 *    (ambiguous matches are never auto-merged; they require explicit staff review)
 */
export function isAmbiguousMatch(
  records: PatientRecord[],
  targetPhone: string,
  targetName: string,
): {
  isAmbiguous: boolean;
  isUnambiguous: boolean;
  isNew: boolean;
  matchingRecords: PatientRecord[];
} {
  const matching = records.filter((record) => phonesMatch(record.phone, targetPhone));

  if (matching.length === 0) {
    return { isAmbiguous: false, isUnambiguous: false, isNew: true, matchingRecords: [] };
  }
  if (matching.length === 1) {
    const isNameMatch =
      matching[0].full_name.trim().toLowerCase() === targetName.trim().toLowerCase();
    if (isNameMatch) {
      return { isAmbiguous: false, isUnambiguous: true, isNew: false, matchingRecords: matching };
    }
    return { isAmbiguous: true, isUnambiguous: false, isNew: false, matchingRecords: matching };
  }
  return { isAmbiguous: true, isUnambiguous: false, isNew: false, matchingRecords: matching };
}

/**
 * Categorizes appointments into upcoming and past appointments for a patient.
 */
export function categorizeAppointments<
  T extends { starts_at: string | null; appointment_date: string; status: string }
>(
  appointments: T[],
  referenceInstantIso?: string,
): { upcoming: T[]; past: T[] } {
  const now = referenceInstantIso ? new Date(referenceInstantIso) : new Date();
  const upcoming: T[] = [];
  const past: T[] = [];

  for (const appt of appointments) {
    if (appt.status === 'cancelled' || appt.status === 'completed') {
      past.push(appt);
      continue;
    }
    if (appt.starts_at) {
      const start = new Date(appt.starts_at);
      if (start >= now) {
        upcoming.push(appt);
      } else {
        past.push(appt);
      }
    } else {
      // Legacy appointment without starts_at: compare date against today
      const todayIso = now.toISOString().split('T')[0];
      if (appt.appointment_date >= todayIso) {
        upcoming.push(appt);
      } else {
        past.push(appt);
      }
    }
  }

  return { upcoming, past };
}
