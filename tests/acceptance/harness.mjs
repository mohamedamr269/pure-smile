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
    // MCP-protocol correlation (no n8n API key needed — uses the existing
    // MCP server token from the same package).
    mcpUrl: (env.N8N_MCP_URL || '').replace(/\/$/, ''),
    mcpToken: env.N8N_MCP_TOKEN || '',
    stagingMcpWorkflowId: env.STAGING_MCP_WORKFLOW_ID || '',
    testRecipientPhone: env.TEST_RECIPIENT_PHONE || '',
    whatsappWebhookUrl: env.STAGING_WHATSAPP_WEBHOOK_URL || '',
    whatsappWebhookSecret: env.STAGING_WHATSAPP_WEBHOOK_SECRET || '',
    // OTP retrieval seam (ticket #144): OTPs are read from the execution data
    // of the staging "Booking Confirmation Message - WhatsApp" workflow —
    // the API's verification.requested events carry the code in the Webhook
    // node body. No extra Evolution API integration or credentials needed.
    stagingWhatsAppWorkflowId: env.STAGING_WHATSAPP_WORKFLOW_ID || '',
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
// OTP retrieval seam (ticket #144) — reads the six-digit verification code
// from the n8n execution data of the staging WhatsApp workflow. The public
// API emits a `verification.requested` webhook event whose body carries
// `verification.code`; the workflow's Webhook node records it in runData.
//
// Scoping (per ticket review): only executions started after `sinceIso`, only
// `verification.requested` events, only the controlled test recipient's
// phone, and (when given) only the named booking reference. Returns null when
// unconfigured or when no matching execution exists, so callers can BLOCK
// with a precise reason. The code itself must never be written to evidence —
// cases use it transiently; redactDeep strips any leaked six-digit value.
// ---------------------------------------------------------------------------

export function otpRetrieverConfigured(cfg) {
  return Boolean(cfg.mcpUrl && cfg.mcpToken && cfg.stagingWhatsAppWorkflowId && cfg.testRecipientPhone);
}

