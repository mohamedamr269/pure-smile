import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Send,
  Star,
} from 'lucide-react';
import { useLanguage, bilingual, type Language } from '../lib/language-context';
import {
  cairoToday,
  fetchFeedbackCatalog,
  newSubmissionToken,
  submitFeedback,
  type FeedbackCatalog,
  type FeedbackOutcome,
} from '../lib/feedback';

const RATING_LEVELS = [1, 2, 3, 4, 5] as const;

const feedbackErrorMessage = (code: string, language: Language): string => {
  switch (code) {
    case 'invalid_name':
      return bilingual(language, 'يرجى إدخال الاسم بشكل صحيح (حرفان على الأقل).', 'Please enter a valid name (at least two characters).');
    case 'invalid_phone':
      return bilingual(language, 'يرجى إدخال رقم موبايل مصري صحيح، مثل 01001234567 أو +201001234567.', 'Please enter a valid Egyptian mobile number, e.g. 01001234567 or +201001234567.');
    case 'invalid_email':
      return bilingual(language, 'البريد الإلكتروني غير صحيح.', 'The e-mail address is not valid.');
    case 'invalid_language':
      return bilingual(language, 'يرجى اختيار لغة النموذج.', 'Please choose the form language.');
    case 'invalid_service':
      return bilingual(language, 'يرجى اختيار الخدمة التي تلقيتها.', 'Please choose the service you received.');
    case 'invalid_doctor':
      return bilingual(language, 'يرجى اختيار الطبيب.', 'Please choose the doctor.');
    case 'doctor_service_mismatch':
      return bilingual(
        language,
        'الطبيب المختار لا يقدم هذه الخدمة. اختر طبيبًا من القائمة.',
        'The chosen doctor does not offer this service. Please pick a doctor from the list.',
      );
    case 'invalid_visit_date':
      return bilingual(
        language,
        'يرجى تحديد تاريخ زيارة صحيح (اليوم أو أي يوم سابق، وليس في المستقبل).',
        'Please pick a valid visit date (today or earlier, never in the future).',
      );
    case 'invalid_rating':
      return bilingual(language, 'يرجى اختيار تقييم من نجمة إلى خمس نجوم.', 'Please choose a rating from one to five stars.');
    case 'consent_required':
      return bilingual(language, 'يجب الموافقة على استخدام بياناتك قبل الإرسال.', 'Your consent is required before submitting.');
    case 'unknown_field':
    case 'invalid_json':
    case 'body_too_large':
    case 'invalid_submission':
      return bilingual(language, 'حدث خطأ في البيانات المرسلة. حاول مرة أخرى.', 'Something was wrong with the submitted data. Please try again.');
    default:
      return bilingual(
        language,
        'تعذر إرسال التقييم الآن. حاول مرة أخرى أو تواصل معنا عبر واتساب.',
        'We could not submit your feedback right now. Please try again or contact us via WhatsApp.',
      );
  }
};

