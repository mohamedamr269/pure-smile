import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Calendar,
  Clock,
  UserCheck,
  Stethoscope,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Loader2,
  LogOut,
  Plus,
  Trash2,
  Phone,
  ShieldCheck,
  KeyRound,
  Search,
  UserPlus,
  ChevronDown,
  Pencil,
  Eye,
  DollarSign,
  ClipboardList,
  Activity,
  LayoutDashboard,
  Star,
} from 'lucide-react';
import { supabase, isDemoMode } from '../lib/supabase';
import { useLanguage, bilingual } from '../lib/language-context';
import PageHero from '../components/PageHero';
import { formatSlotLabel } from '../lib/onlineBooking';
import StaffAppointmentWorkflow, { type StaffAppointment } from '../components/StaffAppointmentWorkflow';
import StaffAppointmentDetail from '../components/StaffAppointmentDetail';
import AdminFinancePanel from '../components/AdminFinancePanel';
import StaffPatientCrmPanel from '../components/StaffPatientCrmPanel';
import StaffReceptionDashboard from '../components/StaffReceptionDashboard';
import StaffFeedbackDashboard from '../components/StaffFeedbackDashboard';
import StaffDepositReviewPanel from '../components/StaffDepositReviewPanel';
import StaffWaitlistPanel from '../components/StaffWaitlistPanel';
import AdminAnalyticsPanel from '../components/AdminAnalyticsPanel';
import PatientRecordMatchCandidates from '../components/PatientRecordMatchCandidates';
import StaffVoiceCopilot from '../components/StaffVoiceCopilot';
import { usePatientRecordMatches } from '../hooks/usePatientRecordMatches';
import {
  cairoToday,
  categorizeAppointments,
  clampRosterPage,
  createPatientRecord,
  emailsMatch,
  fetchStaffRoster,
  linkAppointmentToPatient,
  mergePatientRecords,
  phonesMatch,
  resolveCandidateReview,
  rosterTotalPages,
  staffCancelAppointment,
  STAFF_ROSTER_PAGE_SIZE,
  type PatientRecord,
  type PatientCandidateReview,
  type StaffRosterFilters,
  type StaffRosterRow,
} from '../lib/onlineBooking';

type StaffRole = 'receptionist' | 'administrator';

type StaffMember = {
  user_id: string;
  display_name: string;
  is_active: boolean;
  role: StaffRole;
};

type DoctorRow = {
  slug: string;
  name_ar: string;
  name_en: string;
  specialty_ar: string;
  specialty_en: string;
  bio_ar?: string;
  bio_en?: string;
  years_experience?: number | null;
  image_url?: string | null;
  is_active: boolean;
  created_at?: string;
};

type ServiceRow = {
  slug: string;
  name_ar: string;
  name_en: string;
  duration_minutes: number | null;
  buffer_minutes: number | null;
  is_active: boolean;
  price_egp?: number | null;
  deposit_percentage?: number | null;
};

type ClinicPaymentSettings = {
  payment_method_name: string;
  payment_method_account: string;
  payment_instructions_ar: string;
  payment_instructions_en: string;
};

const emptyClinicPaymentSettings: ClinicPaymentSettings = {
  payment_method_name: '',
  payment_method_account: '',
  payment_instructions_ar: '',
  payment_instructions_en: '',
};

type WeeklyHourRow = {
  id: string;
  doctor_slug: string;
  weekday: number;
  starts_at_local: string;
  ends_at_local: string;
};

type ScheduleExceptionRow = {
  id: string;
  doctor_slug: string;
  exception_date: string;
  kind: 'closed' | 'hours';
  starts_at_local: string | null;
  ends_at_local: string | null;
  reason_ar: string;
  reason_en: string;
};

type ScheduleExceptionImpactItem = {
  id: string;
  booking_reference: string | null;
  full_name: string;
  status: 'pending' | 'confirmed' | 'reschedule_required';
  starts_at: string;
  ends_at: string;
  services: Array<{ service: string; duration_minutes: number | null; buffer_minutes: number | null }>;
};

type ScheduleExceptionPreview = {
  id: string;
  expires_at: string;
  doctor: string;
  exception_date: string;
  kind: 'closed' | 'hours';
  starts_at_local: string | null;
  ends_at_local: string | null;
  reason_ar: string;
  reason_en: string;
  affected: ScheduleExceptionImpactItem[];
};

type AppointmentRow = {
  id: string;
  doctor: string;
  service: string;
  appointment_date: string;
  appointment_time: string;
  starts_at: string | null;
  duration_minutes: number | null;
  buffer_minutes: number | null;
  full_name: string;
  phone: string;
  email: string | null;
  notes: string | null;
  status: 'pending' | 'confirmed' | 'reschedule_required' | 'cancelled' | 'completed';
  needs_reconciliation: boolean;
  created_at: string;
  patient_record_id?: string | null;
  /** Readable booking reference (issue #26). */
  booking_reference?: string | null;
};

type PatientReviewRow = PatientCandidateReview & { candidate?: PatientRecord | null };

const WEEKDAYS = [
  { val: 0, ar: 'الأحد', en: 'Sunday' },
  { val: 1, ar: 'الإثنين', en: 'Monday' },
  { val: 2, ar: 'الثلاثاء', en: 'Tuesday' },
  { val: 3, ar: 'الأربعاء', en: 'Wednesday' },
  { val: 4, ar: 'الخميس', en: 'Thursday' },
  { val: 5, ar: 'الجمعة', en: 'Friday' },
  { val: 6, ar: 'السبت', en: 'Saturday' },
];

