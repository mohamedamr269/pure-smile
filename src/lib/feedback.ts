// Public feedback submission seam (issue #157).
// Thin typed marshal to the feedback-submissions Edge Function: the client
// generates an opaque idempotency token, the server validates everything
// again and answers with the readable feedback code.

import { supabase, supabaseUrl, supabaseAnonKey, isDemoMode } from './supabase';
import type { Language } from './language-context';

export type FeedbackSubmissionInput = {
  /** Client-generated idempotency token: a retry reuses it, so a
   *  double-click or network retry inserts exactly one row. */
  submissionToken: string;
  name: string;
  phone: string;
  email?: string;
  language: Language;
  rating: number;
  consented: boolean;
};

export type FeedbackOutcome =
  | { ok: true; feedbackCode: string; duplicate: boolean }
  | { ok: false; code: string };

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
          overall_rating: input.rating,
          consented: input.consented,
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
