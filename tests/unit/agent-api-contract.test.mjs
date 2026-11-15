// Contract guard for issue #70. Keep the published OpenAPI contract and
// executable curl guide in lockstep with every shipped HTTP operation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const openapi = readFileSync(new URL('../../docs/api/openapi.yaml', import.meta.url), 'utf8');
const curlGuide = readFileSync(new URL('../../docs/api/curl-examples.md', import.meta.url), 'utf8');

const operations = [
  ['GET', '/v1/services'],
  ['GET', '/v1/doctors'],
  ['GET', '/v1/doctors/{slug}'],
  ['GET', '/v1/clinic'],
  ['GET', '/v1/faqs'],
  ['GET', '/v1/availability'],
  ['POST', '/v1/appointments/booking'],
  ['POST', '/v1/appointments/lookup'],
  ['POST', '/v1/appointments/cancel'],
  ['POST', '/v1/appointments/reschedule'],
  ['POST', '/v1/appointments/verification/request'],
  ['POST', '/v1/appointments/verification/confirm'],
  ['GET', '/v1/staff/patients'],
  ['POST', '/v1/staff/patients'],
  ['GET', '/v1/staff/patients/contact-matches'],
  ['GET', '/v1/staff/patients/{patientId}'],
  ['PATCH', '/v1/staff/patients/{patientId}'],
  ['GET', '/v1/staff/appointments'],
  ['POST', '/v1/staff/appointments'],
  ['POST', '/v1/staff/appointments/{appointmentId}/reschedule'],
  ['POST', '/v1/staff/appointments/{appointmentId}/cancel'],
  ['PATCH', '/v1/staff/appointments/{appointmentId}/status'],
  ['POST', '/v1/staff/appointments/{appointmentId}/status'],
  ['GET', '/v1/admin/clinic-settings'],
  ['PATCH', '/v1/admin/clinic-settings'],
  ['GET', '/v1/admin/doctors'],
  ['POST', '/v1/admin/doctors'],
  ['PATCH', '/v1/admin/doctors/{slug}'],
  ['GET', '/v1/admin/services'],
  ['POST', '/v1/admin/services'],
  ['PATCH', '/v1/admin/services/{slug}'],
  ['GET', '/v1/admin/doctor-services'],
  ['POST', '/v1/admin/doctor-services'],
  ['DELETE', '/v1/admin/doctor-services/{doctor}/{service}'],
  ['GET', '/v1/admin/schedule/{doctor}/weekly-hours'],
  ['POST', '/v1/admin/schedule/{doctor}/weekly-hours'],
  ['DELETE', '/v1/admin/schedule/{doctor}/weekly-hours/{id}'],
  ['GET', '/v1/admin/schedule/{doctor}/exceptions'],
  ['PUT', '/v1/admin/schedule/{doctor}/exceptions/{date}'],
  ['DELETE', '/v1/admin/schedule/{doctor}/exceptions/{date}'],
];

const methods = new Set(['get', 'post', 'patch', 'put', 'delete']);
const lines = openapi.split(/\r?\n/);

