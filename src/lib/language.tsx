import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { LanguageContext, type Language } from './language-context';

export type { Language } from './language-context';

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState<Language>(() =>
    localStorage.getItem('clinic-language') === 'en' ? 'en' : 'ar',
  );

  useEffect(() => {
    localStorage.setItem('clinic-language', language);
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    document.title = language === 'ar'
      ? 'عيادات بيور سمايل لطب الأسنان | القاهرة الجديدة'
      : 'Pure Smile Dental Clinics | New Cairo';
  }, [language]);

  const value = useMemo(() => ({ language, setLanguage }), [language]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}
