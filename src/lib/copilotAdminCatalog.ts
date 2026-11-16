// Pure domain logic for the copilot administrator-catalog seam (issue #185).
// No React, no network imports — directly runnable under the Node test
// runner, exactly like the copilot waitlist/dashboard helpers.
//
// The copilot may SEARCH doctor/service/eligibility data and PREPARE an
// editable draft (a new or updated doctor profile, service configuration, or
// doctor-service eligibility pair). Nothing is written from a tool call: the
// draft only becomes a write through the explicit in-page confirmation
// button, which calls the existing `admin_create_doctor`,
// `admin_update_doctor`, `admin_create_service`, `admin_update_service`,
// `admin_add_doctor_service`, and `admin_update_doctor_service`
// SECURITY DEFINER RPCs. Every one of those RPCs rechecks
// `is_clinic_administrator()` server-side and stamps the audit trail with the
// caller's identity, so receptionists and patients stay denied and
// attribution never depends on the browser.

export type DoctorCatalogItem = {
  slug: string;
  name_ar: string;
  name_en: string;
  specialty_ar: string;
  specialty_en: string;
  bio_ar: string | null;
  bio_en: string | null;
  years_experience: number | null;
  image_url: string | null;
  is_active: boolean;
};

export type ServiceCatalogItem = {
  slug: string;
  name_ar: string;
  name_en: string;
  description_ar: string | null;
  description_en: string | null;
  duration_minutes: number | null;
  buffer_minutes: number | null;
  pain_level: string | null;
  icon: string | null;
  image_url: string | null;
  is_active: boolean;
  price_egp: number | null;
};

export type EligibilityItem = {
  service_slug: string;
  service_name_ar: string | null;
  service_name_en: string | null;
  service_is_active: boolean | null;
  service_price_egp: number | null;
  override_price_egp: number | null;
  price_egp: number | null;
  price_source: 'override' | 'inherited' | 'unset';
};

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The catalog slug grammar the admin RPCs enforce server-side. */
export const CATALOG_SLUG_PATTERN = SLUG;
const PAIN_LEVELS = new Set(['painless', 'mild', 'moderate']);

const isText = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;

const isOptionalText = (value: unknown, min: number, max: number): boolean =>
  value === undefined || value === null || isText(value, min, max);

const isInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isPrice = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Map one `admin_list_doctors` RPC row to the catalog fields the copilot
 *  may see. Malformed rows are dropped rather than rendered. */
export function toDoctorCatalogItem(item: Record<string, unknown>): DoctorCatalogItem | null {
  if (typeof item?.slug !== 'string' || !SLUG.test(item.slug)
      || typeof item?.name_ar !== 'string' || typeof item?.name_en !== 'string'
      || typeof item?.is_active !== 'boolean') return null;
  return {
    slug: item.slug,
    name_ar: item.name_ar,
    name_en: item.name_en,
    specialty_ar: typeof item.specialty_ar === 'string' ? item.specialty_ar : '',
    specialty_en: typeof item.specialty_en === 'string' ? item.specialty_en : '',
    bio_ar: typeof item.bio_ar === 'string' ? item.bio_ar : null,
    bio_en: typeof item.bio_en === 'string' ? item.bio_en : null,
    years_experience: typeof item.years_experience === 'number' ? item.years_experience : null,
    image_url: typeof item.image_url === 'string' ? item.image_url : null,
    is_active: item.is_active,
  };
}

/** Map one `admin_list_services` RPC row. `price_egp: null` means unpriced
 *  (the public booking catalog hides it); zero is a configured free price. */
export function toServiceCatalogItem(item: Record<string, unknown>): ServiceCatalogItem | null {
  if (typeof item?.slug !== 'string' || !SLUG.test(item.slug)
      || typeof item?.name_ar !== 'string' || typeof item?.name_en !== 'string'
      || typeof item?.is_active !== 'boolean') return null;
  return {
    slug: item.slug,
    name_ar: item.name_ar,
    name_en: item.name_en,
    description_ar: typeof item.description_ar === 'string' ? item.description_ar : null,
    description_en: typeof item.description_en === 'string' ? item.description_en : null,
    duration_minutes: typeof item.duration_minutes === 'number' ? item.duration_minutes : null,
    buffer_minutes: typeof item.buffer_minutes === 'number' ? item.buffer_minutes : null,
    pain_level: typeof item.pain_level === 'string' ? item.pain_level : null,
    icon: typeof item.icon === 'string' ? item.icon : null,
    image_url: typeof item.image_url === 'string' ? item.image_url : null,
    is_active: item.is_active,
    price_egp: isPrice(item.price_egp) ? item.price_egp : null,
  };
}

