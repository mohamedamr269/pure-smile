// Milo Agent staging acceptance harness (spec #137, ticket #140).
//
// Drives conversations through the STAGING copy of the Milo Agent Chat
// Trigger (one session per independent scenario) and records, per case, a
// sanitized, correlated evidence record:
//   - Agent execution ID and workflow version (via the n8n REST API, when
//     N8N_API_KEY is provided)
//   - MCP/API tool call order with redacted request fields
//   - HTTP status and machine code with safe response fields
//   - the exact Agent reply
// Webhook/provider-layer correlation is recorded when the corresponding
// secrets are present; cases that need them are reported BLOCKED otherwise.
//
// PRIVACY CONTRACT: raw OTPs, tokens, authorization headers, and full
// patient phone numbers are redacted from every captured log, evidence file,
// and report. Nothing in this suite reads or uses production patient data.
// Evidence files are written to `tests/acceptance/evidence/<runId>/` which is
// gitignored — evidence is never committed.
//
// Configuration (environment variables; all optional unless noted):
//   STAGING_CHAT_WEBHOOK_URL - required. Full chat webhook URL of the
//                              [STAGING] My workflow 2 copy, e.g.
//                              https://<instance>.app.n8n.cloud/webhook/<chat-webhook-id>
//   N8N_API_URL              - instance base URL for correlation, e.g.
//                              https://<instance>.app.n8n.cloud
//   N8N_API_KEY              - n8n API key enabling execution correlation
//   STAGING_AGENT_WORKFLOW_ID- workflow ID of the staging Agent (for
//                              correlation); required only with N8N_API_KEY
//   TEST_RECIPIENT_PHONE     - operator-provisioned test recipient (secret).
//                              When absent, all delivery/OTP cases are BLOCKED.
//   STAGING_WHATSAPP_WEBHOOK_URL + STAGING_WHATSAPP_WEBHOOK_SECRET
//                            - staging WhatsApp webhook seam for delivery cases
//   ACCEPTANCE_BASE_URL      - public API base (defaults to the production
//                              read-only public API, which the staging tools share)
//
// Unconfigured cases are reported BLOCKED with the missing prerequisite —
// skipped is never reported as pass.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export function loadConfig(env = process.env) {
  return {
    chatWebhookUrl: env.STAGING_CHAT_WEBHOOK_URL || '',
    n8nApiUrl: (env.N8N_API_URL || '').replace(/\/$/, ''),
    n8nApiKey: env.N8N_API_KEY || '',
    stagingAgentWorkflowId: env.STAGING_AGENT_WORKFLOW_ID || '',
    testRecipientPhone: env.TEST_RECIPIENT_PHONE || '',
    whatsappWebhookUrl: env.STAGING_WHATSAPP_WEBHOOK_URL || '',
    whatsappWebhookSecret: env.STAGING_WHATSAPP_WEBHOOK_SECRET || '',
    baseUrl: env.ACCEPTANCE_BASE_URL || 'https://pure-smile-clinic-egypt.vercel.app/api/v1',
  };
}

// ---------------------------------------------------------------------------
// Redaction — applied to every captured string before it reaches disk
// ---------------------------------------------------------------------------

const REDACTED = '[REDACTED]';

export function redactText(text) {
  if (text == null) return text;
  let out = String(text);
  // Authorization / apikey headers of any shape.
  out = out.replace(/(authorization|apikey|api-key|x-api-key)\s*[:=]\s*\S+/gi, `$1: ${REDACTED}`);
  // Opaque tokens (>=20 chars, mixed letters+digits, no hyphens/slashes that
  // would occur in identifiers, words, or ISO timestamps). Keep UUIDs intact
  // (execution/booking correlation is by ID).
  out = out.replace(/\b[A-Za-z0-9]{20,}\b/g, (m) =>
    /\d/.test(m) && /[A-Za-z]/.test(m) && !/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}/.test(m) ? REDACTED : m);
  // Full phone numbers: 8+ contiguous digits (optionally with +, spaces or
  // dashes, but no letters/colons) — keep last 2 digits. Requires a leading
  // boundary so ISO dates never match.
  // Date-like sequences (e.g. 2026-11-12) are not phone numbers — skip them
  out = out.replace(/(^|[^\w:])(\+?\d[\d -]{6,}\d)(?=$|[^\dT-])/g, (m, pre, num) => {
    if (/\d{1,4}[- ]\d{1,2}[- ]\d{1,2}/.test(num)) return m;
    const digits = num.replace(/\D/g, '');
    if (digits.length < 9) return m;
    return `${pre}${REDACTED}(…${digits.slice(-2)})`;
  });
  // Standalone six-digit verification codes.
  out = out.replace(/(?<!\d)\d{6}(?!\d)/g, REDACTED);
  return out;
}

export function redactDeep(value) {
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(authorization|apikey|api-key|x-api-key|token|sessiontoken|linktoken|otp|verificationcode|password)$/i.test(k)) {
        out[k] = REDACTED;
      } else if (/(phone|mobile|whatsapp)/i.test(k)) {
        out[k] = typeof v === 'string' ? redactText(v) : redactDeep(v);
      } else {
        out[k] = redactDeep(v);
      }
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Chat client — one POST per turn; sessionId is caller-controlled
// ---------------------------------------------------------------------------

