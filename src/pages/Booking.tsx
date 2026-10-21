import { useState, useMemo } from 'react';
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
} from 'lucide-react';
import { services, doctors, whatsappLink, clinicInfo } from '../data/clinic';
import { supabase, isDemoMode } from '../lib/supabase';
import PageHero from '../components/PageHero';
import { useLanguage, bilingual } from '../lib/language';

const timeSlots = [
  '08:00 AM', '09:00 AM', '10:00 AM', '11:00 AM',
  '12:00 PM', '02:00 PM', '03:00 PM', '04:00 PM',
  '05:00 PM', '06:00 PM',
];

type FormData = {
  full_name: string;
  phone: string;
  email: string;
  service: string;
  doctor: string;
  appointment_date: string;
  appointment_time: string;
  notes: string;
};

const emptyForm: FormData = {
  full_name: '',
  phone: '',
  email: '',
  service: '',
  doctor: '',
  appointment_date: '',
  appointment_time: '',
  notes: '',
};

export default function Booking() {
  const { language } = useLanguage();
  const english = language === 'en';
  const [form, setForm] = useState<FormData>(emptyForm);
  const [step, setStep] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const today = useMemo(() => new Date().toISOString().split('T')[0], []);

  const update = (field: keyof FormData, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setError(null);
  };

  const canProceedStep1 = form.service && form.doctor;
  const canProceedStep2 = form.appointment_date && form.appointment_time;
  const canSubmit = form.full_name.trim() && form.phone.trim();

  const handleSubmit = async () => {
    if (!canSubmit) {
      setError(bilingual(language, 'من فضلك أدخل الاسم ورقم الهاتف.', 'Please enter your name and phone number.'));
      return;
    }
    setSubmitting(true);
    setError(null);
    if (isDemoMode || !supabase) {
      setSuccess(true);
      setSubmitting(false);
      return;
    }
    try {
      const { error: dbError } = await supabase.from('appointments').insert({
        full_name: form.full_name,
        phone: form.phone,
        email: form.email || null,
        service: form.service,
        doctor: form.doctor,
        appointment_date: form.appointment_date,
        appointment_time: form.appointment_time,
        notes: form.notes || null,
      });
      if (dbError) throw dbError;
      setSuccess(true);
    } catch (err) {
      setError(bilingual(language, 'حدثت مشكلة أثناء الحجز. حاول مرة أخرى أو تواصل معنا عبر واتساب.', 'Something went wrong while booking. Please try again or contact us via WhatsApp.'));
    } finally {
      setSubmitting(false);
    }
  };

  const whatsappMessage = `${bilingual(language, 'مرحباً عيادات ابتسامة القاهرة، أود حجز موعد:', 'Hello Cairo Smile Dental Clinics, I would like to book an appointment:')}
${bilingual(language, 'الاسم', 'Name')}: ${form.full_name}
${bilingual(language, 'الهاتف', 'Phone')}: ${form.phone}
${bilingual(language, 'الخدمة', 'Service')}: ${form.service}
${bilingual(language, 'الطبيب', 'Doctor')}: ${form.doctor}
${bilingual(language, 'التاريخ', 'Date')}: ${form.appointment_date}
${bilingual(language, 'الوقت', 'Time')}: ${form.appointment_time}${form.notes ? `\n${bilingual(language, 'ملاحظات', 'Notes')}: ${form.notes}` : ''}`;

  if (success) {
    return (
      <div className="pt-16 lg:pt-20 min-h-screen flex items-center bg-gradient-to-br from-primary-50 via-white to-accent-50">
        <div className="container-page">
          <div className="max-w-lg mx-auto text-center">
            <div className="w-20 h-20 rounded-full bg-accent-50 flex items-center justify-center mx-auto mb-6 animate-scale-in">
              <CheckCircle2 className="w-10 h-10 text-accent-600" />
            </div>
            <h1 className="font-display text-3xl font-bold text-neutral-900 mb-3">
              {bilingual(language, isDemoMode ? 'تم تجهيز طلب الحجز التجريبي' : 'تم استلام طلب الحجز', isDemoMode ? 'Demo Booking Ready' : 'Booking Request Received')}
            </h1>
            <p className="text-neutral-600 leading-relaxed mb-8">
              {isDemoMode ? bilingual(language, `شكراً ${form.full_name}. هذا عرض تجريبي؛ لم يتم إرسال الطلب أو حفظه. يمكنك متابعة الحجز عبر واتساب.`, `Thank you, ${form.full_name}. This is a demo: your request was not sent or saved. Continue through WhatsApp to contact the clinic.`) : <>Thank you, {form.full_name}. Your appointment request for{' '}
              <span className="font-semibold text-neutral-900">{form.service}</span> with{' '}
              <span className="font-semibold text-neutral-900">{form.doctor}</span> on{' '}
              <span className="font-semibold text-neutral-900">
                {form.appointment_date} at {form.appointment_time}
              </span>{' '}
              has been received. We will confirm via WhatsApp or SMS shortly.</>}
            </p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <a
                href={whatsappLink(whatsappMessage)}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-accent"
              >
                <MessageCircle className="w-5 h-5" />
                {bilingual(language, 'تأكيد عبر واتساب', 'Confirm via WhatsApp')}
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
        title={bilingual(language, 'احجز موعداً', 'Book an Appointment')}
        subtitle={bilingual(language, 'احجز زيارتك في ثلاث خطوات بسيطة: اختر الخدمة والموعد، ثم أضف بياناتك.', 'Schedule your visit in three simple steps. Choose a service and time, then add your details.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'الحجز', 'Booking') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page max-w-3xl">
          {/* Progress Steps */}
          <div className="flex items-center justify-between mb-10">
            {(english ? ['Service & Doctor', 'Date & Time', 'Your Details'] : ['الخدمة والطبيب', 'التاريخ والوقت', 'بياناتك']).map((label, i) => {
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
                    <span className={`text-xs font-medium hidden sm:block ${active || done ? 'text-neutral-900' : 'text-neutral-400'}`}>
                      {label}
                    </span>
                  </div>
                  {i < 2 && (
                    <div className={`flex-1 h-0.5 mx-2 sm:mx-4 rounded transition-all duration-300 ${done ? 'bg-accent-500' : 'bg-neutral-200'}`} />
                  )}
                </div>
              );
            })}
          </div>

          <div className="card p-6 lg:p-8 animate-fade-in-up">
            {error && (
              <div className="flex items-center gap-2 p-3 mb-6 rounded-xl bg-red-50 border border-red-100 text-sm text-red-700">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                {error}
              </div>
            )}

            {step === 1 && (
              <div className="space-y-6 animate-fade-in">
                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-700 mb-3">
                    <Stethoscope className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'اختر الخدمة', 'Select a Service')}
                  </label>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {services.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => update('service', s.title)}
                        className={`text-left p-4 rounded-xl border-2 transition-all duration-200 ${
                          form.service === s.title
                            ? 'border-primary-500 bg-primary-50'
                            : 'border-neutral-200 hover:border-primary-200 hover:bg-neutral-50'
                        }`}
                      >
                        <p className="font-semibold text-sm text-neutral-900">{s.title}</p>
                        <p className="text-xs text-neutral-500 mt-1">{s.duration}</p>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-700 mb-3">
                    <User className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'اختر الطبيب', 'Select a Doctor')}
                  </label>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {doctors.map((d) => (
                      <button
                        key={d.id}
                        onClick={() => update('doctor', d.name)}
                        className={`flex items-center gap-3 text-left p-3 rounded-xl border-2 transition-all duration-200 ${
                          form.doctor === d.name
                            ? 'border-primary-500 bg-primary-50'
                            : 'border-neutral-200 hover:border-primary-200 hover:bg-neutral-50'
                        }`}
                      >
                        <img src={d.image} alt={d.name} className="w-10 h-10 rounded-full object-cover" />
                        <div>
                          <p className="font-semibold text-sm text-neutral-900">{english ? d.nameEn : d.name}</p>
                          <p className="text-xs text-neutral-500">{english ? d.specialtyEn : d.specialty}</p>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  onClick={() => canProceedStep1 && setStep(2)}
                  disabled={!canProceedStep1}
                  className="btn-primary w-full disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                >
                  {bilingual(language, 'متابعة', 'Continue')}
                  <ChevronRight className="w-5 h-5" />
                </button>
              </div>
            )}

            {step === 2 && (
              <div className="space-y-6 animate-fade-in">
                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-700 mb-3">
                    <Calendar className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'اختر التاريخ', 'Select a Date')}
                  </label>
                  <input
                    type="date"
                    min={today}
                    value={form.appointment_date}
                    onChange={(e) => update('appointment_date', e.target.value)}
                    className="input-field"
                  />
                </div>

                <div>
                  <label className="flex items-center gap-2 text-sm font-semibold text-neutral-700 mb-3">
                    <Calendar className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'اختر الموعد', 'Select a Time Slot')}
                  </label>
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                    {timeSlots.map((slot) => (
                      <button
                        key={slot}
                        onClick={() => update('appointment_time', slot)}
                        className={`py-2.5 px-3 rounded-lg text-sm font-medium border-2 transition-all duration-200 ${
                          form.appointment_time === slot
                            ? 'border-primary-500 bg-primary-500 text-white'
                            : 'border-neutral-200 text-neutral-700 hover:border-primary-200 hover:bg-neutral-50'
                        }`}
                      >
                        {slot}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex gap-3">
                  <button onClick={() => setStep(1)} className="btn-outline flex-1">
                    {bilingual(language, 'رجوع', 'Back')}
                  </button>
                  <button
                    onClick={() => canProceedStep2 && setStep(3)}
                    disabled={!canProceedStep2}
                    className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                  >
                    {bilingual(language, 'متابعة', 'Continue')}
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </div>
              </div>
            )}

            {step === 3 && (
              <div className="space-y-5 animate-fade-in">
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">{bilingual(language, 'الاسم بالكامل *', 'Full Name *')}</label>
                    <input
                      type="text"
                      value={form.full_name}
                      onChange={(e) => update('full_name', e.target.value)}
                      placeholder={bilingual(language, 'الاسم بالكامل', 'Full Name')}
                      className="input-field"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">{bilingual(language, 'رقم الهاتف *', 'Phone Number *')}</label>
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
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">{bilingual(language, 'البريد الإلكتروني (اختياري)', 'Email (optional)')}</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => update('email', e.target.value)}
                    placeholder="john@example.com"
                    className="input-field"
                  />
                </div>
                <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">{bilingual(language, 'ملاحظات (اختياري)', 'Notes (optional)')}</label>
                  <textarea
                    value={form.notes}
                    onChange={(e) => update('notes', e.target.value)}
                      placeholder={bilingual(language, 'اكتب الأعراض أو أي استفسار...', 'Tell us about your symptoms or any concerns...')}
                    rows={3}
                    className="input-field resize-none"
                  />
                </div>

                <div className="bg-neutral-50 rounded-xl p-4 text-sm space-y-2">
                  <p className="font-semibold text-neutral-900 mb-2">{bilingual(language, 'ملخص الحجز', 'Booking Summary')}</p>
                  <div className="flex justify-between text-neutral-600"><span>{bilingual(language, 'الخدمة', 'Service')}</span><span className="font-medium">{form.service}</span></div>
                  <div className="flex justify-between text-neutral-600"><span>{bilingual(language, 'الطبيب', 'Doctor')}</span><span className="font-medium">{form.doctor}</span></div>
                  <div className="flex justify-between text-neutral-600"><span>{bilingual(language, 'التاريخ', 'Date')}</span><span className="font-medium">{form.appointment_date}</span></div>
                  <div className="flex justify-between text-neutral-600"><span>{bilingual(language, 'الوقت', 'Time')}</span><span className="font-medium">{form.appointment_time}</span></div>
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  <button onClick={() => setStep(2)} className="btn-outline flex-1">
                    {bilingual(language, 'رجوع', 'Back')}
                  </button>
                  <button
                    onClick={handleSubmit}
                    disabled={submitting || !canSubmit}
                    className="btn-primary flex-1 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                  >
                    {submitting ? (
                      <><Loader2 className="w-5 h-5 animate-spin" /> {bilingual(language, 'جارٍ الحجز...', 'Booking...')}</>
                    ) : (
                      <><CheckCircle2 className="w-5 h-5" /> {bilingual(language, 'تأكيد الحجز', 'Confirm Booking')}</>
                    )}
                  </button>
                </div>

                <div className="text-center text-sm text-neutral-400">
                  {bilingual(language, 'تفضل التحدث معنا؟', 'Prefer to talk?')}{' '}
                  <a href={whatsappLink(whatsappMessage)} target="_blank" rel="noopener noreferrer" className="text-accent-600 font-semibold hover:underline">
                    {bilingual(language, 'احجز عبر واتساب', 'Book via WhatsApp')}
                  </a>
                </div>
              </div>
            )}
          </div>

          <p className="text-center text-sm text-neutral-400 mt-6">
            {bilingual(language, 'تحتاج مساعدة؟ اتصل بنا على', 'Need help? Call us at')} <a href={`tel:${clinicInfo.phone}`} className="text-primary-600 font-medium">{clinicInfo.phone}</a>
          </p>
        </div>
      </section>
    </div>
  );
}
