// Unit tests for the copilot administrator-catalog seam (issue #185):
// parameter parsing for the `prepare_doctor_draft`,
// `prepare_service_draft`, and `prepare_doctor_service_draft` tools, the row
// mappers for the admin RPC reads, and the unset-vs-zero price semantics.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapDoctorRows,
  mapEligibilityRows,
  mapServiceRows,
  parseDoctorDraftParameters,
  parseDoctorServiceDraftParameters,
  parseServiceDraftParameters,
  toEligibilityItem,
  toDoctorCatalogItem,
  toServiceCatalogItem,
} from '../../src/lib/copilotAdminCatalog.ts';

const doctorRow = () => toDoctorCatalogItem({
  slug: 'dr-sara-hassan',
  name_ar: 'د. سارة حسن',
  name_en: 'Dr. Sara Hassan',
  specialty_ar: 'تقويم',
  specialty_en: 'Orthodontics',
  bio_ar: null,
  bio_en: 'Bio',
  years_experience: 7,
  image_url: null,
  is_active: true,
});
const serviceRow = () => toServiceCatalogItem({
  slug: 'teeth-cleaning',
  name_ar: 'تنظيف أسنان',
  name_en: 'Teeth Cleaning',
  description_ar: null,
  description_en: 'Scaling and polish',
  duration_minutes: 45,
  buffer_minutes: 10,
  pain_level: 'painless',
  icon: null,
  image_url: null,
  is_active: true,
  price_egp: 300,
});

describe('catalog row mappers', () => {
  test('maps and drops malformed doctor rows', () => {
    assert.equal(toDoctorCatalogItem({ slug: 'Bad Slug', name_ar: 'x', name_en: 'y', is_active: true }), null);
    assert.equal(toDoctorCatalogItem({ ...doctorRow(), is_active: 'yes' }), null);
    const doctor = doctorRow();
    assert.ok(doctor);
    assert.equal(doctor.years_experience, 7);
    assert.deepEqual(mapDoctorRows([doctorRow(), { nope: 1 }, null]), [doctor]);
  });

  test('service rows distinguish unset from configured zero prices', () => {
    const priced = serviceRow();
    assert.ok(priced);
    assert.equal(priced.price_egp, 300);
    const free = toServiceCatalogItem({ ...serviceRow(), price_egp: 0 });
    assert.equal(free?.price_egp, 0, 'zero is a configured free price');
    const unpriced = toServiceCatalogItem({ ...serviceRow(), price_egp: null });
    assert.equal(unpriced?.price_egp, null, 'null means unpriced');
    const negative = toServiceCatalogItem({ ...serviceRow(), price_egp: -5 });
    assert.equal(negative?.price_egp, null, 'a negative price never maps to a configured value');
  });

  test('eligibility rows carry the effective price source', () => {
    const override = toEligibilityItem({
      service_slug: 'teeth-cleaning', service_name_ar: 'تنظيف', service_name_en: 'Teeth Cleaning',
      service_is_active: true, service_price_egp: 300, override_price_egp: 250,
      price_egp: 250, price_source: 'override',
    });
    assert.equal(override?.price_egp, 250);
    assert.equal(override?.price_source, 'override');
    const unset = toEligibilityItem({
      service_slug: 'teeth-cleaning', service_name_en: null, service_name_ar: null,
      service_is_active: null, service_price_egp: null, override_price_egp: null,
      price_egp: null, price_source: 'unset',
    });
    assert.equal(unset?.price_egp, null);
    assert.equal(toEligibilityItem({ service_slug: 'x', price_source: 'mystery' }), null);
    assert.deepEqual(mapEligibilityRows([override, {}]).length, 1);
  });
});

describe('parseDoctorDraftParameters', () => {
  test('create requires a slug and the required text fields', () => {
    const parsed = parseDoctorDraftParameters({
      action: 'create', slug: 'dr-new-face',
      name_ar: 'د. جديد', name_en: 'Dr. New', specialty_ar: 'تقويم', specialty_en: 'Ortho',
    }, null);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.slug, 'dr-new-face');
    assert.equal(parsed.value.patch.is_active, true);
  });

  test('create rejects bad slugs and unknown fields', () => {
    assert.equal(parseDoctorDraftParameters({ action: 'create', slug: 'Bad Slug', name_ar: 'ا', name_en: 'e', specialty_ar: 'ت', specialty_en: 'o' }, null).code, 'invalid_slug');
    assert.equal(parseDoctorDraftParameters({ action: 'create', slug: 'ok', name_ar: 'ا', name_en: 'e', specialty_ar: 'ت', specialty_en: 'o', mystery: 1 }, null).code, 'unsupported_doctor_field');
    assert.equal(parseDoctorDraftParameters({ action: 'create', slug: 'ok', name_en: 'e', specialty_ar: 'ت', specialty_en: 'o' }, null).code, 'invalid_name_ar');
  });

  test('update requires the selected doctor and some change', () => {
    const selected = doctorRow();
    assert.equal(parseDoctorDraftParameters({ action: 'update', slug: 'dr-other', name_en: 'Dr. Elsewhere' }, selected).code, 'select_doctor_first');
    assert.equal(parseDoctorDraftParameters({ action: 'update', slug: 'dr-sara-hassan' }, selected).code, 'no_doctor_changes');
    const parsed = parseDoctorDraftParameters({ action: 'update', slug: 'dr-sara-hassan', years_experience: null }, selected);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.patch.years_experience, null);
    const renamed = parseDoctorDraftParameters({ action: 'update', slug: 'dr-sara-hassan', name_en: 'Dr. Sara H.' }, selected);
    assert.ok(renamed.ok);
    assert.equal(renamed.value.patch.name_ar, 'د. سارة حسن', 'update drafts carry the full merged snapshot');
  });

  test('years_experience and image_url validate', () => {
    const selected = doctorRow();
    assert.equal(parseDoctorDraftParameters({ action: 'update', slug: 'dr-sara-hassan', years_experience: 90 }, selected).code, 'invalid_years_experience');
    assert.equal(parseDoctorDraftParameters({ action: 'update', slug: 'dr-sara-hassan', image_url: 'ftp://x' }, selected).code, 'invalid_image_url');
  });
});