/** Map one `admin_list_doctor_services` RPC row. `override_price_egp: null`
 *  inherits the service price; `price_source` says which value is effective. */
export function toEligibilityItem(item: Record<string, unknown>): EligibilityItem | null {
  if (typeof item?.service_slug !== 'string' || !SLUG.test(item.service_slug)) return null;
  const source = item.price_source;
  if (source !== 'override' && source !== 'inherited' && source !== 'unset') return null;
  return {
    service_slug: item.service_slug,
    service_name_ar: typeof item.service_name_ar === 'string' ? item.service_name_ar : null,
    service_name_en: typeof item.service_name_en === 'string' ? item.service_name_en : null,
    service_is_active: typeof item.service_is_active === 'boolean' ? item.service_is_active : null,
    service_price_egp: isPrice(item.service_price_egp) ? item.service_price_egp : null,
    override_price_egp: isPrice(item.override_price_egp) ? item.override_price_egp : null,
    price_egp: isPrice(item.price_egp) ? item.price_egp : null,
    price_source: source,
  };
}

/** Shared confirm-time price parsing: blank means unset (null), anything
 *  else must be a finite non-negative number. Throws `invalid_price`. */
export function parsePriceText(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) throw new Error('invalid_price');
  return value;
}

export function mapDoctorRows(rows: readonly unknown[]): DoctorCatalogItem[] {  return rows
    .map((row) => toDoctorCatalogItem(row as Record<string, unknown>))
    .filter((row): row is DoctorCatalogItem => row !== null);
}

export function mapServiceRows(rows: readonly unknown[]): ServiceCatalogItem[] {
  return rows
    .map((row) => toServiceCatalogItem(row as Record<string, unknown>))
    .filter((row): row is ServiceCatalogItem => row !== null);
}

export function mapEligibilityRows(rows: readonly unknown[]): EligibilityItem[] {
  return rows
    .map((row) => toEligibilityItem(row as Record<string, unknown>))
    .filter((row): row is EligibilityItem => row !== null);
}

/** Case-insensitive substring filter over the identity + display names. */
export function catalogRowMatchesQuery(
  query: string,
  keys: ReadonlyArray<{ value: string | null }>,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return keys.some((key) => (key.value ?? '').toLowerCase().includes(needle));
}

// ---------------------------------------------------------------------------
// Doctor draft
// ---------------------------------------------------------------------------

const DOCTOR_DRAFT_FIELDS = new Set([
  'action', 'slug', 'doctor_slug', 'name_ar', 'name_en', 'specialty_ar', 'specialty_en',
  'bio_ar', 'bio_en', 'years_experience', 'image_url', 'is_active',
]);

export type DoctorDraftSpec = {
  action: 'create' | 'update';
  slug: string;
  patch: Record<string, string | number | boolean | null>;
};

export type DraftParseResult<T> = { ok: true; value: T } | { ok: false; code: string };

const doctorText = (value: unknown, min: number, max: number): boolean =>
  value === undefined || isText(value, min, max);

/**
 * Validate one `prepare_doctor_draft` tool call into a draft spec. The patch
 * always carries the complete doctor snapshot (merged with the selected row
 * for updates), so the in-page draft and the server-side revalidation both
 * see exact final values. The slug is the identity: set on create, fixed on
 * update. Nothing here touches the network or the database.
 */
