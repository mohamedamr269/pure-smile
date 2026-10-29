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
import { useLanguage, bilingual } from '../lib/language';
import {
  selfServiceGet,
  selfServiceCancel,
  selfServiceReschedule,
  fetchSlots,
  formatSlotLabel,
  formatInstantLabel,
  cairoToday,
  addCairoDays,
  bookingCodeMessage,
  type SelfServiceInfo,
  type SlotDay,
} from '../lib/onlineBooking';

// Patient self-service accepts either a booking UUID or a legacy e-mailed token.
// The server treats the unguessable UUID as a bearer reference and enforces cutoffs.
export default function AppointmentSelfService() {
  const { token: routeReference } = useParams();
  const { language } = useLanguage();
  const english = language === 'en';

  const [info, setInfo] = useState<SelfServiceInfo | null>(null);
  const [loading, setLoading] = useState(Boolean(routeReference));
  const [referenceInput, setReferenceInput] = useState(routeReference ?? '');
  const [activeReference, setActiveReference] = useState(routeReference ?? '');
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'reschedule'>('view');
  const [day, setDay] = useState('');
  const [slots, setSlots] = useState<SlotDay | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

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
    setReferenceInput(routeReference ?? '');
    setActiveReference(routeReference ?? '');
  }, [routeReference]);

  useEffect(() => {
    if (activeReference) void load();
    else {
      setLoading(false);
      setInfo(null);
      setError(null);
    }
  }, [activeReference, load]);

  const appt = info?.ok ? info.appointment : null;

  const loadSlots = async (d: string) => {
    if (!appt || !d) return;
    setSlotsLoading(true);
    setChosen(null);
    try {
      const result = await fetchSlots(appt.doctor_slug, appt.service_slug, d);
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
      const result = await selfServiceReschedule(activeReference, chosen);
      if (result.ok) {
        setMode('view');
        setDay('');
        setSlots(null);
        await load();
      } else {
        setError(bookingCodeMessage(result.code, language));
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
          'أدخل رقم الحجز لمتابعة حالته أو تعديله أو إلغائه. لا يلزم تحقق بالبريد أو الهاتف، والتعديل الذاتي متاح حتى ٢٤ ساعة قبل الموعد.',
          'Enter your booking ID to view, reschedule, or cancel it. No email or phone verification is required; self-service changes are available until 24 hours before the visit.',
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
              <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); setActiveReference(referenceInput.trim()); }}>
                <label className="block text-sm font-semibold text-neutral-700" htmlFor="appointment-reference">
                  {bilingual(language, 'أدخل رقم الحجز لمتابعته', 'Enter your booking ID to track it')}
                </label>
                <input id="appointment-reference" className="input-field" value={referenceInput} onChange={(event) => setReferenceInput(event.target.value)} required autoComplete="off" />
                <button type="submit" className="btn-primary w-full" disabled={!referenceInput.trim()}>
                  {bilingual(language, 'عرض الموعد', 'Find appointment')}
                </button>
              </form>
            )}

            {!loading && error && (
              <div className="text-center py-8">
                <AlertCircle className="w-10 h-10 text-red-500 mx-auto mb-4" />
                <p className="text-sm text-neutral-700 mb-6">{error}</p>
                {activeReference && <button type="button" className="btn-outline text-sm" onClick={() => { setActiveReference(''); setReferenceInput(''); }}>{bilingual(language, 'إدخال رقم آخر', 'Enter another ID')}</button>}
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
                      {appt.status === 'confirmed'
                        ? bilingual(language, 'الموعد مؤكد', 'Appointment is confirmed')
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
                  <div className="flex justify-between">
                    <dt className="text-neutral-500">{bilingual(language, 'الخدمة', 'Service')}</dt>
                    <dd className="font-medium text-neutral-900">
                      {english ? appt.service_l10n.en ?? appt.service : appt.service_l10n.ar ?? appt.service}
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
                </dl>

                {error && (
                  <div className="flex items-start gap-2 p-3 mb-6 rounded-xl bg-red-50 border border-red-100 text-sm text-red-700">
                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    {error}
                  </div>
                )}

                {appt.editable ? (
                  mode === 'view' ? (
                    <div className="flex flex-col sm:flex-row gap-3">
                      <button
                        onClick={() => {
                          setMode('reschedule');
                          setError(null);
                          loadSlots(day || cairoToday());
                        }}
                        className="btn-primary flex-1"
                      >
                        <Calendar className="w-5 h-5" />
                        {bilingual(language, 'تعديل الموعد', 'Reschedule')}
                      </button>
                      <button onClick={doCancel} disabled={working} className="btn-outline flex-1">
                        {working ? <Loader2 className="w-5 h-5 animate-spin" /> : <XCircle className="w-5 h-5" />}
                        {bilingual(language, 'إلغاء الموعد', 'Cancel')}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-5">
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
                                className={`py-2.5 px-3 rounded-lg text-sm font-medium border-2 transition-all duration-200 ${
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
                          disabled={!chosen || working}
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
                        : 'توقف تعديل الموعد ذاتياً لأن موعدك بعد أقل من ٢٤ ساعة أو مرّ بالفعل. لتعديله أو إلغائه تواصل مع العيادة.',
                      appt.status === 'cancelled'
                        ? 'This appointment was cancelled and cannot be changed.'
                        : 'Self-service changes closed because the visit is within (or past) the next 24 hours. To change it, please contact the clinic.',
                    )}
                    {' '}
                    <a href={whatsappLink(bilingual(language, 'مرحباً، أود تعديل موعدي في عيادات ابتسامة القاهرة.', 'Hello, I would like to change my appointment at Cairo Smile Dental Clinics.'))} className="text-accent-600 font-semibold hover:underline">
                      {bilingual(language, 'واتساب', 'WhatsApp')}
                    </a>
                  </div>
                )}
                {!routeReference && <button type="button" className="btn-outline w-full mt-4" onClick={() => { setActiveReference(''); setReferenceInput(''); }}>
                  {bilingual(language, 'متابعة حجز آخر', 'Track another booking')}
                </button>}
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
