import { Link } from 'react-router-dom';
import { Calendar, MessageCircle } from 'lucide-react';
import { whatsappLink } from '../data/clinic';
import { useLanguage, bilingual } from '../lib/language-context';

type Props = {
  title?: string;
  subtitle?: string;
};

export default function CTASection({
  title,
  subtitle,
}: Props) {
  const { language } = useLanguage();
  return (
    <section className="py-16 lg:py-24 bg-primary-800">
      <div className="container-page">
        <div className="max-w-3xl mx-auto text-center">
          <h2 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold text-white leading-tight">
            {title ?? bilingual(language, 'ابتسامتك الصحية تبدأ من هنا', 'Ready for a Healthier, Brighter Smile?')}
          </h2>
          <p className="mt-4 text-lg text-primary-100 leading-relaxed">
            {subtitle ?? bilingual(language, 'احجز موعدك اليوم واستمتع برعاية أسنان مريحة تناسب احتياجاتك.', 'Book your appointment today and experience gentle, world-class dental care tailored to you.')}
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 mt-8">
            <Link to="/booking" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-white px-6 py-3 font-medium text-primary-800 transition-colors hover:bg-primary-50 active:scale-[0.98]">
              <Calendar className="w-5 h-5" />
              {bilingual(language, 'احجز موعدك', 'Book an Appointment')}
            </Link>
            <a href={whatsappLink(bilingual(language, 'مرحباً، أود حجز موعد.', 'Hello, I would like to book an appointment.'))} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-white/25 px-6 py-3 font-medium text-white transition-colors hover:bg-white/10">
              <MessageCircle className="w-5 h-5" />
              {bilingual(language, 'تواصل عبر واتساب', 'Contact via WhatsApp')}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
