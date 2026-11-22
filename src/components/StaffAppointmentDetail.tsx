// Appointment detail view for the shared staff roster (issue #28).
//
// Opens from an appointment row/card and presents the appointment and its
// linked patient profile in one organized, readable layout. It only reuses
// the existing permitted staff actions (edit workflow, complete, cancel,
// call patient) — no new capabilities, no medical/clinical data: patient
// records hold booking contact details only.

import { AlertCircle, CheckCircle2, ChevronLeft, Loader2, Phone, Pencil, X, XCircle } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { formatInstantLabel, formatSlotLabel, savedPriceEgpLabel } from '../lib/onlineBooking';
import type { StaffRosterRow } from '../lib/onlineBooking';

type Props = {
  appointment: StaffRosterRow;
  /** True while a status change is in flight. */
  busy?: boolean;
  onClose: () => void;
  onEdit: (appointment: StaffRosterRow) => void;
  onStatusChange: (id: string, status: 'completed' | 'cancelled') => void;
};

const STATUS_LABELS: Record<StaffRosterRow['status'], string> = {
  pending: 'قيد الانتظار|Pending',
  confirmed: 'مؤكدة|Confirmed',
  reschedule_required: 'يتطلب إعادة جدولة|Reschedule required',
  cancelled: 'ملغاة|Cancelled',
  completed: 'مكتملة|Completed',
};

