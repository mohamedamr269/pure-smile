import { bilingual } from '../lib/language-context';
import { emailsMatch, findClearPatientMatch, phonesMatch, type PatientRecord } from '../lib/patientRecords';

type Props = {
  records: PatientRecord[];
  fullName: string;
  phone: string;
  email?: string;
  language: 'ar' | 'en';
  onSelect: (record: PatientRecord) => void;
  testId: string;
  className?: string;
  showEmail?: boolean;
};

export default function PatientRecordMatchCandidates({
  records,
  fullName,
  phone,
  email = '',
  language,
  onSelect,
  testId,
  className = '',
  showEmail = false,
}: Props) {
  const clearMatch = findClearPatientMatch(records, phone, fullName);
  const contactMatch = records.some((record) => phonesMatch(record.phone, phone) || emailsMatch(record.email, email));

  if (records.length === 0) return null;

  return (
    <div className={`rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 ${className}`} data-testid={testId}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-amber-900">
          {bilingual(language, 'سجلات مطابقة محتملة:', 'Potential matching records found:')}
        </span>
        <span className="text-amber-700">
          {bilingual(language, 'اختر السجل صراحةً لإعادة استخدامه', 'Select a record explicitly to reuse it')}
        </span>
      </div>
      {contactMatch && <p className="text-xs font-medium text-red-800" role="alert">{bilingual(language, 'الهاتف أو البريد مسجل بالفعل. اختر سجلًا موجودًا؛ لا يمكن إنشاء سجل جديد ببيانات الاتصال نفسها.', 'This phone or email is already registered. Select an existing record; a new profile cannot use the same contact details.')}</p>}
      <ul className="divide-y divide-amber-200 text-xs" aria-label={bilingual(language, 'المطابقات المحتملة', 'Potential patient matches')}>
        {records.map((record) => (
          <li key={record.id} className="py-2 flex items-center justify-between gap-3">
            <div>
              <strong className="text-neutral-900">{record.full_name}</strong>
              <span className="mx-2 text-neutral-600">
                {bilingual(language, 'رقم المريض', 'Patient ID')}: <code className="select-all">{record.patient_code}</code> · {record.phone}
                {showEmail && record.email ? ` · ${record.email}` : ''}
              </span>
              {clearMatch?.id === record.id && (
                <span className="inline-block rounded bg-green-100 px-1.5 py-0.5 font-medium text-green-800">
                  {bilingual(language, 'تطابق واضح', 'Clear match')}
                </span>
              )}
            </div>
            <button type="button" className="btn-outline shrink-0 px-2.5 py-1 text-xs" onClick={() => onSelect(record)}>
              {bilingual(language, 'اختيار هذا السجل', 'Select this record')}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
