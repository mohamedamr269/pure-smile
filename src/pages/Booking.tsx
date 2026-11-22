import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  Calendar,
  User,
  Stethoscope,
  CheckCircle2,
  MessageCircle,
  AlertCircle,
  Loader2,
  ChevronRight,
  Clock,
  Phone,
} from 'lucide-react';
import { doctors as staticDoctors, whatsappLink, clinicInfo } from '../data/clinic';
import { isDemoMode } from '../lib/supabase';
import PageHero from '../components/PageHero';
import { useLanguage, bilingual } from '../lib/language-context';
import {
  fetchBookingCatalog,
  fetchBookingPriceQuote,
  fetchSlots,
  bookAppointment,
  sendBookingWebhook,
  cairoToday,
  addCairoDays,
  formatSlotLabel,
  bookingCodeMessage,
  validatePatientContact,
  type Catalog,
  type CatalogEntry,
  type SlotDay,
  type PriceQuote,
} from '../lib/onlineBooking';
import { attemptBooking } from '../lib/bookingFlow';
import { submitPublicWaitlistRequest } from '../lib/clinicOperations';

type FormData = {
  doctor_slug: string;
  doctor_name: string;
  /** All selected offered services (issue #47): one contiguous visit. */
  service_slugs: string[];
  /** Total contiguous slot length: configured durations plus buffers. */
  duration_minutes: number;
  appointment_date: string;
  appointment_time: string;
  start: string;
  full_name: string;
  phone: string;
  email: string;
  notes: string;
  /** Accepted server quote total in EGP (issue #85). */
  accepted_total_price_egp: number | null;
  accepted_deposit_egp: number | null;
};

const emptyForm: FormData = {
  doctor_slug: '',
  doctor_name: '',
  service_slugs: [],
  duration_minutes: 0,
  appointment_date: '',
  appointment_time: '',
  start: '',
  full_name: '',
  phone: '',
  email: '',
  notes: '',
  accepted_total_price_egp: null,
  accepted_deposit_egp: null,
};

