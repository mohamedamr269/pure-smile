import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Clock3, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { supabase } from '../lib/supabase';
import { formatInstantLabel } from '../lib/onlineBooking';

type DepositReviewItem = {
  appointment_id: string;
  booking_reference: string;
  patient_name: string;
  patient_phone: string;
  doctor: string;
  doctor_name_ar: string | null;
  doctor_name_en: string | null;
  service: string;
  service_name_ar: string | null;
  service_name_en: string | null;
  visit_starts_at: string | null;
  appointment_status: 'pending';
  deposit_payment_state: 'awaiting_payment';
  deposit_amount_egp: number;
  deposit_due_at: string;
  deposit_payment_cycle_id: string;
};

type Props = { onReviewed: () => void };
type DepositReconciliationItem = {
  appointment_id: string;
  booking_reference: string;
  patient_name: string;
  patient_phone: string;
  old_doctor: string;
  new_doctor: string;
  collected_before_egp: number;
  applied_credit_egp: number;
  unapplied_credit_egp: number;
  additional_due_egp: number;
  state: 'manual_settlement';
  created_at: string;
};

const money = (amount: number, language: 'ar' | 'en') => new Intl.NumberFormat(
  language === 'ar' ? 'ar-EG' : 'en-EG',
  { style: 'currency', currency: 'EGP', maximumFractionDigits: 2 },
).format(amount);

