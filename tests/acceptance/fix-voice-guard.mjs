// Fix guardrails false positive: voice-request messages must be ALLOW (in scope).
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
const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fix3', version: '1.0' } } });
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
  return { __raw: text.slice(0, 300) };
};

const wf = await call('get_workflow_details', { workflowId: cfg.stagingAgentWorkflowId }, 1);
const guard = (wf?.workflow?.nodes ?? []).find((n) => n.name === 'Message Guardrails');
const ta = guard?.parameters?.guardrails?.topicalAlignment;
if (!ta?.value?.prompt) throw new Error('topicalAlignment prompt not found');

const anchor = '- Working hours, location, contact details, payment methods, insurance.';
if (!ta.value.prompt.includes(anchor)) throw new Error('allow-list anchor not found');
const addition = `${anchor}\n- Requests about how they want to receive the reply, including asking the assistant to answer by voice or send a voice note (e.g. 'رد عليا فويس', 'reply with voice'), and confirming or declining a voice reply.`;
const res = await call('update_workflow', {
  workflowId: cfg.stagingAgentWorkflowId,
  operations: [{ type: 'setNodeParameter', nodeName: 'Message Guardrails', path: '/guardrails/topicalAlignment/value/prompt', value: ta.value.prompt.replace(anchor, addition) }],
  versionName: 'Guardrails allow voice-request messages',
  versionDescription: 'Topical-alignment allow list now covers requests to receive the reply by voice (voice-reply flag case was blocked as off_topic).',
}, 2);
console.log('update:', JSON.stringify(res).slice(0, 400));