export function parseDoctorDraftParameters(
  parameters: Record<string, unknown>,
  selectedDoctor: DoctorCatalogItem | null,
): DraftParseResult<DoctorDraftSpec> {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !DOCTOR_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_doctor_field' };
  }
  if (parameters.action !== 'create' && parameters.action !== 'update') {
    return { ok: false, code: 'invalid_action' };
  }
  const action = parameters.action;

  if (!doctorText(parameters.name_ar, 1, 200)) return { ok: false, code: 'invalid_name_ar' };
  if (!doctorText(parameters.name_en, 1, 200)) return { ok: false, code: 'invalid_name_en' };
  if (!doctorText(parameters.specialty_ar, 1, 500)) return { ok: false, code: 'invalid_specialty_ar' };
  if (!doctorText(parameters.specialty_en, 1, 500)) return { ok: false, code: 'invalid_specialty_en' };
  // Blank bios are stored as empty strings, never JSON null: the server
  // validator coalesces them and rejects explicit nulls.
  if (!isOptionalText(parameters.bio_ar, 0, 1000)) return { ok: false, code: 'invalid_bio_ar' };
  if (!isOptionalText(parameters.bio_en, 0, 1000)) return { ok: false, code: 'invalid_bio_en' };

  let years: number | null;
  if (parameters.years_experience === undefined) {
    years = selectedDoctor?.years_experience ?? null;
  } else if (parameters.years_experience === null) {
    years = null;
  } else if (isInteger(parameters.years_experience, 0, 80)) {
    years = parameters.years_experience;
  } else {
    return { ok: false, code: 'invalid_years_experience' };
  }

  if (parameters.image_url !== undefined && parameters.image_url !== null) {
    if (typeof parameters.image_url !== 'string'
        || !/^https?:\/\//i.test(parameters.image_url.trim())
        || parameters.image_url.trim().length > 500) {
      return { ok: false, code: 'invalid_image_url' };
    }
  }
  if (parameters.is_active !== undefined && typeof parameters.is_active !== 'boolean') {
    return { ok: false, code: 'invalid_is_active' };
  }

  const required = action === 'create';
  const has = (field: string) => Object.prototype.hasOwnProperty.call(parameters, field);

  if (action === 'create') {
    if (parameters.doctor_slug !== undefined) return { ok: false, code: 'invalid_doctor_target' };
    if (!isText(parameters.slug, 1, 120) || !SLUG.test((parameters.slug as string).trim())) {
      return { ok: false, code: 'invalid_slug' };
    }
  } else {
    if (typeof parameters.slug !== 'string' || parameters.slug !== selectedDoctor?.slug) {
      return { ok: false, code: 'select_doctor_first' };
    }
  }

  const base = action === 'create'
    ? { name_ar: '', name_en: '', specialty_ar: '', specialty_en: '', bio_ar: '', bio_en: '', years_experience: null, image_url: null, is_active: true }
    : {
        name_ar: selectedDoctor!.name_ar,
        name_en: selectedDoctor!.name_en,
        specialty_ar: selectedDoctor!.specialty_ar,
        specialty_en: selectedDoctor!.specialty_en,
        bio_ar: selectedDoctor!.bio_ar ?? '',
        bio_en: selectedDoctor!.bio_en ?? '',
        years_experience: selectedDoctor!.years_experience,
        image_url: selectedDoctor!.image_url,
        is_active: selectedDoctor!.is_active,
      };
  const patch: Record<string, string | number | boolean | null> = { ...base };
  const applyText = (field: string, min: number) => {
    if (has(field)) {
      const value = parameters[field];
      patch[field] = value === undefined || value === null ? '' : (value as string).trim();
    } else if (required && min > 0) {
      return { ok: false as const, code: `invalid_${field}` };
    }
    return null;
  };
  for (const [field, min] of [
    ['name_ar', 1], ['name_en', 1], ['specialty_ar', 1],
    ['specialty_en', 1], ['bio_ar', 0], ['bio_en', 0],
  ] as const) {
    const failure = applyText(field, min);
    if (failure) return failure;
  }
  if (required) {
    if (!has('name_ar') || !has('name_en') || !has('specialty_ar') || !has('specialty_en')) {
      return { ok: false, code: 'missing_doctor_fields' };
    }
  }
  if (has('years_experience')) patch.years_experience = years;
  if (has('image_url')) patch.image_url = (parameters.image_url as string | null | undefined) === null || parameters.image_url === undefined ? null : (parameters.image_url as string).trim();
  if (has('is_active')) patch.is_active = parameters.is_active as boolean;

  if (action === 'update') {
    const before = base as Record<string, string | number | boolean | null>;
    const changed = Object.keys(patch).some((key) => patch[key] !== before[key]);
    if (!changed) return { ok: false, code: 'no_doctor_changes' };
  }

  return { ok: true, value: { action, slug: action === 'create' ? (parameters.slug as string).trim() : parameters.slug as string, patch } };
}

