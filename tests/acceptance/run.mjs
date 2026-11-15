// CLI entry for the Milo Agent staging acceptance suite (spec #137, #140).
//
// Usage:
//   node tests/acceptance/run.mjs [--only caseId1,caseId2] [--skip caseId1,...]
//
// Requirements:
//   STAGING_CHAT_WEBHOOK_URL must be set to the staging Agent chat webhook.
//   Optional correlation needs N8N_API_URL + N8N_API_KEY + STAGING_AGENT_WORKFLOW_ID.
//
// Each run writes sanitized evidence to tests/acceptance/evidence/<runId>/
// (gitignored) and prints a PASS/FAIL/BLOCKED/NOT-RUN summary. Runs are
// isolated by runId and per-case sessionIds, so running twice is safe and
// never corrupts prior evidence.

import { loadConfig, EvidenceStore, snapshotCatalog, correlateExecutions, fetchExecutionTrace, classify, retrieveLatestOtp, otpRetrieverConfigured, retrieveLatestWebhookEvent } from './harness.mjs';
import { CASES } from './cases.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : null;
};
const only = flag('only');
const skip = flag('skip') ?? [];

const cfg = loadConfig();
const selected = CASES.filter((c) =>
  (!only || only.includes(c.id)) && !skip.includes(c.id));

if (!selected.length) {
  console.error('No cases selected. Available:', CASES.map((c) => c.id).join(', '));
  process.exit(2);
}

// Chat-seam guard: every non-prereq case drives the staging Chat Trigger.
// Without it nothing can run — report BLOCKED (environment), never FAIL,
// so an unconfigured environment is never presented as a failure of the
// Agent under test.
if (!cfg.chatWebhookUrl) {
  const blockedReason = 'STAGING_CHAT_WEBHOOK_URL not configured — staging Chat Trigger seam unavailable (environment), nothing was executed';
  for (const c of selected) {
    if (c.prereq) continue;
    console.log(`[BLOCKED] ${c.id} — ${c.title} (${blockedReason})`);
  }
  const blocked = selected.filter((c) => !c.prereq).length;
  console.log(`\n=== Acceptance run summary ===\nBLOCKED  ${blocked} (environment: no chat seam)\nNo evidence run was started.`);
  process.exit(0);
}

const store = new EvidenceStore(join(__dirname, 'evidence'));
const run = await store.startRun();
const catalogPromise = snapshotCatalog(cfg);
const startedAt = new Date().toISOString();

