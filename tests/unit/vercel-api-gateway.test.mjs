// Guard for issue #63: the production API gateway. The canonical production
// base is https://pure-smile-clinic-egypt.vercel.app/api — every OpenAPI
// /v1/... path resolves under it because vercel.json rewrites proxy each
// route group to its Supabase Edge Function. These tests keep the Vercel
// route mappings, priority order, canonical OpenAPI server coverage, and the
// curl guide in lockstep.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const vercel = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
const openapi = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');
const curlGuide = readFileSync(new URL('../../docs/api/curl-examples.md', import.meta.url), 'utf8');

const CANONICAL_BASE = 'https://pure-smile-clinic-egypt.vercel.app/api';
const PROJECT_REF = 'ctjexgtwgmubkhxvjuow';
const SPA_FALLBACK = { source: '/(.*)', destination: '/index.html' };

const rewrites = vercel.rewrites;
const functions = (destination) =>
  /(public-clinic-api|staff-patient-api|staff-appointment-api|admin-clinic-api|notification-delivery|feedback-analysis-callback|deposit-payment-review)/.exec(destination)?.[1] ?? null;

// Route-group function each documented path is expected to resolve to.
const groupFunction = (path) => {
  if (path === '/v1/deposit-payment-review') return 'deposit-payment-review';
  if (path.startsWith('/v1/staff/patients')) return 'staff-patient-api';
  if (path.startsWith('/v1/staff/appointments')) return 'staff-appointment-api';
  if (path.startsWith('/v1/admin')) return 'admin-clinic-api';
  return 'public-clinic-api';
};

test('vercel.json is a rewrite map with the specific staff/admin routes before the public catch-all and the SPA fallback last', () => {
  assert.ok(Array.isArray(rewrites) && rewrites.length > 0, 'rewrites must be an array');
  assert.ok(rewrites.at(-1) !== undefined, 'rewrites must not be empty');

  const find = (predicate) => rewrites.findIndex(predicate);
  const staffPatients = find((r) => r.source.startsWith('/api/v1/staff/patients'));
  const staffAppointments = find((r) => r.source.startsWith('/api/v1/staff/appointments'));
  const staffFallback = find((r) => r.source === '/api/v1/staff/:path*');
  const admin = find((r) => r.source.startsWith('/api/v1/admin'));
  const publicCatchAll = find((r) => r.source === '/api/v1/:path*');
  const notificationDelivery = find((r) => r.source === '/api/v1/notification-delivery');
  const feedbackCallback = find((r) => r.source === '/api/v1/feedback-analysis-callback');
  const depositReview = find((r) => r.source === '/api/v1/deposit-payment-review');
  const depositReviewSlash = find((r) => r.source === '/api/v1/deposit-payment-review/');
  const spa = find((r) => r.source === SPA_FALLBACK.source);

  assert.notEqual(staffPatients, -1, 'staff patient routes must be rewritten');
  assert.notEqual(staffAppointments, -1, 'staff appointment routes must be rewritten');
  assert.notEqual(staffFallback, -1, 'unknown staff paths must stay within an authenticated staff function');
  assert.notEqual(admin, -1, 'admin routes must be rewritten');
  assert.notEqual(publicCatchAll, -1, 'a remaining /api/v1 catch-all rewrite must exist');
  assert.notEqual(notificationDelivery, -1, 'notification delivery must have a stable Vercel URL');
  assert.notEqual(feedbackCallback, -1, 'the feedback analysis callback must have a stable Vercel URL');
  assert.notEqual(depositReview, -1, 'deposit review must have a stable Vercel URL');
  assert.notEqual(depositReviewSlash, -1, 'deposit review with a trailing slash must use the same function');
  assert.notEqual(spa, -1, 'the SPA fallback must stay after the API rewrites');

  // Priority: specific groups before the public catch-all, API before SPA.
  assert.ok(staffPatients < staffAppointments, 'staff/patients rewrites come before staff/appointments');
  assert.ok(staffAppointments < staffFallback, 'specific staff rewrites come before the staff fallback');
  assert.ok(staffFallback < admin, 'staff routes stay before admin and public fallback');
  assert.ok(admin < publicCatchAll, 'specific rewrites come before the public catch-all');
  assert.ok(notificationDelivery < publicCatchAll, 'notification delivery must not fall through to the public API');
  assert.ok(feedbackCallback < publicCatchAll, 'the feedback analysis callback must not fall through to the public API');
  assert.ok(depositReview < publicCatchAll, 'deposit review must not fall through to the public API');
  assert.ok(depositReviewSlash < publicCatchAll, 'deposit review slash route must not fall through to the public API');
  assert.ok(publicCatchAll < spa, 'API rewrites come before the SPA fallback');
  assert.equal(rewrites.at(-1).source, SPA_FALLBACK.source, 'the SPA fallback stays last');
  assert.equal(rewrites.at(-1).destination, SPA_FALLBACK.destination, 'the SPA fallback stays unchanged');
  assert.ok(admin < rewrites.findIndex((r) => r.source === '/api/v1/admin/:path*'), 'bare admin before its suffix rewrite');
});

