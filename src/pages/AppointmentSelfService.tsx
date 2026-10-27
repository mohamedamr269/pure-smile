import { useState, useEffect, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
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

// Secure patient self-service: reschedule or cancel using the token that was
// delivered by e-mail only. The server enforces the 24-hour cutoff.
export default function AppointmentSelfService() {
  const { token = '' } = useParams();
  const { language } = useLanguage();
  const english = language === 'en';

  const [info, setInfo] = useState<SelfServiceInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'reschedule'>('view');
  const [day, setDay] = useState('');
  const [slots, setSlots] = useState<SlotDay | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [cancelled, setCancelled] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await selfServiceGet(token);
      setInfo(data);
      if (data.ok && data.appointment) setDay(data.appointment.local_date);
      if (!data.ok) setError(bookingCodeMessage(data.code, language));
    } catch {
      setError(bookingCodeMessage(null, language));
    } finally {
      setLoading(false);
    }
  }, [token, language]);

  useEffect(() => {
    load();
  }, [load]);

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
      const result = await selfServiceCancel(token);
      if (result.ok) setCancelled(true);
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
      const result = await selfServiceReschedule(token, chosen);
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
          'يمكنك تعديل الموعد أو إلغائه حتى ٢٤ ساعة قبل موعده. التعديلات لاحقاً تكون عبر التواصل مع العيادة.',
          'You may reschedule or cancel until 24 hours before your visit. Later changes happen through the clinic.',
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

            {!loading && cancelled && !error && (
              <div className="text-center py-8">
                <XCircle className="w-12 h-12 text-accent-600 mx-auto mb-4" />
                <h2 className="font-display font-bold text-xl text-neutral-900 mb-2">
                  {bilingual(language, 'تم إلغاء الموعد', 'Appointment cancelled')}
                </h2>
                <p className="text-sm text-neutral-500 mb-6">
                  {bilingual(
                    language,
                    'نأمل رؤيتك مرة أخرى. يمكنك حجز موعد جديد في أي وقت.',
                    'We hope to see you again. You can book a new visit any time.',
                  )}
                </p>
                <Link to="/booking" className="btn-outline">
                  {bilingual(language, 'حجز موعد جديد', 'Book a new appointment')}
                </Link>
              </div>
            )}

            {!loading && appt && !cancelled && (
              <>
                <div className="rounded-xl bg-accent-50 border border-accent-100 p-4 mb-6">
                  <div className="flex items-center gap-3 text-sm text-neutral-800">
                    <CheckCircle2 className="w-5 h-5 text-accent-600 flex-shrink-0" />
                    <span>
                      {appt.status === 'confirmed'
                        ? bilingual(language, 'الموعد مؤكد', 'Appointment is confirmed')
                        : bilingual(language, `حالة الموعد: ${appt.status}`, `Appointment status: ${appt.status}`)}
                    </span>
                  </div>
                </div>

                <dl className="space-y-3 text-sm mb-8">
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
                      'توقف تعديل الموعد ذاتياً لأن موعدك بعد أقل من ٢٤ ساعة أو مرّ بالفعل. لتعديله أو إلغائه تواصل مع العيادة.',
                      'Self-service changes closed because the visit is within (or past) the next 24 hours. To change it, please contact the clinic.',
                    )}
                    {' '}
                    <a href={whatsappLink(bilingual(language, 'مرحباً، أود تعديل موعدي في عيادات ابتسامة القاهرة.', 'Hello, I would like to change my appointment at Cairo Smile Dental Clinics.'))} className="text-accent-600 font-semibold hover:underline">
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