function pathLines(path) {
  const start = lines.findIndex((line) => line === `  ${path}:`);
  assert.notEqual(start, -1, `OpenAPI is missing path ${path}`);
  let end = start + 1;
  while (end < lines.length && !/^  \/v1\//.test(lines[end]) && lines[end] !== 'components:') end += 1;
  return lines.slice(start, end);
}

function operationLines(method, path) {
  const section = pathLines(path);
  const start = section.findIndex((line) => line === `    ${method.toLowerCase()}:`);
  assert.notEqual(start, -1, `OpenAPI is missing ${method} ${path}`);
  let end = start + 1;
  while (end < section.length && !new RegExp(`^    (${[...methods].join('|')}):$`).test(section[end])) end += 1;
  return section.slice(start, end);
}

function headingSection(method, path) {
  const headingPattern = new RegExp(`^#{2,3} ${method} ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\?|\\s|$)`, 'm');
  const match = headingPattern.exec(curlGuide);
  assert.ok(match, `curl guide is missing a ${method} example for ${path}`);
  const nextHeading = /^#{2,3} (?:GET|POST|PATCH|PUT|DELETE) /gm;
  nextHeading.lastIndex = match.index + match[0].length;
  const next = nextHeading.exec(curlGuide);
  const section = curlGuide.slice(match.index, next?.index ?? curlGuide.length);
  assert.match(section, /curl\s+-sS/, `${method} ${path} needs a runnable curl command`);
  return section;
}

test('OpenAPI and curl documentation cover every shipped API operation', () => {
  assert.match(openapi, /^openapi:\s*3\.1\.0$/m);
  const operationIds = [];

  for (const [method, path] of operations) {
    const block = operationLines(method, path).join('\n');
    const id = /^\s+operationId:\s*([A-Za-z][A-Za-z0-9_]*)\s*$/m.exec(block)?.[1];
    assert.ok(id, `${method} ${path} needs an operationId`);
    operationIds.push(id);
    assert.match(block, /^\s+tags:\s*\[/m, `${method} ${path} needs a category tag`);
    if (['POST', 'PATCH', 'PUT'].includes(method) && !(method === 'POST' && path.endsWith('/cancel'))) {
      assert.match(block, /^\s+requestBody:\s*$/m, `${method} ${path} needs a request schema`);
      assert.match(block, /application\/json:/, `${method} ${path} needs JSON request content`);
      assert.match(block, /schema:/, `${method} ${path} needs a request body schema`);
    }
    assert.match(block, /^\s+responses:\s*$/m, `${method} ${path} needs documented responses`);
    headingSection(method, path);

    const responseBlocks = block.split(/^\s{6}'(\d{3})':/m).slice(1);
    for (let i = 0; i < responseBlocks.length; i += 2) {
      const status = Number(responseBlocks[i]);
      const response = responseBlocks[i + 1] ?? '';
      if (status >= 400) {
        assert.match(response, /(?:\$ref:|content:)/,
          `${method} ${path} ${status} needs a documented error response schema`);
      }
      if (status >= 200 && status < 300) {
        assert.match(response, /(?:\$ref:|content:)/,
          `${method} ${path} ${status} needs a documented success response schema`);
      }
    }
  }

  assert.equal(new Set(operationIds).size, operationIds.length, 'operationIds must be unique');
});

test('OpenAPI operations document usable auth for each role boundary', () => {
  assert.match(openapi, /^security:\s*\n\s+- anonKey: \[\]/m, 'patient routes inherit the public anon-key scheme');

  for (const [method, path] of operations.filter(([, p]) => p.startsWith('/v1/staff/'))) {
    const block = operationLines(method, path).join('\n');
    assert.match(block, /StaffBearer:\s*\[\]/, `${method} ${path} requires a staff bearer token`);
    assert.match(block, /anonKey:\s*\[\]/, `${method} ${path} requires the gateway anon key`);
  }

  for (const [method, path] of operations.filter(([, p]) => p.startsWith('/v1/admin/'))) {
    const block = operationLines(method, path).join('\n');
    assert.match(block, /AdminBearer:\s*\[\]/, `${method} ${path} requires an administrator bearer token`);
    assert.match(block, /adminAudience:\s*\[\]/, `${method} ${path} requires the separate audience secret`);
    assert.match(block, /anonKey:\s*\[\]/, `${method} ${path} requires the gateway anon key`);
  }
});

test('curl guide explains server-side agent credentials and safe patient self-service', () => {
  assert.match(curlGuide, /Using the APIs from an agent/);
  assert.match(curlGuide, /trusted agent backend/);
  assert.match(curlGuide, /service-role key/);
  assert.match(curlGuide, /x-admin-audience/);
  assert.match(curlGuide, /Booking ID alone never authorizes access/);
  assert.match(curlGuide, /Idempotency-Key/);
});

test('OpenAPI component references resolve to declared schemas or responses', () => {
  const references = [...openapi.matchAll(/\$ref:\s*['"]#\/components\/(schemas|responses)\/([^'"\s]+)['"]/g)];
  assert.ok(references.length > 0, 'the contract should use reusable schema/response components');

  for (const [, kind, name] of references) {
    const rootIndent = kind === 'schemas' ? '    ' : '    ';
    const declaration = new RegExp(`^${rootIndent}${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(?:$|\\{)`, 'm');
    assert.match(openapi, declaration, `OpenAPI ref #/components/${kind}/${name} must resolve`);
  }
});