describe('parseServiceDraftParameters', () => {
  test('create requires slug and names; duration/buffer/price validate', () => {
    const parsed = parseServiceDraftParameters({
      action: 'create', slug: 'whitening', name_ar: 'تبييض', name_en: 'Whitening',
      duration_minutes: 60, buffer_minutes: 0, price_egp: 0,
    }, null);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.patch.buffer_minutes, 0, 'zero buffer is a configured value');
    assert.equal(parsed.value.patch.price_egp, 0, 'zero price is a configured free price');
    assert.equal(parseServiceDraftParameters({ action: 'create', slug: 'x', name_ar: 'ا', name_en: 'e', duration_minutes: 0 }, null).code, 'invalid_duration');
    assert.equal(parseServiceDraftParameters({ action: 'create', slug: 'x', name_ar: 'ا', name_en: 'e', buffer_minutes: -1 }, null).code, 'invalid_buffer');
    assert.ok(parseServiceDraftParameters({ action: 'create', slug: 'x', name_ar: 'ا', name_en: 'e', price_egp: null }, null).ok, 'null price is allowed on create');
    assert.equal(parseServiceDraftParameters({ action: 'create', slug: 'x', name_ar: 'ا', name_en: 'e', pain_level: 'extreme' }, null).code, 'invalid_pain_level');
  });

  test('update requires the selected service and some change', () => {
    const selected = serviceRow();
    assert.equal(parseServiceDraftParameters({ action: 'update', slug: 'other-service' }, selected).code, 'select_service_first');
    assert.equal(parseServiceDraftParameters({ action: 'update', slug: 'teeth-cleaning' }, selected).code, 'no_service_changes');
    const parsed = parseServiceDraftParameters({ action: 'update', slug: 'teeth-cleaning', price_egp: null }, selected);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.patch.price_egp, null, 'unsetting a price stays explicit');
  });
});

describe('parseDoctorServiceDraftParameters', () => {
  const selectedEligibility = toEligibilityItem({
    service_slug: 'teeth-cleaning', service_name_en: 'Teeth Cleaning', service_name_ar: null,
    service_is_active: true, service_price_egp: 300, override_price_egp: 250,
    price_egp: 250, price_source: 'override',
  });
  assert.ok(selectedEligibility);
  const selected = {
    doctorSlug: 'dr-sara-hassan',
    eligibility: selectedEligibility,
  };

  test('create needs both slugs and may carry an override price', () => {
    const parsed = parseDoctorServiceDraftParameters({ action: 'create', doctor_slug: 'dr-new', service_slug: 'whitening', price_egp: 0 }, null);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.overridePriceEgp, 0, 'zero override is configured free, not unset');
    assert.equal(parseDoctorServiceDraftParameters({ action: 'create', doctor_slug: 'Bad Slug', service_slug: 's' }, null).code, 'invalid_slug');
    assert.equal(parseDoctorServiceDraftParameters({ action: 'create', doctor_slug: 'dr-new', service_slug: 's', price_egp: -1 }, null).code, 'invalid_price');
  });

  test('update targets the selected pair and can clear the override', () => {
    assert.equal(parseDoctorServiceDraftParameters({ action: 'update', doctor_slug: 'dr-sara-hassan', service_slug: 'teeth-cleaning', price_egp: 100 }, null).code, 'select_eligibility_first');
    const cleared = parseDoctorServiceDraftParameters({ action: 'update', doctor_slug: 'dr-sara-hassan', service_slug: 'teeth-cleaning', price_egp: null }, selected);
    assert.ok(cleared.ok);
    assert.equal(cleared.value.overridePriceEgp, null, 'null override inherits the service price');
    assert.equal(parseDoctorServiceDraftParameters({ action: 'update', doctor_slug: 'dr-sara-hassan', service_slug: 'teeth-cleaning' }, selected).code, 'missing_price');
  });
});
