// Dump the current staging agent workflow structure.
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
const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'inspect', version: '1.0' } } });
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
const w = wf?.workflow ?? {};
console.log('name:', w.name, '| nodes:', w.nodeCount, '| activeVersion:', w.activeVersion?.id ?? null, '| sameAsDraft:', w.activeVersion?.sameAsDraft);
for (const n of w.nodes ?? []) {
  const p = n.parameters ?? {};
  console.log(`- ${n.name} [${n.type}]`);
  if (n.type.includes('agent')) {
    console.log('   promptType:', p.promptType, '| text:', JSON.stringify(p.text)?.slice(0, 120), '| options.systemMessage length:', (p.options?.systemMessage ?? '').length);
  }
  if (n.type.includes('lmChat')) {
    console.log('   model:', JSON.stringify(p.model ?? p.value).slice(0, 120));
  }
}
// versions: how many recent versions
const hist = await call('get_workflow_history', { workflowId: cfg.stagingAgentWorkflowId, limit: 10 }, 2);
for (const v of hist?.versions ?? []) console.log('version:', v.versionId?.slice(0, 8), '|', v.name, '|', v.createdAt);
