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

/** The six base questions (issue #160): stable question IDs, closed value
 *  vocabularies (fixed English identifiers), and the fully translated
 *  display text per language. This is the page-side twin of the handler's
 *  FEEDBACK_BASE_QUESTIONS — the storage RPC is the shared authority. */
type BaseQuestionKey =
  | 'staff_satisfaction'
  | 'waiting_time'
  | 'cleanliness'
  | 'doctor_clear_helpful'
  | 'recommend'
  | 'contact_requested';

const BASE_QUESTIONS: Array<{
  id: BaseQuestionKey;
  label: (l: Language) => string;
  options: Array<{ value: string; label: (l: Language) => string }>;
}> = [
  {
    id: 'staff_satisfaction',
    label: (l) => bilingual(l, 'كيف كانت نسبة رضاك عن طاقم العيادة؟', 'How satisfied were you with the staff?'),
    options: [
      { value: 'very_satisfied', label: (l) => bilingual(l, 'راضٍ جدًا', 'Very satisfied') },
      { value: 'satisfied', label: (l) => bilingual(l, 'راضٍ', 'Satisfied') },
      { value: 'neutral', label: (l) => bilingual(l, 'محايد', 'Neutral') },
      { value: 'dissatisfied', label: (l) => bilingual(l, 'غير راضٍ', 'Dissatisfied') },
      { value: 'very_dissatisfied', label: (l) => bilingual(l, 'غير راضٍ جدًا', 'Very dissatisfied') },
    ],
  },
  {
    id: 'waiting_time',
    label: (l) => bilingual(l, 'كيف تقيم وقت الانتظار؟', 'How would you rate the waiting time?'),
    options: [
      { value: 'excellent', label: (l) => bilingual(l, 'ممتاز', 'Excellent') },
      { value: 'good', label: (l) => bilingual(l, 'جيد', 'Good') },
      { value: 'average', label: (l) => bilingual(l, 'متوسط', 'Average') },
      { value: 'poor', label: (l) => bilingual(l, 'ضعيف', 'Poor') },
    ],
  },
  {
    id: 'cleanliness',
    label: (l) => bilingual(l, 'كيف تقيم نظافة العيادة؟', "How would you rate the clinic's cleanliness?"),
    options: [
      { value: 'excellent', label: (l) => bilingual(l, 'ممتاز', 'Excellent') },
      { value: 'good', label: (l) => bilingual(l, 'جيد', 'Good') },
      { value: 'average', label: (l) => bilingual(l, 'متوسط', 'Average') },
      { value: 'poor', label: (l) => bilingual(l, 'ضعيف', 'Poor') },
    ],
  },
  {
    id: 'doctor_clear_helpful',
    label: (l) => bilingual(l, 'هل كان الطبيب واضحًا ومفيدًا؟', 'Was the doctor clear and helpful?'),
    options: [
      { value: 'yes_absolutely', label: (l) => bilingual(l, 'نعم، بالتأكيد', 'Yes, absolutely') },
      { value: 'somewhat', label: (l) => bilingual(l, 'إلى حد ما', 'Somewhat') },
      { value: 'no', label: (l) => bilingual(l, 'لا', 'No') },
      { value: 'not_applicable', label: (l) => bilingual(l, 'لا ينطبق', 'Not applicable') },
    ],
  },
  {
    id: 'recommend',
    label: (l) => bilingual(l, 'هل تنصح غيرك بزيارة عيادتنا؟', 'Would you recommend our clinic to others?'),
    options: [
      { value: 'definitely', label: (l) => bilingual(l, 'بالتأكيد', 'Definitely') },
      { value: 'probably', label: (l) => bilingual(l, 'غالبًا', 'Probably') },
      { value: 'not_sure', label: (l) => bilingual(l, 'غير متأكد', 'Not sure') },
      { value: 'probably_not', label: (l) => bilingual(l, 'غالبًا لا', 'Probably not') },
      { value: 'definitely_not', label: (l) => bilingual(l, 'بالتأكيد لا', 'Definitely not') },
    ],
  },
  {
    id: 'contact_requested',
    label: (l) => bilingual(l, 'هل ترغب أن يتواصل معك فريق الإدارة؟', 'Would you like our management team to contact you?'),
    options: [
      { value: 'yes', label: (l) => bilingual(l, 'نعم', 'YES') },
      { value: 'no', label: (l) => bilingual(l, 'لا', 'NO') },
    ],
  },
];

