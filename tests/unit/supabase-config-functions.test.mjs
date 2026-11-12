// Regression test for the issue-#35 deployment prerequisite: the edge gateway
// validates Supabase JWTs on function requests by default, but the n8n worker
// authenticates with `Authorization: Bearer <N8N_DELIVERY_TOKEN>` — a shared
// secret, NOT a JWT. Without the per-function gateway switch, the gateway
// rejects every worker request before the handler's constant-time token
// comparison can run.
//
// The assertion is deliberately narrow:
//   * `[functions.notification-delivery]` MUST set `verify_jwt = false`.
//   * That negation must not spread: only THIS function (and the pre-existing
//     `chat-webhook`, which validated itself long before #35) may disable the
//     gateway check. Every other function keeps the default.
//
// `supabase/config.toml` is tracked in this repository, so the regression
// test requires the scoped setting in every checkout and CI run.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../supabase/config.toml');

const functionsSections = (configText) => {
  // Split on top-of-line section headers; keep only `[functions.X]` ones.
  const lines = configText.split(/\r?\n/);
  const sections = new Map(); // name -> array of section lines
  let current = null;
  for (const line of lines) {
    const header = /^\[([^\]]+)\]\s*$/.exec(line.trim());
    if (header) {
      const name = header[1];
      current = name.startsWith('functions.') ? { name: name.slice('functions.'.length), body: [] } : null;
      if (current) sections.set(current.name, current.body);
      continue;
    }
    if (current) current.body.push(line);
  }
  return sections;
};

// `key = value` inside a section, ignoring commented-out lines.
const effective = (sectionLines, key) => {
  for (const raw of sectionLines) {
    const line = raw.trim();
    if (line.startsWith('#')) continue;
    const match = new RegExp(`${key}\\s*=\\s*(.+)`).exec(line);
    if (match) return match[1].trim();
  }
  return null;
};

describe('supabase config: gateway JWT validation scope', () => {
  test('notification-delivery opts out of gateway JWT validation; only pinned functions follow', () => {
    assert.ok(existsSync(CONFIG_PATH), 'tracked supabase/config.toml must exist in every checkout');
    const config = readFileSync(CONFIG_PATH, 'utf8');
    const sections = functionsSections(config);

    // The worker-token function MUST have the gateway check off, uncommented,
    // for the exact `[functions.notification-delivery]` section.
    assert.ok(sections.has('notification-delivery'),
      'supabase/config.toml must contain a [functions.notification-delivery] section');
    assert.equal(effective(sections.get('notification-delivery'), 'verify_jwt'), 'false',
      'verify_jwt = false is required for notification-delivery so the gateway does not reject the non-JWT worker token');

    // The opt-out must not leak beyond the pinned set. The pre-existing
    // chat-webhook opt-out is allowed but pinned: it predates #35 and must
    // not gain company it never had. issue #64 adds one more pinned opt-out:
    // the public clinic API serves anonymous visitors (no user JWT exists),
    // enforcing itself via RLS reads, handler validation, and server-side
    // rate limiting instead of a bearer token.
    for (const [name, body] of sections) {
      if (name === 'notification-delivery') continue;
      const value = effective(body, 'verify_jwt');
      if (name === 'chat-webhook') {
        assert.equal(value, 'false', 'pre-existing chat-webhook setting must stay exactly as it was');
        continue;
      }
      if (name === 'public-clinic-api') {
        assert.equal(value, 'false',
          'public-clinic-api serves anonymous visitors (issue #64); its opt-out stays pinned here');
        continue;
      }
      assert.ok(value !== 'false',
        `verify_jwt must not be disabled for other functions: [functions.${name}] has ${value}`);
    }
  });

  test('the handler still performs its own worker-token authentication (the real auth layer)', async () => {
    // The gateway switch is load-bearing context, not a substitute for auth:
    // the constant-time N8N_DELIVERY_TOKEN comparison must remain in
    // handler.js, guarding claim AND report.
    const handlerPath = resolve(dirname(fileURLToPath(import.meta.url)),
      '../../supabase/functions/notification-delivery/handler.js');
    const source = readFileSync(handlerPath, 'utf8');
    assert.match(source, /N8N_DELIVERY_TOKEN/, 'worker token remains the handler secret');
    assert.match(source, /timingSafeEqual/, 'the comparison stays constant-time');
    assert.match(source, /unauthorized['"]?,\s*401/, 'wrong/missing token still answers 401');
  });
});
