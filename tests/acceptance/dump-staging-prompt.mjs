// Fetch the staging agent prompt and dump structural info for defect fixes.
import { loadConfig } from './harness.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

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
const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fix', version: '1.0' } } });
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
const wf = await call('get_workflow_details', { workflowId: cfg.stagingAgentWorkflowId }, 1);
const node = wf?.workflow?.nodes?.find((n) => n.name === 'Customer Support AI Agent1');
const msg = node?.parameters?.options?.systemMessage ?? '';
writeFileSync('C:/Users/moham_oqbpsoe/AppData/Local/Temp/opencode/staging-prompt.txt', msg, 'utf8');
console.log('activeVersion:', wf?.workflow?.activeVersion?.id);
console.log('sameAsDraft:', wf?.workflow?.activeVersion?.sameAsDraft);
console.log('prompt length:', msg.length);
console.log('sections:');
for (const s of msg.split(/\n(?=# )/)) console.log('  -', s.split('\n')[0]);
console.log('agent options keys:', JSON.stringify(Object.keys(node?.parameters?.options ?? {})));
