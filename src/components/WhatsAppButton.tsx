import { MessageCircle } from 'lucide-react';
import { whatsappLink } from '../data/clinic';
import { useLanguage, bilingual } from '../lib/language-context';

export default function WhatsAppButton() {
  const { language } = useLanguage();
  return (
    <a
      href={whatsappLink(bilingual(language, 'مرحباً، أود حجز موعد في عيادات بيور سمايل.', 'Hello, I would like to book an appointment at Pure Smile Dental Clinics.'))}
      target="_blank"
      rel="noopener noreferrer"
      className="fixed bottom-6 end-6 z-50 w-14 h-14 rounded-full bg-accent-500 text-white flex items-center justify-center shadow-2xl shadow-accent-500/40 hover:bg-accent-600 transition-all duration-300 hover:scale-110 animate-pulse-soft"
      aria-label={bilingual(language, 'تواصل عبر واتساب', 'Contact via WhatsApp')}
    >
      <MessageCircle className="w-7 h-7" />
      <span className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 rounded-full border-2 border-white" />
    </a>
  );
}