export async function chatTurn(cfg, sessionId, chatInput) {
  if (!cfg.chatWebhookUrl) throw new Error('STAGING_CHAT_WEBHOOK_URL is not configured');
  // The chat trigger listens at <webhook-path>/chat; accept either form.
  const url = cfg.chatWebhookUrl.endsWith('/chat') ? cfg.chatWebhookUrl : `${cfg.chatWebhookUrl}/chat`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'sendMessage', sessionId, chatInput }),
  });
  const status = res.status;
  let body = null;
  try { body = await res.json(); } catch { body = { raw: await res.text().catch(() => '') }; }
  return { status, body, reply: body?.output ?? null };
}

// ---------------------------------------------------------------------------
// n8n correlation — maps a chat session to Agent execution IDs and tool order
// ---------------------------------------------------------------------------

export async function correlateExecutions(cfg, sessionId, sinceIso) {
  if (!cfg.n8nApiUrl || !cfg.n8nApiKey || !cfg.stagingAgentWorkflowId) return null;
  const url = new URL(`${cfg.n8nApiUrl}/api/v1/executions`);
  url.searchParams.set('workflowId', cfg.stagingAgentWorkflowId);
  url.searchParams.set('limit', '40');
  const res = await fetch(url, { headers: accept(cfg.n8nApiKey) });
  if (!res.ok) return { error: `n8n API ${res.status}` };
  const data = await res.json();
  const matches = [];
  for (const exec of data.data ?? []) {
    const started = exec.startedAt ? new Date(exec.startedAt).getTime() : 0;
    if (started < new Date(sinceIso).getTime() - 2000) continue;
    matches.push({ id: exec.id, status: exec.status, startedAt: exec.startedAt });
  }
  return matches;
}

function accept(apiKey) { return { 'X-N8N-API-KEY': apiKey, accept: 'application/json' }; }

// Fetch full execution data for one execution and extract the Agent node's
// tool-call order plus MCP Client error state, redacted.
export async function fetchExecutionTrace(cfg, executionId, agentNodeName = 'Customer Support AI Agent1') {
  if (!cfg.n8nApiUrl || !cfg.n8nApiKey || !cfg.stagingAgentWorkflowId) return null;
  const url = `${cfg.n8nApiUrl}/api/v1/executions/${executionId}`;
  const res = await fetch(url, { headers: accept(cfg.n8nApiKey) });
  if (!res.ok) return { error: `n8n API ${res.status}` };
  const exec = await res.json();
  const runData = exec.data?.resultData?.runData ?? {};
  const agentRuns = runData[agentNodeName] ?? [];
  const out = {
    status: exec.status,
    startedAt: exec.startedAt,
    stoppedAt: exec.stoppedAt,
    toolOrder: [],
    toolErrors: [],
  };
  // The Agent node's run input records the bound tools invoked, in order.
  for (const run of agentRuns) {
    for (const item of run.data?.main?.flat() ?? []) {
      const j = item?.json ?? {};
      // LangChain agents surface tool calls in intermediate steps when
      // returnIntermediateSteps is on; otherwise the reply only. We record
      // what is available without asserting internals.
      if (j.action) out.toolOrder.push(redactDeep(j.action));
      if (j.observation) out.toolOrder.push({ observation: redactText(String(j.observation)).slice(0, 400) });
    }
  }
  for (const [nodeName, runs] of Object.entries(runData)) {
    for (const run of runs) {
      if (run.error) out.toolErrors.push({ node: nodeName, error: redactText(run.error.message ?? String(run.error)) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Catalog snapshot — assertions run against this, never hard-coded facts
// ---------------------------------------------------------------------------

export async function snapshotCatalog(cfg) {
  const snap = { fetchedAt: new Date().toISOString(), services: [], doctors: [], faqs: [], clinic: null, errors: [] };
  const get = async (path) => {
    const res = await fetch(`${cfg.baseUrl}/${path}`);
    if (!res.ok) { snap.errors.push(`${path}: HTTP ${res.status}`); return null; }
    const json = await res.json().catch(() => null);
    return json?.data ?? json;
  };
  const [services, doctors, faqs, clinic] = await Promise.all([get('services'), get('doctors'), get('faqs'), get('clinic')]);
  snap.services = services ?? [];
  snap.doctors = doctors ?? [];
  snap.faqs = faqs ?? [];
  snap.clinic = clinic;
  return snap;
}

// ---------------------------------------------------------------------------
// Evidence + report
// ---------------------------------------------------------------------------

export class EvidenceStore {
  constructor(rootDir) { this.rootDir = rootDir; }

  async startRun() {
    const now = new Date();
    this.runId = `run-${now.toISOString().replace(/[:.]/g, '-')}`;
    this.dir = join(this.rootDir, this.runId);
    await mkdir(this.dir, { recursive: true });
    return { runId: this.runId, dir: this.dir };
  }

  async recordCase(record) {
    const safe = redactDeep(record);
    await writeFile(join(this.dir, `case-${safe.caseId}.json`), JSON.stringify(safe, null, 2), 'utf8');
    return safe;
  }

  async writeReport(report) {
    await writeFile(join(this.dir, 'report.json'), JSON.stringify(redactDeep(report), null, 2), 'utf8');
  }
}

export function classify(results) {
  const summary = { PASS: 0, FAIL: 0, BLOCKED: 0, 'NOT RUN': 0 };
  for (const r of results) summary[r.outcome] = (summary[r.outcome] ?? 0) + 1;
  return summary;
}
