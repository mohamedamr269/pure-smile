import { MessageCircle } from 'lucide-react';
import { whatsappLink } from '../data/clinic';

export default function WhatsAppButton() {
  return (
    <a
      href={whatsappLink('Hello, I would like to book an appointment at BrightSmile Dental Clinic.')}
      target="_blank"
      rel="noopener noreferrer"
      className="fixed bottom-6 right-6 z-50 w-14 h-14 rounded-full bg-accent-500 text-white flex items-center justify-center shadow-2xl shadow-accent-500/40 hover:bg-accent-600 transition-all duration-300 hover:scale-110 animate-pulse-soft"
      aria-label="Contact via WhatsApp"
    >
      <MessageCircle className="w-7 h-7" />
      <span className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 rounded-full border-2 border-white" />
    </a>
  );
}
