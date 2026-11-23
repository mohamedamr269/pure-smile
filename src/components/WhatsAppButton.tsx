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
      className="fixed bottom-6 end-6 z-50 w-14 h-14 rounded-full bg-accent-600 text-white flex items-center justify-center shadow-lg shadow-neutral-900/15 hover:bg-accent-700 transition-colors duration-150 active:scale-95"
      aria-label={bilingual(language, 'تواصل عبر واتساب', 'Contact via WhatsApp')}
    >
      <MessageCircle className="w-7 h-7" />
    </a>
  );
}
