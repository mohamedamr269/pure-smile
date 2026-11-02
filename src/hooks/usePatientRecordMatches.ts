import { useEffect, useState } from 'react';
import { searchPatientRecords } from '../lib/onlineBooking';
import type { PatientRecord } from '../lib/patientRecords';

export function usePatientRecordMatches(fullName: string, phone: string, enabled = true, email = ''): PatientRecord[] {
  const [records, setRecords] = useState<PatientRecord[]>([]);

  useEffect(() => {
    if (!enabled) {
      setRecords([]);
      return;
    }

    const phoneQuery = phone.trim();
    const emailQuery = email.trim();
    const nameQuery = fullName.trim();
    const queries = [
      ...(phoneQuery.length >= 6 ? [phoneQuery] : []),
      ...(emailQuery.includes('@') ? [emailQuery] : []),
      ...(!phoneQuery && !emailQuery && nameQuery.length >= 2 ? [nameQuery] : []),
    ];
    if (queries.length === 0) {
      setRecords([]);
      return;
    }

    setRecords([]);
    let active = true;
    const timer = setTimeout(() => {
      void Promise.all(queries.map((query) => searchPatientRecords(query))).then((results) => {
        if (active) {
          const byId = new Map<string, PatientRecord>();
          for (const result of results) if (result.ok) for (const record of result.records) byId.set(record.id, record);
          setRecords([...byId.values()]);
        }
      }).catch(() => {
        if (active) setRecords([]);
      });
    }, 200);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled, fullName, phone, email]);

  return records;
}