export default function Feedback() {
  const { language } = useLanguage();

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  // Visit details (issue #159): service first, then a doctor list filtered
  // to doctors who offer that service, then the Cairo-calendar visit day.
  const [catalog, setCatalog] = useState<FeedbackCatalog | null>(null);
  const [serviceSlug, setServiceSlug] = useState('');
  const [doctorSlug, setDoctorSlug] = useState('');
  const [visitDate, setVisitDate] = useState(cairoToday());
  const [rating, setRating] = useState(0);
  const [consented, setConsented] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [feedbackCode, setFeedbackCode] = useState('');
  const [codeCopied, setCodeCopied] = useState(false);
  // One token per form lifetime: a failed submission keeps it, so a retry
  // is idempotent (the same token never creates a second row).
  const [submissionToken, setSubmissionToken] = useState(() => newSubmissionToken());

  useEffect(() => {
    let cancelled = false;
    fetchFeedbackCatalog().then((result) => {
      if (!cancelled) setCatalog(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Doctors who offer the selected service (empty until a service is
  // picked; the server refuses a doctor/service mismatch anyway).
  const offeredDoctors = (catalog?.doctors ?? []).filter(
    (doctor) => catalog?.eligibility.some(
      (link) => link.doctor_slug === doctor.slug && link.service_slug === serviceSlug,
    ),
  );

  const resetForm = () => {
    setName('');
    setPhone('');
    setEmail('');
    setServiceSlug('');
    setDoctorSlug('');
    setVisitDate(cairoToday());
    setRating(0);
    setConsented(false);
    setError('');
    setFeedbackCode('');
    setCodeCopied(false);
    setSubmitting(false);
    setSubmissionToken(newSubmissionToken());
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');

    if (!serviceSlug) {
      setError(feedbackErrorMessage('invalid_service', language));
      return;
    }
    if (!doctorSlug) {
      setError(feedbackErrorMessage('invalid_doctor', language));
      return;
    }
    if (!visitDate || visitDate > cairoToday()) {
      setError(feedbackErrorMessage('invalid_visit_date', language));
      return;
    }
    if (rating < 1) {
      setError(feedbackErrorMessage('invalid_rating', language));
      return;
    }
    if (!consented) {
      setError(feedbackErrorMessage('consent_required', language));
      return;
    }

    setSubmitting(true);
    let outcome: FeedbackOutcome;
    try {
      outcome = await submitFeedback({
        submissionToken,
        name,
        phone,
        email: email.trim() ? email.trim() : undefined,
        language,
        serviceSlug,
        doctorSlug,
        visitDate,
        rating,
        consented: true,
      });
    } catch {
      outcome = { ok: false, code: 'unavailable' };
    }
    setSubmitting(false);

    if (!outcome.ok) {
      setError(feedbackErrorMessage(outcome.code, language));
      return;
    }
    setFeedbackCode(outcome.feedbackCode);
  };

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(feedbackCode);
      setCodeCopied(true);
      window.setTimeout(() => setCodeCopied(false), 2000);
    } catch {
      setCodeCopied(false);
    }
  };

  if (feedbackCode) {
    return (
      <div className="pt-16 lg:pt-20 min-h-screen flex items-center bg-gradient-to-br from-primary-50 via-white to-accent-50">
        <div className="container-page py-12">
          <div className="max-w-xl mx-auto text-center card p-8 sm:p-10 shadow-xl border border-neutral-100">
            <div className="w-20 h-20 rounded-full bg-accent-50 flex items-center justify-center mx-auto mb-6 animate-scale-in">
              <CheckCircle2 className="w-10 h-10 text-accent-600" />
            </div>

            <h1 className="font-display text-3xl font-bold text-neutral-900 mb-3">
              {bilingual(language, 'شكراً لتقييمك!', 'Thank you for your feedback!')}
            </h1>
            <p className="text-neutral-600 mb-6">
              {bilingual(
                language,
                'احتفظ بهذا الرمز للرجوع إليه عند التواصل مع العيادة بخصوص تقييمك.',
                'Keep this code so the clinic can look up your feedback later.',
              )}
            </p>

            <div className="bg-neutral-50 rounded-2xl p-6 border border-neutral-200 mb-6">
              <p className="text-sm text-neutral-500 mb-2">
                {bilingual(language, 'رمز التقييم', 'Feedback code')}
              </p>
              <code
                data-testid="feedback-code"
                className="block rounded-lg bg-white px-3 py-2 text-xl font-bold tracking-widest text-neutral-900 border border-neutral-200 text-left rtl:text-right"
              >
                {feedbackCode}
              </code>
              <button
                type="button"
                onClick={copyCode}
                className="btn-outline mt-4 inline-flex items-center gap-2"
              >
                {codeCopied ? <Check className="w-4 h-4 text-accent-600" /> : <Copy className="w-4 h-4" />}
                {codeCopied
                  ? bilingual(language, 'تم النسخ', 'Copied!')
                  : bilingual(language, 'نسخ الرمز', 'Copy code')}
              </button>
            </div>

            <button type="button" onClick={resetForm} className="btn-ghost">
              {bilingual(language, 'إرسال تقييم آخر', 'Submit another feedback')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="pt-16 lg:pt-20 min-h-screen bg-gradient-to-br from-primary-50 via-white to-accent-50">
      <div className="container-page py-12">
        <div className="max-w-xl mx-auto">
          <div className="text-center mb-8">
            <h1 className="font-display text-3xl sm:text-4xl font-bold text-neutral-900 mb-3">
              {bilingual(language, 'شاركنا رأيك', 'Share Your Feedback')}
            </h1>
            <p className="text-neutral-600">
              {bilingual(
                language,
                'رأيك يساعدنا على تحسين خدماتنا. لا حاجة لأي حساب — يكفي بيانات زيارتك وتقييمك.',
                'Your feedback helps us improve our services. No account needed — just your details and rating.',
              )}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="card p-6 sm:p-8 shadow-lg border border-neutral-100 space-y-6">
            {error && (
              <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700" role="alert">
                <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <div>
              <label htmlFor="feedback-name" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'الاسم', 'Name')} <span className="text-red-500">*</span>
              </label>
              <input
                id="feedback-name"
                type="text"
                required
                maxLength={200}
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="input-field"
                placeholder={bilingual(language, 'الاسم بالكامل', 'Full name')}
              />
            </div>

            <div>
              <label htmlFor="feedback-phone" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'رقم الموبايل', 'Mobile number')} <span className="text-red-500">*</span>
              </label>
              <input
                id="feedback-phone"
                type="tel"
                required
                dir="ltr"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="input-field text-left rtl:text-right"
                placeholder={bilingual(language, '01001234567 أو +201001234567', '01001234567 or +201001234567')}
              />
              <p className="mt-2 text-xs text-neutral-500">
                {bilingual(language, 'رقم موبايل مصري (بالصيغة المحلية أو الدولية).', 'An Egyptian mobile number (local or international format).')}
              </p>
            </div>

            <div>
              <label htmlFor="feedback-email" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'البريد الإلكتروني', 'E-mail')}
                <span className="text-neutral-400"> ({bilingual(language, 'اختياري', 'optional')})</span>
              </label>
              <input
                id="feedback-email"
                type="email"
                maxLength={200}
                dir="ltr"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="input-field text-left rtl:text-right"
                placeholder="name@example.com"
              />
            </div>

            {/* Visit details (issue #159): service first, then only the
                doctors who offer it, then the visit day (never future). */}
            <div>
              <label htmlFor="feedback-service" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'الخدمة التي تلقيتها', 'The service you received')} <span className="text-red-500">*</span>
              </label>
              <select
                id="feedback-service"
                required
                value={serviceSlug}
                onChange={(e) => {
                  setServiceSlug(e.target.value);
                  // The chosen doctor may not offer the new service: clear
                  // the stale pick so the patient reselects.
                  setDoctorSlug('');
                }}
                className="input-field"
              >
                <option value="">
                  {bilingual(language, 'اختر الخدمة', 'Choose a service')}
                </option>
                {(catalog?.services ?? []).map((service) => (
                  <option key={service.slug} value={service.slug}>
                    {bilingual(language, service.name_ar, service.name_en)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="feedback-doctor" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'الطبيب', 'Doctor')} <span className="text-red-500">*</span>
              </label>
              <select
                id="feedback-doctor"
                required
                value={doctorSlug}
                onChange={(e) => setDoctorSlug(e.target.value)}
                className="input-field"
                disabled={!serviceSlug || offeredDoctors.length === 0}
              >
                <option value="">
                  {serviceSlug && offeredDoctors.length === 0
                    ? bilingual(language, 'لا يوجد أطباء لهذه الخدمة', 'No doctors offer this service')
                    : bilingual(language, 'اختر الطبيب', 'Choose a doctor')}
                </option>
                {offeredDoctors.map((doctor) => (
                  <option key={doctor.slug} value={doctor.slug}>
                    {bilingual(language, doctor.name_ar, doctor.name_en)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="feedback-visit-date" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'تاريخ الزيارة', 'Visit date')} <span className="text-red-500">*</span>
              </label>
              <input
                id="feedback-visit-date"
                type="date"
                required
                dir="ltr"
                value={visitDate}
                max={cairoToday()}
                onChange={(e) => setVisitDate(e.target.value)}
                className="input-field text-left rtl:text-right"
              />
              <p className="mt-2 text-xs text-neutral-500">
                {bilingual(
                  language,
                  'يوم زيارتك الفعلي: اليوم أو أي يوم سابق، وليس في المستقبل.',
                  'The day your visit actually happened: today or earlier, never in the future.',
                )}
              </p>
            </div>

            <fieldset>
              <legend className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'تقييمك العام للزيارة', 'Your overall visit rating')} <span className="text-red-500">*</span>
              </legend>
              <div dir="ltr" className="flex justify-center gap-1 py-1">
                {RATING_LEVELS.map((value) => (
                  <label key={value} className="cursor-pointer p-1" title={`${value} / 5`}>
                    <input
                      type="radio"
                      name="overall-rating"
                      value={value}
                      checked={rating === value}
                      onChange={() => setRating(value)}
                      className="sr-only peer"
                      aria-label={`${value} ${bilingual(language, 'من', 'of')} 5`}
                    />
                    <Star
                      className={`w-8 h-8 rounded-sm transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-primary-500 peer-focus-visible:outline-offset-2 ${
                        value <= rating
                          ? 'text-amber-400 fill-amber-400'
                          : 'text-neutral-300 hover:text-amber-200'
                      }`}
                      aria-hidden="true"
                    />
                  </label>
                ))}
              </div>
              <p className="text-center text-xs text-neutral-500 mt-1" aria-live="polite">
                {rating >= 1
                  ? bilingual(language, `تقييمك: ${rating} من 5`, `Your rating: ${rating} of 5`)
                  : bilingual(language, 'اختر عدد النجوم بالماوس أو أسهم لوحة المفاتيح.', 'Pick the stars with your mouse or keyboard arrow keys.')}
              </p>
            </fieldset>

            <label htmlFor="feedback-consent" className="flex items-start gap-3 text-sm text-neutral-700 cursor-pointer">
              <input
                id="feedback-consent"
                type="checkbox"
                checked={consented}
                onChange={(e) => setConsented(e.target.checked)}
                className="mt-1 h-4 w-4 shrink-0 accent-primary-600"
              />
              <span>
                {bilingual(
                  language,
                  'أوافق على تخزين بياناتي (الاسم، رقم الموبايل، البريد الإلكتروني) وتقييمي لاستخدامها في تحسين خدمات العيادة.',
                  'I consent to my details (name, mobile number, e-mail) and rating being stored and used to improve the clinic’s services.',
                )}
              </span>
            </label>

            <button type="submit" disabled={submitting} className="btn-primary w-full flex items-center justify-center gap-2">
              {submitting ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  {bilingual(language, 'جارٍ الإرسال...', 'Submitting...')}
                </>
              ) : (
                <>
                  <Send className="w-5 h-5" />
                  {bilingual(language, 'إرسال التقييم', 'Submit feedback')}
                </>
              )}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
