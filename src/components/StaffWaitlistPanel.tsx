import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarDays, Clock3, Loader2, RefreshCw, X } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { fetchBookingCatalog, fetchStaffSlots, searchPatientRecords, type Catalog, type PatientRecord, type SlotDay } from '../lib/onlineBooking';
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
  const [offerRequest, setOfferRequest] = useState<WaitlistRequest | null>(null);
  const [offerDate, setOfferDate] = useState('');
  const [offerSlots, setOfferSlots] = useState<SlotDay['slots']>([]);
  const [offerLoading, setOfferLoading] = useState(false);
  const [offerError, setOfferError] = useState('');
  const [selectedOffer, setSelectedOffer] = useState('');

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

  const cairoToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const openOfferPicker = (row: WaitlistRequest) => {
    const initialDate = row.preferred_date_start && row.preferred_date_start > cairoToday
      ? row.preferred_date_start
      : cairoToday;
    setOfferRequest(row);
    setOfferDate(initialDate);
    setOfferSlots([]);
    setOfferLoading(false);
    setSelectedOffer('');
    setOfferError('');
  };

  useEffect(() => {
    let active = true;
    if (!offerRequest || !offerDate) { setOfferSlots([]); return; }
    if ((offerRequest.preferred_date_start && offerDate < offerRequest.preferred_date_start)
      || (offerRequest.preferred_date_end && offerDate > offerRequest.preferred_date_end)) {
      setOfferSlots([]);
      setOfferError(bilingual(language, 'اختر يومًا داخل الفترة التي طلبها المريض.', 'Choose a day within the patient’s requested date range.'));
      setOfferLoading(false);
      return;
    }
    setOfferLoading(true);
    setOfferError('');
    setSelectedOffer('');
    void fetchStaffSlots(offerRequest.doctor_slug, offerRequest.services, offerDate).then((result) => {
      if (!active) return;
      const matching = result.slots.filter((slot) => {
        const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', hour: '2-digit', hourCycle: 'h23' }).format(new Date(slot.start)));
        return offerRequest.preferred_time_of_day === 'any'
          || (offerRequest.preferred_time_of_day === 'morning' && hour < 12)
          || (offerRequest.preferred_time_of_day === 'afternoon' && hour >= 12 && hour < 17)
          || (offerRequest.preferred_time_of_day === 'evening' && hour >= 17);
      });
      setOfferSlots(matching);
      if (!result.ok) setOfferError(bilingual(language, 'تعذر تحميل الأوقات المتاحة. حاول مرة أخرى.', 'Could not load available times. Try again.'));
      else if (matching.length === 0) setOfferError(bilingual(language, 'لا توجد أوقات متاحة في هذا اليوم ضمن تفضيلات المريض.', 'No available times on this day match the patient’s preferences.'));
      setOfferLoading(false);
    }).catch(() => {
      if (!active) return;
      setOfferSlots([]);
      setOfferError(bilingual(language, 'تعذر تحميل الأوقات المتاحة. حاول مرة أخرى.', 'Could not load available times. Try again.'));
      setOfferLoading(false);
    });
    return () => { active = false; };
  }, [language, offerDate, offerRequest]);

  useEffect(() => {
    if (!offerRequest) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOfferRequest(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [offerRequest]);

  const offer = async () => {
    if (!offerRequest || !selectedOffer) return;
    setBusy(true); setError(''); setOfferError('');
    const result = await updateStaffWaitlistStatus({ requestId: offerRequest.id, status: 'offered', offeredSlot: selectedOffer });
    setBusy(false);
    if (!result.ok) setOfferError(bilingual(language, 'تعذر عرض الموعد؛ قد يكون حُجز للتو. حدّث الأوقات واختر موعدًا آخر.', 'Could not offer this time; it may have just been booked. Refresh the available times and choose another.'));
    else {
      setMessage(bilingual(language, 'سُجل العرض والتواصل يدويًا. العرض لا يحجز الموعد.', 'Offer and manual contact were recorded. The offer does not reserve the slot.'));
      setOfferRequest(null);
      await load();
    }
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
      <div className="flex flex-wrap gap-2">{['waiting', 'offered'].includes(row.status) && <><button className="btn-primary text-xs" disabled={busy} onClick={() => openOfferPicker(row)}>{bilingual(language, 'اختيار موعد لعرضه', 'Choose a time to offer')}</button><button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'withdrawn')}>{bilingual(language, 'سحب الطلب', 'Withdraw')}</button><button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'expired')}>{bilingual(language, 'إنهاء الطلب', 'Expire request')}</button></>}{row.status === 'offered' && <button className="btn-outline text-xs" disabled={busy} onClick={() => void markBooked(row)}>{bilingual(language, 'تأكيد الحجز برقم الحجز', 'Confirm using booking ID')}</button>}{row.status === 'offered' && <button className="btn-outline text-xs" disabled={busy} onClick={() => void transition(row, 'waiting')}>{bilingual(language, 'إعادة للانتظار', 'Return to waiting')}</button>}</div>
    </article>)}<div className="flex items-center justify-between text-xs"><span>{total} {bilingual(language, 'طلب', 'requests')}</span><div className="flex gap-2"><button className="btn-outline py-1" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>{bilingual(language, 'السابق', 'Previous')}</button><button className="btn-outline py-1" disabled={(page + 1) * 20 >= total || busy} onClick={() => setPage(page + 1)}>{bilingual(language, 'التالي', 'Next')}</button></div></div></div>}
    {offerRequest && <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/50 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOfferRequest(null); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="waitlist-offer-title" className="w-full max-w-xl rounded-2xl bg-white p-5 shadow-2xl space-y-4">
        <header className="flex items-start justify-between gap-4"><div><h4 id="waitlist-offer-title" className="font-bold text-lg">{bilingual(language, 'اختر موعدًا متاحًا لعرضه', 'Choose an available time to offer')}</h4><p className="text-sm text-neutral-600 mt-1">{offerRequest.patient_name} · {doctorLabel(offerRequest.doctor_slug)} · {(language === 'ar' ? offerRequest.service_names_ar : offerRequest.service_names_en).join('، ')}</p></div><button type="button" className="btn-outline p-2" aria-label={bilingual(language, 'إغلاق', 'Close')} onClick={() => setOfferRequest(null)}><X className="w-4 h-4" /></button></header>
        <label className="block text-sm">{bilingual(language, 'اليوم', 'Day')}<span className="relative block mt-1"><CalendarDays className="absolute start-3 top-3 w-4 h-4 text-neutral-500 pointer-events-none" /><input autoFocus type="date" className="input-field ps-10" min={offerRequest.preferred_date_start && offerRequest.preferred_date_start > cairoToday ? offerRequest.preferred_date_start : cairoToday} max={offerRequest.preferred_date_end ?? undefined} value={offerDate} onChange={(event) => setOfferDate(event.target.value)} /></span></label>
        <p className="text-xs text-neutral-500">{bilingual(language, 'الأوقات تُحسب مباشرةً من جدول الطبيب وتراعي مدة الخدمات والفواصل والحجوزات والإجازات. العرض لا يحجز الموعد.', 'Times come from the doctor’s live schedule and account for service duration, buffers, bookings, and time off. An offer does not reserve the slot.')}</p>
        {offerLoading ? <p role="status" className="flex items-center gap-2 text-sm text-neutral-600"><Loader2 className="w-4 h-4 animate-spin" />{bilingual(language, 'جارٍ تحميل الأوقات...', 'Loading available times...')}</p> : <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-64 overflow-y-auto">{offerSlots.map((slot) => <button type="button" key={slot.start} aria-pressed={selectedOffer === slot.start} onClick={() => setSelectedOffer(slot.start)} className={`rounded-lg border p-3 text-sm flex items-center justify-center gap-2 ${selectedOffer === slot.start ? 'border-primary-600 bg-primary-50 text-primary-800' : 'border-neutral-200 hover:border-primary-400'}`}><Clock3 className="w-4 h-4" />{slot.label}</button>)}</div>}
        {offerError && <p role="status" className="text-sm text-amber-800">{offerError}</p>}
        <footer className="flex justify-end gap-2"><button type="button" className="btn-outline" onClick={() => setOfferRequest(null)}>{bilingual(language, 'إلغاء', 'Cancel')}</button><button type="button" className="btn-primary" disabled={!selectedOffer || offerLoading || busy} onClick={() => void offer()}>{busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null}{bilingual(language, 'تسجيل العرض', 'Record offer')}</button></footer>
      </section>
    </div>}
  </div>;
}