export default function Booking() {
  const { language } = useLanguage();
  const english = language === 'en';

  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);

  const [form, setForm] = useState<FormData>(emptyForm);
  const [step, setStep] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [appointmentReference, setAppointmentReference] = useState<string | null>(null);
  const [referenceCopied, setReferenceCopied] = useState(false);
  const [webhookDelivered, setWebhookDelivered] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waitlistSubmitting, setWaitlistSubmitting] = useState(false);
  const [waitlistNotice, setWaitlistNotice] = useState<string | null>(null);

  // Price quotes and effective pricing (issue #85)
  const [priceQuote, setPriceQuote] = useState<PriceQuote | null>(null);
  const [doctorPrices, setDoctorPrices] = useState<Record<string, number | null>>({});
  const [, setQuoteLoading] = useState(false);
  const [priceChangedWarning, setPriceChangedWarning] = useState(false);
  const [confirmedPriceEgp, setConfirmedPriceEgp] = useState<number | null>(null);
  const [bookingResult, setBookingResult] = useState<{
    status: 'confirmed' | 'pending';
    depositAmount: number;
    depositDueAt: string | null;
    paymentMethodName: string | null;
    paymentMethodAccount: string | null;
    paymentInstructions: string | null;
  } | null>(null);
  const bookingIdempotencyKey = useRef<{ fingerprint: string; key: string } | null>(null);

  // Available slots
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsResult, setSlotsResult] = useState<SlotDay | null>(null);

  const minDate = useMemo(() => cairoToday(), []);
  const maxDate = useMemo(() => addCairoDays(30), []);

  // Fetch catalog on mount
  useEffect(() => {
    let mounted = true;
    async function load() {
      setCatalogLoading(true);
      try {
        const cat = await fetchBookingCatalog();
        if (mounted) setCatalog(cat);
      } catch (e) {
        console.error('Catalog fetch error:', e);
      } finally {
        if (mounted) setCatalogLoading(false);
      }
    }
    load();
    return () => {
      mounted = false;
    };
  }, []);

  // Doctors list (from catalog or fallback)
  const doctorsList = useMemo(() => {
    if (catalog && catalog.doctors.length > 0) {
      return catalog.doctors.map((d) => {
        const staticDoc = staticDoctors.find((sd) => sd.id === d.slug);
        return {
          slug: d.slug,
          name_ar: d.name_ar,
          name_en: d.name_en,
          specialty_ar: d.specialty_ar,
          specialty_en: d.specialty_en,
          image: staticDoc?.image || 'https://images.pexels.com/photos/37272329/pexels-photo-37272329/free-photo-of-portrait-of-confident-female-doctor-with-hijab.png',
        };
      });
    }
    return staticDoctors.map((d) => ({
      slug: d.id,
      name_ar: d.name,
      name_en: d.nameEn,
      specialty_ar: d.specialty,
      specialty_en: d.specialtyEn,
      image: d.image,
    }));
  }, [catalog]);

  // Services offered by the selected doctor
  const offeredServices = useMemo(() => {
    if (!form.doctor_slug || !catalog) return [];
    const eligibleSlugs = catalog.eligibility.services_by_doctor[form.doctor_slug] || [];
    return catalog.services.filter((s) => eligibleSlugs.includes(s.slug));
  }, [form.doctor_slug, catalog]);

  // The multi-service selection (issue #47): every service must be offered
  // by the chosen doctor. The reserved interval equals the SUM of the
  // selected services' configured durations and buffers, enforced by the
  // server; the client only derives a display total from the public catalog.
  const selectedServiceEntries = useMemo(() => {
    const bySlug = new Map(catalog?.services.map((s) => [s.slug, s]));
    return form.service_slugs
      .map((slug) => bySlug.get(slug))
      .filter((s): s is CatalogEntry => Boolean(s));
  }, [catalog, form.service_slugs]);

  const serviceNamesLabel = selectedServiceEntries
    .map((s) => (english ? s.name_en : s.name_ar))
    .join(bilingual(language, ' + ', ' + '));

  const update = (field: keyof FormData, value: string | string[] | number) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setError(null);
  };

  const requestWaitlist = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form.doctor_slug || !form.service_slugs.length || !form.appointment_date) return;
    const waitlistForm = event.currentTarget;
    const elements = waitlistForm.elements;
    const nameInput = elements.namedItem('waitlistName');
    const phoneInput = elements.namedItem('waitlistPhone');
    const emailInput = elements.namedItem('waitlistEmail');
    setWaitlistSubmitting(true);
    setWaitlistNotice(null);
    const result = await submitPublicWaitlistRequest({
      doctor: form.doctor_slug,
      services: form.service_slugs,
      fullName: (nameInput && 'value' in nameInput) ? String(nameInput.value).trim() : '',
      phone: (phoneInput && 'value' in phoneInput) ? String(phoneInput.value).trim() : '',
      email: (emailInput && 'value' in emailInput && emailInput.value) ? String(emailInput.value).trim() : null,
      dateStart: form.appointment_date,
      dateEnd: form.appointment_date,
    });
    setWaitlistSubmitting(false);
    if (!result.ok) {
      setWaitlistNotice(bilingual(language, 'تعذر إضافة طلب الانتظار. راجع الاسم ورقم الهاتف وحاول مرة أخرى.', 'Could not submit the waitlist request. Check the name and phone, then try again.'));
      return;
    }
    setWaitlistNotice(bilingual(language, 'تم تسجيل طلبك لهذا التاريخ. هذا ليس حجزًا مؤكدًا؛ ستتواصل العيادة يدويًا إذا توفر موعد.', 'Your request was recorded for this date. It is not a confirmed booking; the clinic will contact you manually if a time opens.'));
    waitlistForm.reset();
  };

  // Fetch slots whenever date or selection changes
  const loadSlotsForDate = useCallback(
    async (doctorSlug: string, serviceSlugs: string[], date: string) => {
      if (!doctorSlug || serviceSlugs.length === 0 || !date) {
        setSlotsResult(null);
        return;
      }
      setSlotsLoading(true);
      setError(null);
      try {
        const res = await fetchSlots(doctorSlug, serviceSlugs, date);
        setSlotsResult(res);
      } catch (err) {
        console.error('Error fetching slots:', err);
        setSlotsResult({ ok: false, code: 'unavailable', slots: [] });
      } finally {
        setSlotsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (form.doctor_slug && form.service_slugs.length && form.appointment_date) {
      loadSlotsForDate(form.doctor_slug, form.service_slugs, form.appointment_date);
    } else {
      setSlotsResult(null);
    }
  }, [form.doctor_slug, form.service_slugs, form.appointment_date, loadSlotsForDate]);

  const handleSelectDoctor = async (doc: (typeof doctorsList)[0]) => {
    const docName = english ? doc.name_en : doc.name_ar;
    setForm((prev) => ({
      ...prev,
      doctor_slug: doc.slug,
      doctor_name: docName,
      service_slugs: [],
      duration_minutes: 0,
      appointment_date: '',
      appointment_time: '',
      start: '',
      accepted_total_price_egp: null,
      accepted_deposit_egp: null,
    }));
    setPriceQuote(null);
    setPriceChangedWarning(false);
    setError(null);

    // Fetch quote for all doctor's offered services to discover effective prices
    const offeredSlugs = (catalog?.eligibility?.services_by_doctor[doc.slug] ?? []);
    if (offeredSlugs.length > 0) {
      try {
        const quote = await fetchBookingPriceQuote(doc.slug, offeredSlugs);
        if (quote.items) {
          const map: Record<string, number | null> = {};
          for (const item of quote.items) {
            map[item.service] = item.price_egp;
          }
          setDoctorPrices(map);
        }
      } catch (e) {
        console.error('Failed to fetch doctor service prices:', e);
      }
    } else {
      setDoctorPrices({});
    }
  };

  const handleToggleService = async (srv: (typeof offeredServices)[0]) => {
    if (
      srv.duration_minutes === null ||
      srv.duration_minutes <= 0 ||
      srv.buffer_minutes === null ||
      srv.buffer_minutes < 0
    ) return;

    const slugs = form.service_slugs.includes(srv.slug)
      ? form.service_slugs.filter((slug) => slug !== srv.slug)
      : [...form.service_slugs, srv.slug];
    const bySlug = new Map((catalog?.services ?? []).map((s) => [s.slug, s]));
    const totalMinutes = slugs.reduce((sum, slug) => {
      const entry = bySlug.get(slug);
      return sum + (entry?.duration_minutes ?? 0) + (entry?.buffer_minutes ?? 0);
    }, 0);

    setForm((prev) => ({
      ...prev,
      service_slugs: slugs,
      duration_minutes: slugs.length ? totalMinutes : 0,
      appointment_date: '',
      appointment_time: '',
      start: '',
      accepted_total_price_egp: null,
      accepted_deposit_egp: null,
    }));
    setPriceChangedWarning(false);
    setError(null);

    if (slugs.length > 0 && form.doctor_slug) {
      setQuoteLoading(true);
      try {
        const quote = await fetchBookingPriceQuote(form.doctor_slug, slugs);
        setPriceQuote(quote);
        if (quote.total_price_egp !== null && quote.total_price_egp !== undefined) {
          setForm((prev) => ({
            ...prev,
            accepted_total_price_egp: quote.total_price_egp ?? null,
            accepted_deposit_egp: quote.total_deposit_egp ?? null,
          }));
        }
      } catch (e) {
        console.error('Failed to fetch quote:', e);
      } finally {
        setQuoteLoading(false);
      }
    } else {
      setPriceQuote(null);
    }
  };

  const handleSelectSlot = (slot: { start: string; label: string }) => {
    setForm((prev) => ({
      ...prev,
      start: slot.start,
      appointment_time: formatSlotLabel(slot.label, language),
    }));
    setError(null);
  };

  const hasUnsetPrice = form.service_slugs.some(
    (slug) => doctorPrices[slug] === null || (doctorPrices[slug] === undefined && catalog?.services.find((s) => s.slug === slug)?.price_egp === null),
  );
  const canProceedStep1 = Boolean(
    form.doctor_slug &&
    form.service_slugs.length > 0 &&
    form.duration_minutes > 0 &&
    !hasUnsetPrice &&
    priceQuote?.total_price_egp !== null &&
    priceQuote?.total_price_egp !== undefined &&
    priceQuote.deposit_configured === true &&
    priceQuote.payment_method_configured === true,
  );
  const canProceedStep2 = Boolean(form.appointment_date && form.start);
  const canSubmit = validatePatientContact({
    fullName: form.full_name,
    phone: form.phone,
    email: form.email || null,
  }).valid;

  const handleSubmit = async () => {
    const contact = validatePatientContact({
      fullName: form.full_name,
      phone: form.phone,
      email: form.email || null,
    });
    if (!contact.valid) {
      setError(bilingual(
        language,
        contact.code === 'invalid_email' ? 'أدخل بريدًا إلكترونيًا صحيحًا أو اتركه فارغًا.' : 'أدخل اسمًا ورقم هاتف صحيحين.',
        contact.code === 'invalid_email' ? 'Enter a valid email address or leave it blank.' : 'Enter a valid name and phone number.',
      ));
      return;
    }

    if (isDemoMode) {
      setError(
        bilingual(
          language,
          'الحجز التلقائي غير متاح لعدم اكتمال بيانات الجدول الزمني. يُرجى التواصل عبر واتساب لتأكيد الحجز.',
          'Automatic booking is disabled until live schedule data is connected. Please contact us via WhatsApp.',
        ),
      );
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const bookingInput = {
        doctor: form.doctor_slug,
        services: form.service_slugs,
        start: form.start,
        fullName: form.full_name,
        phone: form.phone,
        email: form.email.trim() ? form.email.trim() : null,
        notes: form.notes.trim() ? form.notes.trim() : null,
        acceptedTotalPriceEgp: form.accepted_total_price_egp,
        acceptedDepositEgp: form.accepted_deposit_egp,
      };
      const fingerprint = JSON.stringify(bookingInput);
      if (bookingIdempotencyKey.current?.fingerprint !== fingerprint) {
        bookingIdempotencyKey.current = { fingerprint, key: crypto.randomUUID() };
      }
      const { outcome, webhookFollowup } = await attemptBooking({
        input: { ...bookingInput, idempotencyKey: bookingIdempotencyKey.current.key },
        book: bookAppointment,
        send: sendBookingWebhook,
        onRetry: () => {
          // Conflict/outside hours: send the patient back to step 2 so they
          // can choose another time from fresh availability.
          setStep(2);
          loadSlotsForDate(form.doctor_slug, form.service_slugs, form.appointment_date);
        },
      });

      if (!outcome.confirmed) {
        if (outcome.priceChanged) {
          setPriceChangedWarning(true);
          setForm((prev) => ({
            ...prev,
            accepted_total_price_egp: outcome.freshTotalPriceEgp ?? null,
            accepted_deposit_egp: outcome.freshTotalDepositEgp ?? null,
          }));
          setPriceQuote({
            ok: true,
            code: null,
            items: outcome.freshItems,
            total_price_egp: outcome.freshTotalPriceEgp,
            total_deposit_egp: outcome.freshTotalDepositEgp,
            deposit_configured: outcome.depositConfigured,
            payment_method_configured: outcome.paymentMethodConfigured,
          });
          bookingIdempotencyKey.current = null;
          setError(bilingual(
            language,
            `تغيرت أسعار الخدمات المختارة. السعر الإجمالي الجديد: ${outcome.freshTotalPriceEgp ?? 0} ج.م. اضغط تأكيد للمتابعة بالتسعيرة الجديدة.`,
            `The price of the selected services has changed. New total: ${outcome.freshTotalPriceEgp ?? 0} EGP. Click confirm again to book with the updated price.`,
          ));
          setSubmitting(false);
          return;
        }
        setError(bookingCodeMessage(outcome.code, language));
        if (outcome.code !== 'unavailable') bookingIdempotencyKey.current = null;
        setSubmitting(false);
        return;
      }

      setConfirmedPriceEgp(outcome.totalPriceEgp ?? form.accepted_total_price_egp);
      setBookingResult({
        status: outcome.appointmentStatus ?? 'confirmed',
        depositAmount: outcome.depositAmountEgp ?? 0,
        depositDueAt: outcome.depositDueAt ?? null,
        paymentMethodName: outcome.paymentMethodName ?? null,
        paymentMethodAccount: outcome.paymentMethodAccount ?? null,
        paymentInstructions: english
          ? outcome.paymentInstructionsEn ?? outcome.paymentInstructionsAr ?? null
          : outcome.paymentInstructionsAr ?? outcome.paymentInstructionsEn ?? null,
      });
      bookingIdempotencyKey.current = null;

      // The server accepted the reservation. Show the server-authoritative
      // status without waiting for webhook delivery (the followup resolves
      // independently whenever it settles). Prefer the readable booking reference (#26); the UUID
      // remains a display fallback wherever the server did not hand back a
      // reference. The Booking ID is for staff-assisted tracking only
      // (issue #32): public self-service works solely through the secure
      // webhook-delivered token link.
      setAppointmentReference(outcome.bookingReference ?? outcome.appointmentId);
      setSuccess(true);
      setSubmitting(false);

      if (webhookFollowup) {
        webhookFollowup.then((state) => setWebhookDelivered(state === 'notified'));
      } else {
        setWebhookDelivered(false);
      }
    } catch (err) {
      console.error('Booking submission error:', err);
      setError(
        bilingual(
          language,
          'حدث خطأ غير متوقع. حاول مرة أخرى أو تواصل معنا عبر واتساب.',
          'Something went wrong. Please try again or contact us via WhatsApp.',
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const whatsappMessage = `${bilingual(
    language,
    'مرحباً عيادات بيور سمايل، أود الاستفسار عن حجز موعد:',
    'Hello Pure Smile Dental Clinics, I would like to inquire about booking an appointment:',
  )}
${bilingual(language, 'الاسم', 'Name')}: ${form.full_name || '-'}
${bilingual(language, 'الهاتف', 'Phone')}: ${form.phone || '-'}
${bilingual(language, 'الطبيب', 'Doctor')}: ${form.doctor_name || '-'}
${bilingual(language, 'الخدمة', 'Services')}: ${serviceNamesLabel || '-'}
${bilingual(language, 'التاريخ', 'Date')}: ${form.appointment_date || '-'}
${bilingual(language, 'الوقت', 'Time')}: ${form.appointment_time || '-'}`;

  if (success) {
    return (
      <div className="pt-16 lg:pt-20 min-h-screen flex items-center bg-gradient-to-br from-primary-50 via-white to-accent-50">
        <div className="container-page py-12">
          <div className="max-w-xl mx-auto text-center card p-8 sm:p-10 shadow-xl border border-neutral-100">
            <div className="w-20 h-20 rounded-full bg-accent-50 flex items-center justify-center mx-auto mb-6 animate-scale-in">
              <CheckCircle2 className="w-10 h-10 text-accent-600" />
            </div>

            <h1 className="font-display text-3xl font-bold text-neutral-900 mb-3">
              {bookingResult?.status === 'pending'
                ? bilingual(language, 'تم حجز الموعد مؤقتًا — أكمل دفع العربون لتأكيده', 'Appointment reserved — pay the deposit to confirm')
                : bilingual(language, 'تم تأكيد حجز موعدك بنجاح!', 'Your Appointment is Confirmed!')}
            </h1>

            <div className="bg-neutral-50 rounded-2xl p-6 text-sm text-neutral-700 space-y-3 mb-6 text-left rtl:text-right border border-neutral-200">
              <div className="flex justify-between border-b border-neutral-200/60 pb-2">
                <span className="text-neutral-500">{bilingual(language, 'الطبيب', 'Doctor')}:</span>
                <span className="font-semibold text-neutral-900">{form.doctor_name}</span>
              </div>
              <div className="flex justify-between border-b border-neutral-200/60 pb-2">
                <span className="text-neutral-500">{bilingual(language, 'الخدمات', 'Services')}:</span>
                <span className="font-semibold text-neutral-900">{serviceNamesLabel}</span>
              </div>
              <div className="flex justify-between border-b border-neutral-200/60 pb-2">
                <span className="text-neutral-500">{bilingual(language, 'التاريخ', 'Date')}:</span>
                <span className="font-semibold text-neutral-900">{form.appointment_date}</span>
              </div>
              <div className="flex justify-between border-b border-neutral-200/60 pb-2">
                <span className="text-neutral-500">{bilingual(language, 'الوقت (توقيت القاهرة)', 'Time (Cairo Time)')}:</span>
                <span className="font-semibold text-neutral-900">{form.appointment_time}</span>
              </div>
              {confirmedPriceEgp !== null && (
                <div className="flex justify-between border-b border-neutral-200/60 pb-2">
                  <span className="text-neutral-500">{bilingual(language, 'السعر الإجمالي', 'Total Price')}:</span>
                  <span className="font-semibold text-neutral-900">
                    {confirmedPriceEgp === 0
                      ? bilingual(language, 'مجاناً', 'Free (0 EGP)')
                      : `${confirmedPriceEgp} ${bilingual(language, 'ج.م', 'EGP')}`}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-neutral-500">{bilingual(language, 'اسم المريض', 'Patient Name')}:</span>
                <span className="font-semibold text-neutral-900">{form.full_name}</span>
              </div>
            </div>

            {bookingResult?.status === 'pending' && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-5 mb-6 text-left rtl:text-right" data-testid="deposit-payment-instructions">
                <h2 className="font-bold text-amber-950 mb-2">
                  {bilingual(language, 'العربون مطلوب لتأكيد الحجز', 'Deposit required to confirm')}
                </h2>
                <p className="text-sm text-amber-900 mb-3">
                  {bilingual(language, 'ادفع خلال ساعة من إنشاء الحجز. إذا لم يُعتمد الدفع قبل انتهاء المهلة، يُلغى الحجز تلقائيًا.', 'Pay within one hour of booking. If payment is not approved before the deadline, the appointment is cancelled automatically.')}
                </p>
                <dl className="space-y-2 text-sm text-neutral-800">
                  <div className="flex justify-between gap-3"><dt>{bilingual(language, 'العربون المطلوب', 'Deposit due')}</dt><dd className="font-bold">{bookingResult.depositAmount.toFixed(2)} {bilingual(language, 'ج.م', 'EGP')}</dd></div>
                  {bookingResult.depositDueAt && <div className="flex justify-between gap-3"><dt>{bilingual(language, 'آخر موعد للدفع (القاهرة)', 'Payment deadline (Cairo)')}</dt><dd className="font-semibold">{new Intl.DateTimeFormat(english ? 'en-EG' : 'ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(bookingResult.depositDueAt))}</dd></div>}
                  {bookingResult.paymentMethodName && <div className="flex justify-between gap-3"><dt>{bilingual(language, 'وسيلة الدفع', 'Payment method')}</dt><dd className="font-semibold">{bookingResult.paymentMethodName}</dd></div>}
                  {bookingResult.paymentMethodAccount && <div className="flex justify-between gap-3"><dt>{bilingual(language, 'بيانات التحويل', 'Payment destination')}</dt><dd dir="ltr" className="font-mono font-semibold">{bookingResult.paymentMethodAccount}</dd></div>}
                </dl>
                {bookingResult.paymentInstructions && <p className="mt-3 text-sm whitespace-pre-wrap text-neutral-700">{bookingResult.paymentInstructions}</p>}
              </div>
            )}

            {appointmentReference && (
              <div className="rounded-xl border border-primary-200 bg-primary-50 p-4 mb-6 text-left rtl:text-right" data-testid="booking-reference">
                <p className="text-sm font-semibold text-primary-900 mb-2">
                  {bilingual(language, 'رقم الحجز — احتفظ به ليبينه موظفو العيادة عند تتبّع موعدك', 'Booking ID — keep it so clinic staff can look up your appointment')}
                </p>
                <code className="block rounded-lg bg-white px-3 py-2 text-sm text-neutral-900 break-all select-all">{appointmentReference}</code>
                <div className="flex flex-col sm:flex-row gap-2 mt-3">
                  <button type="button" className="btn-outline text-sm" onClick={() => {
                    void navigator.clipboard?.writeText(appointmentReference).then(() => setReferenceCopied(true)).catch(() => setReferenceCopied(false));
                  }}>
                    {referenceCopied ? bilingual(language, 'تم النسخ', 'Copied') : bilingual(language, 'نسخ رقم الحجز', 'Copy booking ID')}
                  </button>
                </div>
                <p className="text-xs text-neutral-500 mt-2">
                  {bilingual(
                    language,
                    'إدارة الموعد ذاتياً (التعديل أو الإلغاء) تتم عبر الرابط الآمن في رسالة تأكيد الحجز فقط؛ رقم الحجز لا يفتح هذه الصفحة.',
                    'Self-service changes (reschedule or cancel) happen only through the secure link in your booking confirmation message; a booking ID cannot open it.',
                  )}
                </p>
              </div>
            )}

            {webhookDelivered ? (
              <div className="p-4 mb-6 rounded-xl bg-primary-50 border border-primary-200 text-sm text-primary-900 text-left rtl:text-right flex items-start gap-3">
                <MessageCircle className="w-5 h-5 text-primary-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold mb-1">
                    {bilingual(language, 'تم إرسال بيانات الحجز للعيادة', 'Booking Notification Accepted')}
                  </p>
                  <p className="text-neutral-600 leading-relaxed">
                    {bilingual(
                      language,
                      `وصلت بيانات حجزك إلى نظام إشعارات العيادة. إذا كان إرسال واتساب مفعّلًا، ترقّب رسالة على ${form.phone} تتضمن رابطًا آمنًا لإدارة الموعد.`,
                      `The clinic's notification service accepted your booking details. If WhatsApp delivery is active, watch for a message at ${form.phone} with your secure appointment link.`,
                    )}
                  </p>
                </div>
              </div>
            ) : (
              <div className="p-4 mb-6 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-900 text-left rtl:text-right flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold mb-1">
                    {bilingual(language, 'ملاحظة بخصوص إدارة الموعد', 'Note on Managing Your Appointment')}
                  </p>
                  <p className="text-neutral-600 leading-relaxed">
                    {bilingual(
                      language,
                      'موعدك مؤكد. احتفظ برقم الحجز أعلاه؛ يعتمد عليه موظفو العيادة لتتبّع موعدك. للتعديل أو الإلغاء ذاتياً استخدم رابط رسالة التأكيد، أو تواصل مع العيادة.',
                      'Your appointment is confirmed. Keep the booking ID above; clinic staff rely on it to track your appointment. For self-service changes use the link in the confirmation message, or contact the clinic.',
                    )}
                  </p>
                </div>
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <a
                href={whatsappLink(whatsappMessage)}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-accent"
              >
                <MessageCircle className="w-5 h-5" />
                {bilingual(language, 'تواصل عبر واتساب', 'Contact via WhatsApp')}
              </a>
              <Link to="/" className="btn-outline">
                {bilingual(language, 'العودة للرئيسية', 'Back to Home')}
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, 'احجز موعداً مؤكداً فوراً', 'Instant Appointment Booking')}
        subtitle={bilingual(
          language,
          'اختر الطبيب أولاً، ثم خدمة أو أكثر من خدماته والوقت المتاح بتوقيت القاهرة لتأكيد حجزك بشكل فوري دون انتظار موافقة يدوية.',
          'Choose your doctor first, then one or more offered services and an available Cairo time slot for instant self-service confirmation.',
        )}
        crumbs={[
          { label: bilingual(language, 'الرئيسية', 'Home'), path: '/' },
          { label: bilingual(language, 'الحجز', 'Booking') },
        ]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page max-w-3xl">
          {/* Progress Steps */}
          <div className="flex items-center justify-between mb-10">
            {(english
              ? ['Doctor & Services', 'Date & Time', 'Your Details']
            : ['الطبيب والخدمات', 'التاريخ والوقت', 'بياناتك']
            ).map((label, i) => {
              const num = i + 1;
              const active = step === num;
              const done = step > num;
              return (
                <div key={i} className="flex items-center flex-1 last:flex-none">
                  <div className="flex flex-col items-center gap-2">
                    <div
                      className={`w-10 h-10 rounded-full flex items-center justify-center font-semibold text-sm transition-all duration-300 ${
                        done
                          ? 'bg-accent-500 text-white'
                          : active
                            ? 'bg-primary-600 text-white shadow-lg shadow-primary-600/30 scale-110'
                            : 'bg-neutral-100 text-neutral-400'
                      }`}
                    >
                      {done ? <CheckCircle2 className="w-5 h-5" /> : num}
                    </div>
                    <span
                      className={`text-xs font-medium hidden sm:block ${
                        active || done ? 'text-neutral-900' : 'text-neutral-400'
                      }`}
                    >
                      {label}
                    </span>
                  </div>
                  {i < 2 && (
                    <div
                      className={`flex-1 h-0.5 mx-2 sm:mx-4 rounded transition-all duration-300 ${
                        done ? 'bg-accent-500' : 'bg-neutral-200'
                      }`}
                    />
                  )}
                </div>
              );
            })}
          </div>

          <div className="card p-6 lg:p-8 animate-fade-in-up">
            {error && (
              <div className="flex items-center gap-2 p-3 mb-6 rounded-xl bg-red-50 border border-red-100 text-sm text-red-700">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* STEP 1: Select Doctor First, then Offered Services */}
            {step === 1 && (
              <div className="space-y-8 animate-fade-in">
                {/* 1. Select Doctor First */}
                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-800 mb-3">
                    <User className="w-4 h-4 text-primary-600" />
                    {bilingual(language, '١. اختر الطبيب المعالج أولاً *', '1. Select a Doctor First *')}
                  </label>

                  {catalogLoading ? (
                    <div className="flex items-center justify-center py-8 text-neutral-400">
                      <Loader2 className="w-6 h-6 animate-spin" />
                    </div>
                  ) : (
                    <div className="grid sm:grid-cols-2 gap-3">
                      {doctorsList.map((d) => (
                        <button
                          key={d.slug}
                          type="button"
                          onClick={() => handleSelectDoctor(d)}
                          className={`flex items-center gap-3 text-left rtl:text-right p-3.5 rounded-xl border-2 transition-all duration-200 ${
                            form.doctor_slug === d.slug
                              ? 'border-primary-500 bg-primary-50 ring-2 ring-primary-500/20'
                              : 'border-neutral-200 hover:border-primary-200 hover:bg-neutral-50'
                          }`}
                        >
                          <img
                            src={d.image}
                            alt={english ? d.name_en : d.name_ar}
                            className="w-12 h-12 rounded-full object-cover border border-neutral-200"
                          />
                          <div className="overflow-hidden">
                            <p className="font-semibold text-sm text-neutral-900 truncate">
                              {english ? d.name_en : d.name_ar}
                            </p>
                            <p className="text-xs text-neutral-500 truncate">
                              {english ? d.specialty_en : d.specialty_ar}
                            </p>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* 2. Select Offered Service */}
                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-800 mb-3">
                    <Stethoscope className="w-4 h-4 text-primary-600" />
                    {bilingual(
                      language,
                      '٢. اختر خدمة أو أكثر يقدمها هذا الطبيب *',
                      '2. Select One or More Offered Services *',
                    )}
                  </label>
                  {form.doctor_slug && offeredServices.some((s) => s.duration_minutes !== null && s.duration_minutes > 0 && s.buffer_minutes !== null && s.buffer_minutes >= 0) && (
                    <p className="text-xs text-neutral-500 mb-3">
                      {bilingual(
                        language,
                        'يمكنك دمج أكثر من خدمة في موعد واحد؛ ستُحجز مدة الزيارة بمدة جميع الخدمات المختارة وفواصلها معاً.',
                        'You can combine several services in one visit; the reserved time covers the durations and buffers of all selected services combined.',
                      )}
                    </p>
                  )}

                  {!form.doctor_slug ? (
                    <div className="p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-sm text-neutral-500 text-center">
                      {bilingual(
                        language,
                        'يرجى اختيار الطبيب أولاً لعرض الخدمات المؤهلة لديه.',
                        'Please choose a doctor first to see their offered services.',
                      )}
                    </div>
                  ) : offeredServices.length === 0 ? (
                    <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800 text-center">
                      {bilingual(
                        language,
                        'لم يتم تحديد خدمات مؤهلة لهذا الطبيب بعد في جدول العيادة. تواصل معنا لتأكيد حجز يدوي.',
                        'No services are assigned to this doctor yet. Contact the clinic to schedule manually.',
                      )}
                    </div>
                  ) : (
                    <div className="grid sm:grid-cols-2 gap-3">
                      {offeredServices.map((s) => {
                        const hasDurationAndBuffer =
                          s.duration_minutes !== null &&
                          s.duration_minutes > 0 &&
                          s.buffer_minutes !== null &&
                          s.buffer_minutes >= 0;
                        const effectivePrice = doctorPrices[s.slug] !== undefined
                          ? doctorPrices[s.slug]
                          : (s.price_egp ?? null);
                        const isPriced = effectivePrice !== null;
                        const isBookable = hasDurationAndBuffer && isPriced;
                        const isSelected = form.service_slugs.includes(s.slug);

                        return (
                          <button
                            key={s.slug}
                            type="button"
                            disabled={!isBookable}
                            onClick={() => handleToggleService(s)}
                            aria-pressed={isSelected}
                            className={`text-left rtl:text-right p-4 rounded-xl border-2 transition-all duration-200 flex flex-col justify-between ${
                              !isBookable
                                ? 'border-neutral-200 bg-neutral-100 opacity-60 cursor-not-allowed'
                                : isSelected
                                  ? 'border-primary-500 bg-primary-50 ring-2 ring-primary-500/20'
                                  : 'border-neutral-200 hover:border-primary-200 hover:bg-neutral-50'
                            }`}
                          >
                            <div>
                              <div className="flex justify-between items-start gap-2">
                                <p className="font-semibold text-sm text-neutral-900">
                                  {english ? s.name_en : s.name_ar}
                                </p>
                                {isPriced && (
                                  <span className="text-xs font-bold text-primary-700 bg-primary-100/70 px-2 py-0.5 rounded-full shrink-0">
                                    {effectivePrice === 0
                                      ? bilingual(language, 'مجاناً', 'Free')
                                      : `${effectivePrice} ${bilingual(language, 'ج.م', 'EGP')}`}
                                  </span>
                                )}
                              </div>
                              {hasDurationAndBuffer ? (
                                <p className="text-xs text-neutral-500 mt-1 flex items-center gap-1">
                                  <Clock className="w-3.5 h-3.5 text-primary-500" />
                                  {s.duration_minutes} {bilingual(language, 'دقيقة', 'mins')}
                                </p>
                              ) : (
                                <p className="text-xs text-amber-700 font-medium mt-1">
                                  {bilingual(
                                    language,
                                    'غير متاح للحجز الإلكتروني (المدة أو الفاصل غير محدد)',
                                    'Not bookable online (duration or buffer unset)',
                                  )}
                                </p>
                              )}
                              {!isPriced && hasDurationAndBuffer && (
                                <p className="text-xs text-amber-700 font-medium mt-1">
                                  {bilingual(
                                    language,
                                    'غير متاح للحجز الإلكتروني (السعر غير محدد؛ تواصل مع العيادة)',
                                    'Not bookable online (price unset; contact clinic)',
                                  )}
                                </p>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {priceQuote && form.service_slugs.length > 0 && (
                  <div className="p-4 rounded-xl bg-primary-50 border border-primary-200 flex flex-wrap justify-between items-center text-sm animate-fade-in">
                    <span className="font-semibold text-primary-900">
                      {bilingual(language, 'إجمالي الأسعار للخدمات المختارة:', 'Total for the selected services:')}
                    </span>
                    <span className="font-bold text-primary-800 text-base">
                      {priceQuote.total_price_egp === null
                        ? bilingual(language, 'غير محدد (تواصل مع العيادة)', 'Unset (Contact clinic)')
                        : priceQuote.total_price_egp === 0
                          ? bilingual(language, 'مجاناً (٠ ج.م)', 'Free (0 EGP)')
                          : `${priceQuote.total_price_egp} ${bilingual(language, 'ج.م', 'EGP')}`}
                    </span>
                    {priceQuote.deposit_configured === false && <p className="basis-full text-amber-800 mt-2">{bilingual(language, 'العربون غير مضبوط لهذه الخدمة بعد. تواصل مع العيادة.', 'Deposit policy is not configured for this service yet. Contact the clinic.')}</p>}
                    {priceQuote.deposit_configured === true && (priceQuote.total_deposit_egp ?? 0) > 0 && (
                      <p className="basis-full text-neutral-700 mt-2">
                        {bilingual(language, `العربون المطلوب: ${priceQuote.total_deposit_egp} ج.م خلال ساعة من الحجز.`, `Deposit due: ${priceQuote.total_deposit_egp} EGP within one hour of booking.`)}
                      </p>
                    )}
                    {priceQuote.deposit_configured === true && priceQuote.payment_method_configured === false && <p className="basis-full text-amber-800 mt-2">{bilingual(language, 'وسيلة الدفع غير مضبوطة؛ لا يمكن إتمام حجز يتطلب عربونًا الآن.', 'The clinic payment method is not configured; deposit-required bookings are unavailable.')}</p>}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => canProceedStep1 && setStep(2)}
                  disabled={!canProceedStep1}
                  className="btn-primary w-full disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                >
                  {bilingual(language, 'متابعة إلى اختيار الموعد', 'Continue to Date & Time')}
                  <ChevronRight className="w-5 h-5 rtl:rotate-180" />
                </button>
              </div>
            )}

            {/* STEP 2: Date & Available Slots */}
            {step === 2 && (
              <div className="space-y-6 animate-fade-in">
                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-800 mb-2">
                    <Calendar className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'اختر تاريخ الزيارة (خلال ٣٠ يوماً قادمة)', 'Select Date (Next 30 Days)')}
                  </label>
                  <p className="text-xs text-neutral-500 mb-3">
                    {bilingual(
                      language,
                      'المواعيد بالتوقيت المحلي لمدينة القاهرة (Africa/Cairo) وبمهلة حجز مسبقة لا تقل عن ساعتين.',
                      'Times are calculated in Africa/Cairo local time with a 2-hour minimum advance lead time.',
                    )}
                  </p>
                  <input
                    type="date"
                    min={minDate}
                    max={maxDate}
                    value={form.appointment_date}
                    onChange={(e) => update('appointment_date', e.target.value)}
                    className="input-field"
                  />
                </div>

                {/* Available Slots */}
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <label className="flex items-center gap-2 text-sm font-semibold text-neutral-800">
                      <Clock className="w-4 h-4 text-primary-600" />
                      {bilingual(language, 'المواعيد المتاحة فعلياً', 'Available Start Times')}
                    </label>
                    {slotsLoading && (
                      <span className="text-xs text-primary-600 flex items-center gap-1">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        {bilingual(language, 'جارٍ فحص المواعيد...', 'Checking availability...')}
                      </span>
                    )}
                  </div>

                  {!form.appointment_date ? (
                    <div className="p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-sm text-neutral-500 text-center">
                      {bilingual(
                        language,
                        'يرجى اختيار تاريخ أولاً لعرض الفترات الزمنية المتاحة.',
                        'Please choose a date above to view available time slots.',
                      )}
                    </div>
                  ) : slotsLoading ? (
                    <div className="py-10 flex flex-col items-center justify-center text-neutral-500 text-sm gap-2">
                      <Loader2 className="w-7 h-7 text-primary-600 animate-spin" />
                      <span>{bilingual(language, 'جارٍ البحث عن الفترات المتاحة...', 'Looking up open slots...')}</span>
                    </div>
                  ) : !slotsResult || !slotsResult.ok || slotsResult.slots.length === 0 ? (
                    <div className="p-5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-sm text-center space-y-3">
                      <p className="font-semibold">
                        {bookingCodeMessage(slotsResult?.code ?? 'no_slots', language)}
                      </p>
                      <p className="text-xs text-neutral-600">
                        {bilingual(
                          language,
                          'قد يكون الطبيب في إجازة أو أن الفترات محجوزة بالكامل. اختر يوماً آخر أو تواصل مع العيادة.',
                          'The doctor may be off or all slots may be booked. Please pick another date or contact the clinic.',
                        )}
                      </p>
                      <a
                        href={whatsappLink(whatsappMessage)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent-700 hover:underline mt-1"
                      >
                        <MessageCircle className="w-4 h-4" />
                        {bilingual(language, 'تواصل مع العيادة لتأكيد موعد بديل', 'Contact clinic for alternative times')}
                      </a>
                      {slotsResult?.code && ['no_slots', 'closed', 'not_published'].includes(slotsResult.code) && <form onSubmit={(event) => void requestWaitlist(event)} className="mt-3 rounded-xl border border-amber-300 bg-white p-4 text-left rtl:text-right space-y-3" data-testid="public-waitlist-form">
                        <p className="font-semibold">{bilingual(language, 'اطلب الانضمام لقائمة الانتظار', 'Join the waitlist')}</p>
                        <p className="text-xs text-neutral-600">{bilingual(language, 'هذا طلب فقط ولا ينشئ حجزًا أو يضمن توفر موعد. ستتواصل العيادة يدويًا عند توفر وقت مناسب.', 'This request does not create a booking or guarantee a slot. The clinic will contact you manually if a suitable time opens.')}</p>
                        {waitlistNotice && <p role="status" className="text-xs text-emerald-700">{waitlistNotice}</p>}
                        <div className="grid sm:grid-cols-3 gap-2">
                          <label className="text-xs">{bilingual(language, 'الاسم الكامل', 'Full name')}<input name="waitlistName" className="input-field mt-1" minLength={2} required /></label>
                          <label className="text-xs">{bilingual(language, 'رقم الهاتف', 'Phone number')}<input name="waitlistPhone" className="input-field mt-1" type="tel" minLength={6} required /></label>
                          <label className="text-xs">{bilingual(language, 'البريد الإلكتروني (اختياري)', 'Email (optional)')}<input name="waitlistEmail" className="input-field mt-1" type="email" /></label>
                        </div>
                        <button type="submit" className="btn-primary text-xs" disabled={waitlistSubmitting}>{waitlistSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}{bilingual(language, 'تسجيل طلب انتظار', 'Submit waitlist request')}</button>
                      </form>}
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2.5 max-h-64 overflow-y-auto p-1">
                      {slotsResult.slots.map((slot) => {
                        const isSelected = form.start === slot.start;
                        return (
                          <button
                            key={slot.start}
                            type="button"
                            onClick={() => handleSelectSlot(slot)}
                            className={`py-2.5 px-3 rounded-xl text-sm font-medium border-2 transition-all duration-200 ${
                              isSelected
                                ? 'border-primary-500 bg-primary-600 text-white shadow-md shadow-primary-600/20'
                                : 'border-neutral-200 text-neutral-700 hover:border-primary-200 hover:bg-neutral-50'
                            }`}
                          >
                            {formatSlotLabel(slot.label, language)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setStep(1)}
                    className="btn-outline flex-1"
                  >
                    {bilingual(language, 'رجوع', 'Back')}
                  </button>
                  <button
                    type="button"
                    onClick={() => canProceedStep2 && setStep(3)}
                    disabled={!canProceedStep2}
                    className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                  >
                    {bilingual(language, 'متابعة إلى البيانات', 'Continue to Details')}
                    <ChevronRight className="w-5 h-5 rtl:rotate-180" />
                  </button>
                </div>
              </div>
            )}

            {/* STEP 3: Patient Details & Instant Authoritative Booking */}
            {step === 3 && (
              <div className="space-y-5 animate-fade-in">
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                      {bilingual(language, 'الاسم بالكامل *', 'Full Name *')}
                    </label>
                    <input
                      type="text"
                      value={form.full_name}
                      onChange={(e) => update('full_name', e.target.value)}
                      placeholder={bilingual(language, 'مثال: أحمد محمد', 'e.g. John Doe')}
                      className="input-field"
                      maxLength={160}
                    />
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                      {bilingual(language, 'رقم الهاتف *', 'Phone Number *')}
                    </label>
                    <input
                      type="tel"
                      value={form.phone}
                      onChange={(e) => update('phone', e.target.value)}
                      placeholder="+20 10 0000 0000"
                      className="input-field"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                    {bilingual(
                      language,
                      'البريد الإلكتروني (اختياري)',
                      'Email (optional)',
                    )}
                  </label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => update('email', e.target.value)}
                    placeholder="patient@example.com"
                    className="input-field"
                  />
                  <p className="text-xs text-neutral-400 mt-1">
                    {bilingual(
                      language,
                      'اختياري للتواصل معك، ولا يؤثر على تأكيد الحجز. يصلك رابط التعديل والإلغاء على واتساب حتى بدء الزيارة، والإلغاء حتى ٣ ساعات قبله.',
                      'Optional contact detail only; booking confirmation is unaffected. You receive the reschedule link on WhatsApp until the visit starts, and cancellation is open until 3 hours before.',
                    )}
                  </p>
                </div>

                <div>
                  <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                    {bilingual(language, 'ملاحظات إضافية (اختياري)', 'Additional Notes (optional)')}
                  </label>
                  <textarea
                    value={form.notes}
                    onChange={(e) => update('notes', e.target.value)}
                    placeholder={bilingual(
                      language,
                      'اكتب الأعراض أو أي استفسار...',
                      'Describe your symptoms or any specific concerns...',
                    )}
                    rows={3}
                    className="input-field resize-none"
                    maxLength={5000}
                  />
                </div>

                {priceChangedWarning && (
                  <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-900 animate-fade-in">
                    <p className="font-semibold mb-1">
                      {bilingual(language, 'تنبيه: تغير سعر الحجز', 'Notice: Booking Price Updated')}
                    </p>
                    <p className="text-xs text-amber-800">
                      {bilingual(
                        language,
                        'تم تحديث التسعيرة للخدمات المختارة. يرجى مراجعة المبلغ الإجمالي أدناه وإعادة تأكيد الحجز.',
                        'The pricing for your selected services has been updated. Please review the total below and reconfirm your booking.',
                      )}
                    </p>
                  </div>
                )}

                {/* Booking Summary Box */}
                <div className="bg-neutral-50 rounded-2xl p-4 text-sm space-y-2 border border-neutral-200">
                  <p className="font-semibold text-neutral-900 mb-2 border-b border-neutral-200/60 pb-1.5">
                    {bilingual(language, 'ملخص الحجز', 'Booking Summary')}
                  </p>
                  <div className="flex justify-between text-neutral-600">
                    <span>{bilingual(language, 'الطبيب', 'Doctor')}</span>
                    <span className="font-medium text-neutral-900">{form.doctor_name}</span>
                  </div>
                  <div className="flex justify-between text-neutral-600">
                    <span>{bilingual(language, 'الخدمات', 'Services')}</span>
                    <span className="font-medium text-neutral-900">
                      {serviceNamesLabel} ({form.duration_minutes} {bilingual(language, 'دقيقة مع الفواصل', 'mins including buffers')})
                    </span>
                  </div>
                  <div className="flex justify-between text-neutral-600">
                    <span>{bilingual(language, 'التاريخ', 'Date')}</span>
                    <span className="font-medium text-neutral-900">{form.appointment_date}</span>
                  </div>
                  <div className="flex justify-between text-neutral-600">
                    <span>{bilingual(language, 'الوقت (توقيت القاهرة)', 'Time (Cairo Time)')}</span>
                    <span className="font-medium text-neutral-900">{form.appointment_time}</span>
                  </div>
                  {priceQuote && priceQuote.total_price_egp !== null && (
                    <div className="flex justify-between text-neutral-600 border-t border-neutral-200/60 pt-1.5 mt-2">
                      <span className="font-semibold text-neutral-900">{bilingual(language, 'السعر الإجمالي', 'Total Price')}</span>
                      <span className="font-bold text-primary-700">
                        {priceQuote.total_price_egp === 0
                          ? bilingual(language, 'مجاناً', 'Free (0 EGP)')
                          : `${priceQuote.total_price_egp} ${bilingual(language, 'ج.م', 'EGP')}`}
                      </span>
                    </div>
                  )}
                  {priceQuote && (priceQuote.total_deposit_egp ?? 0) > 0 && (
                    <div className="flex justify-between text-neutral-600">
                      <span className="font-semibold text-neutral-900">{bilingual(language, 'العربون المطلوب خلال ساعة', 'Deposit due within one hour')}</span>
                      <span className="font-bold text-amber-700">{priceQuote.total_deposit_egp} {bilingual(language, 'ج.م', 'EGP')}</span>
                    </div>
                  )}
                </div>

                <div className="flex flex-col sm:flex-row gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className="btn-outline flex-1"
                  >
                    {bilingual(language, 'رجوع', 'Back')}
                  </button>
                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={submitting || !canSubmit}
                    className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" />
                        {bilingual(language, 'جارٍ حجز الموعد...', 'Reserving appointment...')}
                      </>
                    ) : priceChangedWarning ? (
                      bilingual(language, 'تأكيد الحجز بالسعر الجديد', 'Confirm at New Price')
                    ) : (
                      <>
                        <CheckCircle2 className="w-5 h-5" />
                        {bilingual(language, 'متابعة الحجز', 'Continue Booking')}
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>

          <p className="text-center text-sm text-neutral-400 mt-6 flex items-center justify-center gap-1.5">
            <Phone className="w-4 h-4 text-primary-500" />
            <span>{bilingual(language, 'تحتاج مساعدة؟ اتصل بنا على', 'Need assistance? Call us at')}</span>
            <a href={`tel:${clinicInfo.phone}`} className="text-primary-600 font-semibold hover:underline">
              {clinicInfo.phone}
            </a>
          </p>
        </div>
      </section>
    </div>
  );
}
