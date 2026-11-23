import { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import {
  Calendar,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Clock,
  XCircle,
} from 'lucide-react';
import { clinicInfo, whatsappLink } from '../data/clinic';
import PageHero from '../components/PageHero';
import { useLanguage, bilingual } from '../lib/language-context';
import {
  selfServiceGet,
  selfServiceCancel,
  selfServiceReschedule,
  selfServiceAcceptDisruptedReplacement,
  fetchBookingCatalog,
  fetchBookingPriceQuote,
  fetchSlots,
  formatSlotLabel,
  formatInstantLabel,
  savedPriceEgpLabel,
  cairoToday,
  addCairoDays,
  bookingCodeMessage,
  type SelfServiceInfo,
  type SlotDay,
  type Catalog,
  type PriceQuote,
} from '../lib/onlineBooking';

// Patient self-service opens only through the secure webhook-delivered token link.
// A booking ID alone — the readable reference or the appointment UUID — can no
// longer look up or manage an appointment (issue #32); tracking by Booking ID
// is a staff-only capability in the authenticated staff panel.
export default function AppointmentSelfService() {
  const { token: routeReference } = useParams();
  const { language } = useLanguage();
  const english = language === 'en';

  const [info, setInfo] = useState<SelfServiceInfo | null>(null);
  const [loading, setLoading] = useState(Boolean(routeReference));
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'reschedule'>('view');
  const [day, setDay] = useState('');
  const [slots, setSlots] = useState<SlotDay | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [replacementDoctor, setReplacementDoctor] = useState('');
  const [replacementQuote, setReplacementQuote] = useState<PriceQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [acceptedReplacementQuote, setAcceptedReplacementQuote] = useState(false);

  const activeReference = routeReference ?? '';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await selfServiceGet(activeReference);
      setInfo(data);
      if (data.ok && data.appointment) setDay(data.appointment.local_date);
      if (!data.ok) setError(bookingCodeMessage(data.code, language));
    } catch {
      setError(bookingCodeMessage(null, language));
    } finally {
      setLoading(false);
    }
  }, [activeReference, language]);

  useEffect(() => {
    if (activeReference) void load();
    else {
      setLoading(false);
      setInfo(null);
      setError(null);
    }
  }, [activeReference, load]);

  const appt = info?.ok ? info.appointment : null;
  const depositDisrupted = Boolean(appt?.status === 'reschedule_required'
    && ['paused_for_disruption', 'approved'].includes(appt.deposit_payment_state ?? ''));
  const appointmentServices = appt?.services?.map((service) => service.service)
    .filter((slug): slug is string => Boolean(slug)) ?? (appt?.service_slug ? [appt.service_slug] : []);
  const eligibleReplacementDoctors = catalog?.doctors.filter((doctor) =>
    appointmentServices.every((service) => catalog.eligibility.services_by_doctor[doctor.slug]?.includes(service))) ?? [];

  const loadReplacementQuote = async (doctor: string) => {
    if (!appt || !doctor || !appointmentServices.length) return;
    setQuoteLoading(true);
    setReplacementQuote(null);
    setAcceptedReplacementQuote(false);
    try {
      setReplacementQuote(await fetchBookingPriceQuote(doctor, appointmentServices));
    } finally {
      setQuoteLoading(false);
    }
  };

  const loadSlots = async (d: string) => {
    if (!appt || !d) return;
    setSlotsLoading(true);
    setChosen(null);
    try {
      const result = await fetchSlots(
        depositDisrupted ? replacementDoctor || appt.doctor_slug : appt.doctor_slug,
        appointmentServices,
        d,
      );
      setSlots(result);
    } finally {
      setSlotsLoading(false);
    }
  };

  const doCancel = async () => {
    if (!confirm(bilingual(language, 'هل تريد إلغاء الموعد؟', 'Cancel this appointment?'))) return;
    setWorking(true);
    setError(null);
    try {
      const result = await selfServiceCancel(activeReference);
      if (result.ok) await load();
      else setError(bookingCodeMessage(result.code, language));
    } catch {
      setError(bookingCodeMessage(null, language));
    } finally {
      setWorking(false);
    }
  };

  const doReschedule = async () => {
    if (!chosen) return;
    setWorking(true);
    setError(null);
    try {
      const result = depositDisrupted
        ? await selfServiceAcceptDisruptedReplacement(
          activeReference,
          replacementDoctor || appt?.doctor_slug || '',
          chosen,
          replacementQuote?.total_price_egp ?? -1,
          replacementQuote?.total_deposit_egp ?? -1,
        )
        : await selfServiceReschedule(activeReference, chosen);
      if (result.ok) {
        setMode('view');
        setDay('');
        setSlots(null);
        await load();
      } else {
        if (result.code === 'price_changed') {
          await loadReplacementQuote(replacementDoctor || appt?.doctor_slug || '');
          setError(bilingual(language, 'تغيّر السعر أو العربون. راجع العرض الجديد وأكّد موافقتك عليه.', 'The price or deposit changed. Review the new quote and confirm it again.'));
        } else {
          setError(bookingCodeMessage(result.code, language));
        }
      }
    } catch {
      setError(bookingCodeMessage(null, language));
    } finally {
      setWorking(false);
    }
  };

  const heading = {
    ar: 'إدارة موعدك',
    en: 'Manage Your Appointment',
  };

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, heading.ar, heading.en)}
        subtitle={bilingual(
          language,
          'استخدم الرابط الآمن الوارد في رسالة تأكيد الحجز لعرض موعدك أو تعديله أو إلغائه. رقم الحجز وحده لا يفتح هذه الصفحة، والتعديل متاح حتى بدء الموعد، والإلغاء الذاتي حتى ٣ ساعات قبله.',
          'Use the secure link from your booking confirmation message to view, reschedule, or cancel your appointment. A booking ID alone cannot open this page; rescheduling stays open until the visit starts, and online cancellation until 3 hours before.',
        )}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'موعدك', 'Your Appointment') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page max-w-2xl">
          <div className="card p-6 lg:p-8">
            {loading && (
              <div className="flex items-center justify-center py-10 text-neutral-400">
                <Loader2 className="w-6 h-6 animate-spin" />
              </div>
            )}

            {!loading && !activeReference && (
              <div className="text-center py-8 space-y-4">
                <CheckCircle2 className="w-10 h-10 text-primary-400 mx-auto" />
                <p className="text-sm text-neutral-700 leading-relaxed">
                  {bilingual(
                    language,
                    'لا حاجة لإدخال أي رقم هنا. استخدم رابط الخدمة الذاتية داخل رسالة تأكيد الحجز لعرض موعدك، أو تعديله حتى بدء الموعد، أو إلغائه حتى ٣ ساعات قبله.',
                    'There is nothing to type here. Use the self-service link inside your booking confirmation message to view your appointment, reschedule it until the visit starts, or cancel it until 3 hours before.',
                  )}
                </p>
                <p className="text-sm text-neutral-500">
                  {bilingual(language, 'لم يصلك الرابط أو ضاع؟ تواصل معنا', 'Did not receive the link or lost it? Contact us')}{' '}
                  <a href={`tel:${clinicInfo.phone}`} className="text-primary-600 font-medium">{clinicInfo.phone}</a>
                </p>
              </div>
            )}

            {!loading && error && (
              <div className="text-center py-8">
                <AlertCircle className="w-10 h-10 text-red-500 mx-auto mb-4" />
                <p className="text-sm text-neutral-700 mb-6">{error}</p>
                <p className="text-sm text-neutral-500">
                  {bilingual(language, 'اتصل بنا', 'Call us')}{' '}
                  <a href={`tel:${clinicInfo.phone}`} className="text-primary-600 font-medium">{clinicInfo.phone}</a>
                </p>
              </div>
            )}

            {!loading && appt && (
              <>
                <div className="rounded-xl bg-accent-50 border border-accent-100 p-4 mb-6">
                  <div className="flex items-center gap-3 text-sm text-neutral-800" data-testid="appointment-status">
                    <CheckCircle2 className="w-5 h-5 text-accent-600 flex-shrink-0" />
                    <span>
                      {appt.status === 'pending' && appt.deposit_payment_state === 'awaiting_payment'
                        ? bilingual(language, 'الحجز ينتظر اعتماد العربون', 'Appointment is awaiting deposit approval')
                        : appt.status === 'confirmed'
                        ? bilingual(language, 'الموعد مؤكد', 'Appointment is confirmed')
                        : appt.status === 'reschedule_required'
                          ? bilingual(language, 'هذا الموعد يحتاج إلى إعادة جدولة بسبب تغيير في جدول الطبيب. اختر موعدًا جديدًا أو ألغِ الحجز.', 'This appointment needs rescheduling because the doctor’s schedule changed. Choose a new time or cancel the booking.')
                          : appt.status === 'cancelled'
                            ? bilingual(language, 'تم إلغاء الموعد', 'Appointment cancelled')
                            : bilingual(language, `حالة الموعد: ${appt.status}`, `Appointment status: ${appt.status}`)}
                    </span>
                  </div>
                </div>

                <dl className="space-y-3 text-sm mb-8">
                  <div className="flex justify-between gap-4">
                    <dt className="text-neutral-500">{bilingual(language, 'رقم الحجز', 'Booking ID')}</dt>
                    <dd className="font-mono text-xs break-all text-right" data-testid="appointment-reference">{appt.booking_reference ?? appt.id}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-neutral-500">{bilingual(language, 'الاسم', 'Name')}</dt>
                    <dd className="font-medium text-neutral-900">{appt.patient_name}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-neutral-500">{bilingual(language, 'الخدمات', 'Services')}</dt>
                    <dd className="font-medium text-neutral-900 text-end" data-testid="appointment-service-items">
                      {(appt.services?.length ? appt.services : [{ service: appt.service, service_l10n: appt.service_l10n, duration_minutes: null, buffer_minutes: null, price_egp: null }])
                        .map((service, index) => (
                          <div
                            key={`${service.service ?? 'service'}-${index}`}
                            className="flex justify-between gap-4"
                            data-testid="appointment-service-price"
                          >
                            <span>{english
                              ? service.service_l10n?.en ?? service.service ?? appt.service
                              : service.service_l10n?.ar ?? service.service ?? appt.service}</span>
                            {/* Issue #86: only the saved booking-time price; legacy visits are explicitly unpriced. */}
                            <span className="text-sm">
                              {savedPriceEgpLabel(service.price_egp, language)}
                            </span>
                          </div>
                        ))}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-neutral-500">{bilingual(language, 'الطبيب', 'Doctor')}</dt>
                    <dd className="font-medium text-neutral-900">
                      {english ? appt.doctor_l10n.en ?? appt.doctor : appt.doctor_l10n.ar ?? appt.doctor}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-neutral-500">{bilingual(language, 'الموعد', 'Date & time')}</dt>
                    <dd className="font-medium text-neutral-900">
                      {formatInstantLabel(appt.starts_at, language)} (Cairo)
                    </dd>
                  </div>
                  {/* Issue #86: the saved visit total from booking time — never
                      re-quoted from the current service catalog, and rendered
                      here even when the visit predates pricing snapshots so
                      the unpriced state is explicit rather than hidden. */}
                  <div className="flex justify-between border-t border-neutral-100 pt-3" data-testid="appointment-total-row">
                    <dt className="text-neutral-500">{bilingual(language, 'الإجمالي المحفوظ عند الحجز', 'Total saved at booking')}</dt>
                    <dd className="text-end">
                      <span className="font-semibold text-neutral-900" data-testid="appointment-total-price">
                        {savedPriceEgpLabel(appt.total_price_egp, language)}
                      </span>
                      {appt.total_price_egp == null && (
                        <span className="mt-1 block text-xs font-normal text-neutral-500" data-testid="appointment-unpriced-note">
                          {bilingual(
                            language,
                            'موعد محفوظ قبل تسجيل الأسعار — لا تُقدّر الأسعار من قائمة اليوم.',
                            'Saved before service pricing existed — never estimated from the current price list.',
                          )}
                        </span>
                      )}
                    </dd>
                  </div>
                  {appt.deposit_payment_state === 'awaiting_payment' && (
                    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2" data-testid="self-service-deposit-details">
                      <p className="font-semibold text-amber-950">{bilingual(language, 'العربون المطلوب لتأكيد الحجز', 'Deposit required to confirm')}</p>
                      <p className="text-sm">{savedPriceEgpLabel(appt.deposit_amount_egp, language)}</p>
                      {appt.deposit_due_at && <p className="text-sm">{bilingual(language, 'آخر موعد للدفع (القاهرة): ', 'Payment deadline (Cairo): ')}{new Intl.DateTimeFormat(english ? 'en-EG' : 'ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(appt.deposit_due_at))}</p>}
                      {appt.payment_method_name && <p className="text-sm"><strong>{appt.payment_method_name}</strong></p>}
                      {appt.payment_method_account && <p dir="ltr" className="text-sm font-mono">{appt.payment_method_account}</p>}
                      {(english ? appt.payment_instructions_en ?? appt.payment_instructions_ar : appt.payment_instructions_ar ?? appt.payment_instructions_en) && <p className="text-sm whitespace-pre-wrap">{english ? appt.payment_instructions_en ?? appt.payment_instructions_ar : appt.payment_instructions_ar ?? appt.payment_instructions_en}</p>}
                    </div>
                  )}
                  {appt.deposit_payment_state === 'paused_for_disruption' && (
                    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2" data-testid="self-service-deposit-paused">
                      <p className="font-semibold text-amber-950">{bilingual(language, 'تم إيقاف مهلة العربون مؤقتًا', 'The deposit deadline is paused')}</p>
                      <p className="text-sm">{bilingual(language, 'اختر موعدًا بديلًا. سنعرض السعر والعربون الجديدين، ولن يتغير الحجز قبل موافقتك.', 'Choose a replacement appointment. We will show the new price and deposit, and the booking will not change until you accept them.')}</p>
                    </div>
                  )}
                  {appt.deposit_payment_state === 'approved' && (appt.deposit_amount_egp ?? 0) > 0 && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 space-y-1" data-testid="self-service-deposit-credit">
                      <p className="font-semibold text-emerald-950">{bilingual(language, 'العربون المعتمد المحفوظ', 'Approved deposit carried forward')}</p>
                      <p className="text-sm">{savedPriceEgpLabel(appt.deposit_amount_egp, language)}</p>
                      {(appt.deposit_unapplied_credit_egp ?? 0) > 0 && <p className="text-xs">{bilingual(language, 'أي رصيد زائد تتم تسويته يدويًا بواسطة العيادة.', 'Any surplus credit is settled manually by the clinic.')}</p>}
                    </div>
                  )}
                </dl>

                {error && (
                  <div className="flex items-start gap-2 p-3 mb-6 rounded-xl bg-red-50 border border-red-100 text-sm text-red-700">
                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    {error}
                  </div>
                )}

                {appt.editable || (appt.status === 'pending' && appt.deposit_payment_state === 'awaiting_payment') ? (
                  mode === 'view' ? (
                    <>
                      <div className="flex flex-col sm:flex-row gap-3">
                        {appt.editable && (
                        <button
                          onClick={() => {
                            setMode('reschedule');
                            setError(null);
                            setReplacementDoctor(appt.doctor_slug);
                            setAcceptedReplacementQuote(false);
                            if (depositDisrupted) {
                              void fetchBookingCatalog().then((value) => {
                                setCatalog(value);
                                if (value) void loadReplacementQuote(appt.doctor_slug);
                              });
                            }
                            loadSlots(day || cairoToday());
                          }}
                          className="btn-primary flex-1"
                        >
                          <Calendar className="w-5 h-5" />
                          {bilingual(language, 'تعديل الموعد', 'Reschedule')}
                        </button>
                        )}
                        <button
                          onClick={doCancel}
                          disabled={working || !appt.cancellable}
                          className="btn-outline flex-1 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {working ? <Loader2 className="w-5 h-5 animate-spin" /> : <XCircle className="w-5 h-5" />}
                          {bilingual(language, 'إلغاء الموعد', 'Cancel')}
                        </button>
                      </div>
                      {!appt.cancellable && appt.editable && (
                        // Issue #33: inside the last three hours the server
                        // rejects patient cancellation, but rescheduling above
                        // stays buttoned-up and available until the visit.
                        <div className="mt-4 p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-sm text-neutral-700">
                          {bilingual(
                            language,
                            'الإلغاء الإلكتروني غير متاح لأن الموعد يبدأ خلال ٣ ساعات أو أقل. يمكنك تعديل الموعد أعلاه حتى بدء الزيارة، وللإلغاء تواصل مع العيادة.',
                            'Online cancellation is unavailable because the visit starts in 3 hours or less. You can still reschedule above until the visit starts; to cancel, please contact the clinic.',
                          )}
                          {' '}
                          <a
                            href={whatsappLink(bilingual(language, 'مرحباً، أود إلغاء موعدي في عيادات بيور سمايل.', 'Hello, I would like to cancel my appointment at Pure Smile Dental Clinics.'))}
                            className="text-accent-600 font-semibold hover:underline"
                          >
                            {bilingual(language, 'واتساب', 'WhatsApp')}
                          </a>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="space-y-5">
                      {depositDisrupted && (
                        <div>
                          <label className="text-sm font-semibold text-neutral-700 mb-2 block" htmlFor="replacement-doctor">
                            {bilingual(language, 'اختر الطبيب البديل للخدمات نفسها', 'Choose another doctor for the same services')}
                          </label>
                          <select
                            id="replacement-doctor"
                            value={replacementDoctor}
                            onChange={(event) => {
                              const doctor = event.target.value;
                              setReplacementDoctor(doctor);
                              setChosen(null);
                              setSlots(null);
                              void loadReplacementQuote(doctor);
                              if (day) void fetchSlots(doctor, appointmentServices, day).then(setSlots);
                            }}
                            className="input-field"
                            data-testid="replacement-doctor"
                          >
                            {eligibleReplacementDoctors.map((doctor) => (
                              <option key={doctor.slug} value={doctor.slug}>
                                {english ? doctor.name_en : doctor.name_ar}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      {depositDisrupted && (quoteLoading ? (
                        <p className="text-sm text-neutral-500">{bilingual(language, 'جارٍ حساب السعر والعربون…', 'Calculating price and deposit…')}</p>
                      ) : replacementQuote?.ok ? (
                        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-2" data-testid="replacement-quote">
                          <p className="font-semibold">{bilingual(language, 'عرض الموعد البديل', 'Replacement appointment quote')}</p>
                          <p className="text-sm">{bilingual(language, 'إجمالي الخدمات: ', 'Services total: ')}{savedPriceEgpLabel(replacementQuote.total_price_egp, language)}</p>
                          <p className="text-sm">{bilingual(language, 'العربون الجديد: ', 'New deposit: ')}{savedPriceEgpLabel(replacementQuote.total_deposit_egp, language)}</p>
                          {appt.deposit_payment_state === 'approved' && (appt.deposit_amount_egp ?? 0) > 0 && (
                            <p className="text-xs text-neutral-700">{bilingual(language, 'سيُحتسب العربون المعتمد السابق كرصيد. سيحدد الخادم أي مبلغ إضافي أو رصيد يحتاج تسوية يدوية.', 'Your approved deposit will be carried as credit. The server will calculate any additional amount or manual credit settlement.')}</p>
                          )}
                          <label className="flex items-start gap-2 text-sm">
                            <input type="checkbox" checked={acceptedReplacementQuote} onChange={(event) => setAcceptedReplacementQuote(event.target.checked)} />
                            <span>{bilingual(language, 'أوافق على السعر والعربون الجديدين للطبيب البديل.', 'I accept the new price and deposit for this replacement doctor.')}</span>
                          </label>
                        </div>
                      ) : depositDisrupted ? (
                        <p role="alert" className="text-sm text-red-700">{bookingCodeMessage(replacementQuote?.code ?? null, language)}</p>
                      ) : null)}
                      <div>
                        <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                          {bilingual(language, 'اختر تاريخاً جديداً', 'Choose a new date')}
                        </label>
                        <input
                          type="date"
                          min={cairoToday()}
                          max={addCairoDays(30)}
                          value={day}
                          onChange={(e) => {
                            setDay(e.target.value);
                            if (e.target.value) loadSlots(e.target.value);
                          }}
                          className="input-field"
                        />
                      </div>
                      <div>
                        <label className="text-sm font-semibold text-neutral-700 mb-2 block">
                          {bilingual(language, 'المواعيد المتاحة', 'Available times')}
                        </label>
                        {slotsLoading ? (
                          <div className="flex items-center justify-center py-6 text-neutral-400">
                            <Loader2 className="w-6 h-6 animate-spin" />
                          </div>
                        ) : !slots || slots.slots.length === 0 ? (
                          <p className="text-sm text-neutral-500">{bookingCodeMessage(slots?.code ?? null, language)}</p>
                        ) : (
                          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                            {slots.slots.map((s) => (
                              <button
                                key={s.start}
                                onClick={() => setChosen(s.start)}
                                className={`py-2.5 px-3 rounded-lg text-sm font-medium border-2 transition-colors duration-200 ${
                                  chosen === s.start
                                    ? 'border-primary-500 bg-primary-500 text-white'
                                    : 'border-neutral-200 text-neutral-700 hover:border-primary-200 hover:bg-neutral-50'
                                }`}
                              >
                                {formatSlotLabel(s.label, language)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex gap-3">
                        <button
                          onClick={() => {
                            setMode('view');
                            setError(null);
                            setSlots(null);
                          }}
                          className="btn-outline flex-1"
                        >
                          {bilingual(language, 'رجوع', 'Back')}
                        </button>
                        <button
                          onClick={doReschedule}
                          disabled={!chosen || working || (depositDisrupted && (!acceptedReplacementQuote || !replacementQuote?.ok || quoteLoading))}
                          className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {working ? (
                            <><Loader2 className="w-5 h-5 animate-spin" /> {bilingual(language, 'جارٍ التحديث...', 'Updating...')}</>
                          ) : (
                            <><Clock className="w-5 h-5" /> {bilingual(language, 'تأكيد الموعد الجديد', 'Confirm new time')}</>
                          )}
                        </button>
                      </div>
                    </div>
                  )
                ) : (
                  <div className="p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-sm text-neutral-700">
                    {bilingual(
                      language,
                      appt.status === 'cancelled'
                        ? 'تم إلغاء هذا الموعد ولا يمكن تعديله.'
                        : 'توقف التعديل والإلغاء الذاتي لأن الموعد قد بدأ أو مرّ بالفعل. لتعديله أو إلغائه تواصل مع العيادة.',
                      appt.status === 'cancelled'
                        ? 'This appointment was cancelled and cannot be changed.'
                        : 'Self-service changes closed because the visit has already started (or passed). To change it, please contact the clinic.',
                    )}
                    {' '}
                    <a href={whatsappLink(bilingual(language, 'مرحباً، أود تعديل موعدي في عيادات بيور سمايل.', 'Hello, I would like to change my appointment at Pure Smile Dental Clinics.'))} className="text-accent-600 font-semibold hover:underline">
                      {bilingual(language, 'واتساب', 'WhatsApp')}
                    </a>
                  </div>
                )}
              </>
            )}
          </div>

          <p className="text-center text-sm text-neutral-400 mt-6">
            {bilingual(language, 'تحتاج مساعدة؟ اتصل بنا على', 'Need help? Call us at')}{' '}
            <a href={`tel:${clinicInfo.phone}`} className="text-primary-600 font-medium">{clinicInfo.phone}</a>
          </p>
        </div>
      </section>
    </div>
  );
}