// Normalized Egyptian mobile number for comparison: digits only, strip the
// leading 0020 / 20 country code or trunk 0.
function normalizePhone(phone) {
  let digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.startsWith('0020')) digits = digits.slice(4);
  else if (digits.startsWith('20')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function phonesMatch(a, b) {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (!na || !nb) return false;
  return na === nb || (na.length >= 9 && nb.length >= 9 && na.endsWith(nb));
}

export async function retrieveLatestOtp(cfg, { sinceIso, bookingRef } = {}) {
  const body = await retrieveLatestWebhookEvent(cfg, { sinceIso, event: 'verification.requested' });
  if (!body) return null;
  if (bookingRef && String(body.booking_reference ?? '') !== String(bookingRef)) return null;
  const code = String(body.verification?.code ?? '');
  if (!/^\d{6}$/.test(code)) return null;
  // The code is returned transiently for the case to submit — never recorded.
  return { code, executionId: body.__executionId, startedAt: body.__startedAt };
}

// Generic webhook-event reader for the staging WhatsApp workflow: returns the
// sanitized event body (plus execution provenance under __executionId /
// __startedAt) for the most recent matching event since sinceIso. Used by the
// OTP seam and by fixture booking confirmation (appointment.created).
export async function retrieveLatestWebhookEvent(cfg, { sinceIso, event, bookingRef } = {}) {
  if (!cfg.mcpUrl || !cfg.mcpToken || !cfg.stagingWhatsAppWorkflowId) return null;
  if (!sinceIso) throw new Error('retrieveLatestWebhookEvent requires sinceIso (case start time)');
  const startedAfter = new Date(new Date(sinceIso).getTime() - 2000).toISOString();
  const listed = await mcpCall(cfg, 'search_workflow_executions', {
    workflowId: cfg.stagingWhatsAppWorkflowId, startedAfter, limit: 20,
  });
  const executions = (listed?.data ?? []).slice()
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  for (const e of executions) {
    let detail;
    try {
      detail = await mcpCall(cfg, 'get_workflow_execution', {
        workflowId: cfg.stagingWhatsAppWorkflowId, executionId: e.id,
        includeData: true, nodeNames: ['Webhook'], truncateData: 2,
      });
    } catch { continue; }
    await sleep(1100); // pace MCP endpoint (429 protection)
    const runData = detail?.data?.resultData?.runData ?? detail?.resultData?.runData ?? null;
    const trig = runData?.['Webhook']?.[0]?.data?.main?.[0]?.[0]?.json ?? null;
    const body = trig?.body ?? trig ?? null;
    if (!body || body.event !== event) continue;
    if (bookingRef && String(body.booking_reference ?? '') !== String(bookingRef)) continue;
    if (!phonesMatch(body.patient?.phone, cfg.testRecipientPhone)) continue;
    return { ...body, __executionId: e.id, __startedAt: e.startedAt };
  }
  return null;
}

// ---------------------------------------------------------------------------
// n8n MCP-protocol client — lets the harness correlate executions using the
// MCP server token (no n8n API key / plan upgrade needed).
// ---------------------------------------------------------------------------

let mcpSession = null; // { id }

function mcpHeaders(cfg, sessionId) {
  const h = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${cfg.mcpToken}`,
  };
  if (sessionId) h['mcp-session-id'] = sessionId;
  return h;
}

function parseMcpBody(text, contentType) {
  if (contentType?.includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const j = JSON.parse(line.slice(5).trim());
        if (j.result || j.error) return j;
      } catch { /* keep scanning */ }
    }
    return null;
  }
  try { return JSON.parse(text); } catch { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One paced JSON-RPC call over the n8n MCP streamable-HTTP endpoint.
// Pacing + one long retry protect against the endpoint's HTTP 429 limit.
export async function mcpCall(cfg, tool, args, attempt = 0) {
  if (!cfg.mcpUrl || !cfg.mcpToken) throw new Error('MCP credentials not configured');
  const send = async (payload) => {
    const res = await fetch(cfg.mcpUrl, {
      method: 'POST',
      headers: mcpHeaders(cfg, mcpSession?.id),
      body: JSON.stringify(payload),
    });
    return { res, text: await res.text() };
  };
  if (!mcpSession) {
    const { res, text } = await send({
      jsonrpc: '2.0', id: 0, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pure-smile-acceptance', version: '1.0' } },
    });
    const init = parseMcpBody(text, res.headers.get('content-type'));
    if (res.status === 429 && attempt < 3) { await sleep(45000); return mcpCall(cfg, tool, args, attempt + 1); }
    if (!init?.result) throw new Error(`MCP initialize failed: HTTP ${res.status}`);
    mcpSession = { id: res.headers.get('mcp-session-id') };
    await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  const id = Date.now();
  const { res, text } = await send({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: tool, arguments: args ?? {} },
  });
  if (res.status === 429 && attempt < 3) { await sleep(45000); return mcpCall(cfg, tool, args, attempt + 1); }
  if (!res.ok) throw new Error(`MCP ${tool} failed: HTTP ${res.status}`);
  const j = parseMcpBody(text, res.headers.get('content-type'));
  if (j?.error) throw new Error(`MCP ${tool} error: ${j.error.message ?? JSON.stringify(j.error)}`);
  // Session may have expired server-side; reinitialize once.
  if (j?.result === undefined && /session/i.test(text) && attempt < 2) {
    mcpSession = null;
    return mcpCall(cfg, tool, args, attempt + 1);
  }
  const content = j?.result?.content ?? [];
  const textPart = content.find((c) => c.type === 'text')?.text ?? '';
  try { return JSON.parse(textPart); } catch { return textPart; }
}

// ---------------------------------------------------------------------------
// n8n correlation — maps a chat session to Agent execution IDs, the ordered
// MCP tool calls it triggered, and per-call statuses. Uses the REST API when
// N8N_API_KEY is set, otherwise the MCP protocol with the server token.
// ---------------------------------------------------------------------------

export async function correlateExecutions(cfg, sessionId, sinceIso) {
  if (cfg.n8nApiKey && cfg.n8nApiUrl && cfg.stagingAgentWorkflowId) {
    return correlateViaRest(cfg, sessionId, sinceIso);
  }
  if (cfg.mcpToken && cfg.mcpUrl && cfg.stagingMcpWorkflowId) {
    return correlateViaMcp(cfg, sessionId, sinceIso);
  }
  return null;
}

async function correlateViaMcp(cfg, sessionId, sinceIso) {
  const startedAfter = new Date(new Date(sinceIso).getTime() - 2000).toISOString();
  const toolCalls = [];
  const agentExecutions = [];
  // MCP workflow: one execution per tool call; the trigger item records the
  // caller's sessionId — match by it.
  const listed = await mcpCall(cfg, 'search_workflow_executions', {
    workflowId: cfg.stagingMcpWorkflowId, startedAfter, limit: 50,
  });
  const executions = listed?.data ?? [];
  for (const e of executions) {
    let detail;
    try {
      detail = await mcpCall(cfg, 'get_workflow_execution', {
        workflowId: cfg.stagingMcpWorkflowId, executionId: e.id, includeData: true,
        nodeNames: ['MCP Server Trigger'], truncateData: 2,
      });
    } catch (err) {
      toolCalls.push({ executionId: e.id, error: String(err.message ?? err) });
      continue;
    }
    await sleep(1100); // pace MCP endpoint (429 protection)
    const trig = detail?.data?.resultData?.runData?.['MCP Server Trigger']?.[0];
    const call = trig?.data?.main?.[0]?.[0]?.json?.mcpToolCall ?? null;
    if (!call) continue;
    if (call.arguments?.sessionId && call.arguments.sessionId !== sessionId) continue;
    toolCalls.push({
      executionId: e.id,
      startedAt: e.startedAt,
      status: e.status,
      tool: call.toolName,
      arguments: redactDeep(call.arguments ?? {}),
    });
  }
  toolCalls.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  // Agent workflow executions in the window (matched loosely by time; the
  // exact session mapping is done client-side when trigger data is fetched).
  if (cfg.stagingAgentWorkflowId) {
    try {
      const agents = await mcpCall(cfg, 'search_workflow_executions', {
        workflowId: cfg.stagingAgentWorkflowId, startedAfter, limit: 20,
      });
      for (const e of agents?.data ?? []) agentExecutions.push({ id: e.id, status: e.status, startedAt: e.startedAt });
    } catch (err) {
      agentExecutions.push({ error: String(err.message ?? err) });
    }
  }
  return {
    via: 'n8n MCP protocol (server token)',
    agentExecutions,
    toolCalls,
    toolOrder: toolCalls.map((t) => t.tool ?? `error:${t.executionId}`),
  };
}

async function correlateViaRest(cfg, sessionId, sinceIso) {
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
  return { via: 'n8n REST API (API key)', agentExecutions: matches, toolCalls: [], toolOrder: [] };
}

function accept(apiKey) { return { 'X-N8N-API-KEY': apiKey, accept: 'application/json' }; }

// Fetch full execution data for one Agent execution via REST (only when an
// API key is configured) and extract the Agent node's tool-call order.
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
