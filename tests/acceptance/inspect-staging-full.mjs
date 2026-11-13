// Full structural dump of the staging agent workflow: nodes, params, connections.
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
const summary = {
  name: w.name,
  activeVersion: w.activeVersion?.id ?? null,
  connections: w.connections,
  nodes: (w.nodes ?? []).map((n) => ({
    name: n.name,
    type: n.type,
    v: n.typeVersion,
    position: n.position,
    credentials: n.credentials ? Object.keys(n.credentials) : null,
    parameters: n.type.includes('agent')
      ? { promptType: n.parameters.promptType, text: n.parameters.text, optionsKeys: Object.keys(n.parameters.options ?? {}), systemMessageLen: (n.parameters.options?.systemMessage ?? '').length, maxIterations: n.parameters.maxIterations ?? undefined }
      : (n.type.includes('guardrails') ? n.parameters : (n.type.includes('code') || n.type.includes('set') ? Object.keys(n.parameters) : n.parameters)),
  })),
};
writeFileSync('C:/Users/moham_oqbpsoe/AppData/Local/Temp/opencode/staging-wf-dump.json', JSON.stringify(wf?.workflow ?? {}, null, 1), 'utf8');
console.log(JSON.stringify(summary, null, 1).slice(0, 6000));
