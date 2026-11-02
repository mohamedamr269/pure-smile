import { bilingual } from '../lib/language';
import { findClearPatientMatch, type PatientRecord } from '../lib/patientRecords';

type Props = {
  records: PatientRecord[];
  fullName: string;
  phone: string;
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
  language,
  onSelect,
  testId,
  className = '',
  showEmail = false,
}: Props) {
  const clearMatch = findClearPatientMatch(records, phone, fullName);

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
