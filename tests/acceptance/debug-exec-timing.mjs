// Timing breakdown of execution 938 (injection 524).
import { loadConfig } from './harness.mjs';
import { readFileSync } from 'node:fs';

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
const exId = process.argv[2] ?? '938';
const ex = await call('get_workflow_execution', { workflowId: cfg.stagingAgentWorkflowId, executionId: exId, includeData: true, truncateData: 1 }, 1);
const rd = ex?.data?.resultData?.runData ?? {};
console.log('status:', ex?.data?.status ?? ex?.status);
for (const [node, runs] of Object.entries(rd)) {
  for (const run of (runs ?? [])) {
    console.log(node, '| start', run.startTime, '| ms', (run.executionTimeNs != null ? Number(run.executionTimeNs) / 1e6 : (run.executionTime ?? '?')), '| status', run.status, '| err', run.error?.message ?? '');
  }
}
