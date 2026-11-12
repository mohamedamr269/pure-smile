import { createContext, useContext } from 'react';

export type Language = 'ar' | 'en';

type LanguageContextValue = {
  language: Language;
  setLanguage: (language: Language) => void;
};

export const LanguageContext = createContext<LanguageContextValue | null>(null);

export function useLanguage() {
  const context = useContext(LanguageContext);
  if (!context) throw new Error('useLanguage must be used within LanguageProvider');
  return context;
}

export const bilingual = (language: Language, ar: string, en: string) =>
  language === 'ar' ? ar : en;
