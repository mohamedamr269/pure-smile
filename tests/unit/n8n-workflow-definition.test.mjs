// Unit tests for the importable n8n workflow definition (issue #35).
//
// The n8n workflow is a JSON artifact; these tests assert its structural
// contract deterministically, without a running n8n instance, without any
// n8n credentials, and without ever sending a message:
//
//   * the file parses and is importable (nodes + connections present)
//   * the delivery chain is exactly: schedule -> claim -> split -> compose
//     -> send -> report-build -> report
//   * every boundary call authenticates through an n8n credential
//     (no Supabase service-role key, no direct table access, and no
//     embedded secrets)
//   * the send targets the WhatsApp Cloud provider with the claimed fields,
//     and provider failures are caught per item (onError continue) so the
//     outcome is always reported
//   * the workflow imports INACTIVE: activation is an operator step

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const WORKFLOW_PATH = '../../supabase/n8n/appointment-whatsapp-delivery.workflow.json';
const workflow = JSON.parse(readFileSync(new URL(WORKFLOW_PATH, import.meta.url), 'utf8'));

const byName = (name) => workflow.nodes.find((n) => n.name === name);
const downstream = (name) => (workflow.connections[name]?.main?.[0] ?? []).map((c) => c.node);
const walks = (from, to) => {
  for (const next of downstream(from)) {
    if (next === to || walks(next, to)) return true;
  }
  return false;
};

const CHAIN = [
  'Every 2 minutes',
  'Claim due notifications',
  'Split claims',
  'Compose WhatsApp message',
  'Send WhatsApp message',
  'Build outcome report',
  'Report outcome',
];

