import { useEffect, useState } from 'react';
import { searchPatientRecords } from '../lib/onlineBooking';
import type { PatientRecord } from '../lib/patientRecords';

export function usePatientRecordMatches(fullName: string, phone: string, enabled = true): PatientRecord[] {
  const [records, setRecords] = useState<PatientRecord[]>([]);

  useEffect(() => {
    if (!enabled) {
      setRecords([]);
      return;
    }

    const phoneQuery = phone.trim();
    const nameQuery = fullName.trim();
    const query = phoneQuery.length >= 6 ? phoneQuery : nameQuery.length >= 2 ? nameQuery : '';
    if (!query) {
      setRecords([]);
      return;
    }

    setRecords([]);
    let active = true;
    const timer = setTimeout(() => {
      void searchPatientRecords(query).then((result) => {
        if (active) setRecords(result.ok ? result.records : []);
      }).catch(() => {
        if (active) setRecords([]);
      });
    }, 200);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled, fullName, phone]);

  return records;
}