// ---------------------------------------------------------------------------
// Service draft
// ---------------------------------------------------------------------------

const SERVICE_DRAFT_FIELDS = new Set([
  'action', 'slug', 'service_slug', 'name_ar', 'name_en', 'description_ar', 'description_en',
  'duration_minutes', 'buffer_minutes', 'price_egp', 'pain_level', 'is_active',
]);

export type ServiceDraftSpec = {
  action: 'create' | 'update';
  slug: string;
  patch: Record<string, string | number | boolean | null>;
};

/**
 * Validate one `prepare_service_draft` tool call. `duration_minutes` must be
 * 1..1440 (null keeps the service unbookable), `buffer_minutes` 0..1440
 * (zero is a configured no-buffer), and `price_egp` null means unpriced
 * while zero means free — the draft keeps that distinction explicit.
 */
export function parseServiceDraftParameters(
  parameters: Record<string, unknown>,
  selectedService: ServiceCatalogItem | null,
): DraftParseResult<ServiceDraftSpec> {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !SERVICE_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_service_field' };
  }
  if (parameters.action !== 'create' && parameters.action !== 'update') {
    return { ok: false, code: 'invalid_action' };
  }
  const action = parameters.action;
  const has = (field: string) => Object.prototype.hasOwnProperty.call(parameters, field);

  if (parameters.duration_minutes !== undefined && parameters.duration_minutes !== null
      && !isInteger(parameters.duration_minutes, 1, 1440)) {
    return { ok: false, code: 'invalid_duration' };
  }
  if (parameters.buffer_minutes !== undefined && parameters.buffer_minutes !== null
      && !isInteger(parameters.buffer_minutes, 0, 1440)) {
    return { ok: false, code: 'invalid_buffer' };
  }
  if (parameters.price_egp !== undefined && parameters.price_egp !== null
      && !isPrice(parameters.price_egp)) {
    return { ok: false, code: 'invalid_price' };
  }
  if (parameters.pain_level !== undefined && parameters.pain_level !== null
      && (typeof parameters.pain_level !== 'string' || !PAIN_LEVELS.has(parameters.pain_level))) {
    return { ok: false, code: 'invalid_pain_level' };
  }
  if (parameters.is_active !== undefined && typeof parameters.is_active !== 'boolean') {
    return { ok: false, code: 'invalid_is_active' };
  }

  if (action === 'create') {
    if (parameters.service_slug !== undefined) return { ok: false, code: 'invalid_service_target' };
    if (!isText(parameters.slug, 1, 120) || !SLUG.test((parameters.slug as string).trim())) {
      return { ok: false, code: 'invalid_slug' };
    }
    if (!has('name_ar') || !has('name_en') || !isText(parameters.name_ar, 1, 200)
        || !isText(parameters.name_en, 1, 200)) {
      return { ok: false, code: 'missing_service_fields' };
    }
  } else {
    if (typeof parameters.slug !== 'string' || parameters.slug !== selectedService?.slug) {
      return { ok: false, code: 'select_service_first' };
    }
  }

  const base: Record<string, string | number | boolean | null> = action === 'create'
    ? { name_ar: '', name_en: '', description_ar: '', description_en: '', duration_minutes: null, buffer_minutes: null, pain_level: null, is_active: true, price_egp: null }
    : {
        name_ar: selectedService!.name_ar,
        name_en: selectedService!.name_en,
        description_ar: selectedService!.description_ar ?? '',
        description_en: selectedService!.description_en ?? '',
        duration_minutes: selectedService!.duration_minutes,
        buffer_minutes: selectedService!.buffer_minutes,
        pain_level: selectedService!.pain_level,
        is_active: selectedService!.is_active,
        price_egp: selectedService!.price_egp,
      };
  const patch: Record<string, string | number | boolean | null> = { ...base };
  for (const [field, min, max] of [
    ['name_ar', 1, 200], ['name_en', 1, 200],
    ['description_ar', 0, 2000], ['description_en', 0, 2000],
  ] as const) {
    if (has(field)) {
      const value = parameters[field];
      if (value === undefined || value === null) { patch[field] = ''; continue; }
      if (!isText(value, min, max)) return { ok: false, code: `invalid_${field}` };
      patch[field] = (value as string).trim();
    }
  }
  for (const field of ['duration_minutes', 'buffer_minutes', 'price_egp']) {
    if (has(field)) patch[field] = parameters[field] as number | null;
  }
  if (has('pain_level')) patch.pain_level = parameters.pain_level ?? null;
  if (has('is_active')) patch.is_active = parameters.is_active as boolean;

  if (action === 'update') {
    const changed = Object.keys(patch).some((key) => patch[key] !== base[key]);
    if (!changed) return { ok: false, code: 'no_service_changes' };
  }

  return { ok: true, value: { action, slug: action === 'create' ? (parameters.slug as string).trim() : parameters.slug as string, patch } };
}