const MAX_FREE_TEXT_LENGTH = 1000;

/** The per-question server codes (invalid_<question_id>), used to
 *  highlight the offending question when the boundary names it. */
const QUESTION_ERROR_CODES = new Set(BASE_QUESTIONS.map((q) => `invalid_${q.id}`));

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
    case 'invalid_answers':
      return bilingual(language, 'حدث خطأ في إجاباتك. تأكد من الإجابة عن جميع الأسئلة ثم حاول مرة أخرى.', 'Something was wrong with your answers. Please answer every question and try again.');
    case 'invalid_rating':
      return bilingual(language, 'يرجى اختيار تقييم من نجمة إلى خمس نجوم.', 'Please choose a rating from one to five stars.');
    case 'invalid_free_text':
      return bilingual(language, 'التعليق الإضافي طويل جدًا (الحد ١٠٠٠ حرف).', 'The additional comment is too long (1000 characters max).');
    case 'invalid_staff_satisfaction':
      return bilingual(language, 'يرجى اختيار تقييم رضاك عن طاقم العيادة.', 'Please choose how satisfied you were with the staff.');
    case 'invalid_waiting_time':
      return bilingual(language, 'يرجى تقييم وقت الانتظار.', 'Please rate the waiting time.');
    case 'invalid_cleanliness':
      return bilingual(language, 'يرجى تقييم نظافة العيادة.', 'Please rate the clinic’s cleanliness.');
    case 'invalid_doctor_clear_helpful':
      return bilingual(language, 'يرجى الإجابة عن سؤال وضوح الطبيب.', 'Please answer the doctor-clarity question.');
    case 'invalid_recommend':
      return bilingual(language, 'يرجى الإجابة عن سؤال التوصية.', 'Please answer the recommendation question.');
    case 'invalid_contact_requested':
      return bilingual(language, 'يرجى تحديد ما إذا كنت ترغب في أن نتصل بك.', 'Please choose whether you would like us to contact you.');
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
  // The six base answers (issue #160): '' means unanswered (the
  // contact question keeps a separate boolean | null so the stored value
  // is a true boolean).
  const [answers, setAnswers] = useState<Record<BaseQuestionKey, string | null>>({
    staff_satisfaction: '',
    waiting_time: '',
    cleanliness: '',
    doctor_clear_helpful: '',
    recommend: '',
    contact_requested: null,
  });
  const [freeText, setFreeText] = useState('');
  // The question the last failure named (per-question server codes), so
  // the offending select is highlighted instead of only the banner.
  const [missingAnswer, setMissingAnswer] = useState('');
  const [rating, setRating] = useState(0);
  const [consented, setConsented] = useState(false);
  // The honeypot (issue #158): an invisible field a real patient never
  // fills. Rendered off-screen and tabindex-inaccessible; anything typed
  // into it classifies the sender as a bot and the server stores nothing.
  const [honeypot, setHoneypot] = useState('');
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
    setAnswers({
      staff_satisfaction: '',
      waiting_time: '',
      cleanliness: '',
      doctor_clear_helpful: '',
      recommend: '',
      contact_requested: null,
    });
    setFreeText('');
    setMissingAnswer('');
    setRating(0);
    setConsented(false);
    setHoneypot('');
    setError('');
    setFeedbackCode('');
    setCodeCopied(false);
    setSubmitting(false);
    setSubmissionToken(newSubmissionToken());
  };

  const setAnswer = (question: BaseQuestionKey, value: string) => {
    setAnswers((previous) => ({ ...previous, [question]: value }));
  };

  // The contact question's stored value is a true boolean (yes/no strings
  // exist only for the radio rendering).
  const contactRequestedBoolean = answers.contact_requested === 'yes'
    ? true
    : answers.contact_requested === 'no' ? false : null;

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
    // Every base question is required (issue #160); the first missing one
    // gets a localized field error naming the question's code.
    if (contactRequestedBoolean === null) {
      setError(feedbackErrorMessage('invalid_contact_requested', language));
      return;
    }
    for (const question of BASE_QUESTIONS) {
      if (question.id === 'contact_requested') continue;
      if (!answers[question.id]) {
        setError(feedbackErrorMessage(`invalid_${question.id}`, language));
        return;
      }
    }
    if (!consented) {
      setError(feedbackErrorMessage('consent_required', language));
      return;
    }

    // The required-checks loop above guarantees the five string answers;
    // the casts make that guarantee visible to the type checker.
    const baseAnswers = {
      staff_satisfaction: answers.staff_satisfaction as string,
      waiting_time: answers.waiting_time as string,
      cleanliness: answers.cleanliness as string,
      doctor_clear_helpful: answers.doctor_clear_helpful as string,
      recommend: answers.recommend as string,
      contact_requested: contactRequestedBoolean,
    };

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
        answers: baseAnswers,
        freeText: freeText.trim() ? freeText : undefined,
        rating,
        consented: true,
        website: honeypot,
      });
    } catch {
      outcome = { ok: false, code: 'unavailable' };
    }
    setSubmitting(false);

    if (!outcome.ok) {
      setMissingAnswer(
        QUESTION_ERROR_CODES.has(outcome.code) ? outcome.code.replace('invalid_', '') : '',
      );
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

            {/* The six base questions every patient answers (issue #160).
                Stored values are the stable English identifiers; display
                text is fully translated. */}
            {BASE_QUESTIONS.map((question, index) => {
              const isContact = question.id === 'contact_requested';
              const value = answers[question.id] ?? '';
              const showError = missingAnswer === question.id;
              return (
                <div key={question.id}>
                  <label
                    htmlFor={`feedback-${question.id}`}
                    className="block text-sm font-medium text-neutral-700 mb-2"
                  >
                    <span className="sr-only">{`${index + 1}. `}</span>
                    {question.label(language)} <span className="text-red-500">*</span>
                  </label>
                  <select
                    id={`feedback-${question.id}`}
                    required
                    value={value}
                    onChange={(e) => {
                      setAnswer(question.id, e.target.value);
                      setMissingAnswer('');
                    }}
                    className={`input-field ${showError ? 'border-red-400 focus:border-red-500' : ''}`}
                    aria-invalid={showError || undefined}
                  >
                    <option value="">
                      {bilingual(language, 'اختر إجابتك', 'Choose your answer')}
                    </option>
                    {question.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label(language)}
                      </option>
                    ))}
                  </select>
                  {isContact && value && (
                    <p className="mt-2 text-xs text-neutral-500">
                      {value === 'yes'
                        ? bilingual(language, 'سنتواصل معك على رقم الموبايل المذكور أعلاه.', 'We will reach you on the mobile number above.')
                        : bilingual(language, 'لن نتواصل معك بشأن هذا التقييم إلا إذا طلبت ذلك.', 'We will not contact you about this feedback unless you ask.')}
                    </p>
                  )}
                </div>
              );
            })}

            {/* Optional additional comments (issue #160): 1000-character
                cap with a live counter. */}
            <div>
              <label htmlFor="feedback-comments" className="block text-sm font-medium text-neutral-700 mb-2">
                {bilingual(language, 'تعليقات إضافية', 'Additional comments')}
                <span className="text-neutral-400"> ({bilingual(language, 'اختياري', 'optional')})</span>
              </label>
              <textarea
                id="feedback-comments"
                rows={4}
                maxLength={MAX_FREE_TEXT_LENGTH}
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                className="input-field resize-y"
                placeholder={bilingual(language, 'أي شيء إضافي تحب أن نعرفه؟', 'Anything else you would like us to know?')}
              />
              <p className="mt-1 text-xs text-neutral-500 text-left rtl:text-right" aria-live="polite">
                {freeText.length} / {MAX_FREE_TEXT_LENGTH}
              </p>
            </div>

            {/* Honeypot (issue #158): invisible to humans, irresistible to
                bots. Off-screen, no label text, never focusable; a filled
                value is answered with a silent success and stores nothing. */}
            <div aria-hidden="true" className="sr-only">
              <label htmlFor="feedback-website" tabIndex={-1}>Website</label>
              <input
                id="feedback-website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={honeypot}
                onChange={(e) => setHoneypot(e.target.value)}
              />
            </div>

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