export default function Staff() {
  const { language } = useLanguage();
  const english = language === 'en';

  const [authChecking, setAuthChecking] = useState(true);
  const [sessionUser, setSessionUser] = useState<string | null>(null);
  const [isStaffAuthorized, setIsStaffAuthorized] = useState(false);
  const [staffInfo, setStaffInfo] = useState<StaffMember | null>(null);
  // Role boundaries are server-authoritative: the role comes from the
  // operator-provisioned staff_members row (RLS read-your-own-row), never
  // from client state, and the row is not writable by the owner either.
  const isAdmin = staffInfo?.role === 'administrator';

  // Sign-in form state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // Tab navigation
  const [currentTab, setCurrentTab] = useState<'dashboard' | 'feedback' | 'appointments' | 'patients' | 'waitlist' | 'doctors' | 'weekly' | 'exceptions' | 'services' | 'finance' | 'analytics'>('appointments');

  // Shared clinic state
  const [doctors, setDoctors] = useState<DoctorRow[]>([]);
  const [services, setServices] = useState<ServiceRow[]>([]);
  const [clinicPaymentSettings, setClinicPaymentSettings] = useState<ClinicPaymentSettings>(emptyClinicPaymentSettings);
  const [savingClinicPaymentSettings, setSavingClinicPaymentSettings] = useState(false);
  const [doctorServices, setDoctorServices] = useState<{ doctor_slug: string; service_slug: string; price_egp?: number | null }[]>([]);

  // Appointment roster (issue #28): server-filtered, sorted, and paged; the
  // date window defaults to today in Africa/Cairo. No full history is
  // fetched to the browser.
  const [roster, setRoster] = useState<{ rows: StaffRosterRow[]; total: number }>({ rows: [], total: 0 });
  const [rosterFilters, setRosterFilters] = useState<StaffRosterFilters & { page: number }>(() => ({
    dateFrom: cairoToday(),
    dateTo: cairoToday(),
    allDates: false,
    doctor: '',
    status: 'all',
    query: '',
    sort: 'newest',
    page: 0,
  }));
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [rosterDetail, setRosterDetail] = useState<StaffRosterRow | null>(null);
  const [rosterBusy, setRosterBusy] = useState(false);
  const rosterRequest = useRef(0);
  const [recordQuery, setRecordQuery] = useState('');
  const [patientMatches, setPatientMatches] = useState<PatientRecord[]>([]);
  const [selectedPatient, setSelectedPatient] = useState<PatientRecord | null>(null);
  const [patientAppointments, setPatientAppointments] = useState<AppointmentRow[]>([]);
  const [patientReviews, setPatientReviews] = useState<PatientReviewRow[]>([]);
  const [patientSearchLoading, setPatientSearchLoading] = useState(false);
  const patientSearchRequest = useRef(0);
  const [newPatientName, setNewPatientName] = useState('');
  const [newPatientPhone, setNewPatientPhone] = useState('');
  const [newPatientEmail, setNewPatientEmail] = useState('');
  const [newPatientFallbackMatches, setNewPatientFallbackMatches] = useState<PatientRecord[]>([]);
  const fetchedNewPatientMatches = usePatientRecordMatches(newPatientName, newPatientPhone, true, newPatientEmail);
  const newPatientMatches = [...new Map([...newPatientFallbackMatches, ...fetchedNewPatientMatches].map((record) => [record.id, record])).values()];
  const newPatientContactMatches = newPatientMatches.filter((record) => phonesMatch(record.phone, newPatientPhone) || emailsMatch(record.email, newPatientEmail));
  useEffect(() => {
    setNewPatientFallbackMatches([]);
  }, [newPatientName, newPatientPhone, newPatientEmail]);
  const [loadingData, setLoadingData] = useState(false);
  const [appointmentWorkflow, setAppointmentWorkflow] = useState<StaffAppointment | null | false>(false);

  // Selected doctor for hours/exceptions
  const [selectedDoctorSlug, setSelectedDoctorSlug] = useState<string>('');
  const [weeklyHours, setWeeklyHours] = useState<WeeklyHourRow[]>([]);
  const [exceptions, setExceptions] = useState<ScheduleExceptionRow[]>([]);
  const [scheduleExceptionPreview, setScheduleExceptionPreview] = useState<ScheduleExceptionPreview | null>(null);
  const [scheduleExceptionBusy, setScheduleExceptionBusy] = useState(false);

  // Add weekly hours form
  const [newWeekday, setNewWeekday] = useState<number>(0);
  const [newStartsAt, setNewStartsAt] = useState('09:00');
  const [newEndsAt, setNewEndsAt] = useState('17:00');

  // Add exception form
  const [newExDate, setNewExDate] = useState('');
  const [newExKind, setNewExKind] = useState<'closed' | 'hours'>('closed');
  const [newExStartsAt, setNewExStartsAt] = useState('10:00');
  const [newExEndsAt, setNewExEndsAt] = useState('14:00');
  const [newExReasonAr, setNewExReasonAr] = useState('');
  const [newExReasonEn, setNewExReasonEn] = useState('');

  // Add doctor form
  const [newDocSlug, setNewDocSlug] = useState('');
  const [newDocNameAr, setNewDocNameAr] = useState('');
  const [newDocNameEn, setNewDocNameEn] = useState('');
  const [newDocSpecialtyAr, setNewDocSpecialtyAr] = useState('');
  const [newDocSpecialtyEn, setNewDocSpecialtyEn] = useState('');
  const [newDocBioAr, setNewDocBioAr] = useState('');
  const [newDocBioEn, setNewDocBioEn] = useState('');
  const [newDocExp, setNewDocExp] = useState<string | number>('');
  const [newDocImage, setNewDocImage] = useState('');

  // Edit doctor form
  const [editingDoctorSlug, setEditingDoctorSlug] = useState<string | null>(null);
  const [editDocNameAr, setEditDocNameAr] = useState('');
  const [editDocNameEn, setEditDocNameEn] = useState('');
  const [editDocSpecialtyAr, setEditDocSpecialtyAr] = useState('');
  const [editDocSpecialtyEn, setEditDocSpecialtyEn] = useState('');
  const [editDocBioAr, setEditDocBioAr] = useState('');
  const [editDocBioEn, setEditDocBioEn] = useState('');
  const [editDocExp, setEditDocExp] = useState<string | number>('');
  const [editDocImage, setEditDocImage] = useState('');

  // Status message
  const [bannerMessage, setBannerMessage] = useState<{ type: 'success' | 'error'; text: string; appointmentId?: string | null; bookingReference?: string | null } | null>(null);

  // Manual data refresh (the reload logic lives in the effect below).
  const [refreshTick, setRefreshTick] = useState(0);
  const refreshDashboard = useCallback(() => setRefreshTick((t) => t + 1), []);

  // Check auth & staff role
  const checkStaffStatus = useCallback(async () => {
    if (isDemoMode || !supabase) {
      setAuthChecking(false);
      return;
    }

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const user = sessionData?.session?.user;
      if (!user) {
        setSessionUser(null);
        setIsStaffAuthorized(false);
        setStaffInfo(null);
        setAuthChecking(false);
        return;
      }

      setSessionUser(user.email || user.id);

      // Verify staff role in staff_members
      const { data: staffData, error: staffError } = await supabase
        .from('staff_members')
        .select('*')
        .eq('user_id', user.id)
        .eq('is_active', true)
        .maybeSingle();

      if (staffError || !staffData) {
        setIsStaffAuthorized(false);
        setStaffInfo(null);
      } else {
        setIsStaffAuthorized(true);
        setStaffInfo(staffData);
      }
    } catch (e) {
      console.error('Staff auth check error:', e);
      setIsStaffAuthorized(false);
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    checkStaffStatus();
  }, [checkStaffStatus]);

  // Load clinic data once staff authorized. The ADMINISTRATOR administers
  // doctors, services, and schedules; the RECEPTIONIST works the shared
  // patient/appointment workflow only (admin-only tables are additionally
  // invisible server-side via RLS — hiding them here is not the boundary).
  // The roster itself never loads its full history here: it is fetched as
  // bounded server pages by the dedicated roster effect below.
  useEffect(() => {
    if (!isStaffAuthorized) return;

    let cancelled = false;
    const load = async () => {
      if (!supabase) return;
      setLoadingData(true);
      try {
        if (isAdmin) {
          const [docRes, srvRes, dsRes, whRes, exRes, paymentSettingsRes] = await Promise.all([
            supabase.from('doctors').select('*').order('name_en'),
            supabase.from('services').select('*').order('name_en'),
            supabase.from('doctor_services').select('*'),
            supabase.from('doctor_weekly_hours').select('*').order('weekday'),
            supabase.from('schedule_exceptions').select('*').order('exception_date', { ascending: false }),
            supabase.rpc('admin_get_clinic_payment_settings'),
          ]);
          if (cancelled) return;
          if (docRes.data) {
            setDoctors(docRes.data);
            setSelectedDoctorSlug((prev) => prev || docRes.data[0]?.slug || '');
          }
          if (srvRes.data) setServices(srvRes.data);
          if (!paymentSettingsRes.error && paymentSettingsRes.data?.ok && paymentSettingsRes.data.settings) {
            const settings = paymentSettingsRes.data.settings;
            setClinicPaymentSettings({
              payment_method_name: settings.payment_method_name ?? '',
              payment_method_account: settings.payment_method_account ?? '',
              payment_instructions_ar: settings.payment_instructions_ar ?? '',
              payment_instructions_en: settings.payment_instructions_en ?? '',
            });
          }
          if (dsRes.data) setDoctorServices(dsRes.data);
          if (whRes.data) setWeeklyHours(whRes.data);
          if (exRes.data) setExceptions(exRes.data);
          return;
        }

        // Receptionists only need the doctor list for the roster's doctor
        // filter; active profiles are publicly readable via RLS, so the
        // filter options stay within the same read boundary as the patient
        // booking catalog.
        const docRes = await supabase
          .from('doctors')
          .select('slug, name_ar, name_en, specialty_ar, specialty_en, is_active')
          .eq('is_active', true)
          .order('name_en');
        if (cancelled) return;
        if (docRes.data) setDoctors(docRes.data);
      } catch (e) {
        console.error('Error loading dashboard data:', e);
        setBannerMessage({
          type: 'error',
          text: bilingual(language, 'حدث خطأ أثناء تحميل بيانات لوحة التحكم.', 'Failed to load dashboard data.'),
        });
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [isStaffAuthorized, isAdmin, language, refreshTick]);

  // ---------------- Appointment roster (issue #28) -------------------------
  // One shared server-side seam for both staff roles: Cairo-default date
  // window, date range, doctor, status, and the live partial search all
  // combine server-side; results come back as bounded pages with the exact
  // filtered total. Debounced so live typing does not hammer the database.
  const loadRoster = useCallback(async (filters: StaffRosterFilters & { page: number }) => {
    if (!supabase || !isStaffAuthorized) return;
    const requestId = ++rosterRequest.current;
    setRosterLoading(true);
    try {
      const page = await fetchStaffRoster(filters, filters.page, STAFF_ROSTER_PAGE_SIZE);
      if (requestId !== rosterRequest.current) return;
      if (!page.ok) {
        setRosterError(
          page.code === 'forbidden'
            ? bilingual(language, 'غير مصرح لك برؤية قائمة المواعيد.', 'You are not authorized to view the appointment roster.')
            : bilingual(language, 'تعذر تحميل قائمة المواعيد.', 'Failed to load the appointment roster.'),
        );
        return;
      }
      // Snapping back into the valid page range keeps the pager honest when
      // filters shrink the result grid between fetches.
      const clampedPage = clampRosterPage(filters.page, page.total, STAFF_ROSTER_PAGE_SIZE);
      if (clampedPage !== filters.page) {
        if (requestId !== rosterRequest.current) return;
        setRosterFilters((prev) => ({ ...prev, page: clampedPage }));
        return;
      }
      setRosterError(null);
      setRoster({ rows: page.rows, total: page.total });
    } catch (e) {
      console.error('Error loading appointment roster:', e);
      if (requestId !== rosterRequest.current) return;
      setRosterError(bilingual(language, 'تعذر تحميل قائمة المواعيد.', 'Failed to load the appointment roster.'));
    } finally {
      if (requestId === rosterRequest.current) setRosterLoading(false);
    }
  }, [isStaffAuthorized, language]);

  useEffect(() => {
    if (!isStaffAuthorized) return;
    const timer = window.setTimeout(() => void loadRoster(rosterFilters), 250);
    return () => {
      window.clearTimeout(timer);
      rosterRequest.current += 1;
    };
  }, [isStaffAuthorized, loadRoster, rosterFilters, refreshTick]);

  /** Merges filter changes and (unless the page is given) resets to page 0. */
  const patchRosterFilters = useCallback(
    (patch: Partial<StaffRosterFilters> & { page?: number }) => {
      setRosterFilters((prev) => ({ ...prev, ...patch, page: patch.page ?? 0 }));
    },
    [],
  );

  const shiftRosterPage = useCallback((delta: -1 | 1) => {
    setRosterFilters((prev) => ({ ...prev, page: Math.max(0, prev.page + delta) }));
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setLoginLoading(true);
    setLoginError(null);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: loginEmail,
        password: loginPassword,
      });
      if (error) throw error;
      if (data.session) {
        await checkStaffStatus();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Login failed';
      setLoginError(msg);
    } finally {
      setLoginLoading(false);
    }
  };

  const handleSignOut = async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
    setIsStaffAuthorized(false);
    setSessionUser(null);
    setStaffInfo(null);
  };

  const searchPatientRecords = useCallback(async (query = recordQuery) => {
    const requestId = ++patientSearchRequest.current;
    if (!supabase || !isStaffAuthorized) return;
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      setPatientMatches([]);
      setPatientSearchLoading(false);
      return;
    }
    setPatientSearchLoading(true);
    try {
      const { data, error } = await supabase.rpc('search_patient_records', { p_query: normalizedQuery });
      if (error) throw error;
      if (requestId !== patientSearchRequest.current) return;
      setPatientMatches((data ?? []) as PatientRecord[]);
    } catch (err) {
      if (requestId !== patientSearchRequest.current) return;
      console.error('Patient record search failed:', err);
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر البحث في سجلات المرضى.', 'Patient record search failed.') });
    } finally {
      if (requestId === patientSearchRequest.current) setPatientSearchLoading(false);
    }
  }, [recordQuery, isStaffAuthorized, language]);

  useEffect(() => {
    if (!isStaffAuthorized) return;
    const query = recordQuery.trim();
    if (!query) {
      void searchPatientRecords('');
      return;
    }
    const timer = window.setTimeout(() => void searchPatientRecords(query), 250);
    return () => {
      window.clearTimeout(timer);
      patientSearchRequest.current += 1;
    };
  }, [isStaffAuthorized, recordQuery, searchPatientRecords]);

  const openPatientRecord = async (record: PatientRecord) => {
    if (!supabase) return;
    setSelectedPatient(record);
    setPatientReviews([]);
    const [appointmentsResult, unlinkedAppointmentsResult, reviewsResult] = await Promise.all([
      supabase.from('appointments').select('*').eq('patient_record_id', record.id).order('starts_at', { ascending: false, nullsFirst: false }),
      supabase.rpc('find_unlinked_patient_appointments', { p_patient_record_id: record.id }),
      supabase.from('patient_candidate_reviews').select('*').eq('patient_record_id', record.id).eq('status', 'pending'),
    ]);
    if (appointmentsResult.error || unlinkedAppointmentsResult.error || reviewsResult.error) {
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر تحميل سجل المريض.', 'Patient record could not be loaded.') });
      return;
    }
    setPatientAppointments([
      ...(appointmentsResult.data ?? []),
      ...(unlinkedAppointmentsResult.data ?? []),
    ] as AppointmentRow[]);
    const reviewRows = (reviewsResult.data ?? []) as PatientCandidateReview[];
    const candidateIds = [...new Set(reviewRows.map((review) => review.candidate_patient_record_id))];
    const candidatesResult = candidateIds.length
      ? await supabase.from('patient_records').select('*').in('id', candidateIds)
      : { data: [], error: null };
    if (candidatesResult.error) {
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر تحميل المرشحين للمراجعة.', 'Candidate matches could not be loaded.') });
      return;
    }
    const candidateById = new Map((candidatesResult.data ?? []).map((candidate) => [candidate.id, candidate as PatientRecord]));
    setPatientReviews(reviewRows.map((review) => ({ ...review, candidate: candidateById.get(review.candidate_patient_record_id) ?? null })));
  };

  const addPatientRecord = async () => {
    const result = await createPatientRecord({ fullName: newPatientName, phone: newPatientPhone, email: newPatientEmail });
    if (result.code === 'duplicate_contact' && result.matches?.length) {
      setNewPatientFallbackMatches(result.matches);
      setBannerMessage({ type: 'error', text: bilingual(language, 'رقم الهاتف أو البريد الإلكتروني مسجل بالفعل. اختر سجلًا موجودًا بدل إنشاء سجل جديد.', 'This phone number or email is already registered. Select an existing record instead of creating another.') });
      return;
    }
    if (result.code === 'existing_match' && result.record) {
      setNewPatientFallbackMatches([result.record]);
      setBannerMessage({
        type: 'error',
        text: bilingual(language, 'يوجد سجل مطابق. اختره صراحةً من القائمة بدل إنشاء سجل مكرر.', 'A matching patient record exists. Select it from the list instead of creating a duplicate.'),
      });
      return;
    }
    if (!result.ok || !result.record) {
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر إنشاء سجل المريض. تحقق من الاسم والهاتف والبريد.', 'Could not create the patient record. Check the name, phone, and email.') });
      return;
    }
    setNewPatientName('');
    setNewPatientPhone('');
    setNewPatientEmail('');
    setNewPatientFallbackMatches([]);
    await openPatientRecord(result.record);
    setBannerMessage({ type: 'success', text: bilingual(language, 'تم إنشاء سجل المريض.', 'Patient record created.') });
  };

  const linkLegacyAppointment = async (appointmentId: string) => {
    if (!supabase || !selectedPatient) return;
    const result = await linkAppointmentToPatient(appointmentId, selectedPatient.id);
    if (!result.ok) {
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر ربط الموعد بالسجل.', 'Could not link the appointment to this record.') });
      return;
    }
    await openPatientRecord(selectedPatient);
    refreshDashboard();
  };

  const decidePatientReview = async (review: PatientReviewRow, resolution: 'confirmed_match' | 'dismissed_different') => {
    const result = resolution === 'confirmed_match' && selectedPatient && review.candidate
      ? await mergePatientRecords(selectedPatient.id, review.candidate.id)
      : await resolveCandidateReview(review.id, resolution);
    if (!result.ok) {
      setBannerMessage({ type: 'error', text: bilingual(language, 'تعذر حفظ قرار المراجعة.', 'Could not save the review decision.') });
      return;
    }
    if (selectedPatient) {
      await openPatientRecord(selectedPatient);
    }
    refreshDashboard();
  };

  // Appointment Status Update
  const updateAppointmentStatus = async (id: string, newStatus: 'confirmed' | 'cancelled' | 'completed') => {
    if (!supabase) return;
    setRosterBusy(true);
    try {
      if (newStatus === 'cancelled') {
        const result = await staffCancelAppointment(id);
        if (!result.ok) throw new Error(result.code ?? 'cancel_failed');
      } else {
        const { error } = await supabase.from('appointments').update({ status: newStatus }).eq('id', id);
        if (error) throw error;
      }
      setRoster((prev) => ({
        total: prev.total,
        rows: prev.rows.map((a) => (a.id === id ? { ...a, status: newStatus } : a)),
      }));
      setRosterDetail((prev) => (prev && prev.id === id ? { ...prev, status: newStatus } : prev));
      setBannerMessage({
        type: 'success',
        text: newStatus === 'cancelled'
          ? bilingual(language, 'تم إلغاء الموعد. تواصل مع المريض يدويًا لإبلاغه.', 'Appointment cancelled. Contact the patient manually.')
          : bilingual(language, `تم تحديث حالة الموعد إلى ${newStatus}.`, `Appointment updated to ${newStatus}.`),
      });
      refreshDashboard();
    } catch (err) {
      console.error('Update appointment status error:', err);
      setBannerMessage({
        type: 'error',
        text: bilingual(language, 'فشل تحديث حالة الموعد.', 'Failed to update appointment status.'),
      });
    } finally {
      setRosterBusy(false);
    }
  };

  // Doctor Profile Actions (administrator only)
  const handleCreateDoctor = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!supabase) return;
    const slug = newDocSlug.trim().toLowerCase();
    const nameAr = newDocNameAr.trim();
    const nameEn = newDocNameEn.trim();
    const specialtyAr = newDocSpecialtyAr.trim();
    const specialtyEn = newDocSpecialtyEn.trim();

    if (!slug || !nameAr || !nameEn || !specialtyAr || !specialtyEn) {
      setBannerMessage({
        type: 'error',
        text: bilingual(
          language,
          'يرجى ملء جميع الحقول الإلزامية (المعرف، الاسم، والتخصص بالعربية والإنجليزية).',
          'Please fill all required fields (slug, names, and specialties in both languages).',
        ),
      });
      return;
    }

    try {
      const expNum = newDocExp === '' ? null : parseInt(String(newDocExp), 10);
      const { data, error } = await supabase
        .from('doctors')
        .insert({
          slug,
          name_ar: nameAr,
          name_en: nameEn,
          specialty_ar: specialtyAr,
          specialty_en: specialtyEn,
          bio_ar: newDocBioAr.trim(),
          bio_en: newDocBioEn.trim(),
          years_experience: isNaN(expNum as number) ? null : expNum,
          image_url: newDocImage.trim() || null,
          is_active: true,
        })
        .select()
        .single();

      if (error) throw error;
      if (data) {
        setDoctors((prev) => [...prev, data]);
        setSelectedDoctorSlug((prev) => prev || data.slug);
      }
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تمت إضافة الطبيب بنجاح.', 'Doctor profile created successfully.'),
      });
      setNewDocSlug('');
      setNewDocNameAr('');
      setNewDocNameEn('');
      setNewDocSpecialtyAr('');
      setNewDocSpecialtyEn('');
      setNewDocBioAr('');
      setNewDocBioEn('');
      setNewDocExp('');
      setNewDocImage('');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error creating doctor profile';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  const startEditDoctor = (d: DoctorRow) => {
    setEditingDoctorSlug(d.slug);
    setEditDocNameAr(d.name_ar);
    setEditDocNameEn(d.name_en);
    setEditDocSpecialtyAr(d.specialty_ar || '');
    setEditDocSpecialtyEn(d.specialty_en || '');
    setEditDocBioAr(d.bio_ar || '');
    setEditDocBioEn(d.bio_en || '');
    setEditDocExp(d.years_experience ?? '');
    setEditDocImage(d.image_url || '');
  };

  const cancelEditDoctor = () => {
    setEditingDoctorSlug(null);
  };

  const handleSaveDoctorEdit = async (slug: string) => {
    if (!supabase) return;
    const nameAr = editDocNameAr.trim();
    const nameEn = editDocNameEn.trim();
    const specialtyAr = editDocSpecialtyAr.trim();
    const specialtyEn = editDocSpecialtyEn.trim();

    if (!nameAr || !nameEn || !specialtyAr || !specialtyEn) {
      setBannerMessage({
        type: 'error',
        text: bilingual(
          language,
          'يرجى ملء الاسم والتخصص بالعربية والإنجليزية.',
          'Please fill name and specialty in both languages.',
        ),
      });
      return;
    }

    try {
      const expNum = editDocExp === '' ? null : parseInt(String(editDocExp), 10);
      const { data, error } = await supabase
        .from('doctors')
        .update({
          name_ar: nameAr,
          name_en: nameEn,
          specialty_ar: specialtyAr,
          specialty_en: specialtyEn,
          bio_ar: editDocBioAr.trim(),
          bio_en: editDocBioEn.trim(),
          years_experience: isNaN(expNum as number) ? null : expNum,
          image_url: editDocImage.trim() || null,
        })
        .eq('slug', slug)
        .select()
        .single();

      if (error) throw error;
      if (data) {
        setDoctors((prev) => prev.map((d) => (d.slug === slug ? data : d)));
      }
      setEditingDoctorSlug(null);
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تم حفظ تعديلات الطبيب بنجاح.', 'Doctor profile updated successfully.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error updating doctor profile';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  const handleToggleDoctorActive = async (doctor: DoctorRow) => {
    if (!supabase) return;
    const nextActive = !doctor.is_active;
    try {
      const { data, error } = await supabase
        .from('doctors')
        .update({ is_active: nextActive })
        .eq('slug', doctor.slug)
        .select()
        .single();
      if (error) throw error;
      if (data) {
        setDoctors((prev) => prev.map((d) => (d.slug === doctor.slug ? { ...d, ...data } : d)));
      }
      setBannerMessage({
        type: 'success',
        text: nextActive
          ? bilingual(language, `تم تفعيل حساب الطبيب: ${doctor.name_ar}`, `Doctor profile activated: ${doctor.name_en}`)
          : bilingual(
              language,
              `تم تعطيل حساب الطبيب: ${doctor.name_ar}. لن يتاح لحجوزات جديدة.`,
              `Doctor profile deactivated: ${doctor.name_en}. Unavailable for new bookings.`,
            ),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error updating doctor status';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  // Weekly Hours Actions
  const handleAddWeeklyHour = async () => {
    if (!supabase || !selectedDoctorSlug) return;
    try {
      const { data, error } = await supabase
        .from('doctor_weekly_hours')
        .insert({
          doctor_slug: selectedDoctorSlug,
          weekday: newWeekday,
          starts_at_local: newStartsAt,
          ends_at_local: newEndsAt,
        })
        .select()
        .single();
      if (error) throw error;
      if (data) setWeeklyHours((prev) => [...prev, data]);
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تمت إضافة ساعات العمل بنجاح.', 'Weekly hours added successfully.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error adding weekly hours';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  const handleDeleteWeeklyHour = async (id: string) => {
    if (!supabase) return;
    try {
      const { error } = await supabase.from('doctor_weekly_hours').delete().eq('id', id);
      if (error) throw error;
      setWeeklyHours((prev) => prev.filter((h) => h.id !== id));
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تم حذف ساعات العمل.', 'Weekly hours deleted.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error deleting weekly hours';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  // Schedule Exception Actions
  const handleAddException = async () => {
    if (!supabase || !selectedDoctorSlug || !newExDate) return;
    setScheduleExceptionBusy(true);
    try {
      const { data, error } = await supabase.rpc('admin_prepare_schedule_exception', {
        p_doctor: selectedDoctorSlug,
        p_date: newExDate,
        p_patch: {
          kind: newExKind,
          starts_at_local: newExKind === 'hours' ? newExStartsAt : null,
          ends_at_local: newExKind === 'hours' ? newExEndsAt : null,
          reason_ar: newExReasonAr,
          reason_en: newExReasonEn,
        },
      });
      if (error) throw error;
      if (!data?.ok || typeof data.preview_id !== 'string' || !Array.isArray(data.affected)) {
        throw new Error(data?.code || 'preview_failed');
      }
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'راجع الحجوزات المتأثرة ثم أكّد حفظ الاستثناء.', 'Review affected appointments, then confirm the exception.'),
      });
      setScheduleExceptionPreview({
        id: data.preview_id,
        expires_at: data.expires_at,
        doctor: selectedDoctorSlug,
        exception_date: newExDate,
        kind: newExKind,
        starts_at_local: newExKind === 'hours' ? newExStartsAt : null,
        ends_at_local: newExKind === 'hours' ? newExEndsAt : null,
        reason_ar: newExReasonAr,
        reason_en: newExReasonEn,
        affected: data.affected,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error adding exception';
      setBannerMessage({ type: 'error', text: msg });
    } finally {
      setScheduleExceptionBusy(false);
    }
  };

  const handleConfirmExceptionPreview = async () => {
    if (!supabase || !scheduleExceptionPreview) return;
    setScheduleExceptionBusy(true);
    try {
      const { data, error } = await supabase.rpc('admin_confirm_schedule_exception', {
        p_doctor: scheduleExceptionPreview.doctor,
        p_date: scheduleExceptionPreview.exception_date,
        p_preview_id: scheduleExceptionPreview.id,
      });
      if (error) throw error;
      if (data?.code === 'stale_preview' && typeof data.preview_id === 'string' && Array.isArray(data.affected)) {
        setScheduleExceptionPreview((current) => current ? {
          ...current,
          id: data.preview_id,
          expires_at: data.expires_at,
          affected: data.affected,
        } : current);
        setBannerMessage({
          type: 'error',
          text: bilingual(language, 'تغيّرت الحجوزات منذ المعاينة. راجع القائمة الجديدة وأكّد مرة أخرى.', 'Appointments changed since preview. Review the refreshed list and confirm again.'),
        });
        return;
      }
      if (!data?.ok || !data.exception) throw new Error(data?.code || 'confirmation_failed');
      setExceptions((prev) => [
        data.exception,
        ...prev.filter((item) => !(item.doctor_slug === scheduleExceptionPreview.doctor
          && item.exception_date === scheduleExceptionPreview.exception_date)),
      ]);
      setScheduleExceptionPreview(null);
      setNewExDate('');
      setNewExReasonAr('');
      setNewExReasonEn('');
      setBannerMessage({
        type: 'success',
        text: bilingual(language, `تم حفظ الاستثناء ووضع ${data.affected_count} حجزًا في قائمة إعادة الجدولة.`, `Exception saved; ${data.affected_count} appointment(s) require rescheduling.`),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error confirming schedule exception';
      setBannerMessage({ type: 'error', text: msg });
    } finally {
      setScheduleExceptionBusy(false);
    }
  };

  const handleDeleteException = async (id: string) => {
    if (!supabase) return;
    try {
      const row = exceptions.find((exception) => exception.id === id);
      if (!row) return;
      const { error } = await supabase.rpc('admin_delete_schedule_exception', {
        p_doctor: row.doctor_slug,
        p_date: row.exception_date,
      });
      if (error) throw error;
      setExceptions((prev) => prev.filter((e) => e.id !== id));
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تم حذف الاستثناء.', 'Exception deleted.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error deleting exception';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  // Service Configuration (duration, buffer, price, deposit, eligibility)
  const handleSaveService = async (service: ServiceRow) => {
    if (!supabase) return;
    try {
      const { data, error } = await supabase.rpc('admin_update_service_with_deposit', {
        p_service: service.slug,
        p_patch: {
          duration_minutes: service.duration_minutes,
          buffer_minutes: service.buffer_minutes,
          price_egp: service.price_egp !== undefined ? service.price_egp : null,
          deposit_percentage: service.deposit_percentage ?? null,
        },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.code || 'service_update_failed');
      setBannerMessage({
        type: 'success',
        text: bilingual(
          language,
          `تم حفظ إعدادات الخدمة: ${service.name_ar}`,
          `Saved settings for: ${service.name_en}`,
        ),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error saving service';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  const handleSaveClinicPaymentSettings = async () => {
    if (!supabase) return;
    setSavingClinicPaymentSettings(true);
    try {
      const { data, error } = await supabase.rpc('admin_update_clinic_payment_settings', {
        p_patch: {
          payment_method_name: clinicPaymentSettings.payment_method_name.trim() || null,
          payment_method_account: clinicPaymentSettings.payment_method_account.trim() || null,
          payment_instructions_ar: clinicPaymentSettings.payment_instructions_ar.trim() || null,
          payment_instructions_en: clinicPaymentSettings.payment_instructions_en.trim() || null,
        },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.code || 'payment_settings_update_failed');
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تم حفظ وسيلة الدفع وتعليماتها الظاهرة للمرضى.', 'Saved the patient-facing payment method and instructions.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error saving clinic payment settings';
      setBannerMessage({ type: 'error', text: msg });
    } finally {
      setSavingClinicPaymentSettings(false);
    }
  };

  const handleSaveDoctorServicePrice = async (doctorSlug: string, serviceSlug: string, priceEgp: number | null) => {
    if (!supabase) return;
    try {
      const { error } = await supabase
        .from('doctor_services')
        .update({ price_egp: priceEgp })
        .match({ doctor_slug: doctorSlug, service_slug: serviceSlug });
      if (error) throw error;
      setDoctorServices((prev) =>
        prev.map((ds) =>
          ds.doctor_slug === doctorSlug && ds.service_slug === serviceSlug
            ? { ...ds, price_egp: priceEgp }
            : ds,
        ),
      );
      setBannerMessage({
        type: 'success',
        text: bilingual(language, 'تم تحديث سعر الخدمة للطبيب بنجاح.', 'Updated doctor service pricing.'),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error updating doctor service price';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  const toggleDoctorService = async (doctorSlug: string, serviceSlug: string, isAssigned: boolean) => {
    if (!supabase) return;
    try {
      if (isAssigned) {
        const { error } = await supabase
          .from('doctor_services')
          .delete()
          .match({ doctor_slug: doctorSlug, service_slug: serviceSlug });
        if (error) throw error;
        setDoctorServices((prev) =>
          prev.filter((ds) => !(ds.doctor_slug === doctorSlug && ds.service_slug === serviceSlug)),
        );
      } else {
        const { error } = await supabase
          .from('doctor_services')
          .insert({ doctor_slug: doctorSlug, service_slug: serviceSlug });
        if (error) throw error;
        setDoctorServices((prev) => [...prev, { doctor_slug: doctorSlug, service_slug: serviceSlug }]);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error updating doctor eligibility';
      setBannerMessage({ type: 'error', text: msg });
    }
  };

  // Both staff roles share appointment and patient workflows. A receptionist
  // is redirected away from administration tabs even if role state changes;
  // the operational dashboard tab (issue #88) is staff-shared like the
  // roster, and the administrator keeps their analytics/finance tabs.
  const activeTab: typeof currentTab = isAdmin || currentTab === 'dashboard' || currentTab === 'feedback' || currentTab === 'appointments' || currentTab === 'patients' || currentTab === 'waitlist' ? currentTab : 'appointments';

  const rosterTotalPagesLabel = rosterTotalPages(roster.total, STAFF_ROSTER_PAGE_SIZE);

  // Filtered doctor hours and exceptions
  const currentDoctorWeekly = useMemo(() => {
    return weeklyHours.filter((h) => h.doctor_slug === selectedDoctorSlug);
  }, [weeklyHours, selectedDoctorSlug]);

  const currentDoctorExceptions = useMemo(() => {
    return exceptions.filter((e) => e.doctor_slug === selectedDoctorSlug);
  }, [exceptions, selectedDoctorSlug]);

  return (
    <div className="pt-16 lg:pt-20 min-h-screen bg-neutral-100 pb-16">
      <PageHero
        title={bilingual(language, 'لوحة إدارة العيادة والمواعيد', 'Clinic & Staff Management')}
        subtitle={bilingual(
          language,
          'إدارة المواعيد المؤكدة، ساعات العمل الأسبوعية، الاستثناءات، وتأهيل الأطباء للخدمات.',
          'Manage confirmed visits, recurring weekly hours, date exceptions, and doctor-service eligibility.',
        )}
        crumbs={[
          { label: bilingual(language, 'الرئيسية', 'Home'), path: '/' },
          { label: bilingual(language, 'لوحة الموظفين', 'Staff') },
        ]}
      />

      <div className="container-page py-8">
        {/* Banner Alert */}
        {bannerMessage && (
          <div
            className={`p-4 mb-6 rounded-xl text-sm flex items-center justify-between border ${
              bannerMessage.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            <div className="flex items-center gap-2">
              {bannerMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
              )}
              <span>{bannerMessage.text}{(bannerMessage.bookingReference || bannerMessage.appointmentId) && <> · {bilingual(language, 'رقم الحجز', 'Booking ID')}: <code className="select-all" data-testid="staff-booking-reference">{bannerMessage.bookingReference ?? bannerMessage.appointmentId}</code> <span className="text-xs opacity-80">{bilingual(language, 'ابحث به في القائمة للوصول للموعد', 'search it in the roster to open the appointment')}</span></>}</span>
            </div>
            <button
              onClick={() => setBannerMessage(null)}
              className="text-xs font-semibold opacity-70 hover:opacity-100"
            >
              ✕
            </button>
          </div>
        )}

        {/* Auth Check Spinner */}
        {authChecking ? (
          <div className="card p-12 text-center flex flex-col items-center justify-center gap-3">
            <Loader2 className="w-8 h-8 text-primary-600 animate-spin" />
            <p className="text-neutral-500 text-sm">
              {bilingual(language, 'جارٍ التحقق من صلاحيات الموظف...', 'Checking staff authorization...')}
            </p>
          </div>
        ) : isDemoMode || !supabase ? (
          /* Safe Unconfigured State */
          <div className="card p-8 sm:p-10 max-w-xl mx-auto text-center border-amber-200 bg-amber-50/50">
            <ShieldCheck className="w-12 h-12 text-amber-600 mx-auto mb-4" />
            <h3 className="text-xl font-bold text-neutral-900 mb-2">
              {bilingual(language, 'يلزم ربط قاعدة بيانات الموظفين', 'Backend Authentication Required')}
            </h3>
            <p className="text-neutral-600 text-sm leading-relaxed mb-6">
              {bilingual(
                language,
                'لوحة إدارة المواعيد وجدول العمل مخصصة لموظفي العيادة المصرح لهم فقط وتعتمد على مصادقة Supabase. في بيئة التشغيل، يجب ضبط المتغيرات VITE_SUPABASE_URL و VITE_SUPABASE_ANON_KEY وإضافة حساب الموظف في جدول staff_members.',
                'The staff scheduling portal is restricted to authorized clinic employees and uses Supabase authentication. In production, configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, and ensure employee accounts are registered in the staff_members table.',
              )}
            </p>
            <div className="text-left bg-white p-4 rounded-xl border border-amber-200 text-xs font-mono text-neutral-800 space-y-1 mb-6">
              <p># Required deployment secrets:</p>
              <p>VITE_SUPABASE_URL=https://your-project.supabase.co</p>
              <p>VITE_SUPABASE_ANON_KEY=eyJ...</p>
              <p># Register an authorized employee (role: administrator or receptionist):</p>
              <p>insert into public.staff_members (user_id, display_name, role)</p>
              <p>values ('user-uuid', 'Staff Member', 'administrator');</p>
            </div>
          </div>
        ) : !isStaffAuthorized ? (
          /* Staff Login Form */
          <div className="card p-8 sm:p-10 max-w-md mx-auto">
            <div className="text-center mb-6">
              <div className="w-12 h-12 rounded-2xl bg-primary-100 flex items-center justify-center mx-auto mb-3">
                <KeyRound className="w-6 h-6 text-primary-600" />
              </div>
              <h3 className="font-display font-bold text-xl text-neutral-900">
                {bilingual(language, 'تسجيل دخول موظفي العيادة', 'Clinic Staff Sign In')}
              </h3>
              <p className="text-neutral-500 text-xs mt-1">
                {bilingual(
                  language,
                  'أدخل بيانات حساب الموظف للوصول إلى لوحة إدارة المواعيد والجداول.',
                  'Enter employee credentials to manage schedules and bookings.',
                )}
              </p>
            </div>

            {sessionUser && (
              <div className="p-3 mb-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800">
                {bilingual(
                  language,
                  `أنت مسجل بحساب (${sessionUser}) لكنه غير مدرج ضمن جدول الموظفين المصرح لهم (staff_members).`,
                  `Signed in as (${sessionUser}) but this account is not registered in the staff_members table.`,
                )}
              </div>
            )}

            {loginError && (
              <div className="p-3 mb-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 flex-shrink-0" />
                <span>{loginError}</span>
              </div>
            )}

            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                  {bilingual(language, 'البريد الإلكتروني', 'Email')}
                </label>
                <input
                  type="email"
                  required
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder="staff@clinicconnect.eg"
                  className="input-field text-sm"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                  {bilingual(language, 'كلمة المرور', 'Password')}
                </label>
                <input
                  type="password"
                  required
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="••••••••"
                  className="input-field text-sm"
                />
              </div>

              <button
                type="submit"
                disabled={loginLoading}
                className="btn-primary w-full py-2.5 text-sm disabled:opacity-50"
              >
                {loginLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    {bilingual(language, 'جارٍ التحقق...', 'Signing in...')}
                  </>
                ) : (
                  bilingual(language, 'تسجيل الدخول', 'Sign In')
                )}
              </button>

              {sessionUser && (
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="btn-outline w-full py-2 text-xs text-neutral-600"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  {bilingual(language, 'تسجيل الخروج', 'Sign Out')}
                </button>
              )}
            </form>
          </div>
        ) : (
          /* Authenticated Staff Portal */
          <div className="space-y-6">
            {/* Staff Header bar */}
            <div className="card p-4 sm:p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-accent-100 flex items-center justify-center text-accent-700">
                  <UserCheck className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-semibold text-neutral-900 text-sm sm:text-base">
                    {staffInfo?.display_name || sessionUser}
                  </h3>
                  <span className="text-xs text-emerald-600 font-medium flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {isAdmin
                      ? bilingual(
                          language,
                          'حساب موظف معتمد · مدير العيادة',
                          'Authorized Staff Member · Clinic Administrator',
                        )
                      : bilingual(
                          language,
                          'حساب موظف معتمد · موظف استقبال',
                          'Authorized Staff Member · Receptionist',
                        )}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={refreshDashboard}
                  disabled={loadingData}
                  className="btn-outline text-xs py-2 px-3"
                >
                  <Loader2 className={`w-3.5 h-3.5 ${loadingData ? 'animate-spin' : ''}`} />
                  {bilingual(language, 'تحديث البيانات', 'Refresh')}
                </button>
                <button
                  onClick={handleSignOut}
                  className="btn-outline text-xs py-2 px-3 text-red-600 hover:text-red-700 hover:border-red-200"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  {bilingual(language, 'تسجيل الخروج', 'Sign Out')}
                </button>
              </div>
            </div>

            {/* Navigation Tabs — the receptionist sees the shared
                appointment workflow; administration tabs render for the
                administrator role only (server-side RLS owns the boundary;
                hiding controls here never replaces it). */}
            <div className="flex border-b border-neutral-200 bg-white rounded-t-2xl px-4 overflow-x-auto">
              {[
                { id: 'dashboard', labelAr: 'لوحة الاستقبال التشغيلية', labelEn: 'Reception Dashboard', icon: LayoutDashboard, adminOnly: false },
                { id: 'appointments', labelAr: 'المواعيد والحجوزات', labelEn: 'Appointments', icon: Calendar, adminOnly: false },
                { id: 'patients', labelAr: 'سجلات المرضى', labelEn: 'Patient Records', icon: UserCheck, adminOnly: false },
                { id: 'waitlist', labelAr: 'قائمة الانتظار', labelEn: 'Waitlist', icon: ClipboardList, adminOnly: false },
                { id: 'feedback', labelAr: 'تقييمات المرضى', labelEn: 'Patient Feedback', icon: Star, adminOnly: false },
                { id: 'doctors', labelAr: 'أطباء العيادة', labelEn: 'Doctor Profiles', icon: UserCheck, adminOnly: true },
                { id: 'weekly', labelAr: 'ساعات العمل الأسبوعية', labelEn: 'Weekly Hours', icon: Clock, adminOnly: true },
                { id: 'exceptions', labelAr: 'الاستثناءات والإجازات', labelEn: 'Schedule Exceptions', icon: ShieldCheck, adminOnly: true },
                { id: 'services', labelAr: 'الخدمات والتأهيل والمدد', labelEn: 'Services & Durations', icon: Stethoscope, adminOnly: true },
                { id: 'finance', labelAr: 'الإيرادات والمصروفات', labelEn: 'Revenue & Expenses', icon: DollarSign, adminOnly: true },
                { id: 'analytics', labelAr: 'التحليلات والتقارير', labelEn: 'Analytics & Reports', icon: Activity, adminOnly: true },
              ]
                .filter((tab) => !tab.adminOnly || isAdmin)
                .map((tab) => {
                  const Icon = tab.icon;
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      onClick={() => setCurrentTab(tab.id as typeof currentTab)}
                      className={`flex items-center gap-2 py-4 px-4 text-sm font-semibold border-b-2 transition-colors whitespace-nowrap ${
                        active
                          ? 'border-primary-600 text-primary-700'
                          : 'border-transparent text-neutral-500 hover:text-neutral-800'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                      <span>{bilingual(language, tab.labelAr, tab.labelEn)}</span>
                    </button>
                  );
                })}
            </div>

            {isStaffAuthorized && staffInfo && (
              <StaffVoiceCopilot role={staffInfo.role} activeTab={activeTab} />
            )}

            {/* TAB 1: Appointments List — the shared staff workflow, open to
                both the receptionist and the administrator */}
            {activeTab === 'appointments' && (
              <div className="card p-6 rounded-t-none space-y-5 animate-fade-in">
                <StaffDepositReviewPanel onReviewed={refreshDashboard} />
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 border-b border-neutral-100 pb-4">
                  <h4 className="font-bold text-neutral-900 text-base">
                    {bilingual(language, 'قائمة المواعيد', 'Appointment Roster')}
                  </h4>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setAppointmentWorkflow(null)}
                      className="btn-primary text-xs py-2 px-3"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      {bilingual(language, 'حجز موعد جديد', 'New Appointment')}
                    </button>
                    <button
                      type="button"
                      data-testid="staff-track-booking"
                      onClick={() => {
                        const search = document.getElementById('staff-booking-search');
                        search?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        search?.focus();
                      }}
                      className="btn-outline text-xs py-2 px-3"
                    >
                      <Search className="w-3.5 h-3.5" />
                      {bilingual(language, 'تتبّع الحجز', 'Track booking')}
                    </button>
                    <div className="flex items-center gap-1.5 bg-neutral-100 p-1 rounded-xl text-xs">
                    {(['all', 'pending', 'confirmed', 'reschedule_required', 'cancelled', 'completed'] as const).map((s) => (
                      <button
                        key={s}
                        type="button"
                        data-testid={`roster-status-${s}`}
                        onClick={() => patchRosterFilters({ status: s })}
                        className={`px-3 py-1.5 rounded-lg capitalize font-medium transition-colors ${
                          rosterFilters.status === s
                            ? 'bg-white shadow text-neutral-900 font-semibold'
                            : 'text-neutral-500 hover:text-neutral-800'
                        }`}
                      >
                        {bilingual(
                          language,
                          s === 'all'
                            ? 'الكل'
                            : s === 'pending'
                              ? 'قيد الانتظار'
                              : s === 'confirmed'
                                ? 'المؤكدة'
                                : s === 'reschedule_required'
                                  ? 'تحتاج إعادة جدولة'
                                : s === 'cancelled'
                                  ? 'الملغاة'
                                  : 'المكتملة',
                          s,
                        )}
                      </button>
                    ))}
                    </div>
                    <button
                      type="button"
                      data-testid="roster-sort"
                      onClick={() => patchRosterFilters({ sort: rosterFilters.sort === 'newest' ? 'oldest' : 'newest' })}
                      className="btn-outline text-xs py-2 px-3"
                    >
                      <Clock className="w-3.5 h-3.5" />
                      {bilingual(
                        language,
                        rosterFilters.sort === 'newest' ? 'الترتيب: الأحدث أولاً' : 'الترتيب: الأقدم أولاً',
                        rosterFilters.sort === 'newest' ? 'Sort: Newest first' : 'Sort: Oldest first',
                      )}
                    </button>
                  </div>
                </div>

                {/* Roster filters (issue #28): the Cairo-default date window,
                    an optional date range, doctor, and status all combine
                    server-side with one partial live search. Sizes are
                    bounded by the RPC and pagination — the browser never
                    filters the full appointment history. */}
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                      {bilingual(language, 'من تاريخ (افتراضيًا اليوم بتوقيت القاهرة)', 'From date (defaults to today, Cairo)')}
                    </label>
                    <input
                      type="date"
                      data-testid="roster-date-from"
                      value={rosterFilters.dateFrom ?? ''}
                      disabled={rosterFilters.allDates}
                      onChange={(e) => patchRosterFilters({ dateFrom: e.target.value || null })}
                      className="input-field text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                      {bilingual(language, 'إلى تاريخ', 'To date')}
                    </label>
                    <input
                      type="date"
                      data-testid="roster-date-to"
                      value={rosterFilters.dateTo ?? ''}
                      disabled={rosterFilters.allDates}
                      min={rosterFilters.dateFrom ?? undefined}
                      onChange={(e) => patchRosterFilters({ dateTo: e.target.value || null })}
                      className="input-field text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                      {bilingual(language, 'الطبيب', 'Doctor')}
                    </label>
                    <select
                      data-testid="roster-doctor-filter"
                      value={rosterFilters.doctor}
                      onChange={(e) => patchRosterFilters({ doctor: e.target.value })}
                      className="input-field text-sm"
                    >
                      <option value="">{bilingual(language, 'كل الأطباء', 'All doctors')}</option>
                      {doctors.map((d) => (
                        <option key={d.slug} value={d.slug}>
                          {english ? d.name_en : d.name_ar}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-end gap-2">
                    <button
                      type="button"
                      data-testid="roster-all-dates"
                      onClick={() => patchRosterFilters({ allDates: !rosterFilters.allDates })}
                      aria-pressed={rosterFilters.allDates}
                      className={`btn-outline text-xs py-2 px-3 ${rosterFilters.allDates ? 'font-semibold border-primary-400 text-primary-700' : ''}`}
                    >
                      <Calendar className="w-3.5 h-3.5" />
                      {bilingual(language, 'كل التواريخ', 'All dates')}
                    </button>
                  </div>
                </div>

                {/* Live partial search (issue #28): Booking ID, Patient ID,
                    patient name, phone, e-mail — no submit button; the
                    debounced effect reaches the database seam directly. */}
                <div>
                  <label className="text-xs font-semibold text-neutral-700 mb-1.5 block">
                    {bilingual(language, 'بحث فوري (بدون زر)', 'Live search (no submit button)')}
                  </label>
                  <input
                    type="search"
                    id="staff-booking-search"
                    data-testid="roster-search"
                    value={rosterFilters.query}
                    onChange={(e) => patchRosterFilters({ query: e.target.value })}
                    placeholder={bilingual(
                      language,
                      'جزء من رقم الحجز أو رقم المريض (P…) أو اسم المريض أو الهاتف أو البريد الإلكتروني…',
                      'Partial booking ID, patient ID (P…), patient name, phone, or e-mail…',
                    )}
                    className="input-field text-sm"
                  />
                  <p className="text-xs text-neutral-500 mt-1.5">
                    {bilingual(
                      language,
                      'يتم البحث تلقائيًا أثناء الكتابة: رقم حجز جزئي، رقم مريض جزئي، اسم، هاتف (بأي تنسيق مع +20 أو 0)، أو بريد إلكتروني.',
                      'Searching runs automatically while you type: partial booking ID, patient ID, name, phone (in +20 or 0 formats), or e-mail.',
                    )}
                  </p>
                </div>

                <p className="text-xs text-neutral-500 flex items-center gap-2">
                  {rosterLoading && <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />}
                  <span data-testid="roster-result-info">
                    {rosterLoading && roster.rows.length === 0
                      ? bilingual(language, 'جارٍ تحميل قائمة المواعيد...', 'Loading the appointment roster...')
                      : rosterLoading
                        ? bilingual(language, 'جارٍ تحديث القائمة...', 'Updating the roster...')
                        : bilingual(
                            language,
                            `${roster.total} موعد مطابق للفلاتر الحالية.`,
                            `${roster.total} appointment(s) match the current filters.`,
                          )}
                  </span>
                </p>

                {rosterError && (
                  <div
                    data-testid="roster-error"
                    className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2"
                    role="alert"
                  >
                    <span className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 flex-shrink-0" />
                      {rosterError}
                    </span>
                    <button
                      type="button"
                      data-testid="roster-retry"
                      onClick={() => void loadRoster(rosterFilters)}
                      className="btn-outline text-xs py-1.5 px-3 text-red-700 hover:border-red-200"
                    >
                      {bilingual(language, 'إعادة المحاولة', 'Retry')}
                    </button>
                  </div>
                )}

                {rosterLoading && roster.rows.length === 0
                  ? (
                    <div className="text-center py-8 flex flex-col items-center justify-center gap-2" data-testid="roster-loading">
                      <Loader2 className="w-6 h-6 text-primary-600 animate-spin" />
                      <p className="text-neutral-500 text-sm">
                        {bilingual(language, 'جارٍ تحميل مواعيد هذا التاريخ...', 'Loading this date\'s appointments...')}
                      </p>
                    </div>
                  )
                  : roster.rows.length === 0
                    ? (
                      <div className="text-center py-8 space-y-1" data-testid="roster-empty">
                        <p className="text-neutral-400 text-sm">
                          {bilingual(
                            language,
                            'لا توجد مواعيد مطابقة للفلاتر والبحث الحالي.',
                            'No appointments match the current filters and search.',
                          )}
                        </p>
                      </div>
                    )
                    : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left rtl:text-right text-xs">
                          <thead className="bg-neutral-50 text-neutral-500 uppercase font-semibold">
                            <tr>
                              <th className="p-3">{bilingual(language, 'رقم الحجز', 'Booking ID')}</th>
                              <th className="p-3">{bilingual(language, 'المريض', 'Patient')}</th>
                              <th className="p-3">{bilingual(language, 'التاريخ والوقت (القاهرة)', 'Date & Time')}</th>
                              <th className="p-3 hidden md:table-cell">{bilingual(language, 'الطبيب والخدمة', 'Doctor & Service')}</th>
                              <th className="p-3">{bilingual(language, 'الحالة', 'Status')}</th>
                              <th className="p-3 text-center">{bilingual(language, 'إجراءات الموظف', 'Staff Actions')}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-neutral-100">
                            {roster.rows.map((a) => (
                              <tr
                                key={a.id}
                                data-testid="appointment-row"
                                data-appointment-id={a.id}
                                className="hover:bg-neutral-50/80 cursor-pointer"
                                onClick={() => setRosterDetail(a)}
                                title={bilingual(language, 'افتح تفاصيل الموعد', 'Open appointment details')}
                              >
                                <td className="p-3">
                                  <code
                                    className="select-all font-bold text-neutral-900 tracking-wider"
                                    data-testid="row-booking-reference"
                                  >
                                    {a.booking_reference}
                                  </code>
                                  <div className="mt-0.5 text-neutral-400 font-normal">
                                    <Eye className="w-3 h-3 inline -mt-0.5" />
                                    {' '}
                                    <span className="underline decoration-dotted">{bilingual(language, 'التفاصيل', 'Details')}</span>
                                  </div>
                                </td>
                                <td className="p-3 font-medium text-neutral-900">
                                  <div>{a.full_name}</div>
                                  <div className="text-neutral-400 font-normal">{a.phone}</div>
                                  {a.email && <div className="text-neutral-400 font-normal">{a.email}</div>}
                                  {a.patient_code && (
                                    <div className="text-neutral-500 font-normal">
                                      {bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all">{a.patient_code}</code>
                                    </div>
                                  )}
                                  {a.needs_reconciliation && (
                                    <div
                                      className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[11px] font-semibold max-w-full"
                                      title={bilingual(
                                        language,
                                        'موعد قديم لم يمكن ربطه إلكترونياً؛ راجعه مع إدارة العيادة قبل اعتماده.',
                                        'Legacy appointment that could not be mapped automatically; review manually before trusting it.',
                                      )}
                                    >
                                      <AlertCircle className="w-3 h-3 flex-shrink-0" />
                                      <span className="truncate">
                                        {bilingual(
                                          language,
                                          'يحتاج مراجعة يدوية',
                                          'Needs manual review',
                                        )}
                                      </span>
                                    </div>
                                  )}
                                </td>
                                <td className="p-3 text-neutral-700">
                                  <div className="font-semibold">{a.appointment_date}</div>
                                  <div>{formatSlotLabel(a.appointment_time, language)}</div>
                                </td>
                                <td className="p-3 text-neutral-700 hidden md:table-cell">
                                  <div className="font-medium text-neutral-900">
                                    {english ? a.doctor_l10n.en ?? a.doctor : a.doctor_l10n.ar ?? a.doctor}
                                  </div>
                                  <div className="text-neutral-500">
                                    {(a.services?.length ? a.services : [{ service: a.service, service_l10n: a.service_l10n }])
                                      .map((service) => english
                                        ? service.service_l10n?.en ?? service.service ?? a.service
                                        : service.service_l10n?.ar ?? service.service ?? a.service)
                                      .join(' + ')}
                                  </div>
                                </td>
                                <td className="p-3">
                                  <span
                                    className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                                      a.status === 'confirmed'
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : a.status === 'reschedule_required'
                                          ? 'bg-orange-100 text-orange-800'
                                        : a.status === 'cancelled'
                                          ? 'bg-red-100 text-red-800'
                                          : a.status === 'completed'
                                            ? 'bg-primary-100 text-primary-800'
                                            : 'bg-amber-100 text-amber-800'
                                    }`}
                                  >
                                    {bilingual(
                                      language,
                                      a.status === 'pending'
                                        ? 'قيد الانتظار'
                                        : a.status === 'confirmed'
                                          ? 'مؤكدة'
                                          : a.status === 'reschedule_required'
                                            ? 'تحتاج إعادة جدولة'
                                          : a.status === 'cancelled'
                                            ? 'ملغاة'
                                            : 'مكتملة',
                                      a.status === 'pending'
                                        ? 'Pending'
                                        : a.status === 'confirmed'
                                          ? 'Confirmed'
                                          : a.status === 'reschedule_required'
                                            ? 'Reschedule required'
                                          : a.status === 'cancelled'
                                            ? 'Cancelled'
                                            : 'Completed',
                                    )}
                                  </span>
                                </td>
                                <td className="p-3" onClick={(event) => event.stopPropagation()}>
                                  <div className="flex items-center justify-center gap-1.5">
                                    {(a.status === 'confirmed' || a.status === 'reschedule_required') && (
                                      <>
                                        <button
                                          onClick={() => setAppointmentWorkflow(a)}
                                          title={bilingual(language, 'تعديل الموعد وبيانات المريض', 'Edit appointment and patient details')}
                                          className="p-1.5 rounded-lg bg-primary-50 text-primary-700 hover:bg-primary-100"
                                        >
                                          <Pencil className="w-4 h-4" />
                                        </button>
                                        {a.status === 'confirmed' && (
                                          <button
                                            onClick={() => updateAppointmentStatus(a.id, 'completed')}
                                            title={bilingual(language, 'اكتمال الزيارة', 'Mark Completed')}
                                            disabled={rosterBusy}
                                            className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                                          >
                                            <CheckCircle2 className="w-4 h-4" />
                                          </button>
                                        )}
                                        <button
                                          onClick={() => updateAppointmentStatus(a.id, 'cancelled')}
                                          title={bilingual(language, 'إلغاء الموعد', 'Cancel Appointment')}
                                          disabled={rosterBusy}
                                          className="p-1.5 rounded-lg bg-red-50 text-red-700 hover:bg-red-100 disabled:opacity-50"
                                        >
                                          <XCircle className="w-4 h-4" />
                                        </button>
                                      </>
                                    )}
                                    <button
                                      onClick={() => setRosterDetail(a)}
                                      title={bilingual(language, 'تفاصيل الموعد', 'Appointment details')}
                                      className="p-1.5 rounded-lg bg-neutral-100 text-neutral-700 hover:bg-neutral-200"
                                    >
                                      <Eye className="w-4 h-4" />
                                    </button>
                                    <a
                                      href={`tel:${a.phone.replace(/[^+\d]/g, '')}`}
                                      title={bilingual(language, 'اتصال بالمريض', 'Call Patient')}
                                      className="p-1.5 rounded-lg bg-neutral-100 text-neutral-700 hover:bg-neutral-200"
                                    >
                                      <Phone className="w-4 h-4" />
                                    </a>
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                {roster.total > STAFF_ROSTER_PAGE_SIZE && !rosterLoading && (
                  <div className="flex flex-col sm:flex-row items-center justify-between gap-2 border-t border-neutral-100 pt-4">
                    <button
                      type="button"
                      data-testid="roster-page-prev"
                      onClick={() => shiftRosterPage(-1)}
                      disabled={rosterFilters.page === 0}
                      className="btn-outline text-xs py-2 px-3 disabled:opacity-40"
                    >
                      {bilingual(language, 'الصفحة السابقة', 'Previous page')}
                    </button>
                    <span data-testid="roster-pagination-info" className="text-xs text-neutral-500">
                      {bilingual(
                        language,
                        `صفحة ${rosterFilters.page + 1} من ${rosterTotalPagesLabel} · ${roster.total} موعد`,
                        `Page ${rosterFilters.page + 1} of ${rosterTotalPagesLabel} · ${roster.total} appointments`,
                      )}
                    </span>
                    <button
                      type="button"
                      data-testid="roster-page-next"
                      onClick={() => shiftRosterPage(1)}
                      disabled={rosterFilters.page + 1 >= rosterTotalPagesLabel}
                      className="btn-outline text-xs py-2 px-3 disabled:opacity-40"
                    >
                      {bilingual(language, 'الصفحة التالية', 'Next page')}
                    </button>
                  </div>
                )}

                {rosterDetail && (
                  <StaffAppointmentDetail
                    appointment={rosterDetail}
                    busy={rosterBusy}
                    onClose={() => setRosterDetail(null)}
                    onEdit={(appointment) => {
                      setRosterDetail(null);
                      setAppointmentWorkflow(appointment);
                    }}
                    onStatusChange={(id, status) => void updateAppointmentStatus(id, status)}
                  />
                )}

                {appointmentWorkflow !== false && (
                  <StaffAppointmentWorkflow
                    key={appointmentWorkflow?.id ?? 'new-appointment'}
                    appointment={appointmentWorkflow || undefined}
                    onCancel={() => setAppointmentWorkflow(false)}
                    onSaved={(booking) => {
                      setAppointmentWorkflow(false);
                      setBannerMessage({
                        type: 'success',
                        text: appointmentWorkflow
                          ? bilingual(language, 'تم حفظ التعديلات. تواصل مع المريض يدويًا.', 'Changes saved. Contact the patient manually.')
                          : bilingual(language, 'تم تأكيد الموعد. أعطِ المريض رقم الحجز لمتابعته.', 'Appointment confirmed. Share the booking ID with the patient.'),
                        appointmentId: booking.id,
                        bookingReference: booking.bookingReference,
                      });
                      refreshDashboard();
                    }}
                  />
                )}
              </div>
            )}

            {activeTab === 'dashboard' && (
              <div className="card p-6 rounded-t-none animate-fade-in">
                <StaffReceptionDashboard onOpenAppointments={(status, fromDate, toDate) => {
                  setCurrentTab('appointments');
                  patchRosterFilters({ status, allDates: false, dateFrom: fromDate, dateTo: toDate });
                }} />
              </div>
            )}

            {activeTab === 'feedback' && (
              <div className="card p-6 rounded-t-none animate-fade-in">
                <StaffFeedbackDashboard />
              </div>
            )}

            {activeTab === 'patients' && (
              <div className="card p-6 rounded-t-none space-y-6 animate-fade-in" data-testid="patient-records">
                <section className="space-y-3">
                  <h4 className="font-bold text-neutral-900 text-base">{bilingual(language, 'بحث سجلات المرضى', 'Search patient records')}</h4>
                  <form className="flex flex-col sm:flex-row gap-2" onSubmit={(event) => { event.preventDefault(); void searchPatientRecords(); }}>
                    <input
                      type="search"
                      value={recordQuery}
                      onChange={(event) => setRecordQuery(event.target.value)}
                      placeholder={bilingual(language, 'الهاتف، أو معرّف المريض، أو الاسم، أو البريد الإلكتروني', 'Phone, patient ID, name, or email')}
                      aria-label={bilingual(language, 'بحث برقم الهاتف أو معرّف المريض أو الاسم أو البريد الإلكتروني', 'Search by phone, patient ID, name, or email')}
                      className="input-field text-sm flex-1"
                    />
                    <button className="btn-primary text-sm" disabled={patientSearchLoading || !recordQuery.trim()}>
                      {patientSearchLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                      {bilingual(language, 'بحث', 'Search')}
                    </button>
                  </form>
                  <p className="text-xs text-neutral-500">{bilingual(language, 'يُعرض تطابق معرّف المريض والهاتف أولاً. اختر السجل صراحةً عند وجود أكثر من نتيجة.', 'Patient ID and phone matches appear first. Select a record explicitly when several results match.')}</p>
                  {patientMatches.length > 0 && (
                    <ul className="divide-y divide-neutral-100 border border-neutral-200 rounded-xl" aria-label={bilingual(language, 'نتائج سجلات المرضى', 'Patient record results')}>
                      {patientMatches.map((record) => (
                        <li key={record.id}>
                          <button type="button" onClick={() => void openPatientRecord(record)} className="w-full text-left rtl:text-right p-3 hover:bg-neutral-50 flex items-center justify-between gap-3">
                            <span><strong className="block text-sm text-neutral-900">{record.full_name}</strong><span className="text-xs text-neutral-500">{bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all">{record.patient_code}</code> · {record.phone}{record.email ? ` · ${record.email}` : ''}</span></span>
                            <ChevronDown className="w-4 h-4 text-neutral-400 -rotate-90" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {recordQuery.trim() && !patientSearchLoading && patientMatches.length === 0 && (
                    <p className="text-sm text-neutral-500">{bilingual(language, 'لا توجد سجلات مطابقة. يمكنك إنشاء سجل جديد أدناه.', 'No matching records. You can create a new record below.')}</p>
                  )}
                </section>

                <details className="border border-neutral-200 rounded-xl p-4">
                  <summary className="cursor-pointer font-semibold text-sm text-neutral-800 flex items-center gap-2"><UserPlus className="w-4 h-4" />{bilingual(language, 'إنشاء سجل مريض', 'Create patient record')}</summary>
                  <div className="grid sm:grid-cols-3 gap-3 mt-4">
                    <label className="text-xs text-neutral-600">{bilingual(language, 'الاسم الكامل', 'Full name')}<input className="input-field mt-1" value={newPatientName} onChange={(e) => setNewPatientName(e.target.value)} /></label>
                    <label className="text-xs text-neutral-600">{bilingual(language, 'رقم الهاتف', 'Phone number')}<input className="input-field mt-1" type="tel" value={newPatientPhone} onChange={(e) => setNewPatientPhone(e.target.value)} /></label>
                    <label className="text-xs text-neutral-600">{bilingual(language, 'البريد الإلكتروني (اختياري)', 'Email (optional)')}<input className="input-field mt-1" type="email" value={newPatientEmail} onChange={(e) => setNewPatientEmail(e.target.value)} /></label>
                  </div>
                  <PatientRecordMatchCandidates
                    records={newPatientMatches}
                    fullName={newPatientName}
                    phone={newPatientPhone}
                    email={newPatientEmail}
                    language={language}
                    testId="new-patient-matches"
                    className="mt-3 rounded-xl"
                    showEmail
                    onSelect={(record) => {
                      setNewPatientName('');
                      setNewPatientPhone('');
                      setNewPatientEmail('');
                      setNewPatientFallbackMatches([]);
                      void openPatientRecord(record);
                      setBannerMessage({
                        type: 'success',
                        text: bilingual(language, 'تم اختيار سجل المريض الحالي وتجنب التكرار.', 'Selected existing patient record; duplicate avoided.'),
                      });
                    }}
                  />
                  <button type="button" className="btn-primary text-sm mt-3" onClick={() => void addPatientRecord()} disabled={!newPatientName.trim() || !newPatientPhone.trim() || newPatientContactMatches.length > 0}>{bilingual(language, 'إنشاء السجل', 'Create record')}</button>
                  <p className="text-xs text-neutral-500 mt-2">{bilingual(language, 'تُحفظ بيانات التواصل الخاصة بالحجز فقط.', 'Only booking contact details are stored.')}</p>
                </details>

                {selectedPatient && (
                  <section className="border-t border-neutral-200 pt-5 space-y-4" aria-label={bilingual(language, 'تفاصيل سجل المريض', 'Patient record details')}>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div><h4 className="font-bold text-lg text-neutral-900">{selectedPatient.full_name}</h4><p className="text-sm text-neutral-600">{bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all" data-testid="selected-patient-id">{selectedPatient.patient_code}</code> · {selectedPatient.phone}{selectedPatient.email ? ` · ${selectedPatient.email}` : ''}</p></div>
                      <span className="text-xs text-neutral-500">{bilingual(language, 'بيانات التواصل فقط', 'Contact details only')}</span>
                    </div>

                    {patientReviews.length > 0 && <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-3">
                      <h5 className="font-semibold text-sm text-amber-900">{bilingual(language, 'مطابقات هاتف تحتاج مراجعة', 'Phone matches for review')}</h5>
                      {patientReviews.map((review) => <div key={review.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-sm">
                        <span>{review.candidate?.full_name ?? bilingual(language, 'سجل مرشح غير متاح', 'Candidate record unavailable')} · {review.candidate?.phone ?? review.candidate_patient_record_id}</span>
                        <span className="flex gap-2">
                          <button className="btn-outline text-xs py-1.5" onClick={() => void decidePatientReview(review, 'dismissed_different')}>{bilingual(language, 'شخص مختلف', 'Different person')}</button>
                          <button className="btn-primary text-xs py-1.5" onClick={() => { if (window.confirm(bilingual(language, 'سيتم دمج السجلين ونقل المواعيد. هل تؤكد؟', 'This merges both records and moves their appointments. Confirm?'))) void decidePatientReview(review, 'confirmed_match'); }}>{bilingual(language, 'تأكيد التطابق والدمج', 'Confirm match and merge')}</button>
                        </span>
                      </div>)}
                    </div>}

                    {(() => {
                      const { upcoming, past } = categorizeAppointments(patientAppointments);
                      return <div className="grid lg:grid-cols-2 gap-4">
                        {[[bilingual(language, 'المواعيد القادمة', 'Upcoming appointments'), upcoming], [bilingual(language, 'المواعيد السابقة', 'Past appointments'), past]].map(([title, rows]) => <div key={String(title)} className="border border-neutral-200 rounded-xl p-4">
                          <h5 className="font-semibold text-sm mb-2">{title as string}</h5>
                          {(rows as AppointmentRow[]).length ? <ul className="space-y-2">{(rows as AppointmentRow[]).map((appointment) => <li key={appointment.id} className="text-xs text-neutral-700 border-t border-neutral-100 pt-2"><strong>{appointment.appointment_date} · {formatSlotLabel(appointment.appointment_time, language)}</strong><div>{appointment.doctor} · {appointment.service} · {appointment.status}</div></li>)}</ul> : <p className="text-xs text-neutral-400">{bilingual(language, 'لا توجد مواعيد.', 'No appointments.')}</p>}
                        </div>)}
                      </div>;
                    })()}

                    <div className="border border-neutral-200 rounded-xl p-4 space-y-2">
                      <h5 className="font-semibold text-sm">{bilingual(language, 'مواعيد قديمة غير مرتبطة', 'Unlinked legacy appointments')}</h5>
                      <p className="text-xs text-neutral-500">{bilingual(language, 'لا يتم ربط السجل تلقائياً. راجع الاسم والهاتف ثم أكد الربط صراحةً.', 'Records are never linked automatically. Review the name and phone, then explicitly confirm the link.')}</p>
                      {patientAppointments.filter((appointment) => !appointment.patient_record_id && appointment.full_name.trim().toLowerCase() === selectedPatient.full_name.trim().toLowerCase() && phonesMatch(appointment.phone, selectedPatient.phone)).map((appointment) => <div key={appointment.id} className="flex items-center justify-between gap-3 text-xs border-t border-neutral-100 pt-2"><span>{appointment.full_name} · {appointment.phone} · {appointment.appointment_date}</span><button type="button" className="btn-outline py-1.5 text-xs" onClick={() => { if (window.confirm(bilingual(language, 'هل راجعت بيانات هذا الموعد وتؤكد ربطه بهذا السجل؟', 'Have you reviewed this appointment and confirmed it belongs to this record?'))) void linkLegacyAppointment(appointment.id); }}>{bilingual(language, 'تأكيد الربط', 'Confirm link')}</button></div>)}
                    </div>
                    <StaffPatientCrmPanel patientId={selectedPatient.id} />
                  </section>
                )}
              </div>
            )}

            {activeTab === 'waitlist' && <div className="card p-6 rounded-t-none animate-fade-in"><StaffWaitlistPanel /></div>}

            {/* TAB: Doctor Profiles (administrator only; RLS enforces
                doctor management at the database boundary) */}
            {activeTab === 'doctors' && isAdmin && (
              <div className="card p-6 rounded-t-none space-y-6 animate-fade-in">
                <div>
                  <h4 className="font-bold text-neutral-900 text-base mb-1">
                    {bilingual(language, 'إدارة الملفات التعريفية للأطباء', 'Doctor Profiles Management')}
                  </h4>
                  <p className="text-xs text-neutral-500 mb-4">
                    {bilingual(
                      language,
                      'إضافة وتعديل بيانات الأطباء وتفعيل أو تعطيل حساباتهم وتحديد الخدمات المؤهلين لها. الأطباء غير النشطين يتم إيقاف حجوزاتهم الجديدة تلقائياً.',
                      'Create, edit, activate, or deactivate doctor profiles and configure their service eligibility. Inactive doctors are immediately unavailable for new bookings.',
                    )}
                  </p>
                </div>

                {/* Add Doctor Form */}
                <div className="bg-neutral-50 p-4 sm:p-5 rounded-xl border border-neutral-200 space-y-4">
                  <h5 className="font-semibold text-xs text-neutral-800 flex items-center gap-1.5">
                    <Plus className="w-4 h-4 text-primary-600" />
                    {bilingual(language, 'إضافة طبيب جديد للعيادة', 'Add New Doctor Profile')}
                  </h5>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'المعرف البرمجي (Slug)', 'Doctor Slug')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={newDocSlug}
                        onChange={(e) => setNewDocSlug(e.target.value)}
                        placeholder="dr-sarah-ahmed"
                        className="input-field py-1.5 text-xs font-mono"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'الاسم (إنجليزي)', 'Name (English)')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={newDocNameEn}
                        onChange={(e) => setNewDocNameEn(e.target.value)}
                        placeholder="Dr. Sarah Ahmed"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'الاسم (عربي)', 'Name (Arabic)')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={newDocNameAr}
                        onChange={(e) => setNewDocNameAr(e.target.value)}
                        placeholder="د. سارة أحمد"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'التخصص (إنجليزي)', 'Specialty (English)')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={newDocSpecialtyEn}
                        onChange={(e) => setNewDocSpecialtyEn(e.target.value)}
                        placeholder="Orthodontics"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'التخصص (عربي)', 'Specialty (Arabic)')} *
                      </label>
                      <input
                        type="text"
                        required
                        value={newDocSpecialtyAr}
                        onChange={(e) => setNewDocSpecialtyAr(e.target.value)}
                        placeholder="تقويم الأسنان"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'سنوات الخبرة', 'Years of Experience')}
                      </label>
                      <input
                        type="number"
                        min="0"
                        value={newDocExp}
                        onChange={(e) => setNewDocExp(e.target.value)}
                        placeholder="10"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'النبذة المهنية (إنجليزي)', 'Bio (English)')}
                      </label>
                      <textarea
                        rows={2}
                        value={newDocBioEn}
                        onChange={(e) => setNewDocBioEn(e.target.value)}
                        placeholder="Experienced orthodontist..."
                        className="input-field py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'النبذة المهنية (عربي)', 'Bio (Arabic)')}
                      </label>
                      <textarea
                        rows={2}
                        value={newDocBioAr}
                        onChange={(e) => setNewDocBioAr(e.target.value)}
                        placeholder="استشارية تقويم الأسنان..."
                        className="input-field py-1.5 text-xs"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-xs text-neutral-500 mb-1 block">
                      {bilingual(language, 'رابط الصورة (اختياري)', 'Image URL (optional)')}
                    </label>
                    <input
                      type="url"
                      value={newDocImage}
                      onChange={(e) => setNewDocImage(e.target.value)}
                      placeholder="https://images.unsplash.com/..."
                      className="input-field py-1.5 text-xs"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleCreateDoctor}
                    disabled={!newDocSlug || !newDocNameEn || !newDocNameAr || !newDocSpecialtyEn || !newDocSpecialtyAr}
                    className="btn-primary py-2 px-4 text-xs flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <Plus className="w-4 h-4" />
                    {bilingual(language, 'إضافة الطبيب', 'Add Doctor')}
                  </button>
                </div>

                {/* Existing Doctors List */}
                <div>
                  <h5 className="font-bold text-neutral-900 text-sm mb-3">
                    {bilingual(language, 'قائمة أطباء العيادة', 'Registered Clinic Doctors')} ({doctors.length})
                  </h5>

                  {doctors.length === 0 ? (
                    <p className="text-neutral-400 text-xs py-4">
                      {bilingual(language, 'لا يوجد أطباء مسجلون حالياً.', 'No doctors registered yet.')}
                    </p>
                  ) : (
                    <div className="space-y-4">
                      {doctors.map((d) => {
                        const isEditing = editingDoctorSlug === d.slug;
                        return (
                          <div
                            key={d.slug}
                            data-doctor-slug={d.slug}
                            className={`p-4 rounded-xl border-2 transition-colors ${
                              d.is_active
                                ? 'border-neutral-200 bg-white'
                                : 'border-neutral-300 bg-neutral-50/70'
                            }`}
                          >
                            {/* Card Header */}
                            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-neutral-100 pb-3 mb-3">
                              <div>
                                <div className="flex items-center gap-2">
                                  <span className="font-bold text-sm text-neutral-900">
                                    {english ? d.name_en : d.name_ar}
                                  </span>
                                  {d.is_active ? (
                                    <span className="px-2 py-0.5 rounded text-xs bg-emerald-100 text-emerald-800 font-medium flex items-center gap-1">
                                      <CheckCircle2 className="w-3 h-3" />
                                      {bilingual(language, 'نشط (متاح للحجز)', 'Active (Bookable)')}
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded text-xs bg-red-100 text-red-800 font-medium flex items-center gap-1">
                                      <XCircle className="w-3 h-3" />
                                      {bilingual(language, 'معطل (غير متاح للحجز)', 'Inactive (Not Bookable)')}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 text-xs text-neutral-500 mt-0.5">
                                  <span className="font-mono text-neutral-400">{d.slug}</span>
                                  <span>·</span>
                                  <span>{english ? d.specialty_en : d.specialty_ar}</span>
                                  {d.years_experience !== null && d.years_experience !== undefined && (
                                    <>
                                      <span>·</span>
                                      <span>
                                        {english
                                          ? `${d.years_experience} yrs exp`
                                          : `${d.years_experience} سنوات خبرة`}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2">
                                {!isEditing && (
                                  <button
                                    type="button"
                                    onClick={() => startEditDoctor(d)}
                                    className="btn-outline py-1 px-3 text-xs flex items-center gap-1"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                    {bilingual(language, 'تعديل', 'Edit')}
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() => handleToggleDoctorActive(d)}
                                  className={`py-1 px-3 text-xs rounded-lg font-medium transition-colors flex items-center gap-1 border ${
                                    d.is_active
                                      ? 'border-red-200 text-red-700 bg-red-50 hover:bg-red-100'
                                      : 'border-emerald-200 text-emerald-700 bg-emerald-50 hover:bg-emerald-100'
                                  }`}
                                >
                                  {d.is_active ? (
                                    <>
                                      <XCircle className="w-3.5 h-3.5" />
                                      {bilingual(language, 'تعطيل الحساب', 'Deactivate')}
                                    </>
                                  ) : (
                                    <>
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                      {bilingual(language, 'تفعيل الحساب', 'Activate')}
                                    </>
                                  )}
                                </button>
                              </div>
                            </div>

                            {/* Editing Mode */}
                            {isEditing ? (
                              <div className="bg-neutral-50 p-4 rounded-xl border border-neutral-200 space-y-3 mt-3">
                                <h6 className="font-semibold text-xs text-neutral-800">
                                  {bilingual(language, 'تعديل بيانات الطبيب', 'Edit Doctor Details')}
                                </h6>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'الاسم (إنجليزي)', 'Name (English)')}
                                    </label>
                                    <input
                                      type="text"
                                      value={editDocNameEn}
                                      onChange={(e) => setEditDocNameEn(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'الاسم (عربي)', 'Name (Arabic)')}
                                    </label>
                                    <input
                                      type="text"
                                      value={editDocNameAr}
                                      onChange={(e) => setEditDocNameAr(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'التخصص (إنجليزي)', 'Specialty (English)')}
                                    </label>
                                    <input
                                      type="text"
                                      value={editDocSpecialtyEn}
                                      onChange={(e) => setEditDocSpecialtyEn(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'التخصص (عربي)', 'Specialty (Arabic)')}
                                    </label>
                                    <input
                                      type="text"
                                      value={editDocSpecialtyAr}
                                      onChange={(e) => setEditDocSpecialtyAr(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'سنوات الخبرة', 'Years of Experience')}
                                    </label>
                                    <input
                                      type="number"
                                      min="0"
                                      value={editDocExp}
                                      onChange={(e) => setEditDocExp(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'النبذة (إنجليزي)', 'Bio (English)')}
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={editDocBioEn}
                                      onChange={(e) => setEditDocBioEn(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                  <div>
                                    <label className="text-xs text-neutral-500 mb-1 block">
                                      {bilingual(language, 'النبذة (عربي)', 'Bio (Arabic)')}
                                    </label>
                                    <textarea
                                      rows={2}
                                      value={editDocBioAr}
                                      onChange={(e) => setEditDocBioAr(e.target.value)}
                                      className="input-field py-1 text-xs"
                                    />
                                  </div>
                                </div>

                                <div>
                                  <label className="text-xs text-neutral-500 mb-1 block">
                                    {bilingual(language, 'رابط الصورة', 'Image URL')}
                                  </label>
                                  <input
                                    type="url"
                                    value={editDocImage}
                                    onChange={(e) => setEditDocImage(e.target.value)}
                                    className="input-field py-1 text-xs"
                                  />
                                </div>

                                <div className="flex items-center gap-2 pt-1">
                                  <button
                                    type="button"
                                    onClick={() => handleSaveDoctorEdit(d.slug)}
                                    className="btn-primary py-1 px-3 text-xs"
                                  >
                                    {bilingual(language, 'حفظ', 'Save')}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={cancelEditDoctor}
                                    className="btn-outline py-1 px-3 text-xs"
                                  >
                                    {bilingual(language, 'إلغاء', 'Cancel')}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              /* View Mode: Bio & Service Eligibility */
                              <div className="space-y-3">
                                {(d.bio_en || d.bio_ar) && (
                                  <p className="text-xs text-neutral-600 leading-relaxed">
                                    {english ? d.bio_en || d.bio_ar : d.bio_ar || d.bio_en}
                                  </p>
                                )}

                                <div>
                                  <label className="text-xs font-semibold text-neutral-600 block mb-1.5">
                                    {bilingual(
                                      language,
                                      'الخدمات المؤهل لها هذا الطبيب:',
                                      'Eligible Services for this Doctor:',
                                    )}
                                  </label>
                                  <div className="flex flex-wrap gap-2">
                                    {services.map((s) => {
                                      const isAssigned = doctorServices.some(
                                        (ds) => ds.doctor_slug === d.slug && ds.service_slug === s.slug,
                                      );
                                      return (
                                        <button
                                          key={s.slug}
                                          type="button"
                                          onClick={() => toggleDoctorService(d.slug, s.slug, isAssigned)}
                                          className={`px-3 py-1 rounded-lg text-xs font-medium border transition-colors flex items-center gap-1.5 ${
                                            isAssigned
                                              ? 'bg-primary-50 border-primary-400 text-primary-800'
                                              : 'bg-neutral-50 border-neutral-200 text-neutral-500 hover:border-neutral-300'
                                          }`}
                                        >
                                          <span
                                            className={`w-2.5 h-2.5 rounded-full ${
                                              isAssigned ? 'bg-primary-600' : 'bg-neutral-300'
                                            }`}
                                          />
                                          <span>{english ? s.name_en : s.name_ar}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: Doctor Weekly Hours (administrator only; RLS enforces
                this server-side regardless of this render condition) */}
            {activeTab === 'weekly' && isAdmin && (
              <div className="card p-6 rounded-t-none space-y-6 animate-fade-in">
                {/* Doctor Picker */}
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-neutral-100 pb-4">
                  <div className="flex items-center gap-3">
                    <label className="text-xs font-semibold text-neutral-700">
                      {bilingual(language, 'اختر الطبيب:', 'Select Doctor:')}
                    </label>
                    <select
                      value={selectedDoctorSlug}
                      onChange={(e) => setSelectedDoctorSlug(e.target.value)}
                      className="input-field py-1.5 text-xs max-w-xs"
                    >
                      {doctors.map((d) => (
                        <option key={d.slug} value={d.slug}>
                          {english ? d.name_en : d.name_ar}
                          {!d.is_active ? (english ? ' (Inactive)' : ' (معطل)') : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {doctors.find((d) => d.slug === selectedDoctorSlug)?.is_active === false && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 flex-shrink-0" />
                    <span>
                      {bilingual(
                        language,
                        'تنبيه: هذا الطبيب معطل حالياً؛ لن تكون مواعيده متاحة للحجز الإلكتروني للجمهور حتى يتم تفعيله من تبويب أطباء العيادة.',
                        'Notice: This doctor is currently inactive; their hours will not be offered for new online bookings until activated in Doctor Profiles.',
                      )}
                    </span>
                  </div>
                )}

                {/* Add Weekly Hour Row */}
                <div className="bg-neutral-50 p-4 rounded-xl border border-neutral-200 space-y-3">
                  <h5 className="font-semibold text-xs text-neutral-800">
                    {bilingual(language, 'إضافة فترة عمل جديدة لهذا الطبيب', 'Add Recurring Weekly Working Window')}
                  </h5>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'اليوم', 'Day of Week')}
                      </label>
                      <select
                        value={newWeekday}
                        onChange={(e) => setNewWeekday(parseInt(e.target.value, 10))}
                        className="input-field py-1.5 text-xs"
                      >
                        {WEEKDAYS.map((w) => (
                          <option key={w.val} value={w.val}>
                            {english ? w.en : w.ar}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'بداية الوردية', 'Shift Start')}
                      </label>
                      <input
                        type="time"
                        value={newStartsAt}
                        onChange={(e) => setNewStartsAt(e.target.value)}
                        className="input-field py-1.5 text-xs"
                      >
                      </input>
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'نهاية الوردية', 'Shift End')}
                      </label>
                      <input
                        type="time"
                        value={newEndsAt}
                        onChange={(e) => setNewEndsAt(e.target.value)}
                        className="input-field py-1.5 text-xs"
                      >
                      </input>
                    </div>

                    <div className="flex items-end">
                      <button
                        onClick={handleAddWeeklyHour}
                        className="btn-primary w-full py-1.5 text-xs flex items-center justify-center gap-1"
                      >
                        <Plus className="w-4 h-4" />
                        {bilingual(language, 'إضافة الفترة', 'Add Window')}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Existing Hours */}
                <div>
                  <h5 className="font-bold text-neutral-900 text-sm mb-3">
                    {bilingual(language, 'ساعات العمل المسجلة', 'Current Weekly Hours')}
                  </h5>
                  {currentDoctorWeekly.length === 0 ? (
                    <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs text-center">
                      {bilingual(
                        language,
                        'لا توجد ساعات عمل مسجلة لهذا الطبيب. يبقى الحجز التلقائي معطلاً حتى يتم إدخال ساعات عمل صالحة.',
                        'No weekly hours configured for this doctor. Automatic booking remains disabled until valid hours are entered.',
                      )}
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left rtl:text-right text-xs">
                        <thead className="bg-neutral-50 text-neutral-500 uppercase">
                          <tr>
                            <th className="p-3">{bilingual(language, 'اليوم', 'Day')}</th>
                            <th className="p-3">{bilingual(language, 'من (توقيت محلي)', 'Start Time')}</th>
                            <th className="p-3">{bilingual(language, 'إلى (توقيت محلي)', 'End Time')}</th>
                            <th className="p-3 text-center">{bilingual(language, 'إجراء', 'Action')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-100">
                          {currentDoctorWeekly.map((h) => {
                            const dayObj = WEEKDAYS.find((w) => w.val === h.weekday);
                            return (
                              <tr key={h.id}>
                                <td className="p-3 font-semibold text-neutral-800">
                                  {english ? dayObj?.en : dayObj?.ar}
                                </td>
                                <td className="p-3 text-neutral-700">{h.starts_at_local}</td>
                                <td className="p-3 text-neutral-700">{h.ends_at_local}</td>
                                <td className="p-3 text-center">
                                  <button
                                    onClick={() => handleDeleteWeeklyHour(h.id)}
                                    className="p-1.5 rounded-lg bg-red-50 text-red-600 hover:bg-red-100"
                                    title={bilingual(language, 'حذف', 'Delete')}
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: Schedule Exceptions (administrator only) */}
            {activeTab === 'exceptions' && isAdmin && (
              <div className="card p-6 rounded-t-none space-y-6 animate-fade-in">
                {/* Doctor Picker */}
                <div className="flex items-center gap-3 border-b border-neutral-100 pb-4">
                  <label className="text-xs font-semibold text-neutral-700">
                    {bilingual(language, 'اختر الطبيب:', 'Select Doctor:')}
                  </label>
                  <select
                    value={selectedDoctorSlug}
                    onChange={(e) => setSelectedDoctorSlug(e.target.value)}
                    disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                    className="input-field py-1.5 text-xs max-w-xs"
                  >
                    {doctors.map((d) => (
                      <option key={d.slug} value={d.slug}>
                        {english ? d.name_en : d.name_ar}
                        {!d.is_active ? (english ? ' (Inactive)' : ' (معطل)') : ''}
                      </option>
                    ))}
                  </select>
                </div>

                {doctors.find((d) => d.slug === selectedDoctorSlug)?.is_active === false && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 flex-shrink-0" />
                    <span>
                      {bilingual(
                        language,
                        'تنبيه: هذا الطبيب معطل حالياً؛ لن تكون مواعيده متاحة للحجز الإلكتروني للجمهور حتى يتم تفعيله من تبويب أطباء العيادة.',
                        'Notice: This doctor is currently inactive; their hours will not be offered for new online bookings until activated in Doctor Profiles.',
                      )}
                    </span>
                  </div>
                )}

                {/* Add Exception Form */}
                <div className="bg-neutral-50 p-4 rounded-xl border border-neutral-200 space-y-3">
                  <h5 className="font-semibold text-xs text-neutral-800">
                    {bilingual(language, 'إضافة استثناء أو إجازة لطبيب', 'Add Date-Specific Exception / Closure')}
                  </h5>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'التاريخ', 'Date')}
                      </label>
                      <input
                        type="date"
                        value={newExDate}
                        onChange={(e) => setNewExDate(e.target.value)}
                        disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                        className="input-field py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'النوع', 'Kind')}
                      </label>
                      <select
                        value={newExKind}
                        onChange={(e) => setNewExKind(e.target.value as 'closed' | 'hours')}
                        disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                        className="input-field py-1.5 text-xs"
                      >
                        <option value="closed">{bilingual(language, 'إغلاق كامل (إجازة)', 'Full Day Closure')}</option>
                        <option value="hours">{bilingual(language, 'ساعات العمل المتاحة لهذا اليوم', 'Available working hours for this day')}</option>
                      </select>
                    </div>

                    {newExKind === 'hours' && (
                      <div className="space-y-2 sm:col-span-3">
                      <p className="text-xs text-amber-800">
                        {bilingual(
                          language,
                          'أدخل الفترة التي سيعمل فيها الطبيب فعلًا، وليس فترة غيابه. الحجوزات خارج ساعات العمل المحددة ستظهر كمتأثرة. مثال: إذا كان غائبًا من 10:00 إلى 15:00 وسيعود بعدها، أدخل وقت عودته حتى نهاية دوامه.',
                          'Enter the hours the doctor will actually be available, not the absence window. Bookings outside these hours are marked as affected. Example: for absence from 10:00 to 15:00 with work resuming afterward, enter the return time through the end of the workday.',
                        )}
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="text-xs text-neutral-500 mb-1 block">
                            {bilingual(language, 'من', 'From')}
                          </label>
                          <input
                            type="time"
                            value={newExStartsAt}
                            onChange={(e) => setNewExStartsAt(e.target.value)}
                            disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                            className="input-field py-1.5 text-xs"
                          />
                        </div>
                        <div>
                          <label className="text-xs text-neutral-500 mb-1 block">
                            {bilingual(language, 'إلى', 'To')}
                          </label>
                          <input
                            type="time"
                            value={newExEndsAt}
                            onChange={(e) => setNewExEndsAt(e.target.value)}
                            disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                            className="input-field py-1.5 text-xs"
                          />
                        </div>
                      </div>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'سبب الاستثناء (عربي)', 'Reason (Arabic)')}
                      </label>
                      <input
                        type="text"
                        value={newExReasonAr}
                        onChange={(e) => setNewExReasonAr(e.target.value)}
                        disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                        placeholder="إجازة سنوية / مؤتمر طبي"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-xs text-neutral-500 mb-1 block">
                        {bilingual(language, 'سبب الاستثناء (إنجليزي)', 'Reason (English)')}
                      </label>
                      <input
                        type="text"
                        value={newExReasonEn}
                        onChange={(e) => setNewExReasonEn(e.target.value)}
                        disabled={Boolean(scheduleExceptionPreview) || scheduleExceptionBusy}
                        placeholder="Annual leave / Medical conference"
                        className="input-field py-1.5 text-xs"
                      />
                    </div>
                  </div>

                  <button
                    onClick={() => void handleAddException()}
                    disabled={!newExDate || scheduleExceptionBusy || Boolean(scheduleExceptionPreview)}
                    className="btn-primary py-1.5 px-4 text-xs flex items-center gap-1 disabled:opacity-40"
                  >
                    <Plus className="w-4 h-4" />
                    {scheduleExceptionBusy
                      ? bilingual(language, 'جارٍ التحضير…', 'Preparing…')
                      : bilingual(language, 'معاينة الحجوزات المتأثرة', 'Preview affected appointments')}
                  </button>
                </div>

                {scheduleExceptionPreview && (
                  <section className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3" aria-label={bilingual(language, 'معاينة تأثير الاستثناء', 'Schedule exception impact preview')} data-testid="schedule-exception-impact-preview">
                    <div>
                      <h5 className="font-semibold text-sm text-amber-950">
                        {bilingual(language, 'معاينة قبل الحفظ', 'Review before saving')} · {scheduleExceptionPreview.exception_date}
                      </h5>
                      <p className="text-xs text-amber-950 mt-1">
                        {scheduleExceptionPreview.kind === 'closed'
                          ? bilingual(language, 'إغلاق كامل لليوم', 'Full-day closure')
                          : bilingual(language,
                            `ساعات العمل المتاحة المقترحة: ${scheduleExceptionPreview.starts_at_local}–${scheduleExceptionPreview.ends_at_local} بتوقيت القاهرة`,
                            `Proposed available working hours: ${scheduleExceptionPreview.starts_at_local}–${scheduleExceptionPreview.ends_at_local} Cairo time`)}
                      </p>
                      {(scheduleExceptionPreview.reason_ar || scheduleExceptionPreview.reason_en) && (
                        <p className="text-xs text-amber-900 mt-1">{scheduleExceptionPreview.reason_ar || scheduleExceptionPreview.reason_en}</p>
                      )}
                      <p className="text-xs text-amber-900 mt-1">
                        {bilingual(language, `الحجوزات المتأثرة: ${scheduleExceptionPreview.affected.length}. لن يُنقل أي حجز تلقائيًا.`, `Affected appointments: ${scheduleExceptionPreview.affected.length}. No appointment will be moved automatically.`)}
                      </p>
                    </div>
                    {scheduleExceptionPreview.affected.length > 0 ? (
                      <ul className="space-y-2 max-h-64 overflow-y-auto">
                        {scheduleExceptionPreview.affected.map((item) => (
                          <li key={item.id} className="rounded-lg bg-white border border-amber-200 p-3 text-xs">
                            <div className="font-semibold">{item.booking_reference || item.id.slice(0, 8)} · {item.full_name}</div>
                            <div className="mt-1">
                              {new Intl.DateTimeFormat(english ? 'en' : 'ar-EG', {
                                timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short',
                              }).format(new Date(item.starts_at))}
                              {' · '}
                              {item.services.map((service) => service.service).join(', ')}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs text-neutral-700">{bilingual(language, 'لا توجد حجوزات قائمة متأثرة.', 'No active appointments are affected.')}</p>
                    )}
                    <div className="flex gap-2">
                      <button type="button" className="btn-primary py-1.5 px-3 text-xs" onClick={() => void handleConfirmExceptionPreview()} disabled={scheduleExceptionBusy}>
                        {bilingual(language, 'تأكيد حفظ الاستثناء', 'Confirm exception')}
                      </button>
                      <button type="button" className="btn-outline py-1.5 px-3 text-xs" onClick={() => setScheduleExceptionPreview(null)} disabled={scheduleExceptionBusy}>
                        {bilingual(language, 'إلغاء المعاينة', 'Discard preview')}
                      </button>
                    </div>
                    <p className="text-[11px] text-neutral-600">{bilingual(language, 'تنتهي المعاينة خلال 15 دقيقة. إذا تغيّرت الحجوزات، ستظهر معاينة جديدة للمراجعة.', 'Preview expires in 15 minutes. If appointments change, a new preview must be reviewed.')}</p>
                  </section>
                )}

                {/* Existing Exceptions */}
                <div>
                  <h5 className="font-bold text-neutral-900 text-sm mb-3">
                    {bilingual(language, 'الاستثناءات المسجلة لهذا الطبيب', 'Registered Schedule Exceptions')}
                  </h5>
                  {currentDoctorExceptions.length === 0 ? (
                    <p className="text-neutral-400 text-xs py-4">
                      {bilingual(language, 'لا توجد استثناءات مسجلة.', 'No exceptions configured.')}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left rtl:text-right text-xs">
                        <thead className="bg-neutral-50 text-neutral-500 uppercase">
                          <tr>
                            <th className="p-3">{bilingual(language, 'التاريخ', 'Date')}</th>
                            <th className="p-3">{bilingual(language, 'النوع', 'Kind')}</th>
                            <th className="p-3">{bilingual(language, 'التوقيت', 'Times')}</th>
                            <th className="p-3">{bilingual(language, 'السبب', 'Reason')}</th>
                            <th className="p-3 text-center">{bilingual(language, 'إجراء', 'Action')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-100">
                          {currentDoctorExceptions.map((ex) => (
                            <tr key={ex.id}>
                              <td className="p-3 font-semibold text-neutral-900">{ex.exception_date}</td>
                              <td className="p-3">
                                <span
                                  className={`px-2 py-0.5 rounded text-xs font-semibold ${
                                    ex.kind === 'closed'
                                      ? 'bg-red-100 text-red-800'
                                      : 'bg-primary-100 text-primary-800'
                                  }`}
                                >
                                  {ex.kind === 'closed' ? 'Closed' : 'Custom Hours'}
                                </span>
                              </td>
                              <td className="p-3 text-neutral-600">
                                {ex.kind === 'closed'
                                  ? '-'
                                  : `${ex.starts_at_local} - ${ex.ends_at_local}`}
                              </td>
                              <td className="p-3 text-neutral-600">
                                {english ? ex.reason_en || ex.reason_ar : ex.reason_ar || ex.reason_en || '-'}
                              </td>
                              <td className="p-3 text-center">
                                <button
                                  onClick={() => handleDeleteException(ex.id)}
                                  className="p-1.5 rounded-lg bg-red-50 text-red-600 hover:bg-red-100"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 4: Services Durations, Buffers & Doctor Eligibility
                (administrator only) */}
            {activeTab === 'services' && isAdmin && (
              <div className="card p-6 rounded-t-none space-y-6 animate-fade-in">
                <section className="rounded-xl border border-primary-200 bg-primary-50/50 p-4 space-y-3">
                  <div>
                    <h4 className="font-bold text-neutral-900 text-sm">{bilingual(language, 'وسيلة الدفع وتعليماتها للمرضى', 'Patient Payment Method & Instructions')}</h4>
                    <p className="mt-1 text-xs text-neutral-600">{bilingual(language, 'هذه البيانات عامة وتظهر للمرضى. لا تضع هنا كلمات مرور أو مفاتيح API أو بيانات سرية.', 'These details are public and shown to patients. Do not enter passwords, API keys, or secrets here.')}</p>
                  </div>
                  <div className="grid md:grid-cols-2 gap-3">
                    <label className="text-xs text-neutral-600">{bilingual(language, 'اسم وسيلة الدفع', 'Payment method name')}
                      <input className="input-field mt-1 w-full" maxLength={100} value={clinicPaymentSettings.payment_method_name} onChange={(event) => setClinicPaymentSettings((value) => ({ ...value, payment_method_name: event.target.value }))} placeholder={bilingual(language, 'مثال: إنستاباي', 'e.g. InstaPay')} />
                    </label>
                    <label className="text-xs text-neutral-600">{bilingual(language, 'رقم الحساب أو رابط الدفع', 'Account number or payment link')}
                      <input className="input-field mt-1 w-full" maxLength={200} value={clinicPaymentSettings.payment_method_account} onChange={(event) => setClinicPaymentSettings((value) => ({ ...value, payment_method_account: event.target.value }))} />
                    </label>
                    <label className="text-xs text-neutral-600">{bilingual(language, 'تعليمات الدفع بالعربية', 'Arabic payment instructions')}
                      <textarea className="input-field mt-1 w-full" rows={3} maxLength={1000} value={clinicPaymentSettings.payment_instructions_ar} onChange={(event) => setClinicPaymentSettings((value) => ({ ...value, payment_instructions_ar: event.target.value }))} />
                    </label>
                    <label className="text-xs text-neutral-600">{bilingual(language, 'تعليمات الدفع بالإنجليزية', 'English payment instructions')}
                      <textarea className="input-field mt-1 w-full" rows={3} maxLength={1000} value={clinicPaymentSettings.payment_instructions_en} onChange={(event) => setClinicPaymentSettings((value) => ({ ...value, payment_instructions_en: event.target.value }))} />
                    </label>
                  </div>
                  <button type="button" onClick={() => void handleSaveClinicPaymentSettings()} disabled={savingClinicPaymentSettings} className="btn-primary py-2 px-4 text-xs disabled:opacity-50">
                    {savingClinicPaymentSettings ? bilingual(language, 'جارٍ الحفظ…', 'Saving…') : bilingual(language, 'حفظ وسيلة الدفع', 'Save Payment Method')}
                  </button>
                </section>
                <div>
                  <h4 className="font-bold text-neutral-900 text-base mb-1">
                    {bilingual(language, 'إعدادات الخدمات وتأهيل الأطباء', 'Service Durations & Doctor Eligibility')}
                  </h4>
                  <p className="text-xs text-neutral-500 mb-4">
                    {bilingual(
                      language,
                      'حدد مدة كل خدمة بالدقائق وفترة الفاصل (Buffer). الخدمات التي لا تحتوي على مدة محددة يتم تعطيل حجزها الإلكتروني تلقائياً. كما يمكنك تحديد أي الأطباء يقدم هذه الخدمة.',
                      'Configure service duration and post-service buffer in minutes. Services without a duration cannot be booked online. Check boxes to assign doctors to services.',
                    )}
                  </p>
                </div>

                <div className="space-y-4">
                  {services.map((s) => {
                    const isBookable =
                      s.duration_minutes !== null &&
                      s.duration_minutes > 0 &&
                      s.buffer_minutes !== null &&
                      s.buffer_minutes >= 0;
                    return (
                      <div
                        key={s.slug}
                        className={`p-4 rounded-xl border-2 transition-colors ${
                          isBookable
                            ? 'border-neutral-200 bg-white'
                            : 'border-amber-200 bg-amber-50/40'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-neutral-100 pb-3 mb-3">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-sm text-neutral-900">
                                {english ? s.name_en : s.name_ar}
                              </span>
                              {!isBookable ? (
                                <span className="px-2 py-0.5 rounded text-xs bg-amber-100 text-amber-800 font-medium">
                                  {bilingual(
                                    language,
                                    'غير متاح للحجز الإلكتروني (المدة أو الفاصل غير محدد)',
                                    'Not Bookable (Duration or Buffer Unset)',
                                  )}
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-xs bg-emerald-100 text-emerald-800 font-medium">
                                  {bilingual(
                                    language,
                                    s.buffer_minutes === 0 ? 'متاح (فاصل: ٠ د)' : `متاح (فاصل: ${s.buffer_minutes} د)`,
                                    s.buffer_minutes === 0 ? 'Bookable (0 min buffer)' : `Bookable (${s.buffer_minutes}m buffer)`,
                                  )}
                                </span>
                              )}
                            </div>
                            <span className="text-xs text-neutral-400 font-mono">{s.slug}</span>
                          </div>

                          <div className="flex items-center gap-3">
                            <div className="flex items-center gap-1.5 text-xs">
                              <span className="text-neutral-500">{bilingual(language, 'المدة (د):', 'Duration (m):')}</span>
                              <input
                                type="number"
                                min="0"
                                step="5"
                                placeholder={bilingual(language, 'غير محدد', 'Unset')}
                                value={s.duration_minutes ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value === '' ? null : parseInt(e.target.value, 10);
                                  setServices((prev) =>
                                    prev.map((item) => (item.slug === s.slug ? { ...item, duration_minutes: val } : item)),
                                  );
                                }}
                                className="input-field w-20 py-1 text-xs"
                              />
                            </div>

                            <div className="flex items-center gap-1.5 text-xs">
                              <span className="text-neutral-500">{bilingual(language, 'فاصل (د):', 'Buffer (m):')}</span>
                              <input
                                type="number"
                                min="0"
                                step="5"
                                placeholder={bilingual(language, 'غير محدد', 'Unset')}
                                value={s.buffer_minutes === null ? '' : s.buffer_minutes}
                                onChange={(e) => {
                                  const val = e.target.value === '' ? null : Math.max(0, parseInt(e.target.value, 10));
                                  setServices((prev) =>
                                    prev.map((item) => (item.slug === s.slug ? { ...item, buffer_minutes: isNaN(val as number) ? null : val } : item)),
                                  );
                                }}
                                className="input-field w-20 py-1 text-xs"
                              />
                            </div>

                            <div className="flex items-center gap-1.5 text-xs">
                              <span className="text-neutral-500">{bilingual(language, 'السعر الأساسي (ج.م):', 'Base (EGP):')}</span>
                              <input
                                type="number"
                                min="0"
                                step="10"
                                placeholder={bilingual(language, 'غير محدد', 'Unset')}
                                value={s.price_egp ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value === '' ? null : Math.max(0, parseFloat(e.target.value));
                                  setServices((prev) =>
                                    prev.map((item) => (item.slug === s.slug ? { ...item, price_egp: isNaN(val as number) ? null : val } : item)),
                                  );
                                }}
                                className="input-field w-24 py-1 text-xs"
                              />
                            </div>

                            <div className="flex items-center gap-1.5 text-xs">
                              <span className="text-neutral-500">{bilingual(language, 'العربون %:', 'Deposit %:')}</span>
                              <input
                                type="number"
                                min="0"
                                max="100"
                                step="0.01"
                                placeholder={bilingual(language, 'غير محدد', 'Unset')}
                                value={s.deposit_percentage ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value === '' ? null : Number(e.target.value);
                                  setServices((prev) => prev.map((item) => item.slug === s.slug ? { ...item, deposit_percentage: val === null || Number.isNaN(val) ? null : val } : item));
                                }}
                                className="input-field w-20 py-1 text-xs"
                                title={bilingual(language, 'اتركه فارغًا حتى يضبط الأدمن النسبة؛ 0% يعني لا يلزم عربون.', 'Leave unset until configured; 0% means no deposit is required.')}
                              />
                            </div>

                            <button
                              onClick={() => handleSaveService(s)}
                              className="btn-primary py-1 px-3 text-xs"
                            >
                              {bilingual(language, 'حفظ', 'Save')}
                            </button>
                          </div>
                        </div>

                        {/* Doctor Eligibility & Overrides for this service */}
                        <div>
                          <label className="text-xs font-semibold text-neutral-600 block mb-2">
                            {bilingual(language, 'الأطباء المؤهلون وأسعارهم (الموروثة والمخصصة):', 'Eligible Doctors & Pricing (Inherited vs Overrides):')}
                          </label>
                          <div className="flex flex-wrap gap-2">
                            {doctors.map((d) => {
                              const dsRow = doctorServices.find(
                                (ds) => ds.doctor_slug === d.slug && ds.service_slug === s.slug,
                              );
                              const isAssigned = dsRow !== undefined;
                              const hasOverride = dsRow !== undefined && dsRow.price_egp !== null && dsRow.price_egp !== undefined;
                              return (
                                <div key={d.slug} className="flex items-center gap-1.5 bg-neutral-50 p-1.5 rounded-lg border border-neutral-200">
                                  <button
                                    type="button"
                                    onClick={() => toggleDoctorService(d.slug, s.slug, isAssigned)}
                                    className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors flex items-center gap-1.5 ${
                                      isAssigned
                                        ? 'bg-primary-50 border-primary-400 text-primary-800'
                                        : 'bg-white border-neutral-200 text-neutral-500 hover:border-neutral-300'
                                    }`}
                                  >
                                    <span
                                      className={`w-2 h-2 rounded-full ${
                                        isAssigned ? 'bg-primary-600' : 'bg-neutral-300'
                                      }`}
                                    />
                                    <span>{english ? d.name_en : d.name_ar}</span>
                                  </button>
                                  {dsRow && (
                                    <div className="flex items-center gap-1 text-[11px]">
                                      <span className="text-neutral-400">
                                        {hasOverride
                                          ? bilingual(language, 'مخصص:', 'Override:')
                                          : bilingual(language, 'موروث:', 'Inherited:')}
                                      </span>
                                      <input
                                        type="number"
                                        min="0"
                                        step="10"
                                        placeholder={s.price_egp !== null && s.price_egp !== undefined ? `${s.price_egp}` : bilingual(language, 'فارغ', 'None')}
                                        value={dsRow.price_egp ?? ''}
                                        onChange={(e) => {
                                          // Local edit only; the committed write happens on blur/Enter
                                          // so partial typing never stamps a wrong override price.
                                          const text = e.target.value;
                                          setDoctorServices((prev) =>
                                            prev.map((ds) =>
                                              ds.doctor_slug === d.slug && ds.service_slug === s.slug
                                                ? { ...ds, price_egp: text === '' ? null : Math.max(0, parseFloat(text)) }
                                                : ds,
                                            ),
                                          );
                                        }}
                                        onBlur={(e) => {
                                          const text = e.target.value;
                                          const parsed = text === '' ? null : parseFloat(text);
                                          const value = parsed === null || Number.isNaN(parsed) || parsed < 0 ? null : parsed;
                                          void handleSaveDoctorServicePrice(d.slug, s.slug, value);
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') e.currentTarget.blur();
                                        }}
                                        className="input-field w-16 py-0.5 px-1.5 text-[11px]"
                                        title={bilingual(language, 'حدد سعراً مخصصاً لهذا الطبيب أو اتركه فارغاً لوراثة السعر الأساسي', 'Set custom price for this doctor, or clear to inherit service base price')}
                                      />
                                      <span className="text-neutral-400">{bilingual(language, 'ج.م', 'EGP')}</span>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {activeTab === 'finance' && isAdmin && <AdminFinancePanel />}
            {activeTab === 'analytics' && isAdmin && <div className="card p-6 rounded-t-none animate-fade-in"><AdminAnalyticsPanel /></div>}
          </div>
        )}
      </div>
    </div>
  );
}