// ---------------------------------------------------------------------------
// Doctor-service eligibility draft
// ---------------------------------------------------------------------------

const ELIGIBILITY_DRAFT_FIELDS = new Set(['action', 'doctor_slug', 'service_slug', 'price_egp']);

export type EligibilityDraftSpec =
  | { action: 'create'; doctorSlug: string; serviceSlug: string; overridePriceEgp: number | null }
  | { action: 'update'; doctorSlug: string; serviceSlug: string; overridePriceEgp: number | null };

/**
 * Validate one `prepare_doctor_service_draft` tool call. A create draft adds
 * a doctor/service pair (optionally with an EGP override price); an update
 * draft changes the override price of the selected pair, where null clears
 * the override so the pair inherits the service price again. Zero is a
 * configured free override, never "unset".
 */
export function parseDoctorServiceDraftParameters(
  parameters: Record<string, unknown>,
  selectedEligibility: { doctorSlug: string; eligibility: EligibilityItem } | null,
): DraftParseResult<EligibilityDraftSpec> {
  if (!parameters || typeof parameters !== 'object') return { ok: false, code: 'invalid_action' };
  if (Object.keys(parameters).some((key) => !ELIGIBILITY_DRAFT_FIELDS.has(key))) {
    return { ok: false, code: 'unsupported_eligibility_field' };
  }
  if (parameters.action !== 'create' && parameters.action !== 'update') {
    return { ok: false, code: 'invalid_action' };
  }
  if (parameters.price_egp !== undefined && parameters.price_egp !== null
      && !isPrice(parameters.price_egp)) {
    return { ok: false, code: 'invalid_price' };
  }
  const slug = (key: string) => {
    const value = parameters[key];
    return typeof value === 'string' && value.trim().length <= 120 && SLUG.test(value.trim())
      ? value.trim()
      : null;
  };
  const doctorSlug = slug('doctor_slug');
  const serviceSlug = slug('service_slug');

  if (parameters.action === 'create') {
    if (!doctorSlug || !serviceSlug) return { ok: false, code: 'invalid_slug' };
    return {
      ok: true,
      value: {
        action: 'create',
        doctorSlug,
        serviceSlug,
        overridePriceEgp: parameters.price_egp === undefined ? null : parameters.price_egp as number,
      },
    };
  }

  if (!selectedEligibility
      || doctorSlug !== selectedEligibility.doctorSlug
      || serviceSlug !== selectedEligibility.eligibility.service_slug) {
    return { ok: false, code: 'select_eligibility_first' };
  }
  if (parameters.price_egp === undefined) return { ok: false, code: 'missing_price' };
  return {
    ok: true,
    value: {
      action: 'update',
      doctorSlug,
      serviceSlug,
      overridePriceEgp: parameters.price_egp === null ? null : parameters.price_egp as number,
    },
  };
}