export default function StaffAppointmentDetail({ appointment, busy, onClose, onEdit, onStatusChange }: Props) {
  const { language } = useLanguage();
  const english = language === 'en';
  const label = (pair: string) => {
    const [ar, en] = pair.split('|');
    return bilingual(language, ar, en);
  };
  const localized = (l10n: { ar: string | null; en: string | null }, fallback: string) =>
    english ? (l10n.en ?? fallback) : (l10n.ar ?? fallback);

  const statusLabel = label(STATUS_LABELS[appointment.status]);
  const statusChip =
    appointment.status === 'confirmed'
      ? 'bg-emerald-100 text-emerald-800'
      : appointment.status === 'cancelled'
        ? 'bg-red-100 text-red-800'
        : appointment.status === 'completed'
          ? 'bg-primary-100 text-primary-800'
          : 'bg-amber-100 text-amber-800';

  const doctorLabel = localized(appointment.doctor_l10n, appointment.doctor);
  const serviceRows = appointment.services?.length ? appointment.services : [{
    service: appointment.service,
    service_l10n: appointment.service_l10n,
    duration_minutes: appointment.duration_minutes,
    buffer_minutes: appointment.buffer_minutes,
    // Legacy single-service rows carry no price snapshot: explicitly unpriced.
    price_egp: null,
  }];
  const totalServiceDuration = serviceRows.reduce((sum, service) => sum + (service.duration_minutes ?? 0), 0);
  const totalServiceBuffer = serviceRows.reduce((sum, service) => sum + (service.buffer_minutes ?? 0), 0);
  const whenLabel = appointment.starts_at
    ? formatInstantLabel(appointment.starts_at, language)
    : bilingual(language, `${appointment.appointment_date} · ${formatSlotLabel(appointment.appointment_time, 'ar')}`, `${appointment.appointment_date} · ${formatSlotLabel(appointment.appointment_time, 'en')}`);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-900/50"
      role="dialog"
      aria-modal="true"
      aria-label={bilingual(language, 'تفاصيل الموعد', 'Appointment details')}
      data-testid="appointment-detail"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[85vh] overflow-y-auto text-left rtl:text-right">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-neutral-100 sticky top-0 bg-white rounded-t-2xl">
          <div>
            <p className="text-xs font-semibold text-neutral-500">{label('رقم الحجز|Booking ID')}</p>
            <code
              className="select-all text-lg font-bold tracking-widest text-neutral-900"
              data-testid="detail-booking-reference"
            >
              {appointment.booking_reference}
            </code>
          </div>
          <div className="flex items-center gap-2">
            <span className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${statusChip}`}>
              {statusLabel}
            </span>
            <button
              type="button"
              onClick={onClose}
              title={bilingual(language, 'إغلاق', 'Close')}
              className="p-1.5 rounded-lg bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-5 grid gap-5">
          <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="border border-neutral-200 rounded-xl p-3 space-y-2">
              <h5 className="font-semibold text-sm text-neutral-900">{bilingual(language, 'بيانات الموعد', 'Appointment details')}</h5>
              <DetailRow label={bilingual(language, 'التاريخ والوقت (القاهرة)', 'Date & time (Cairo)')} value={whenLabel} />
              <DetailRow label={bilingual(language, 'الطبيب', 'Doctor')} value={doctorLabel} />
              <DetailRow
                label={bilingual(language, 'الخدمات', 'Services')}
                value={
                  <ul className="space-y-1" data-testid="detail-service-items">
                    {serviceRows.map((service, index) => (
                      <li key={`${service.service ?? 'service'}-${index}`} className="flex justify-between gap-3">
                        <span>
                          {localized(service.service_l10n ?? appointment.service_l10n, service.service ?? appointment.service)}
                        </span>
                        {/* Issue #86: the saved booking-time amount only; a
                            missing snapshot stays an explicit unpriced state,
                            never a re-quoted current catalog price. */}
                        <span className="text-xs text-neutral-600" data-testid="detail-service-price">
                          {savedPriceEgpLabel(service.price_egp, language)}
                        </span>
                      </li>
                    ))}
                  </ul>
                }
              />
              {appointment.duration_minutes !== null && (
                <DetailRow
                  label={bilingual(language, 'مدة الزيارة والفاصل', 'Duration & buffer')}
                  value={`${totalServiceDuration} + ${totalServiceBuffer} ${bilingual(language, 'دقيقة', 'min')}`}
                />
              )}
              {/* Issue #86: immutable booking-time total; legacy visits render
                  the explicit unpriced state instead of a catalog-derived amount. */}
              {appointment.total_price_egp !== undefined && (
                <DetailRow
                  label={bilingual(language, 'الإجمالي المحفوظ عند الحجز', 'Total saved at booking')}
                  value={
                    <span data-testid="detail-total-price">
                      {savedPriceEgpLabel(appointment.total_price_egp, language)}
                    </span>
                  }
                />
              )}
              {appointment.notes && <DetailRow label={bilingual(language, 'ملاحظات', 'Notes')} value={appointment.notes} />}
              <DetailRow
                label={bilingual(language, 'تاريخ الحجز', 'Booked at')}
                value={appointment.created_at ? formatInstantLabel(appointment.created_at, language) : null}
              />
              {appointment.needs_reconciliation && (
                <p className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-semibold">
                  <AlertCircle className="w-3 h-3 flex-shrink-0" />
                  <span>{bilingual(language, 'يحتاج مراجعة يدوية', 'Needs manual review')}</span>
                </p>
              )}
            </div>

            <div className="border border-neutral-200 rounded-xl p-3 space-y-2">
              <h5 className="font-semibold text-sm text-neutral-900">{bilingual(language, 'ملف المريض', 'Patient profile')}</h5>
              {appointment.patient_code ? (
                <DetailRow
                  label={bilingual(language, 'رقم المريض', 'Patient ID')}
                  value={<code className="select-all font-semibold" data-testid="detail-patient-code">{appointment.patient_code}</code>}
                />
              ) : (
                <p className="text-xs text-neutral-500">{bilingual(language, 'لم يُربط الموعد بسجل مريض بعد.', 'This appointment is not linked to a patient record yet.')}</p>
              )}
              <DetailRow label={bilingual(language, 'الاسم', 'Name')} value={appointment.full_name} />
              <DetailRow
                label={bilingual(language, 'الهاتف', 'Phone')}
                value={
                  <a className="text-primary-700 hover:underline" href={`tel:${appointment.phone.replace(/[^+\d]/g, '')}`}>
                    <Phone className="w-3.5 h-3.5 inline -mt-0.5" /> {appointment.phone}
                  </a>
                }
              />
              <DetailRow
                label={bilingual(language, 'البريد الإلكتروني', 'Email')}
                value={appointment.email ?? bilingual(language, 'غير مسجل', 'Not provided')}
              />
            </div>
          </section>

          <section className="flex flex-wrap items-center gap-2 border-t border-neutral-100 pt-4">
            {appointment.status === 'confirmed' && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onEdit(appointment)}
                  className="btn-outline text-xs py-2 px-3"
                >
                  <Pencil className="w-3.5 h-3.5" />
                  {bilingual(language, 'تعديل الموعد', 'Edit appointment')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onStatusChange(appointment.id, 'completed')}
                  className="btn-outline text-xs py-2 px-3 text-emerald-700 hover:text-emerald-800 hover:border-emerald-200"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {bilingual(language, 'اكتمال الزيارة', 'Mark Completed')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(bilingual(language, 'سيتم إلغاء الموعد وإبلاغه للطبيب؟ تواصل مع المريض يدويًا.', 'This will cancel the appointment. Contact the patient manually. Confirm?'))) {
                      onStatusChange(appointment.id, 'cancelled');
                    }
                  }}
                  className="btn-outline text-xs py-2 px-3 text-red-700 hover:text-red-800 hover:border-red-200"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  {bilingual(language, 'إلغاء الموعد', 'Cancel Appointment')}
                </button>
              </>
            )}
            {busy && <Loader2 className="w-4 h-4 animate-spin text-neutral-500" />}
            <button
              type="button"
              onClick={onClose}
              className="btn-primary text-xs py-2 px-4 ms-auto"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              {bilingual(language, 'عودة للقائمة', 'Back to roster')}
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode | string | null }) {
  if (value === null || value === '') return null;
  return (
    <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-1">
      <span className="text-xs text-neutral-500 shrink-0">{label}</span>
      <span className="text-sm text-neutral-900 font-medium sm:text-end">{value}</span>
    </div>
  );
}
