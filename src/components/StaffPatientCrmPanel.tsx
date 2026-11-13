import { useCallback, useEffect, useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import { bilingual, useLanguage } from '../lib/language-context';
import { formatSlotLabel, savedPriceEgpLabel } from '../lib/onlineBooking';
import {
  addPatientAdminNote,
  addPatientContactLog,
  getPatientProfile,
  updatePatientProfile,
  type PatientProfile,
} from '../lib/clinicOperations';

function ageFromDateOfBirth(dateOfBirth: string | null): number | null {
  if (!dateOfBirth) return null;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [birthYear, birthMonth, birthDay] = dateOfBirth.split('-').map(Number);
  const [year, month, day] = today.split('-').map(Number);
  if (![birthYear, birthMonth, birthDay, year, month, day].every(Number.isInteger)) return null;
  let age = year - birthYear;
  if (month < birthMonth || (month === birthMonth && day < birthDay)) age -= 1;
  return age >= 0 ? age : null;
}

function dateTimeLabel(value: string, language: 'ar' | 'en'): string {
  return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', {
    timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value));
}

export default function StaffPatientCrmPanel({ patientId }: { patientId: string }) {
  const { language } = useLanguage();
  const [profile, setProfile] = useState<PatientProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const [contact, setContact] = useState({ channel: 'phone', direction: 'outbound' as 'inbound' | 'outbound', summary: '' });
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const result = await getPatientProfile(patientId);
    if (result.ok) {
      setProfile(result.value);
      setError(null);
    } else {
      setProfile(null);
      setError(bilingual(language, 'تعذر تحميل ملف المريض.', 'Could not load the patient profile.'));
    }
    setLoading(false);
  }, [language, patientId]);

  useEffect(() => { void load(); }, [load]);

  if (loading) return <div className="py-5 flex items-center gap-2 text-sm text-neutral-500"><Loader2 className="w-4 h-4 animate-spin" />{bilingual(language, 'جارٍ تحميل ملف المريض...', 'Loading patient profile...')}</div>;
  if (!profile) return <p role="alert" className="text-sm text-red-700">{error}</p>;

  const patient = profile.patient;
  const age = ageFromDateOfBirth(patient.date_of_birth);
  const now = Date.now();
  const appointments = profile.appointments ?? [];
  const upcoming = appointments.filter((appointment) => appointment.status !== 'cancelled' && appointment.status !== 'completed' && appointment.starts_at && new Date(appointment.starts_at).getTime() >= now);
  const past = appointments.filter((appointment) => !upcoming.includes(appointment));
  const saveProfile = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true); setMessage(null); setError(null);
    const currentForm = event.currentTarget;
    const elements = currentForm.elements;
    const fullNameInput = elements.namedItem('fullName');
    const phoneInput = elements.namedItem('phone');
    const emailInput = elements.namedItem('email');
    const dobInput = elements.namedItem('dateOfBirth');
    const genderInput = elements.namedItem('gender');

    const fullName = (fullNameInput && 'value' in fullNameInput) ? String(fullNameInput.value).trim() : '';
    const phone = (phoneInput && 'value' in phoneInput) ? String(phoneInput.value).trim() : '';
    const email = (emailInput && 'value' in emailInput && emailInput.value) ? String(emailInput.value).trim() : null;
    const dateOfBirth = (dobInput && 'value' in dobInput && dobInput.value) ? String(dobInput.value).trim() : null;
    const gender = (genderInput && 'value' in genderInput && genderInput.value) ? (String(genderInput.value).trim() as 'male' | 'female' | 'other') : null;

    const result = await updatePatientProfile({
      patientId,
      fullName,
      phone,
      email,
      dateOfBirth,
      gender,
    });
    setSaving(false);
    if (!result.ok) {
      setError(bilingual(language, 'تعذر حفظ التعديلات. تحقق من البيانات.', 'Could not save changes. Check the entered values.'));
      return;
    }
    setMessage(bilingual(language, 'تم حفظ بيانات المريض.', 'Patient details saved.'));
    await load();
  };

  const saveNote = async () => {
    setError(null); setMessage(null);
    const result = await addPatientAdminNote(patientId, note);
    if (!result.ok) { setError(bilingual(language, 'تعذر حفظ الملاحظة.', 'Could not save the note.')); return; }
    setNote(''); setMessage(bilingual(language, 'تمت إضافة الملاحظة الإدارية.', 'Administrative note added.'));
    await load();
  };

  const saveContact = async () => {
    setError(null); setMessage(null);
    const result = await addPatientContactLog({ patientId, ...contact });
    if (!result.ok) { setError(bilingual(language, 'تعذر تسجيل التواصل.', 'Could not save the contact event.')); return; }
    setContact((current) => ({ ...current, summary: '' }));
    setMessage(bilingual(language, 'تم تسجيل التواصل.', 'Contact event recorded.'));
    await load();
  };

  const renderAppointments = (title: string, rows: typeof appointments) => (
    <section className="border border-neutral-200 rounded-xl p-4 space-y-2">
      <h5 className="font-semibold text-sm">{title} ({rows.length})</h5>
      {rows.length === 0 ? <p className="text-xs text-neutral-400">{bilingual(language, 'لا توجد مواعيد.', 'No appointments.')}</p> : (
        <ul className="space-y-2">
          {rows.map((appointment) => <li key={appointment.id} className="text-xs text-neutral-700 border-t border-neutral-100 pt-2">
            <strong>{appointment.appointment_date} · {formatSlotLabel(appointment.appointment_time, language)}</strong>
            <div>{language === 'ar' ? appointment.doctor_name_ar : appointment.doctor_name_en} · {appointment.status}</div>
            <div>{appointment.services.map((service) => language === 'ar' ? service.name_ar : service.name_en).join(bilingual(language, '، ', ', '))}</div>
            {/* Issue #86: the saved booking-time amounts only. The dedicated
                lines below carry the per-service snapshots and the visit total;
                legacy unpriced visits show the explicit unpriced state and are
                never re-quoted from today's catalog. Price display adds no
                clinical data to the patient record. */}
            <div data-testid="crm-visit-prices">
              {appointment.services.map((service) => `${language === 'ar' ? service.name_ar : service.name_en}: ${savedPriceEgpLabel(service.price_egp, language)}`)
                .join(bilingual(language, '، ', ', '))}
            </div>
            <div className="font-medium">
              {bilingual(language, 'الإجمالي المحفوظ عند الحجز', 'Total saved at booking')}:{' '}
              <span data-testid="crm-visit-total">{savedPriceEgpLabel(appointment.total_price_egp, language)}</span>
            </div>
            {appointment.total_price_egp == null && (
              <div className="text-neutral-500" data-testid="crm-visit-unpriced-note">
                {bilingual(
                  language,
                  'زيارة قبل تسجيل الأسعار — لا يُقدّر المبلغ من أسعار اليوم.',
                  'Saved before service pricing existed — never estimated from current prices.',
                )}
              </div>
            )}
            {appointment.booking_reference && <div>{bilingual(language, 'رقم الحجز', 'Booking ID')}: <code>{appointment.booking_reference}</code></div>}
          </li>)}
        </ul>
      )}
    </section>
  );

  return <section className="space-y-4" data-testid="patient-crm-profile">
    <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
      <span>{bilingual(language, 'الزيارات والخدمات والملاحظات الإدارية فقط؛ لا تُخزّن بيانات طبية هنا.', 'Visits, services, and administrative notes only; clinical records are not stored here.')}</span>
      {age !== null && <span className="rounded bg-neutral-100 px-2 py-1">{bilingual(language, `العمر ${age} سنة`, `Age ${age}`)}</span>}
    </div>

    {message && <p role="status" className="text-sm text-emerald-700">{message}</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

    <form onSubmit={(event) => void saveProfile(event)} className="border border-neutral-200 rounded-xl p-4 space-y-3" data-testid="patient-crm-edit-form">
      <h5 className="font-semibold text-sm">{bilingual(language, 'البيانات الشخصية', 'Patient details')}</h5>
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <label className="text-xs text-neutral-600">{bilingual(language, 'الاسم الكامل', 'Full name')}<input name="fullName" className="input-field mt-1" defaultValue={patient.full_name} required minLength={2} /></label>
        <label className="text-xs text-neutral-600">{bilingual(language, 'رقم الهاتف', 'Phone number')}<input name="phone" type="tel" className="input-field mt-1" defaultValue={patient.phone} required minLength={6} /></label>
        <label className="text-xs text-neutral-600">{bilingual(language, 'البريد الإلكتروني', 'E-mail')}<input name="email" type="email" className="input-field mt-1" defaultValue={patient.email ?? ''} /></label>
        <label className="text-xs text-neutral-600">{bilingual(language, 'تاريخ الميلاد (اختياري)', 'Date of birth (optional)')}<input name="dateOfBirth" type="date" className="input-field mt-1" max={new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date())} defaultValue={patient.date_of_birth ?? ''} /></label>
        <label className="text-xs text-neutral-600">{bilingual(language, 'النوع (اختياري)', 'Gender (optional)')}<select name="gender" className="input-field mt-1" defaultValue={patient.gender ?? ''}><option value="">{bilingual(language, 'غير محدد', 'Not specified')}</option><option value="female">{bilingual(language, 'أنثى', 'Female')}</option><option value="male">{bilingual(language, 'ذكر', 'Male')}</option><option value="other">{bilingual(language, 'آخر', 'Other')}</option></select></label>
      </div>
      <button className="btn-primary text-xs" type="submit" disabled={saving}>{saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}{bilingual(language, 'حفظ البيانات', 'Save details')}</button>
    </form>

    <div className="grid lg:grid-cols-2 gap-4">
      {renderAppointments(bilingual(language, 'المواعيد القادمة', 'Upcoming appointments'), upcoming)}
      {renderAppointments(bilingual(language, 'الزيارات والمواعيد السابقة', 'Past visits and appointments'), past)}
    </div>

    <div className="grid lg:grid-cols-2 gap-4">
      <section className="border border-neutral-200 rounded-xl p-4 space-y-3">
        <h5 className="font-semibold text-sm">{bilingual(language, 'ملاحظات إدارية', 'Administrative notes')}</h5>
        <label className="block text-xs text-neutral-600">{bilingual(language, 'ملاحظة غير طبية', 'Non-clinical note')}<textarea className="input-field mt-1" maxLength={2000} rows={3} value={note} onChange={(event) => setNote(event.target.value)} /></label>
        <button type="button" className="btn-outline text-xs" disabled={!note.trim()} onClick={() => void saveNote()}>{bilingual(language, 'إضافة ملاحظة', 'Add note')}</button>
        <ul className="space-y-2">{profile.notes.map((item) => <li key={item.id} className="border-t border-neutral-100 pt-2 text-xs"><p className="whitespace-pre-wrap">{item.note}</p><p className="mt-1 text-neutral-500">{item.staff_name} · {dateTimeLabel(item.created_at, language)}</p></li>)}</ul>
      </section>

      <section className="border border-neutral-200 rounded-xl p-4 space-y-3">
        <h5 className="font-semibold text-sm">{bilingual(language, 'سجل التواصل', 'Contact log')}</h5>
        <div className="grid sm:grid-cols-2 gap-2">
          <label className="text-xs text-neutral-600">{bilingual(language, 'القناة', 'Channel')}<select className="input-field mt-1" value={contact.channel} onChange={(event) => setContact({ ...contact, channel: event.target.value })}><option value="phone">{bilingual(language, 'هاتف', 'Phone')}</option><option value="whatsapp">WhatsApp</option><option value="email">{bilingual(language, 'بريد إلكتروني', 'E-mail')}</option><option value="in_person">{bilingual(language, 'حضوري', 'In person')}</option><option value="sms">SMS</option><option value="other">{bilingual(language, 'أخرى', 'Other')}</option></select></label>
          <label className="text-xs text-neutral-600">{bilingual(language, 'الاتجاه', 'Direction')}<select className="input-field mt-1" value={contact.direction} onChange={(event) => setContact({ ...contact, direction: event.target.value as 'inbound' | 'outbound' })}><option value="outbound">{bilingual(language, 'صادر من العيادة', 'Outbound')}</option><option value="inbound">{bilingual(language, 'وارد من المريض', 'Inbound')}</option></select></label>
        </div>
        <label className="block text-xs text-neutral-600">{bilingual(language, 'ملخص إداري مختصر', 'Brief administrative summary')}<textarea className="input-field mt-1" maxLength={1000} rows={2} value={contact.summary} onChange={(event) => setContact({ ...contact, summary: event.target.value })} /></label>
        <button type="button" className="btn-outline text-xs" disabled={!contact.summary.trim()} onClick={() => void saveContact()}>{bilingual(language, 'تسجيل التواصل', 'Log contact')}</button>
        <ul className="space-y-2">{profile.contact_logs.map((item) => <li key={item.id} className="border-t border-neutral-100 pt-2 text-xs"><p>{item.summary}</p><p className="mt-1 text-neutral-500">{item.staff_name} · {bilingual(language, item.direction === 'outbound' ? 'صادر' : 'وارد', item.direction)} · {item.channel} · {dateTimeLabel(item.contact_time, language)}</p></li>)}</ul>
      </section>
    </div>
  </section>;
}
