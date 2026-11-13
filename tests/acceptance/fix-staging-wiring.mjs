// Step 1: repair the staging workflow node references (Bugs A/B/C) + chat output alias.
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
      if (j.error) return { __error: j.error };
      const inner = j?.result?.content?.find((c) => c.type === 'text')?.text;
      if (inner) return JSON.parse(inner);
      if (j?.result) return j.result;
    } catch { /* next */ }
  }
  return { __raw: text.slice(0, 400) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wf = await call('get_workflow_details', { workflowId: cfg.stagingAgentWorkflowId }, 1);
const w = wf?.workflow ?? {};
const nodes = Object.fromEntries((w.nodes ?? []).map((n) => [n.name, n]));
const rep = (name, oldStr, newStr) => {
  let code = nodes[name].parameters.jsCode;
  if (!code.includes(oldStr)) throw new Error(`${name}: anchor not found: ${oldStr.slice(0, 60)}`);
  code = code.replaceAll(oldStr, newStr);
  return code;
};

// Bug A: Build Pass Output reads the trigger (no fullMessage) / a node that doesn't exist here.
const passCode = rep('Build Pass Output',
  "try { src = $('When chat message received').item.json; }\ncatch (e) { src = $('When Executed by Another Workflow').first().json; }",
  "try { src = $('Edit Fields1').item.json; }\ncatch (e) { src = $('When chat message received').item.json; }");

// Bug B: Build Block Reply references a node from the user's original workflow.
const blockCode = rep('Build Block Reply',
  "try { src = $('When Executed by Another Workflow').item.json; }\ncatch (e) { src = $('When Executed by Another Workflow').first().json; }",
  "try { src = $('Edit Fields1').item.json; }\ncatch (e) { src = {}; }");

// Bug B + chat webhook output: final code node must resolve src and expose `output` for the chat trigger.
let finalCode = rep('Code in JavaScript',
  "const TRIGGER = 'When Executed by Another Workflow';",
  "const TRIGGER = 'Edit Fields1';");
if (!/\boutput:/.test(finalCode)) {
  finalCode = finalCode.replace('    customerText,\n    shouldReply', '    output: customerText,\n    customerText,\n    shouldReply');
}

const operations = [
  { type: 'updateNodeParameters', nodeName: 'Build Pass Output', parameters: { jsCode: passCode } },
  { type: 'updateNodeParameters', nodeName: 'Build Block Reply', parameters: { jsCode: blockCode } },
  { type: 'updateNodeParameters', nodeName: 'Code in JavaScript', parameters: { jsCode: finalCode } },
];

// Bug C: drop the duplicated Guardrails -> Build Block Reply connection (output index 2).
operations.push({ type: 'removeConnection', source: 'Message Guardrails', target: 'Build Block Reply', sourceIndex: 2, targetIndex: 0 });

await sleep(1200);
const res = await call('update_workflow', {
  workflowId: cfg.stagingAgentWorkflowId,
  operations,
  versionName: 'Fix node references + chat output alias',
  versionDescription: 'Point code nodes at Edit Fields1 (fullMessage/sessionId source), remove duplicate guardrail connection, expose output field for the chat webhook.',
}, 2);
console.log('update:', JSON.stringify(res).slice(0, 500));
