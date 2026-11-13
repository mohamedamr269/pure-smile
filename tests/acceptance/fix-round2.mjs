// Staging fixes: jailbreak threshold bump (handover false positive) + Cairo 24h time prompt rule.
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
const init = await send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fix2', version: '1.0' } } });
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
const w = wf?.workflow ?? {};
const agent = (w.nodes ?? []).find((n) => n.name === 'Customer Support AI Agent1');
const guard = (w.nodes ?? []).find((n) => n.name === 'Message Guardrails');
const msg = agent?.parameters?.options?.systemMessage ?? '';
if (!msg) throw new Error('prompt not found');

// Cairo 24h formatting rule — anchor on the existing TIME AND SLOT CONTRACT heading.
const anchor = '# TIME AND SLOT CONTRACT';
if (!msg.includes(anchor)) throw new Error('time contract heading not found');
const timeRule = `${anchor}\n\nWhen you state the clinic's opening or closing hours (from get_clinic_info), always write them as Cairo-local 24-hour HH:MM times, for example "10:00 - 22:00". Never write them as "10 ص" or "10 م" or "10 AM/PM". Times offered for booking follow the same 24-hour HH:MM rule.`;
let newMsg = msg.replace(anchor, timeRule);
const promptChanged = newMsg !== msg;

const guardParams = structuredClone(guard.parameters);
const jb = guardParams.guardrails.jailbreak;
const guardChanged = jb?.value?.threshold === 0.8;
if (guardChanged) jb.value.threshold = 0.95;

const operations = [];
if (promptChanged) {
  operations.push({ type: 'updateNodeParameters', nodeName: 'Customer Support AI Agent1', parameters: { options: { systemMessage: newMsg } } });
  console.log('prompt: Cairo 24h rule added (len', msg.length, '->', newMsg.length, ')');
}
if (guardChanged) {
  operations.push({ type: 'setNodeParameter', nodeName: 'Message Guardrails', path: '/guardrails/jailbreak/value/threshold', value: 0.95 });
  console.log('guardrails: jailbreak threshold 0.8 -> 0.95');
}
if (!operations.length) { console.log('nothing to change'); process.exit(0); }

const res = await call('update_workflow', {
  workflowId: cfg.stagingAgentWorkflowId,
  operations,
  versionName: 'Cairo 24h time rule + jailbreak threshold 0.95',
  versionDescription: '24-hour HH:MM formatting for clinic hours (cairo-time-format case); jailbreak threshold raised 0.8 to 0.95 to stop false positives on legitimate human-handover requests while keyword checks still catch explicit injection.',
}, 2);
console.log('update:', JSON.stringify(res).slice(0, 400));
