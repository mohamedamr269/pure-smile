// Public feedback submission seam (issues #157/#159).
// Thin typed marshal to the feedback-submissions Edge Function: the client
// generates an opaque idempotency token, the server validates everything
// again and answers with the readable feedback code. The visit details
// (service -> doctor -> visit date) ride the same submission and are
// validated against the live catalog server-side.

import { supabase, supabaseUrl, supabaseAnonKey, isDemoMode } from './supabase';
import type { Language } from './language-context';

/** The six base answers (issue #160), keyed by stable question IDs whose
 *  values are the fixed English identifiers of the parent spec vocabulary. */
export type FeedbackAnswers = {
  staff_satisfaction: string;
  waiting_time: string;
  cleanliness: string;
  doctor_clear_helpful: string;
  recommend: string;
  contact_requested: boolean;
};

/** The rating-conditional branch answers (issue #161): only the ACTIVE
 *  rating branch's keys are ever present — switching the rating omits the
 *  previous branch's answers from the payload entirely. */
export type FeedbackBranchAnswers = {
  /** Rating 4-5: the optional "what did you like most" free text. */
  liked_most?: string;
  /** Rating 3: required multi-select + optional improvement text. */
  improvement_areas?: string[];
  improvement_text?: string;
  /** Rating 1-2: required multi-select, involved party, optional
   *  name-or-role, and the required 20-character-minimum description. */
  problem_categories?: string[];
  involved_party?: string;
  involved_name?: string;
  problem_description?: string;
};

export type FeedbackSubmissionInput = {
  /** Client-generated idempotency token: a retry reuses it, so a
   *  double-click or network retry inserts exactly one row. */
  submissionToken: string;
  name: string;
  phone: string;
  email?: string;
  language: Language;
  /** The visit context (issue #159): catalog slugs and the Cairo-calendar
   *  visit day; the server re-validates all three. */
  serviceSlug: string;
  doctorSlug: string;
  visitDate: string;
  /** The six required base answers (issue #160), stable IDs and values. */
  answers: FeedbackAnswers & FeedbackBranchAnswers;
  /** The optional additional comments (issue #160), capped at 1000. */
  freeText?: string;
  rating: number;
  consented: boolean;
  /** The honeypot (issue #158): a hidden field real users never fill.
   *  Must stay EMPTY — a filled value classifies the sender as a bot. */
  website?: string;
};

export type FeedbackOutcome =
  | { ok: true; feedbackCode: string; duplicate: boolean }
  | { ok: false; code: string };

/** The public catalog slice the feedback form needs (active entries only;
 *  eligibility drives the doctor list for the chosen service). Returns
 *  null when the backend is not configured (demo mode) or unreachable. */
export type FeedbackCatalog = {
  services: { slug: string; name_ar: string; name_en: string }[];
  doctors: { slug: string; name_ar: string; name_en: string }[];
  eligibility: { doctor_slug: string; service_slug: string }[];
};

export async function fetchFeedbackCatalog(): Promise<FeedbackCatalog | null> {
  if (!supabase) return null;
  const [servicesRes, doctorsRes, eligibilityRes] = await Promise.all([
    supabase
      .from('services')
      .select('slug, name_ar, name_en')
      .eq('is_active', true)
      .order('name_en'),
    supabase
      .from('doctors')
      .select('slug, name_ar, name_en')
      .eq('is_active', true)
      .order('name_en'),
    supabase.from('doctor_services').select('doctor_slug, service_slug'),
  ]);
  if (servicesRes.error || doctorsRes.error || eligibilityRes.error) return null;
  return {
    services: (servicesRes.data ?? []) as FeedbackCatalog['services'],
    doctors: (doctorsRes.data ?? []) as FeedbackCatalog['doctors'],
    eligibility: (eligibilityRes.data ?? []) as FeedbackCatalog['eligibility'],
  };
}

/** Today on the clinic's Cairo calendar (`YYYY-MM-DD`): the visit-date
 *  default and its `max`, so a future day is never even pickable. */
export function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
}

/** URL-safe opaque token (never shown to the patient, hashed server-side). */
export function newSubmissionToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function submitFeedback(input: FeedbackSubmissionInput): Promise<FeedbackOutcome> {
  if (isDemoMode || !supabase || !supabaseUrl || !supabaseAnonKey) {
    return { ok: false, code: 'unavailable' };
  }
  try {
    const response = await fetch(
      `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/feedback-submissions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${supabaseAnonKey}`,
          apikey: supabaseAnonKey,
        },
        body: JSON.stringify({
          submission_token: input.submissionToken,
          patient_name: input.name,
          patient_phone: input.phone,
          patient_email: input.email ?? '',
          language: input.language,
          service_slug: input.serviceSlug,
          doctor_slug: input.doctorSlug,
          visit_date: input.visitDate,
          answers: input.answers,
          free_text: input.freeText ?? '',
          overall_rating: input.rating,
          consented: input.consented,
          website: input.website ?? '',
        }),
      },
    );
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true && typeof body?.data?.feedback_code === 'string') {
      return {
        ok: true,
        feedbackCode: body.data.feedback_code,
        duplicate: body.data.duplicate === true,
      };
    }
    return { ok: false, code: typeof body?.code === 'string' ? body.code : 'unavailable' };
  } catch {
    return { ok: false, code: 'unavailable' };
  }
}