test('rewrite destinations target the documented Pure Smile project from the canonical base and preserve the path suffix', () => {
  for (const rewrite of rewrites) {
    if (rewrite === rewrites.at(-1)) continue; // SPA fallback is local
    assert.match(rewrite.source, /^\/api\//, `rewrite source ${rewrite.source} must sit under /api`);

    const destination = new URL(rewrite.destination);
    assert.equal(destination.origin, `https://${PROJECT_REF}.supabase.co`,
      `rewrite destination ${rewrite.destination} must target the documented project ref`);
    const fn = functions(rewrite.destination);
    assert.ok(fn, `destination ${rewrite.destination} must target a known edge function`);
    if (rewrite.source === '/api/v1/notification-delivery') {
      assert.equal(fn, 'notification-delivery');
      assert.equal(destination.pathname, '/functions/v1/notification-delivery');
      continue;
    }
    if (rewrite.source === '/api/v1/feedback-analysis-callback') {
      assert.equal(fn, 'feedback-analysis-callback');
      assert.equal(destination.pathname, '/functions/v1/feedback-analysis-callback');
      continue;
    }
    if (rewrite.source === '/api/v1/deposit-payment-review') {
      assert.equal(fn, 'deposit-payment-review');
      assert.equal(destination.pathname, '/functions/v1/deposit-payment-review');
      continue;
    }
    if (rewrite.source === '/api/v1/deposit-payment-review/') {
      assert.equal(fn, 'deposit-payment-review');
      assert.equal(destination.pathname, '/functions/v1/deposit-payment-review');
      continue;
    }
    // Suffix preservation: the upstream pathname mirrors the source path
    // after the /api/v1 gateway prefix, keeping the /v1 version prefix.
    const sourceSuffix = rewrite.source.slice('/api/v1'.length);
    assert.equal(destination.pathname, `/functions/v1/${fn}/v1${sourceSuffix}`,
      `destination ${rewrite.destination} must preserve the suffix of ${rewrite.source}`);
  }

  const bare = (source) => rewrites.find((r) => r.source === source);
  assert.equal(functions(bare('/api/v1/staff/patients/:path*').destination), 'staff-patient-api');
  assert.equal(functions(bare('/api/v1/staff/appointments/:path*').destination), 'staff-appointment-api');
  assert.equal(functions(bare('/api/v1/admin/:path*').destination), 'admin-clinic-api');
  assert.equal(functions(bare('/api/v1/:path*').destination), 'public-clinic-api');
  assert.equal(functions(bare('/api/v1/notification-delivery').destination), 'notification-delivery');
  assert.equal(functions(bare('/api/v1/feedback-analysis-callback').destination), 'feedback-analysis-callback');
  assert.equal(functions(bare('/api/v1/deposit-payment-review').destination), 'deposit-payment-review');

  assert.match(rewrites.find((r) => r.source === '/api/v1/staff/patients').destination,
    /\/functions\/v1\/staff-patient-api\/v1\/staff\/patients$/);
});

// Simulate Vercel's first-match-wins rewrite evaluation for every documented
// path template (path parameters replaced with a sample value) plus the bare
// group roots.
const resolveRewrite = (apiPath) => {
  const escape = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  for (const rewrite of rewrites) {
    const pattern = rewrite.source === '/(.*)'
      ? /^\/(?:.*)$/
      : new RegExp(`^${escape(rewrite.source.replace(':path*', '§SUFFIX§')).replace('§SUFFIX§', '(?:.*)')}$`);
    if (pattern.test(apiPath)) return rewrite;
  }
  return null;
};

test('every documented OpenAPI path resolves through the gateway to its edge function at the canonical base', () => {
  const paths = [...openapi.matchAll(/^  (\/v1[^:]*):$/gm)].map((match) => match[1]);
  assert.ok(paths.length >= 24, `the contract should document every path (found ${paths.length})`);

  for (const path of paths) {
    assert.match(path, /^\/v1\//, `path ${path} must stay versioned under /v1`);

    const sample = path.replace(/\{[^}]+\}/g, 'x-123');
    for (const resolved of [`${CANONICAL_BASE}${sample}`, `https://pure-smile-clinic-egypt.vercel.app/api${path.replace(/\{[^}]+\}/g, 'x-123')}/`]) {
      const rewrite = resolveRewrite(new URL(resolved).pathname);
      assert.ok(rewrite, `gateway path ${resolved} must match a rewrite`);
      assert.equal(functions(rewrite.destination), groupFunction(path),
        `${resolved} must proxy to ${groupFunction(path)} (matched ${rewrite.source})`);
    }
  }

  // Bare group roots hit their own (non-suffix) rewrite first.
  assert.equal(functions(resolveRewrite('/api/v1/staff/patients').destination), 'staff-patient-api');
  assert.equal(functions(resolveRewrite('/api/v1/staff/appointments').destination), 'staff-appointment-api');
  assert.equal(functions(resolveRewrite('/api/v1/admin').destination), 'admin-clinic-api');
  // Priority: a staff path must never fall through to the public catch-all.
  const staffRoute = resolveRewrite('/api/v1/staff/patients/a4ea0d63-208f-40a8-9e75-1611f659c5ae');
  assert.equal(functions(staffRoute.destination), 'staff-patient-api');
  const staffAppointmentRoute = resolveRewrite('/api/v1/staff/appointments/3b09dc79-99f3-4e89-a590-b97cbb139580/status');
  assert.equal(functions(staffAppointmentRoute.destination), 'staff-appointment-api');
  const unknownStaffRoute = resolveRewrite('/api/v1/staff/unknown-operation');
  assert.equal(functions(unknownStaffRoute.destination), 'staff-appointment-api',
    'an unknown staff route must not fall through to the public API function');
});

test('notification-delivery has an exact Vercel proxy route to the worker function', () => {
  const rewrite = resolveRewrite('/api/v1/notification-delivery');
  assert.ok(rewrite);
  assert.equal(rewrite.source, '/api/v1/notification-delivery');
  const destination = new URL(rewrite.destination);
  assert.equal(destination.pathname, '/functions/v1/notification-delivery');
  assert.equal(destination.origin, `https://${PROJECT_REF}.supabase.co`);
  assert.match(curlGuide, /https:\/\/pure-smile-clinic-egypt\.vercel\.app\/api\/v1\/notification-delivery/);
  assert.match(curlGuide, /"op":"claim"/);
  assert.match(curlGuide, /"op":"report"/);
});

test('OpenAPI uses only the canonical Vercel gateway for every operation', () => {
  const openapiLines = openapi.split(/\r?\n/);
  const serversStart = openapiLines.indexOf('servers:');
  assert.notEqual(serversStart, -1, 'the OpenAPI contract must declare servers');
  const serverLines = [];
  for (let i = serversStart + 1; i < openapiLines.length; i++) {
    if (!openapiLines[i].startsWith('  ')) break;
    serverLines.push(openapiLines[i]);
  }
  const serversBlock = serverLines.join('\n');
  assert.match(serversBlock, /url: https:\/\/pure-smile-clinic-egypt\.vercel\.app\/api/,
    'the canonical gateway base must be the first documented server');
  assert.match(serverLines[0] ?? serversBlock, /^  - url: https:\/\/pure-smile-clinic-egypt\.vercel\.app\/api$/,
    'the canonical gateway base must be the FIRST (primary) server');
  assert.equal((serversBlock.match(/^  - url:/gm) ?? []).length, 1,
    'only the Vercel gateway is an OpenAPI server because function-specific upstreams are selected by Vercel');

  // No path/operation-level server overrides may bypass the canonical base.
  const overrides = [...openapi.matchAll(/^    servers:\n(?:\s+.*\n)+/gm)];
  assert.deepEqual(overrides, [], 'OpenAPI must not declare path-level server overrides; the canonical gateway serves every path');
});

// Collect every OpenAPI operation dynamically so a newly shipped route cannot
// slip out of the curl guide unnoticed.
const openapiOperations = () => {
  const lines = openapi.split(/\r?\n/);
  const operations = [];
  let currentPath = null;
  let section = [];
  const flush = () => {
    if (currentPath) {
      for (const line of section) {
        const method = /^    (get|post|patch|put|delete):$/.exec(line)?.[1];
        if (method) operations.push([method.toUpperCase(), currentPath]);
      }
    }
    currentPath = null;
    section = [];
  };
  for (const line of lines) {
    const path = /^  (\/v1[^:]*):$/.exec(line);
    if (path) {
      flush();
      currentPath = path[1];
      continue;
    }
    if (/^(security|tags|components):$/.test(line)) flush();
    if (currentPath) section.push(line);
  }
  flush();
  return operations;
};

const sectionForHeading = (method, path) => {
  const headingPattern = new RegExp(`^#{2,3} ${method} ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\?|\\s|$)`, 'm');
  const match = headingPattern.exec(curlGuide);
  assert.ok(match, `curl guide is missing a ${method} example for ${path}`);
  const nextHeading = /^#{2,3} (?:GET|POST|PATCH|PUT|DELETE) /gm;
  nextHeading.lastIndex = match.index + match[0].length;
  const next = nextHeading.exec(curlGuide);
  return curlGuide.slice(match.index, next?.index ?? curlGuide.length);
};

test('every OpenAPI operation has a matching copyable curl example against the canonical base', () => {
  const operations = openapiOperations();
  assert.ok(operations.length >= 37, `the OpenAPI contract should declare its shipped operations (found ${operations.length})`);

  for (const [method, path] of operations) {
    const section = sectionForHeading(method, path);
    assert.match(section, /curl\s+-sS/, `${method} ${path} needs a runnable curl command`);
    assert.match(section, /"[^"]*"(?:\\|\n|\s)*-H/, `${method} ${path} example should show its required headers`);
    if (path.startsWith('/v1/staff/')) {
      assert.match(section, /apikey: \$SUPABASE_ANON_KEY/, `${method} ${path} needs the gateway anon-key header`);
      assert.match(section, /Authorization: Bearer \$[A-Z_]+_ACCESS_TOKEN/, `${method} ${path} needs an authenticated staff token`);
    } else if (path.startsWith('/v1/admin/')) {
      assert.match(section, /apikey: \$SUPABASE_ANON_KEY/, `${method} ${path} needs the gateway anon-key header`);
      assert.match(section, /Authorization: Bearer \$[A-Z_]+_ACCESS_TOKEN/, `${method} ${path} needs an authenticated admin token`);
      assert.match(section, /x-admin-audience: \$ADMIN_API_AUDIENCE/, `${method} ${path} needs the administrator audience header`);
    } else if (path === '/v1/deposit-payment-review') {
      assert.match(section, /x-deposit-review-secret: \$DEPOSIT_PAYMENT_REVIEW_SECRET/,
        `${method} ${path} uses its dedicated server-to-server secret`);
      assert.doesNotMatch(section, /apikey: \$ANON/,
        `${method} ${path} must not present the public anon key as its authentication`);
    } else {
      assert.match(section, /apikey: \$ANON/, `${method} ${path} needs the public gateway anon-key header required by OpenAPI`);
    }
    if (['POST', 'PATCH', 'PUT'].includes(method) && !(method === 'POST' && path.endsWith('/cancel'))) {
      assert.match(section, /-d\s*'?/, `${method} ${path} example should show a request body`);
    }
  }

  // Canonical base is the guide's production default.
  assert.match(curlGuide, new RegExp(`BASE=${CANONICAL_BASE.replace(/[.]/g, '\\.')}`),
    'the curl guide must default to the canonical Vercel API base');
  assert.ok(!curlGuide.includes('<project-ref>'), 'direct placeholder project refs must not survive as production defaults');
  assert.match(curlGuide, /127\.0\.0\.1:54321/, 'local/testing alternatives are kept and marked');
});

test('the curl guide documents the server-side agent auth boundaries for the gateway', () => {
  assert.match(curlGuide, /staff-patient-api/);
  assert.match(curlGuide, /staff-appointment-api/);
  assert.match(curlGuide, /admin-clinic-api/);
  assert.match(curlGuide, /public-clinic-api/);
  assert.match(curlGuide, /anon key/);
  assert.match(curlGuide, /Idempotency-Key/);
  assert.match(curlGuide, /Booking ID alone never authorizes access/);
  assert.match(curlGuide, /Staff JWT|staff sign-in flow/);
  assert.match(curlGuide, /x-admin-audience/);
  assert.match(curlGuide, /supabase secrets set/);
  assert.match(curlGuide, /service-role key/);
  assert.match(curlGuide, /rotate/i, 'the guide explains credential rotation');
  assert.match(curlGuide, /never.*browser.*prompt|browser, model prompt, or patient/,
    'the guide forbids exposing secrets to browsers or prompts');
});
