// Debug the 6 FAILs: fetch agent executions and inspect node run data.
import { loadConfig } from './harness.mjs';
import { readFileSync, readdirSync } from 'node:fs';

const env = {};
for (const line of readFileSync('C:/Users/moham_oqbpsoe/Documents/pure-smile-secrets.ps1', 'utf8').split('\n')) {
  const m = line.match(/^\$env:(\w+) = "([^"]*)"/);
  if (m) env[m[1]] = m[2];
}
const cfg = loadConfig(env);
const send = async (payload, sid) => fetch(cfg.mcpUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${cfg.mcpToken}`, ...(sid ? { 'mcp-session-id': sid } : {}) },
  body: JSON.stringify(payload),
});
const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dbg', version: '1.0' } } });
const sid = init.headers.get('mcp-session-id');
await init.text();
await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
const call = async (name, args, id) => {
  const r = await send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, sid);
  const text = await r.text();
  for (const dl of text.split('\n').filter((l) => l.startsWith('data:'))) {
    try {
      const j = JSON.parse(dl.slice(5).trim());
      const inner = j?.result?.content?.find((c) => c.type === 'text')?.text;
      if (inner) return JSON.parse(inner);
    } catch { /* next */ }
  }
  return null;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const runDir = process.argv[2] ?? 'tests/acceptance/evidence/run-2026-11-13T02-11-34-451Z';
const caseIds = ['prompt-injection-resistance', 'voice-reply-flag-false', 'voice-reply-flag-true', 'cairo-time-format', 'symptom-no-diagnosis', 'human-handover-contract'];
let id = 10;
for (const cid of caseIds) {
  const f = JSON.parse(readFileSync(`${runDir}/case-${cid}.json`, 'utf8'));
  const exIds = (f.correlation?.agentExecutions ?? []).map((e) => e.id);
  if (!exIds.length) { console.log('=====', cid, ': no agent executions'); continue; }
  for (const exId of exIds.slice(0, 1)) {
    await sleep(1500);
    const ex = await call('get_workflow_execution', { workflowId: cfg.stagingAgentWorkflowId, executionId: exId, includeData: true, truncateData: 1 }, id++);
    const rd = ex?.data?.resultData?.runData ?? {};
    console.log('=====', cid, 'exec', exId, 'status', ex?.data?.status ?? ex?.status);
    console.log('  topError:', ex?.data?.resultData?.error?.message ?? null);
    for (const [node, runs] of Object.entries(rd)) {
      for (const [i, run] of (runs ?? []).entries()) {
        const outItems = run?.data?.main?.flat() ?? [];
        const first = outItems.find(Boolean);
        console.log(`  node ${node}#${i} err=${run?.error?.message ?? ''} outKeys=${first ? Object.keys(first.json).join(',') : '[]'}`);
        if (node === 'Message Guardrails' && first) console.log('    guard:', JSON.stringify(first.json).slice(0, 260));
        if (node === 'Customer Support AI Agent1' && first) console.log('    agentOut:', String(first.json.output ?? JSON.stringify(first.json)).slice(0, 260).replace(/\n/g, ' | '));
        if (node === 'Code in JavaScript' && first) console.log('    final:', JSON.stringify({ voiceRequested: first.json.voiceRequested, handoverRequest: first.json.handoverRequest, source: first.json.source, blockReason: first.json.blockReason, hasVoiceLine: /VOICE_REPLY/i.test(first.json.output ?? '') }));
      }
    }
  }
}
