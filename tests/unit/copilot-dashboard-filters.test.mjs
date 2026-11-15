// Unit tests for src/lib/copilotDashboard.ts — pure validation of the voice
// copilot's dashboard tool parameters (issue #184). No network, no React.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DASHBOARD_TOOL_FIELDS, parseDashboardFilterParameters } from '../../src/lib/copilotDashboard.ts';

test('DASHBOARD_TOOL_FIELDS enumerates exactly the supported filter keys', () => {
  assert.deepEqual([...DASHBOARD_TOOL_FIELDS].sort(), ['date_from', 'date_to', 'doctor', 'service', 'status']);
});

test('empty or null parameters are valid and yield no overrides', () => {
  for (const input of [{}, null, undefined]) {
    const parsed = parseDashboardFilterParameters(input, { allowStatus: true });
    assert.deepEqual(parsed, { ok: true, value: {} });
  }
});

test('string filters are trimmed and passed through', () => {
  const parsed = parseDashboardFilterParameters(
    { date_from: ' 2026-11-01 ', doctor: ' dr-mariam-ahmed ', service: 'teeth-cleaning', status: 'confirmed' },
    { allowStatus: true },
  );
  assert.deepEqual(parsed, {
    ok: true,
    value: { date_from: '2026-11-01', doctor: 'dr-mariam-ahmed', service: 'teeth-cleaning', status: 'confirmed' },
  });
});

test('blank strings are dropped so server defaults apply', () => {
  const parsed = parseDashboardFilterParameters({ date_from: '   ', doctor: '' }, { allowStatus: true });
  assert.deepEqual(parsed, { ok: true, value: {} });
});

test('unknown field names are refused', () => {
  const parsed = parseDashboardFilterParameters({ rating: 3 }, { allowStatus: true });
  assert.deepEqual(parsed, { ok: false, code: 'unsupported_dashboard_field' });
});

test('status is refused for the feedback dashboard but accepted for reception', () => {
  const feedback = parseDashboardFilterParameters({ status: 'confirmed' }, { allowStatus: false });
  assert.deepEqual(feedback, { ok: false, code: 'unsupported_dashboard_field' });
  const reception = parseDashboardFilterParameters({ status: 'completed' }, { allowStatus: true });
  assert.deepEqual(reception, { ok: true, value: { status: 'completed' } });
});

test('non-string filter values are refused', () => {
  assert.deepEqual(parseDashboardFilterParameters({ doctor: 7 }, { allowStatus: true }), { ok: false, code: 'invalid_dashboard_filters' });
  assert.deepEqual(parseDashboardFilterParameters({ date_from: ['x'] }, { allowStatus: true }), { ok: false, code: 'invalid_dashboard_filters' });
});

test('dates must be YYYY-MM-DD when supplied', () => {
  assert.deepEqual(parseDashboardFilterParameters({ date_from: '2026-1-1' }, { allowStatus: true }), { ok: false, code: 'invalid_dashboard_filters' });
  assert.deepEqual(parseDashboardFilterParameters({ date_to: 'not-a-date' }, { allowStatus: false }), { ok: false, code: 'invalid_dashboard_filters' });
  assert.equal(parseDashboardFilterParameters({ date_from: '2026-11-16' }, { allowStatus: true }).ok, true);
});

test('reception status must be a known operational status', () => {
  assert.deepEqual(parseDashboardFilterParameters({ status: 'booked' }, { allowStatus: true }), { ok: false, code: 'invalid_dashboard_filters' });
});