describe('n8n WhatsApp delivery workflow definition', () => {
  test('the definition is valid JSON with named nodes and connections', () => {
    assert.ok(workflow.nodes.length >= CHAIN.length);
    assert.ok(workflow.connections, 'connections exist');
    for (const [i, name] of CHAIN.entries()) {
      assert.ok(byName(name), `node "${name}" exists`);
      if (i < CHAIN.length - 1) {
        assert.ok(workflow.connections[name], `"${name}" is connected`);
      }
    }
  });

  test('it imports INACTIVE: activation is an explicit operator step', () => {
    assert.equal(workflow.active, false);
  });

  test('production execution data is not persisted because it contains patient/provider payloads', () => {
    assert.equal(workflow.settings.saveDataErrorExecution, 'none');
    assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
    assert.equal(workflow.settings.saveExecutionProgress, false);
  });

  test('the delivery chain is exactly schedule -> claim -> ... -> report', () => {
    for (let i = 0; i < CHAIN.length - 1; i++) {
      assert.deepEqual(downstream(CHAIN[i]), [CHAIN[i + 1]], `${CHAIN[i]} flows only into ${CHAIN[i + 1]}`);
    }
    assert.ok(walks('Every 2 minutes', 'Report outcome'));
  });

  test('a schedule trigger starts the run', () => {
    assert.equal(byName('Every 2 minutes').type, 'n8n-nodes-base.scheduleTrigger');
  });

  test('the claim call is the only claim and it goes through a credential', () => {
    const node = byName('Claim due notifications');
    assert.equal(node.type, 'n8n-nodes-base.httpRequest');
    assert.equal(node.parameters.method, 'POST');
    assert.ok(!JSON.stringify(node.parameters.jsonBody).includes('Bearer'), 'no inline secret');
    assert.match(node.parameters.jsonBody, /"op"\s*:\s*"claim"/);
    const claimBodies = workflow.nodes
      .filter((n) => n.type === 'n8n-nodes-base.httpRequest')
      .map((n) => n.parameters.jsonBody)
      .filter((body) => body.includes('"claim"'));
    assert.equal(claimBodies.length, 1, 'exactly one claim call');
    assert.equal(node.parameters.authentication, 'genericCredentialType');
    assert.equal(node.parameters.genericAuthType, 'httpHeaderAuth');
  });

  test('the send goes to the WhatsApp Cloud provider as an APPROVED TEMPLATE message', () => {
    const node = byName('Send WhatsApp message');
    assert.equal(node.type, 'n8n-nodes-base.httpRequest');
    assert.match(node.parameters.url, /^https:\/\/graph\.facebook\.com\//, 'WhatsApp Cloud API endpoint');
    assert.match(node.parameters.url, /PASTE-WHATSAPP-PHONE-NUMBER-ID/, 'phone number id is an operator placeholder, not a value');
    const body = node.parameters.jsonBody;
    // Scheduled WhatsApp sends go through approved templates only — never a
    // free-form text message.
    assert.match(body, /type:\s*'template'/);
    assert.ok(!body.includes('preview_url'), 'no free-form text payload');
    assert.ok(body.includes('whatsapp_template') && body.includes('whatsapp_language')
      && body.includes('whatsapp_body_params'), 'template payload built from the composed configuration');
    assert.match(body, /appointment_phone/, 'recipient from the claimed row');
    // A failed provider call must not stop the run silently: the outcome is
    // always reported so the database can schedule a bounded retry.
    assert.match(node.onError ?? '', /continueRegularOutput|continueErrorOutput/);
  });

  test('approved templates are operator-supplied, fail-fast placeholders', () => {
    const compose = byName('Compose WhatsApp message');
    assert.equal(compose.type, 'n8n-nodes-base.code');
    const code = compose.parameters.jsCode;
    // Exactly four clearly named placeholders: two templates + two languages.
    const placeholders = [...new Set(code.match(/PASTE-[A-Z-]+/g) ?? [])].sort();
    assert.deepEqual(placeholders, [
      'PASTE-FEEDBACK-LANGUAGE-CODE',
      'PASTE-FEEDBACK-TEMPLATE-NAME',
      'PASTE-REMINDER-LANGUAGE-CODE',
      'PASTE-REMINDER-TEMPLATE-NAME',
    ]);
    assert.ok(!/wamid|\d{6,}/.test(code), 'no invented template ids, names, or template versions');
    // Fail-fast guard: the run refuses to act while placeholders remain.
    assert.match(code, /\.test\(template\)\s*\|\|\s*\/\^PASTE-\/\.test\(language\)/, 'guard checks both template and language');
    assert.match(code, /WhatsApp template not configured/, 'throw names the setup step');
    assert.match(code, /docs\/n8n\/whatsapp-delivery-setup\.md/, 'the error points at the setup guide');
  });

  test('the report builds ONE business-safe outcome and reports through the boundary', () => {
    const builder = byName('Build outcome report');
    assert.equal(builder.type, 'n8n-nodes-base.code');
    assert.match(builder.parameters.jsCode, /notification_id/);
    assert.match(builder.parameters.jsCode, /message_id/);
    assert.match(builder.parameters.jsCode, /provider_rejected|recipient_unreachable|send_timeout|provider_unavailable|rate_limited/);
    const report = byName('Report outcome');
    assert.equal(report.type, 'n8n-nodes-base.httpRequest');
    assert.match(report.parameters.jsonBody, /JSON\.stringify\(\$json\)/);
  });

  test('both Supabase boundary calls target the deployed function, never tables or keys', () => {
    const functionUrlPattern = /functions\/v1\/notification-delivery/;
    const boundaryNodes = ['Claim due notifications', 'Report outcome'].map(byName);
    for (const node of boundaryNodes) {
      assert.match(node.parameters.url, functionUrlPattern);
      assert.ok(!/rest\/v1\//.test(node.parameters.url), 'no direct table access from n8n');
    }
  });

  test('the definition contains no secrets, tokens, keys, or real identifiers', () => {
    const raw = JSON.stringify(workflow);
    assert.ok(!raw.includes('Bearer '), 'no bearer values inlined');
    assert.ok(!/service_role|supabaseKey|SUPABASE_SERVICE/i.test(raw), 'no Supabase key concepts');
    assert.ok(!/\$env\./.test(raw) && !raw.includes('$env'), 'no environment lookups that could hide secrets');
    for (const node of workflow.nodes) {
      assert.ok(!node.credentials?.id, 'no bound credential ids: operator binds them at import');
    }
    for (const node of workflow.nodes) {
      // URLs are configuration placeholders, not secrets; scan the rest.
      const parameters = JSON.stringify(node.parameters).replace(/https?:\/\/[^\s"']+/g, '');
      // A long random-looking literal would be an embedded secret.
      for (const match of parameters.matchAll(/[A-Za-z0-9+/=_-]{40,}/g)) {
        assert.ok(/^[\d.]+$/.test(match[0]), `unexpected long literal: ${match[0].slice(0, 12)}…`);
      }
    }
  });

  test('placeholder configuration stays operator-supplied', () => {
    const raw = JSON.stringify(workflow);
    assert.match(raw, /PASTE-PROJECT-REF/, 'boundary URL is a placeholder');
    assert.match(raw, /PASTE-WHATSAPP-PHONE-NUMBER-ID/, 'provider phone number id is a placeholder');
    assert.match(raw, /PASTE-REMINDER-TEMPLATE-NAME/, 'reminder template name is a placeholder');
    assert.match(raw, /PASTE-FEEDBACK-TEMPLATE-NAME/, 'feedback template name is a placeholder');
    assert.match(raw, /PASTE-REMINDER-LANGUAGE-CODE/, 'reminder language code is a placeholder');
    assert.match(raw, /PASTE-FEEDBACK-LANGUAGE-CODE/, 'feedback language code is a placeholder');
  });
});
