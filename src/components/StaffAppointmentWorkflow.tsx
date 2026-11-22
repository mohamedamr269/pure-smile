import { useEffect, useMemo, useState } from 'react';
import PatientRecordMatchCandidates from './PatientRecordMatchCandidates';
import { usePatientRecordMatches } from '../hooks/usePatientRecordMatches';
import { bilingual, useLanguage } from '../lib/language-context';
import {
  addCairoDays,
  bookingCodeMessage,
  fetchBookingCatalog,
  fetchSlots,
  fetchStaffSlots,
  formatSlotLabel,
  searchPatientRecords,
  staffCreateAppointment,
  staffUpdateAppointment,
  type Catalog,
  type SelectedServiceInfo,
  type SlotDay,
} from '../lib/onlineBooking';
import { findClearPatientMatch, type PatientRecord } from '../lib/patientRecords';

export type StaffAppointment = {
  id: string;
  doctor: string;
  service: string;
  services?: SelectedServiceInfo[];
  appointment_date: string;
  appointment_time: string;
  starts_at: string | null;
  full_name: string;
  phone: string;
  email: string | null;
  status: 'pending' | 'confirmed' | 'reschedule_required' | 'cancelled' | 'completed';
};

type Props = {
  appointment?: StaffAppointment;
  onCancel: () => void;
  /** Called after a save; new bookings carry the readable booking reference. */
  onSaved: (booking: { id: string | null; bookingReference: string | null }) => void;
};

const localDateOf = (instant: string): string => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(instant));

const sameDay = (left: string, right: string) => localDateOf(left) === right;

