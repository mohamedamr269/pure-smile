// Pure domain logic for reusable patient records (issue #15).
// No React, no network imports - directly runnable under Node 22 test runner.

export type PatientRecord = {
  id: string;
  /** Staff-facing readable Patient ID, e.g. "P7KQ2X" (issue #25). */
  patient_code: string;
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

/** Emails identify one contact for staff profile creation, regardless of case or surrounding whitespace. */
export function emailsMatch(leftEmail: string | null | undefined, rightEmail: string | null | undefined): boolean {
  const normalizedLeft = (leftEmail ?? '').trim().toLowerCase();
  return normalizedLeft !== '' && normalizedLeft === (rightEmail ?? '').trim().toLowerCase();
}

export function isPlausiblePhone(phone: string): boolean {
  const value = (phone ?? '').trim();
  const digits = value.replace(/\D/g, '');
  return /^\+?[0-9][0-9\s().-]*$/.test(value)
    && digits.length >= 10
    && digits.length <= 15
    && !/^([0-9])\1+$/.test(digits);
}

export function isValidEmail(email: string): boolean {
  return /^(?:[A-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)(?:\.(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?))+$/i.test(email.trim());
}

/** Return the sole phone-and-name match that staff may explicitly reuse. */
export function findClearPatientMatch(
  records: PatientRecord[],
  phone: string,
  fullName: string,
): PatientRecord | null {
  const matching = records.filter((record) => phonesMatch(record.phone, phone));
  if (matching.length !== 1) return null;
  return matching[0].full_name.trim().toLowerCase() === fullName.trim().toLowerCase()
    ? matching[0]
    : null;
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
  if (!isPlausiblePhone(input.phone)) {
    return { valid: false, code: 'invalid_phone' };
  }
  if (input.email && input.email.trim() !== '') {
    if (!isValidEmail(input.email)) {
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

// --- Readable identifier helpers (issues #25/#26) ---------------------------
//
// Patient IDs ("P7KQ2X") and booking references ("7KQ2XH3M") are generated
// server-side from an alphabet without visually ambiguous characters
// (no O/0, I/1/L). These pure helpers only classify staff search input so
// client-side roster filtering behaves like the server RPCs.

/**
 * Uppercase alphanumeric fragment used for partial readable-ID matching
 * (separators like spaces or dashes never carry meaning there).
 */
export function normalizeReadableIdQuery(query: string): string {
  return (query || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * True when a staff query fragment should also be treated as a partial
 * readable Patient ID. An explicit "P..." prefix qualifies; a bare fragment
 * qualifies only when it mixes letters and digits (so digit-only phone
 * fragments and letter-only name fragments stay their own searches).
 */
export function isPatientIdCandidate(query: string): boolean {
  const id = normalizeReadableIdQuery(query);
  if (id.length >= 2 && id.length <= 7 && id.startsWith('P')) return true;
  return (
    id.length >= 3 &&
    id.length <= 7 &&
    !id.startsWith('P') &&
    /[0-9]/.test(id) &&
    /[A-Z]/.test(id)
  );
}

/**
 * True when a staff query fragment should also be treated as a partial
 * booking reference (2-8 cleaned characters is a sensible live-search
 * fragment of the fixed 8-character reference).
 */
export function isBookingReferenceCandidate(query: string): boolean {
  const id = normalizeReadableIdQuery(query);
  return id.length >= 2 && id.length <= 8;
}

// --- Roster pagination helpers (issue #28) ----------------------------------

/** Page size used by the staff appointment roster (server-bounded, 1..100). */
export const STAFF_ROSTER_PAGE_SIZE = 20;

/**
 * Clamps a roster page index (0-based) into the valid range for a filtered
 * total and page size. Pure so the rendered pager behavior is unit-testable:
 * drilling past the last page (e.g. after filters shrink the result grid)
 * snaps back to the final page instead of showing an empty gap.
 */
export function clampRosterPage(
  page: number,
  total: number,
  pageSize: number = STAFF_ROSTER_PAGE_SIZE,
): number {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const requested = Math.max(0, Math.floor(Number.isFinite(page) ? page : 0));
  const lastPage = Math.max(0, Math.ceil(Math.max(0, Math.floor(total)) / size) - 1);
  return Math.min(requested, lastPage);
}

/** Number of roster pages (>= 1) for a filtered total and page size. */
export function rosterTotalPages(
  total: number,
  pageSize: number = STAFF_ROSTER_PAGE_SIZE,
): number {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  return Math.max(1, Math.ceil(Math.max(0, Math.floor(total)) / size));
}

/**
 * Receptionist appointment-roster filter (name / phone / e-mail, plus partial
 * booking reference). Pure so the rendered panel behavior is unit-testable.
 * Kept in lockstep with the panel's historic filter semantics: fragment
 * containment for name/e-mail/raw phone, normalized-containment for phones,
 * and plain containment for booking references.
 */
export function appointmentMatchesContactQuery(
  appointment: {
    full_name: string;
    phone: string;
    email?: string | null;
    booking_reference?: string | null;
  },
  query: string,
): boolean {
  const q = (query ?? '').trim().toLowerCase();
  if (q.length === 0) return true;
  const normQ = normalizePhone(q);
  const refQ = normalizeReadableIdQuery(query);
  return (
    appointment.full_name.toLowerCase().includes(q) ||
    (normQ !== '' && normalizePhone(appointment.phone).includes(normQ)) ||
    appointment.phone.toLowerCase().includes(q) ||
    (appointment.email ?? '').toLowerCase().includes(q) ||
    (isBookingReferenceCandidate(query) &&
      (appointment.booking_reference ?? '').toUpperCase().includes(refQ))
  );
}