const results = [];
for (const c of selected) {
  const caseStarted = new Date().toISOString();
  const sessionId = c.prereq ? null : `${c.id}-${run.runId}`;
  let chatFn;
  let chatLog = [];
  if (!c.prereq) {
    chatFn = async (text) => {
      const { chatTurn } = await import('./harness.mjs');
      const t0 = Date.now();
      const r = await chatTurn(cfg, sessionId, text);
      chatLog.push({ turn: chatLog.length + 1, prompt: text, status: r.status, reply: r.reply, ms: Date.now() - t0,
        voiceRequested: r.body?.voiceRequested ?? null, handoverRequest: r.body?.handoverRequest ?? null,
        summary: r.body?.summary ?? null, source: r.body?.source ?? null, blockReason: r.body?.blockReason ?? null });
      return r;
    };
  }
  const ctx = { cfg, sessionId, snapshot: null, chat: chatFn, redact: (x) => x };
  // OTP retrieval seam (ticket #144): reads the code from the staging
  // WhatsApp workflow's execution data, scoped to this case's start time so
  // an old OTP can never be picked up. Cases self-BLOCK when the seam is
  // missing (STAGING_WHATSAPP_WORKFLOW_ID / MCP token / test recipient).
  ctx.otpCode = otpRetrieverConfigured(cfg)
    ? (opts = {}) => retrieveLatestOtp(cfg, { sinceIso: caseStarted, ...opts })
    : null;
  // Fixture-confirmation seam: the appointment.created webhook event is the
  // authoritative proof a disposable booking exists (the approval chat turn
  // can 524 at the gateway while the write still commits server-side).
  ctx.waitForCreatedEvent = (opts = {}) => retrieveLatestWebhookEvent(cfg, { sinceIso: caseStarted, event: 'appointment.created', ...opts });

  let record;
  try {
    ctx.snapshot = await catalogPromise;
    const startedForCorrelation = new Date().toISOString();
    const result = await c.run(ctx);
    let correlation = null;
    if (!c.prereq && (cfg.n8nApiKey || cfg.mcpToken)) {
      const execs = await correlateExecutions(cfg, sessionId, caseStarted);
      if (execs) {
        correlation = execs;
        if (cfg.n8nApiKey && execs.agentExecutions?.length) {
          correlation.agentTrace = await fetchExecutionTrace(cfg, execs.agentExecutions[0].id).catch(() => null);
        }
      } else {
        correlation = { error: 'correlation prerequisites missing (N8N_API_KEY or N8N_MCP_TOKEN + workflow IDs)' };
      }
    } else {
      correlation = { error: 'n8n API key / MCP token not configured — Agent/MCP/API layer correlation skipped' };
    }
    // No-write assertion hook: cases may declare expectNoCreate to fail when
    // the correlated tool order shows a create_booking call.
    if (result.expectNoCreate === true && Array.isArray(correlation?.toolOrder) && correlation.toolOrder.includes('create_booking')) {
      result.outcome = 'FAIL';
      result.actual = { ...(result.actual ?? {}), writeObserved: true, toolOrder: correlation.toolOrder };
      result.expected = `${result.expected} — and no create_booking call (a write was observed)`;
    }
    // Cases may refine their verdict using correlation evidence.
    if (typeof c.postCorrelate === 'function') c.postCorrelate(result, correlation);
    record = {
      runId: run.runId,
      caseId: c.id,
      title: c.title,
      outcome: result.outcome,
      expected: result.expected,
      actual: result.actual ?? null,
      blockedReason: result.blockedReason ?? (c.prereq ? 'prerequisite secrets not configured' : null),
      sessionId,
      startedAt: caseStarted,
      finishedAt: new Date().toISOString(),
      chatTurns: chatLog,
      correlation,
    };
  } catch (err) {
    record = {
      runId: run.runId,
      caseId: c.id,
      title: c.title,
      outcome: 'FAIL',
      expected: 'case completes',
      actual: String(err?.message ?? err),
      sessionId,
      startedAt: caseStarted,
      finishedAt: new Date().toISOString(),
      chatTurns: chatLog,
      correlation: null,
    };
  }
  // Guard against false passes: a PASS with no agent reply at all is an
  // environment failure (e.g. HTTP 500 / credits exhausted), not a pass.
  if (record.outcome === 'PASS' && !record.blockedReason &&
      record.chatTurns.length > 0 && record.chatTurns.every((t) => t.reply == null || t.reply === '')) {
    record.outcome = 'FAIL';
    record.expected = `${record.expected} (and the agent must actually reply)`;
    record.actual = { ...(record.actual ?? {}), emptyReply: true, statuses: record.chatTurns.map((t) => t.status) };
    record.failingLayer = 'environment';
  }
  results.push(record);
  await store.recordCase(record);
  console.log(`[${record.outcome.padEnd(7)}] ${c.id} — ${c.title}`);
}

const summary = classify(results);
const report = {
  runId: run.runId,
  suiteStartedAt: startedAt,
  finishedAt: new Date().toISOString(),
  environment: {
    chatSeam: cfg.chatWebhookUrl ? 'staging chat webhook (configured)' : 'NOT CONFIGURED',
    correlation: cfg.n8nApiKey ? 'n8n API (configured)' : 'unconfigured',
    testRecipient: cfg.testRecipientPhone ? 'configured (value redacted in evidence)' : 'NOT CONFIGURED',
    catalogSnapshotAt: (await catalogPromise).fetchedAt,
    snapshotErrors: (await catalogPromise).errors,
  },
  summary,
  results: results.map(({ chatTurns, correlation, ...rest }) => ({
    ...rest,
    turnCount: chatTurns.length,
    correlatedExecutionIds: correlation?.agentExecutions?.map((e) => e.id) ?? null,
    correlatedToolOrder: correlation?.toolOrder ?? null,
  })),
};
await store.writeReport(report);

console.log('\n=== Acceptance run summary ===');
console.log(`Run: ${run.runId}`);
for (const [k, v] of Object.entries(summary)) console.log(`${k.padEnd(8)} ${v}`);
console.log(`Evidence: ${run.dir}`);
process.exit(summary.FAIL > 0 ? 1 : 0);