export default function StaffAppointmentWorkflow({ appointment, onCancel, onSaved }: Props) {
  const { language } = useLanguage();
  const english = language === 'en';
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [doctor, setDoctor] = useState(appointment?.doctor ?? '');
  const [serviceSlugs, setServiceSlugs] = useState<string[]>(() =>
    appointment?.services?.map((entry) => entry.service).filter((slug): slug is string => Boolean(slug))
      ?? (appointment?.service ? [appointment.service] : []),
  );
  const [day, setDay] = useState(appointment?.starts_at ? localDateOf(appointment.starts_at) : appointment?.appointment_date ?? '');
  const [start, setStart] = useState(appointment?.starts_at ?? '');
  const [slotDay, setSlotDay] = useState<SlotDay>({ ok: false, code: null, slots: [] });
  const [patientMode, setPatientMode] = useState<'existing' | 'new'>('existing');
  const [patientQuery, setPatientQuery] = useState('');
  const [patientMatches, setPatientMatches] = useState<PatientRecord[]>([]);
  const [selectedPatient, setSelectedPatient] = useState<PatientRecord | null>(null);
  const [fullName, setFullName] = useState(appointment?.full_name ?? '');
  const [phone, setPhone] = useState(appointment?.phone ?? '');
  const [email, setEmail] = useState(appointment?.email ?? '');
  const newPatientMatches = usePatientRecordMatches(fullName, phone, patientMode === 'new', email);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetchBookingCatalog().then((result) => {
      if (active) setCatalog(result);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!catalog || !doctor || serviceSlugs.length === 0 || !day) {
      setSlotDay({ ok: false, code: null, slots: [] });
      return;
    }
    let active = true;
    setLoading(true);
    const load = appointment
      ? fetchStaffSlots(doctor, serviceSlugs, day, appointment.id)
      : fetchSlots(doctor, serviceSlugs, day);
    void load.then((result) => {
      if (active) setSlotDay(result);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [appointment, catalog, day, doctor, serviceSlugs]);

  const eligibleServices = useMemo(() => {
    const slugs = catalog?.eligibility.services_by_doctor[doctor] ?? [];
    return catalog?.services.filter((entry) => slugs.includes(entry.slug)) ?? [];
  }, [catalog, doctor]);

  const slots = useMemo(() => {
    const values = [...slotDay.slots];
    if (appointment?.starts_at && start === appointment.starts_at && sameDay(appointment.starts_at, day)
      && !values.some((slot) => slot.start === appointment.starts_at)) {
      const label = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(appointment.starts_at));
      values.push({ start: appointment.starts_at, label });
    }
    return values.sort((left, right) => left.start.localeCompare(right.start));
  }, [appointment, day, slotDay.slots, start]);

  const searchPatients = async () => {
    const query = patientQuery.trim();
    if (!query) return;
    setLoading(true);
    const result = await searchPatientRecords(query);
    setLoading(false);
    if (!result.ok) {
      setMessage(bilingual(language, 'تعذر البحث في سجلات المرضى.', 'Patient record search failed.'));
      return;
    }
    setPatientMatches(result.records);
    setMessage(result.records.length ? null : bilingual(language, 'لم نجد سجلًا مطابقًا. أنشئ سجل مريض جديد.', 'No matching record. Create a new patient record.'));
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setMessage(null);
    if (!doctor || serviceSlugs.length === 0) {
      setMessage(bilingual(language, 'اختر الطبيب وخدمة واحدة على الأقل.', 'Choose a doctor and at least one service.'));
      return;
    }
    if (!appointment && patientMode === 'existing' && !selectedPatient) {
      setMessage(bilingual(language, 'ابحث واختر سجل المريض، أو أنشئ سجلًا جديدًا.', 'Search and select a patient record, or create a new one.'));
      return;
    }
    if (!appointment && patientMode === 'new' && (!fullName.trim() || !phone.trim())) {
      setMessage(bilingual(language, 'أدخل اسم المريض ورقم الهاتف.', 'Enter the patient name and phone number.'));
      return;
    }
    if (!appointment && patientMode === 'new') {
      if (findClearPatientMatch(newPatientMatches, phone, fullName)) {
        setMessage(bookingCodeMessage('patient_selection_required', language));
        return;
      }
    }

    const changedSchedule = Boolean(appointment && (
      appointment.doctor !== doctor ||
      (appointment.services?.map((entry) => entry.service).filter((slug): slug is string => Boolean(slug)) ?? [appointment.service]).sort().join('|') !== [...serviceSlugs].sort().join('|') ||
      (appointment.starts_at ?? '') !== start
    ));
    if ((!appointment || changedSchedule) && !start) {
      setMessage(bilingual(language, 'اختر وقتًا متاحًا.', 'Choose an available time.'));
      return;
    }
    if (!appointment && !slots.some((slot) => slot.start === start)) {
      setMessage(bilingual(language, 'الوقت المختار لم يعد متاحًا. اختر وقتًا آخر.', 'That time is no longer available. Choose another time.'));
      return;
    }

    setSaving(true);
    let result: { ok: boolean; code: string | null; id?: string; booking_reference?: string };
    if (appointment) {
      result = await staffUpdateAppointment({
          id: appointment.id,
          doctor,
          services: serviceSlugs,
          start: start || null,
          fullName,
          phone,
          email,
        });
    } else {
      result = await staffCreateAppointment({
          doctor,
          services: serviceSlugs,
          start,
          patientRecordId: patientMode === 'existing' ? selectedPatient?.id : null,
          fullName: patientMode === 'new' ? fullName : undefined,
          phone: patientMode === 'new' ? phone : undefined,
          email: patientMode === 'new' ? email : undefined,
        });
    }
    setSaving(false);
    if (!result.ok) {
      setMessage(bookingCodeMessage(result.code, language));
      return;
    }
    onSaved(appointment ? { id: null, bookingReference: null } : { id: result.id ?? null, bookingReference: result.booking_reference ?? null });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-neutral-950/50 p-4 sm:items-center" role="dialog" aria-modal="true" aria-label={bilingual(language, appointment ? 'تعديل الموعد' : 'حجز موعد جديد', appointment ? 'Edit appointment' : 'New appointment')} data-testid="staff-appointment-workflow">
      <form onSubmit={submit} className="card w-full max-w-2xl space-y-5 p-5 sm:p-7" noValidate>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-neutral-900">{bilingual(language, appointment ? 'تعديل بيانات الموعد' : 'حجز موعد جديد', appointment ? 'Edit appointment' : 'Create an appointment')}</h3>
            <p className="mt-1 text-xs text-neutral-500">{bilingual(language, 'يتم تأكيد الحجز بعد تحقق قاعدة البيانات من توفر الوقت. لا تُرسل رسائل تلقائية؛ تواصل مع المريض يدويًا.', 'The booking is confirmed after the database rechecks availability. No automatic message is sent; contact the patient manually.')}</p>
          </div>
          <button type="button" onClick={onCancel} className="btn-outline px-3 py-1.5 text-sm">{bilingual(language, 'إغلاق', 'Close')}</button>
        </div>

        {!appointment && (
          <section className="space-y-3 rounded-xl border border-neutral-200 p-4">
            <h4 className="font-semibold text-sm">{bilingual(language, 'بيانات المريض', 'Patient')}</h4>
            <div className="flex gap-2">
              <button type="button" className={`btn-outline text-xs ${patientMode === 'existing' ? 'border-primary-500 text-primary-700' : ''}`} onClick={() => { setPatientMode('existing'); setSelectedPatient(null); }}>{bilingual(language, 'مريض مسجل', 'Existing patient')}</button>
              <button type="button" className={`btn-outline text-xs ${patientMode === 'new' ? 'border-primary-500 text-primary-700' : ''}`} onClick={() => { setPatientMode('new'); setSelectedPatient(null); }}>{bilingual(language, 'مريض جديد', 'New patient')}</button>
            </div>
            {patientMode === 'existing' ? (
              <>
                {selectedPatient ? (
                  <div className="flex items-center justify-between rounded-lg bg-primary-50 p-3 text-sm" data-testid="selected-patient">
                    <span>{bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all">{selectedPatient.patient_code}</code> · {selectedPatient.full_name} · {selectedPatient.phone}</span>
                    <button type="button" className="text-primary-700 underline" onClick={() => setSelectedPatient(null)}>{bilingual(language, 'تغيير', 'Change')}</button>
                  </div>
                ) : (
                  <>
                    <label className="block text-xs font-medium text-neutral-700" htmlFor="appointment-patient-search">{bilingual(language, 'ابحث بالاسم أو رقم الهاتف أو البريد الإلكتروني', 'Search by name, phone, or e-mail')}</label>
                    <div className="flex gap-2">
                      <input id="appointment-patient-search" className="input-field min-w-0 flex-1 text-sm" value={patientQuery} onChange={(event) => setPatientQuery(event.target.value)} />
                      <button type="button" className="btn-outline text-sm" onClick={() => void searchPatients()} disabled={loading || !patientQuery.trim()}>{bilingual(language, 'بحث', 'Search')}</button>
                    </div>
                    {patientMatches.length > 0 && <ul className="max-h-36 space-y-1 overflow-y-auto" aria-label={bilingual(language, 'نتائج البحث', 'Patient matches')}>
                      {patientMatches.map((patient) => <li key={patient.id}><button type="button" className="w-full rounded-lg border border-neutral-200 px-3 py-2 text-left text-sm hover:bg-neutral-50" onClick={() => { setSelectedPatient(patient); setPatientMatches([]); }}><span className="font-medium">{patient.full_name}</span><span className="ml-2 text-neutral-500">{bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all">{patient.patient_code}</code> · {patient.phone}</span></button></li>)}
                    </ul>}
                  </>
                )}
              </>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'اسم المريض', 'Patient name')}<input className="input-field mt-1 text-sm" value={fullName} onChange={(event) => setFullName(event.target.value)} required /></label>
                <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'رقم الهاتف', 'Phone')}<input className="input-field mt-1 text-sm" type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
                <label className="text-xs font-medium text-neutral-700 sm:col-span-2">{bilingual(language, 'البريد الإلكتروني (اختياري)', 'E-mail (optional)')}<input className="input-field mt-1 text-sm" type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
                <PatientRecordMatchCandidates
                  records={newPatientMatches}
                  fullName={fullName}
                  phone={phone}
                  email={email}
                  language={language}
                  testId="workflow-new-patient-matches"
                  className="sm:col-span-2"
                  onSelect={(patient) => {
                    setSelectedPatient(patient);
                    setPatientMode('existing');
                  }}
                />
              </div>
            )}
          </section>
        )}

        {appointment && <section className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'اسم المريض', 'Patient name')}<input className="input-field mt-1 text-sm" value={fullName} onChange={(event) => setFullName(event.target.value)} required /></label>
          <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'رقم الهاتف', 'Phone')}<input className="input-field mt-1 text-sm" type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
          <label className="text-xs font-medium text-neutral-700 sm:col-span-2">{bilingual(language, 'البريد الإلكتروني (اختياري)', 'E-mail (optional)')}<input className="input-field mt-1 text-sm" type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        </section>}

        <section className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'الطبيب', 'Doctor')}
            <select className="input-field mt-1 text-sm" value={doctor} onChange={(event) => { setDoctor(event.target.value); setServiceSlugs([]); setStart(''); }} required>
              <option value="">{bilingual(language, 'اختر الطبيب', 'Select a doctor')}</option>
              {(catalog?.doctors ?? []).map((entry) => <option key={entry.slug} value={entry.slug}>{english ? entry.name_en : entry.name_ar}</option>)}
            </select>
          </label>
          <fieldset className="text-xs font-medium text-neutral-700">
            <legend>{bilingual(language, 'الخدمات (اختر خدمة واحدة على الأقل)', 'Services (choose at least one)')}</legend>
            <div className="mt-1 space-y-2 rounded-xl border border-neutral-200 p-3">
              {eligibleServices.map((entry) => {
                const configured = entry.duration_minutes !== null && entry.duration_minutes > 0 && entry.buffer_minutes !== null && entry.buffer_minutes >= 0;
                const checked = serviceSlugs.includes(entry.slug);
                return <label key={entry.slug} className={`flex items-center gap-2 ${configured ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'}`}>
                  <input type="checkbox" data-service-slug={entry.slug} checked={checked} disabled={!configured || !doctor} onChange={() => {
                    setServiceSlugs((prev) => prev.includes(entry.slug) ? prev.filter((slug) => slug !== entry.slug) : [...prev, entry.slug]);
                    setStart('');
                  }} />
                  <span>{english ? entry.name_en : entry.name_ar}</span>
                  <span className="text-neutral-500">({entry.duration_minutes ?? '—'} + {entry.buffer_minutes ?? '—'} {bilingual(language, 'دقيقة', 'min')})</span>
                </label>;
              })}
              {eligibleServices.length === 0 && <p className="text-neutral-500">{bilingual(language, 'اختر الطبيب لعرض خدماته.', 'Choose a doctor to see offered services.')}</p>}
            </div>
          </fieldset>
          <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'التاريخ (توقيت القاهرة)', 'Date (Cairo time)')}
            <input className="input-field mt-1 text-sm" type="date" value={day} min={addCairoDays(0)} max={addCairoDays(30)} onChange={(event) => { setDay(event.target.value); setStart(''); }} required />
          </label>
          <label className="text-xs font-medium text-neutral-700">{bilingual(language, 'الوقت المتاح', 'Available time')}
            <select className="input-field mt-1 text-sm" value={start} onChange={(event) => setStart(event.target.value)} disabled={!doctor || !serviceSlugs.length || loading} required={!appointment || Boolean(appointment.starts_at)}>
              <option value="">{loading ? bilingual(language, 'جارٍ تحميل الأوقات…', 'Loading times…') : bilingual(language, 'اختر وقتًا', 'Select a time')}</option>
              {slots.map((slot) => <option key={slot.start} value={slot.start}>{formatSlotLabel(slot.label, language)}</option>)}
            </select>
          </label>
        </section>
        {appointment && !appointment.starts_at && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">{bilingual(language, 'هذا موعد قديم بلا وقت قابل للتحقق. يمكنك تصحيح بيانات المريض؛ لتغيير الموعد اختر وقتًا جديدًا من المواعيد المتاحة.', 'This legacy appointment has no validated start time. You can correct patient details; choose a new available slot to reschedule it.')}</p>}
        {appointment && <p className="text-xs text-neutral-500">{bilingual(language, 'تعديل الموعد لا يرسل رسالة تلقائية. تواصل مع المريض يدويًا.', 'Appointment edits do not send an automatic message. Contact the patient manually.')}</p>}
        {slotDay.code && <p className="text-xs text-neutral-500">{bookingCodeMessage(slotDay.code, language)}</p>}
        {message && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{message}</p>}
        <div className="flex justify-end gap-2 border-t border-neutral-100 pt-4">
          <button type="button" className="btn-outline text-sm" onClick={onCancel}>{bilingual(language, 'إلغاء', 'Cancel')}</button>
          <button type="submit" className="btn-primary text-sm" disabled={saving || loading || !catalog}>{saving ? bilingual(language, 'جارٍ الحفظ…', 'Saving…') : appointment ? bilingual(language, 'حفظ التعديلات', 'Save changes') : bilingual(language, 'تأكيد الحجز', 'Confirm appointment')}</button>
        </div>
      </form>
    </div>
  );
}
