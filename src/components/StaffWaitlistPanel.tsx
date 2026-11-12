import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, searchPatientRecords, type Catalog, type PatientRecord } from '../lib/onlineBooking';
import {
  createStaffWaitlistRequest, fetchStaffWaitlist, markStaffWaitlistBooked,
  updateStaffWaitlistStatus, type WaitlistRequest, type WaitlistStatus,
} from '../lib/clinicOperations';

const statuses: Array<WaitlistStatus | 'all'> = ['all', 'waiting', 'offered', 'booked', 'withdrawn', 'expired'];
export default function StaffWaitlistPanel() {
  const { language } = useLanguage();
  const [rows, setRows] = useState<WaitlistRequest[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState<WaitlistStatus | 'all'>('waiting');
  const [query, setQuery] = useState('');
  const [filterDoctor, setFilterDoctor] = useState('');
  const [filterService, setFilterService] = useState('');
  const [page, setPage] = useState(0);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [patientQuery, setPatientQuery] = useState('');
  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [patient, setPatient] = useState<PatientRecord | null>(null);
  const [doctor, setDoctor] = useState('');
  const [services, setServices] = useState<string[]>([]);
  const [dateStart, setDateStart] = useState('');
  const [dateEnd, setDateEnd] = useState('');
  const [timeOfDay, setTimeOfDay] = useState<'any' | 'morning' | 'afternoon' | 'evening'>('any');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  // Monotonic request sequence: filtering, status, and search changes can
  // start overlapping fetches. Only the response of the LATEST request may
  // touch rows/total/error/busy, and unmounting invalidates everything
  // still in flight, so a slower response for a previous filter can never
  // overwrite the current selection.
  const listRequests = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++listRequests.current;
    setBusy(true);
    const result = await fetchStaffWaitlist({ status, doctor: filterDoctor, service: filterService, query, page, pageSize: 20 });
    if (listRequests.current !== requestId) return;
    if (result.ok) { setRows(result.value.rows); setTotal(result.value.total); setError(''); }
    else setError(bilingual(language, 'تعذر تحميل قائمة الانتظار.', 'Could not load the waitlist.'));
    setBusy(false);
  }, [language, page, query, status, filterDoctor, filterService]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => () => { listRequests.current += 1; }, []);
  useEffect(() => { void fetchBookingCatalog().then(setCatalog); }, []);
  useEffect(() => {
    let active = true;
    if (patientQuery.trim().length < 2 || patient) { setPatients([]); return; }
    const timer = window.setTimeout(() => { void searchPatientRecords(patientQuery).then((result) => { if (active) setPatients(result.ok ? result.records : []); }); }, 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [patientQuery, patient]);

  const create = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!patient || !doctor || !services.length) return;
    setBusy(true); setError(''); setMessage('');
    const result = await createStaffWaitlistRequest({ patientId: patient.id, doctor, services, dateStart: dateStart || null, dateEnd: dateEnd || null, timeOfDay, notes });
    setBusy(false);
    if (!result.ok) { setError(bilingual(language, 'تعذر إضافة الطلب. تحقق من الطبيب والخدمات.', 'Could not add request. Check the doctor and services.')); return; }
    setPatient(null); setPatientQuery(''); setDoctor(''); setServices([]); setNotes('');
    setMessage(bilingual(language, 'أضيف الطلب دون حجز أو حجز فترة زمنية.', 'Request added without creating an appointment or reserving a slot.'));
    await load();
  };

  const offer = async (row: WaitlistRequest) => {
    const suggested = window.prompt(bilingual(language, 'أدخل وقتًا متاحًا بصيغة ISO، مثل 2026-11-10T09:00:00+02:00. سيتم التحقق من توفره.', 'Enter an available time in ISO format, e.g. 2026-11-10T09:00:00+02:00. Availability is checked.'));
    if (!suggested) return;
    const slot = new Date(suggested);
    if (Number.isNaN(slot.getTime())) { setError(bilingual(language, 'صيغة التاريخ غير صحيحة.', 'Invalid date and time.')); return; }
    setBusy(true); setError('');
    const result = await updateStaffWaitlistStatus({ requestId: row.id, status: 'offered', offeredSlot: slot.toISOString() });
    setBusy(false);
    if (!result.ok) setError(bilingual(language, 'تعذر عرض الموعد؛ قد لا يكون متاحًا أو خارج التفضيلات.', 'Could not offer this time; it may be unavailable or outside the preferences.'));
    else { setMessage(bilingual(language, 'سُجل العرض والتواصل يدويًا. العرض لا يحجز الموعد.', 'Offer and manual contact were recorded. The offer does not reserve the slot.')); await load(); }
  };

  const markBooked = async (row: WaitlistRequest) => {
    const reference = window.prompt(bilingual(language, 'أدخل رقم الحجز المؤكد الذي أُنشئ عبر مسار الحجز المعتاد.', 'Enter the confirmed booking ID created through the normal booking flow.'));
    if (!reference) return;
    setBusy(true); setError('');
    const result = await markStaffWaitlistBooked(row.id, reference);
    setBusy(false);
    if (!result.ok) setError(bilingual(language, 'رقم الحجز لا يطابق المريض أو الطبيب أو الموعد المعروض.', 'Booking ID does not match the patient, doctor, or offered time.'));
    else { setMessage(bilingual(language, 'تم ربط الطلب بالحجز المؤكد.', 'Request marked booked.')); await load(); }
  };

  const transition = async (row: WaitlistRequest, next: 'withdrawn' | 'expired' | 'waiting') => {
    setBusy(true); setError('');
    const result = await updateStaffWaitlistStatus({ requestId: row.id, status: next });
    setBusy(false);
    if (!result.ok) setError(bilingual(language, 'تعذر تحديث حالة الطلب.', 'Could not update request status.'));
    else await load();
  };

  const doctorLabel = (slug: string) => {
    const item = catalog?.doctors.find((entry) => entry.slug === slug);
    return item ? (language === 'ar' ? item.name_ar : item.name_en) : slug;
  };
  const statusLabel = (value: string) => bilingual(language,
    ({ all: 'الكل', waiting: 'انتظار', offered: 'عُرض موعد', booked: 'تم الحجز', withdrawn: 'منسحب', expired: 'منتهي' } as Record<string, string>)[value] ?? value,
    ({ all: 'All', waiting: 'Waiting', offered: 'Offered', booked: 'Booked', withdrawn: 'Withdrawn', expired: 'Expired' } as Record<string, string>)[value] ?? value);

  return <div className="space-y-5" data-testid="staff-waitlist-panel">
    <header><h3 className="font-bold text-lg">{bilingual(language, 'قائمة انتظار المواعيد', 'Appointment waitlist')}</h3><p className="text-xs text-neutral-500">{bilingual(language, 'يتواصل الموظف مع المريض يدويًا. عرض موعد لا يحجزه؛ استخدم مسار الحجز المعتاد لإتمامه.', 'Staff contact is manual. An offer does not reserve the time; use the normal booking flow to create the appointment.')}</p></header>
    {message && <p role="status" className="text-sm text-emerald-700">{message}</p>}{error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <form onSubmit={(event) => void create(event)} className="rounded-xl border border-neutral-200 p-4 space-y-3" data-testid="waitlist-create-form">
      <h4 className="font-semibold text-sm">{bilingual(language, 'إضافة طلب انتظار', 'Add a waitlist request')}</h4>
      <div className="relative"><label className="text-xs text-neutral-600">{bilingual(language, 'ابحث عن سجل المريض', 'Find patient record')}<input className="input-field mt-1" value={patient ? `${patient.full_name} · ${patient.patient_code}` : patientQuery} onChange={(event) => { setPatient(null); setPatientQuery(event.target.value); }} placeholder={bilingual(language, 'الاسم أو الهاتف أو رقم المريض', 'Name, phone, or patient ID')} /></label>
        {patients.length > 0 && <ul className="absolute z-10 bg-white border rounded-lg shadow-lg w-full max-h-48 overflow-y-auto">{patients.map((item) => <li key={item.id}><button type="button" className="w-full text-left p-2 hover:bg-neutral-50 text-sm" onClick={() => { setPatient(item); setPatientQuery(''); setPatients([]); }}>{item.full_name} · {item.patient_code} · {item.phone}</button></li>)}</ul>}
      </div>
      <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <label className="text-xs">{bilingual(language, 'الطبيب', 'Doctor')}<select className="input-field mt-1" value={doctor} onChange={(event) => { setDoctor(event.target.value); setServices([]); }} required><option value="">—</option>{catalog?.doctors.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
        <label className="text-xs">{bilingual(language, 'الخدمات', 'Services')}<select multiple className="input-field mt-1 min-h-20" value={services} onChange={(event) => setServices(Array.from(event.target.selectedOptions, (option) => option.value))} required>{catalog?.services.filter((item) => catalog.eligibility.services_by_doctor[doctor]?.includes(item.slug)).map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
        <label className="text-xs">{bilingual(language, 'من تاريخ', 'From date')}<input type="date" className="input-field mt-1" value={dateStart} onChange={(event) => setDateStart(event.target.value)} /></label>
        <label className="text-xs">{bilingual(language, 'إلى تاريخ', 'Through date')}<input type="date" min={dateStart || undefined} className="input-field mt-1" value={dateEnd} onChange={(event) => setDateEnd(event.target.value)} /></label>
        <label className="text-xs">{bilingual(language, 'الفترة المفضلة', 'Preferred time')}<select className="input-field mt-1" value={timeOfDay} onChange={(event) => setTimeOfDay(event.target.value as typeof timeOfDay)}><option value="any">{bilingual(language, 'أي وقت', 'Any time')}</option><option value="morning">{bilingual(language, 'صباحًا', 'Morning')}</option><option value="afternoon">{bilingual(language, 'بعد الظهر', 'Afternoon')}</option><option value="evening">{bilingual(language, 'مساءً', 'Evening')}</option></select></label>
        <label className="text-xs sm:col-span-2">{bilingual(language, 'ملاحظة إدارية اختيارية', 'Optional administrative note')}<input className="input-field mt-1" maxLength={1000} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
      </div>
      <button className="btn-primary text-xs" disabled={busy || !patient || !doctor || !services.length}>{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null}{bilingual(language, 'إضافة إلى الانتظار', 'Add to waitlist')}</button>
    </form>
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-xs">{bilingual(language, 'الحالة', 'Status')}<select className="input-field mt-1" value={status} onChange={(event) => { setStatus(event.target.value as typeof status); setPage(0); }}>{statuses.map((value) => <option key={value} value={value}>{statusLabel(value)}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'الطبيب', 'Doctor')}<select className="input-field mt-1" value={filterDoctor} onChange={(event) => { setFilterDoctor(event.target.value); setFilterService(''); setPage(0); }}><option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>{catalog?.doctors.map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs">{bilingual(language, 'الخدمة', 'Service')}<select className="input-field mt-1" value={filterService} onChange={(event) => { setFilterService(event.target.value); setPage(0); }}><option value="">{bilingual(language, 'كل الخدمات', 'All services')}</option>{catalog?.services.filter((item) => !filterDoctor || catalog.eligibility.services_by_doctor[filterDoctor]?.includes(item.slug)).map((item) => <option key={item.slug} value={item.slug}>{language === 'ar' ? item.name_ar : item.name_en}</option>)}</select></label>
      <label className="text-xs flex-1 min-w-48">{bilingual(language, 'بحث بالاسم أو الهاتف أو رقم المريض/الطلب', 'Search name, phone, patient/request ID')}<input className="input-field mt-1" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} /></label>
      <button className="btn-outline text-xs" onClick={() => void load()}><RefreshCw className="w-4 h-4" />{bilingual(language, 'تحديث', 'Refresh')}</button>
    </div>
    {busy ? <p className="text-sm text-neutral-500 flex gap-2"><Loader2 className="w-4 h-4 animate-spin" />{bilingual(language, 'جارٍ التحميل...', 'Loading...')}</p> : rows.length === 0 ? <p className="text-sm text-neutral-500">{bilingual(language, 'لا توجد طلبات مطابقة.', 'No matching requests.')}</p> : <div className="space-y-3">{rows.map((row) => <article key={row.id} className="border border-neutral-200 rounded-xl p-4 space-y-2" data-testid="waitlist-row">
      <div className="flex flex-wrap justify-between gap-2"><div><strong>{row.patient_name}</strong> · {row.patient_code} · {row.phone}<div className="text-xs text-neutral-600">{doctorLabel(row.doctor_slug)} · {(language === 'ar' ? row.service_names_ar : row.service_names_en).join('، ')} · {statusLabel(row.status)}</div><div className="text-xs text-neutral-500">{row.preferred_date_start ?? '—'} – {row.preferred_date_end ?? '—'} · {row.preferred_time_of_day}</div>{['offered', 'booked'].includes(row.status) && row.offered_slot && <div className="text-xs">{bilingual(language, 'الموعد المعروض', 'Offered')}: {new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(row.offered_slot))}</div>}</div><code className="text-xs">{row.id.slice(0, 8).toUpperCase()}</code></div>
      <div className="flex flex-wrap gap-2">{['waiting', 'offered'].includes(row.status) && <><button className="btn-primary text-xs" disabled={busy} onClick={() => void offer(row)}>{bilingual(language, 'عرض موعد متاح', 'Offer available time')}</button><button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'withdrawn')}>{bilingual(language, 'سحب الطلب', 'Withdraw')}</button><button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'expired')}>{bilingual(language, 'إنهاء الطلب', 'Expire request')}</button></>}{row.status === 'offered' && <button className="btn-outline text-xs" disabled={busy} onClick={() => void markBooked(row)}>{bilingual(language, 'تأكيد الحجز برقم الحجز', 'Confirm using booking ID')}</button>}{row.status === 'offered' && <button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'waiting')}>{bilingual(language, 'إعادة للانتظار', 'Return to waiting')}</button>}</div>
    </article>)}<div className="flex items-center justify-between text-xs"><span>{total} {bilingual(language, 'طلب', 'requests')}</span><div className="flex gap-2"><button className="btn-outline py-1" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>{bilingual(language, 'السابق', 'Previous')}</button><button className="btn-outline py-1" disabled={(page + 1) * 20 >= total || busy} onClick={() => setPage(page + 1)}>{bilingual(language, 'التالي', 'Next')}</button></div></div></div>}
  </div>;
}

