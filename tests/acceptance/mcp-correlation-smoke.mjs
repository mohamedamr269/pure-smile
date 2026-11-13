// Smoke test: MCP-protocol correlation path in the acceptance harness.
import { loadConfig, correlateExecutions } from './harness.mjs';
import { readFileSync } from 'node:fs';

const env = {};
for (const line of readFileSync('C:/Users/moham_oqbpsoe/Documents/pure-smile-secrets.ps1', 'utf8').split('\n')) {
  const m = line.match(/^\$env:(\w+) = "([^"]*)"/);
  if (m) env[m[1]] = m[2];
}
const cfg = loadConfig(env);
console.log('mcpUrl:', cfg.mcpUrl, '| token set:', !!cfg.mcpToken, '| staging MCP wf:', cfg.stagingMcpWorkflowId);
const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const corr = await correlateExecutions(cfg, 'availability-ineligible-combo-run-2026-11-13T00-05-53-123Z', since);
console.log('via:', corr?.via);
console.log('agentExecutions:', JSON.stringify(corr?.agentExecutions ?? corr?.error));
console.log('toolOrder:', JSON.stringify(corr?.toolOrder));
console.log('toolCalls:', JSON.stringify(corr?.toolCalls ?? [], null, 1).slice(0, 900));
