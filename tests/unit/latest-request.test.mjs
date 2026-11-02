import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LatestRequest } from '../../src/lib/latestRequest.ts';

test('only the newest analytics request may publish its response', () => {
  const requests = new LatestRequest();
  const previous = requests.begin();
  const current = requests.begin();

  assert.equal(requests.isCurrent(previous), false);
  assert.equal(requests.isCurrent(current), true);

  requests.invalidate();
  assert.equal(requests.isCurrent(current), false, 'unmount or dependency cleanup invalidates an in-flight result');
});