export default function StaffDepositReviewPanel({ onReviewed }: Props) {
  const { language } = useLanguage();
  const english = language === 'en';
  const [items, setItems] = useState<DepositReviewItem[]>([]);
  const [reconciliations, setReconciliations] = useState<DepositReconciliationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyReference, setBusyReference] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) {
      setError(bilingual(language, 'الاتصال بقاعدة البيانات غير متاح.', 'Database connection is unavailable.'));
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    const [reviews, credits] = await Promise.all([
      supabase.rpc('staff_deposit_review_queue', { p_limit: 50 }),
      supabase.rpc('staff_deposit_reconciliation_queue', { p_limit: 50 }),
    ]);
    const { data, error: rpcError } = reviews;
    if (rpcError || data?.ok !== true) {
      setItems([]);
      setError(bilingual(language, 'تعذر تحميل طلبات مراجعة العربون.', 'Could not load deposit reviews.'));
    } else {
      setItems(Array.isArray(data.items) ? data.items as DepositReviewItem[] : []);
    }
    if (credits.error || credits.data?.ok !== true) setReconciliations([]);
    else setReconciliations(Array.isArray(credits.data.items) ? credits.data.items as DepositReconciliationItem[] : []);
    setLoading(false);
  }, [language]);

  useEffect(() => { void load(); }, [load]);

  const decide = async (item: DepositReviewItem, decision: 'approved' | 'rejected') => {
    const approved = decision === 'approved';
    const prompt = approved
      ? bilingual(language, `تأكيد استلام العربون بقيمة ${money(item.deposit_amount_egp, language)} للحجز ${item.booking_reference}؟`, `Confirm receipt of ${money(item.deposit_amount_egp, language)} for booking ${item.booking_reference}?`)
      : bilingual(language, `تأكيد رفض العربون وإلغاء الحجز ${item.booking_reference}؟ سيُحرر الموعد.`, `Reject the deposit and cancel booking ${item.booking_reference}? The slot will be released.`);
    if (!window.confirm(prompt) || !supabase) return;

    setBusyReference(item.booking_reference);
    setError(null);
    setNotice(null);
    const { data, error: rpcError } = await supabase.rpc('review_appointment_deposit', {
      p_booking_reference: item.booking_reference,
      p_decision: decision,
      p_channel: 'staff',
      p_actor_identity: null,
      p_deposit_payment_cycle_id: item.deposit_payment_cycle_id,
    });
    if (rpcError || !data || data.ok !== true) {
      const code = data?.code;
      setError(code === 'expired'
        ? bilingual(language, 'انتهت مهلة العربون وأُلغي الحجز.', 'The deposit deadline passed and the appointment expired.')
        : code === 'conflicting_decision'
          ? bilingual(language, 'سبق تسجيل قرار مختلف لهذا العربون.', 'A different decision was already recorded for this deposit.')
          : code === 'paused_for_disruption'
            ? bilingual(language, 'مراجعة الدفع متوقفة حتى يختار المريض موعدًا بديلًا.', 'Payment review is paused until the patient chooses a replacement appointment.')
            : code === 'stale_payment_cycle'
              ? bilingual(language, 'تغيّر عرض العربون لهذا الحجز. حدّث القائمة واستخدم طلب المراجعة الأحدث.', 'The deposit quote changed for this booking. Refresh and use the latest review request.')
            : bilingual(language, 'تعذر تسجيل القرار. حدّث القائمة وحاول مرة أخرى.', 'Could not record the decision. Refresh the queue and try again.'));
      if (code === 'expired' || code === 'conflicting_decision' || code === 'stale_payment_cycle') {
        await load();
        onReviewed();
      }
    } else {
      setNotice(approved
        ? bilingual(language, 'تم اعتماد العربون وتسجيل الإيراد مرة واحدة.', 'Deposit approved and recorded as income once.')
        : bilingual(language, 'تم رفض العربون وإلغاء الحجز.', 'Deposit rejected and appointment cancelled.'));
      await load();
      onReviewed();
    }
    setBusyReference(null);
  };

  return (
    <section className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 sm:p-5 space-y-4" data-testid="deposit-review-queue">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h5 className="font-bold text-neutral-900">{bilingual(language, 'مراجعة العربون', 'Deposit review')}</h5>
          <p className="text-xs text-neutral-600 mt-1">
            {bilingual(language, 'الحجوزات التي تنتظر مراجعة الدفع تظهر هنا منفصلة عن الحجوزات المؤقتة التي أنشأها الموظفون.', 'Bookings awaiting deposit review appear here separately from staff-created pending holds.')}
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading || Boolean(busyReference)} className="btn-outline text-xs py-2 px-3" data-testid="deposit-review-refresh">
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
          {bilingual(language, 'تحديث', 'Refresh')}
        </button>
      </header>

      {error && <p role="alert" className="rounded-lg bg-red-100 px-3 py-2 text-xs text-red-800">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-100 px-3 py-2 text-xs text-emerald-800">{notice}</p>}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-neutral-500"><Loader2 className="h-4 w-4 animate-spin" />{bilingual(language, 'جارٍ تحميل الطلبات…', 'Loading reviews…')}</div>
      ) : items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-neutral-300 bg-white px-4 py-5 text-center text-sm text-neutral-500" data-testid="deposit-review-empty">
          {bilingual(language, 'لا توجد حجوزات تنتظر مراجعة العربون.', 'No appointments are awaiting deposit review.')}
        </p>
      ) : (
        <ul className="grid gap-3" data-testid="deposit-review-items">
          {items.map((item) => {
            const doctorName = english ? item.doctor_name_en : item.doctor_name_ar;
            const serviceName = english ? item.service_name_en : item.service_name_ar;
            const busy = busyReference === item.booking_reference;
            return (
              <li key={item.appointment_id} className="rounded-xl border border-amber-200 bg-white p-4 grid gap-3 lg:grid-cols-[1fr_auto]" data-testid="deposit-review-item">
                <div className="grid gap-2 sm:grid-cols-2 text-sm">
                  <p><span className="text-xs text-neutral-500">{bilingual(language, 'رقم الحجز', 'Booking ID')}</span><br /><code dir="ltr" className="font-bold tracking-wider">{item.booking_reference}</code></p>
                  <p><span className="text-xs text-neutral-500">{bilingual(language, 'المريض', 'Patient')}</span><br /><strong>{item.patient_name}</strong> · <a className="text-primary-700 hover:underline" href={`tel:${item.patient_phone.replace(/[^+\d]/g, '')}`} dir="ltr">{item.patient_phone}</a></p>
                  <p><span className="text-xs text-neutral-500">{bilingual(language, 'الطبيب والخدمة', 'Doctor and service')}</span><br />{doctorName ?? item.doctor} · {serviceName ?? item.service}</p>
                  <p><span className="text-xs text-neutral-500">{bilingual(language, 'موعد الزيارة', 'Visit')}</span><br />{item.visit_starts_at ? formatInstantLabel(item.visit_starts_at, language) : bilingual(language, 'غير محدد', 'Not available')}</p>
                  <p><span className="text-xs text-neutral-500">{bilingual(language, 'العربون المطلوب', 'Deposit due')}</span><br /><strong>{money(item.deposit_amount_egp, language)}</strong></p>
                  <p className="flex items-center gap-1"><Clock3 className="h-3.5 w-3.5 text-amber-700" /><span className="text-xs text-neutral-500">{bilingual(language, 'آخر موعد للدفع', 'Payment deadline')}</span><br /><strong>{formatInstantLabel(item.deposit_due_at, language)}</strong></p>
                </div>
                <div className="flex flex-wrap items-center gap-2 lg:justify-end">
                  <button type="button" disabled={Boolean(busyReference)} onClick={() => void decide(item, 'approved')} className="btn-primary text-xs py-2 px-3" data-testid={`deposit-approve-${item.booking_reference}`}>
                    {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                    {bilingual(language, 'اعتماد الدفع', 'Approve deposit')}
                  </button>
                  <button type="button" disabled={Boolean(busyReference)} onClick={() => void decide(item, 'rejected')} className="btn-outline text-xs py-2 px-3 text-red-700 hover:border-red-200" data-testid={`deposit-reject-${item.booking_reference}`}>
                    <XCircle className="h-3.5 w-3.5" />
                    {bilingual(language, 'رفض وإلغاء', 'Reject and cancel')}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {reconciliations.length > 0 && (
        <div className="space-y-2" data-testid="deposit-manual-reconciliation-queue">
          <h6 className="text-sm font-semibold text-neutral-800">{bilingual(language, 'أرصدة تحتاج تسوية يدوية', 'Credits requiring manual settlement')}</h6>
          <ul className="grid gap-2">
            {reconciliations.map((item) => (
              <li key={`${item.appointment_id}-${item.created_at}`} className="rounded-lg border border-neutral-200 bg-white p-3 text-xs grid gap-1 sm:grid-cols-2">
                <p><span className="text-neutral-500">{bilingual(language, 'رقم الحجز', 'Booking ID')}: </span><code dir="ltr">{item.booking_reference}</code> · {item.patient_name}</p>
                <p><span className="text-neutral-500">{bilingual(language, 'الرصيد الزائد', 'Unapplied credit')}: </span><strong>{money(item.unapplied_credit_egp, language)}</strong></p>
                <p><span className="text-neutral-500">{bilingual(language, 'الطبيب البديل', 'Replacement doctor')}: </span>{item.new_doctor}</p>
                <a className="text-primary-700 hover:underline" dir="ltr" href={`tel:${item.patient_phone.replace(/[^+\d]/g, '')}`}>{item.patient_phone}</a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
