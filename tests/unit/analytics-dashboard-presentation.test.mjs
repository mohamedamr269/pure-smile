import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyticsAxisTicks, analyticsDateRange, dailySeriesWithGaps, localizedCairoDate, observedSeriesSegments, previousEquivalentDateRange } from '../../src/lib/analyticsDashboard.ts';

test('date presets use Cairo calendar days and custom dates stay explicit', () => {
  const now = new Date('2026-11-24T22:30:00.000Z'); // Nov 25 in Cairo
  assert.deepEqual(analyticsDateRange('today', now), { fromDate: '2026-11-25', toDate: '2026-11-25' });
  assert.deepEqual(analyticsDateRange('last7', now), { fromDate: '2026-11-19', toDate: '2026-11-25' });
  assert.deepEqual(analyticsDateRange('thisMonth', now), { fromDate: '2026-11-01', toDate: '2026-11-25' });
  assert.deepEqual(analyticsDateRange('custom', now, '2026-11-04', '2026-11-12'), { fromDate: '2026-11-04', toDate: '2026-11-12' });
});

test('daily series preserves calendar positions and marks absent observations unknown without mutating source', () => {
  const input = [{ day: '2026-11-03', count: 4 }, { day: '2026-11-01', count: 2 }];
  const result = dailySeriesWithGaps(input, '2026-11-01', '2026-11-04', 'day');
  assert.deepEqual(result, [
    { day: '2026-11-01', count: 2 },
    { day: '2026-11-02', count: null },
    { day: '2026-11-03', count: 4 },
    { day: '2026-11-04', count: null },
  ]);
  assert.deepEqual(input, [{ day: '2026-11-03', count: 4 }, { day: '2026-11-01', count: 2 }]);
  assert.deepEqual(dailySeriesWithGaps([{ day: '2026-11-02', count: 0 }], '2026-11-02', '2026-11-02', 'day'), [
    { day: '2026-11-02', count: 0 },
  ], 'a reported zero remains distinct from a missing observation');
});

test('line observations break into separate segments across unknown dates', () => {
  assert.deepEqual(observedSeriesSegments([3, null, 0, 2, null, null, 4]), [
    [{ index: 0, value: 3 }],
    [{ index: 2, value: 0 }, { index: 3, value: 2 }],
    [{ index: 6, value: 4 }],
  ]);
});

test('period comparison uses the immediately preceding inclusive range of equal length', () => {
  assert.deepEqual(previousEquivalentDateRange('2026-11-01', '2026-11-07'), {
    fromDate: '2026-10-25', toDate: '2026-10-31',
  });
  assert.deepEqual(previousEquivalentDateRange('2026-11-10', '2026-11-10'), {
    fromDate: '2026-11-09', toDate: '2026-11-09',
  });
  assert.equal(previousEquivalentDateRange('2026-11-12', '2026-11-10'), null);
});

test('count axes use whole-number ticks while continuous axes retain fractional ticks', () => {
  assert.deepEqual(analyticsAxisTicks(5, true), [0, 3, 5]);
  assert.deepEqual(analyticsAxisTicks(5, false), [0, 2.5, 5]);
});

test('Cairo dates render in the selected language without changing the date', () => {
  assert.match(localizedCairoDate('2026-11-25', 'en'), /25/);
  assert.match(localizedCairoDate('2026-11-25', 'ar'), /٢٥/);
});
