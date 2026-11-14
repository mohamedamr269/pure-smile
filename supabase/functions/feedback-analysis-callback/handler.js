// Server-to-server callback for feedback analysis. The pipeline authenticates
// with its own shared secret; no browser credential can invoke this boundary.

export const MAX_BODY_JSON_BYTES = 8192;
export const FEEDBACK_CODE_PATTERN = /^FB-\d{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;
export const ISSUE_CATEGORIES = new Set([
  'waiting_time', 'staff', 'doctor_communication', 'facilities', 'pricing', 'cleanliness', 'other',
]);
export const SATISFACTION_LABELS = new Set(['positive', 'neutral', 'negative']);
export const SEVERITY_LEVELS = new Set(['none', 'low', 'medium', 'high', 'critical']);
export const CALLBACK_FIELDS = new Set([
  'feedback_code', 'sentiment_score', 'satisfaction_label', 'issue_categories', 'issue_summary', 'severity',
]);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});
const errorJson = (code, status) => json({ ok: false, code }, status);
const stripControls = (value) => value.replace(/[\u0000-\u001f\u007f]/g, '');

// Avoid a data-dependent early return when comparing the configured secret.
const secretMatches = (provided, expected) => {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
};

export const validateAnalysis = (body) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'invalid_json' };
  }
  for (const key of Object.keys(body)) {
    if (!CALLBACK_FIELDS.has(key)) return { ok: false, code: 'unknown_field' };
  }

  if (typeof body.feedback_code !== 'string' || !FEEDBACK_CODE_PATTERN.test(body.feedback_code)) {
    return { ok: false, code: 'invalid_feedback_code' };
  }
  if (typeof body.sentiment_score !== 'number' || !Number.isFinite(body.sentiment_score)
      || body.sentiment_score < 0 || body.sentiment_score > 1) {
    return { ok: false, code: 'invalid_sentiment_score' };
  }
  if (!SATISFACTION_LABELS.has(body.satisfaction_label)) {
    return { ok: false, code: 'invalid_satisfaction_label' };
  }
  if (!Array.isArray(body.issue_categories) || body.issue_categories.length > ISSUE_CATEGORIES.size
      || body.issue_categories.some((category) => typeof category !== 'string' || !ISSUE_CATEGORIES.has(category))
      || new Set(body.issue_categories).size !== body.issue_categories.length) {
    return { ok: false, code: 'invalid_issue_categories' };
  }
  if (typeof body.issue_summary !== 'string') return { ok: false, code: 'invalid_issue_summary' };
  const issueSummary = stripControls(body.issue_summary).trim();
  if (issueSummary.length > 2000) return { ok: false, code: 'invalid_issue_summary' };
  if (!SEVERITY_LEVELS.has(body.severity)) return { ok: false, code: 'invalid_severity' };

  return {
    ok: true,
    value: {
      feedback_code: body.feedback_code,
      sentiment_score: body.sentiment_score,
      satisfaction_label: body.satisfaction_label,
      issue_categories: body.issue_categories,
      issue_summary: issueSummary,
      severity: body.severity,
    },
  };
};

const restRpc = async (fetchImpl, url, serviceKey, body) => {
  let response;
  try {
    response = await fetchImpl(`${url.replace(/\/+$/, '')}/rest/v1/rpc/record_feedback_analysis`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${serviceKey}`,
        apikey: serviceKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
  let text = '';
  try { text = await response.text(); } catch { return null; }
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return response.ok ? parsed : null;
};

export const makeHandler = (deps = {}) => {
  const env = deps.env ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, FEEDBACK_ANALYSIS_CALLBACK_SECRET } = env;

  return async function handler(req) {
    if (req.method !== 'POST') return errorJson('method_not_allowed', 405);
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY
        || typeof FEEDBACK_ANALYSIS_CALLBACK_SECRET !== 'string'
        || FEEDBACK_ANALYSIS_CALLBACK_SECRET.length < 32) {
      return errorJson('backend_not_configured', 503);
    }
    if (!secretMatches(req.headers.get('x-feedback-analysis-secret'), FEEDBACK_ANALYSIS_CALLBACK_SECRET)) {
      return errorJson('unauthorized', 401);
    }

    const declaredLength = Number(req.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_JSON_BYTES) {
      return errorJson('body_too_large', 413);
    }
    let raw;
    try { raw = await req.text(); } catch { return errorJson('invalid_json', 400); }
    if (new TextEncoder().encode(raw).length > MAX_BODY_JSON_BYTES) return errorJson('body_too_large', 413);

    let body;
    try { body = JSON.parse(raw); } catch { return errorJson('invalid_json', 400); }
    const validated = validateAnalysis(body);
    if (!validated.ok) return errorJson(validated.code, 400);

    const value = validated.value;
    const verdict = await restRpc(fetchImpl, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      p_feedback_code: value.feedback_code,
      p_sentiment_score: value.sentiment_score,
      p_satisfaction_label: value.satisfaction_label,
      p_issue_categories: value.issue_categories,
      p_issue_summary: value.issue_summary,
      p_severity: value.severity,
    });
    if (!verdict || typeof verdict !== 'object') return errorJson('unavailable', 503);
    if (verdict.ok === true) {
      return json({ ok: true, code: null, data: { duplicate: verdict.duplicate === true } });
    }
    if (verdict.code === 'not_found') return errorJson('not_found', 404);
    if (typeof verdict.code === 'string' && verdict.code.startsWith('invalid_')) {
      return errorJson(verdict.code, 400);
    }
    return errorJson('unavailable', 503);
  };
};
