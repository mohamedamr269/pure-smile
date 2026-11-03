import { Link } from 'react-router-dom';
import { Calendar, MessageCircle, Phone } from 'lucide-react';
import { whatsappLink, phoneLink } from '../data/clinic';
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
    <section className="py-16 lg:py-24 bg-gradient-to-br from-primary-600 via-primary-700 to-primary-800 relative overflow-hidden">
      <div className="absolute inset-0 opacity-10" style={{ backgroundImage: 'radial-gradient(circle at 20% 50%, white 1px, transparent 1px)', backgroundSize: '32px 32px' }} />
      <div className="container-page relative">
        <div className="max-w-3xl mx-auto text-center">
          <h2 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold text-white leading-tight">
            {title ?? bilingual(language, 'ابتسامتك الصحية تبدأ من هنا', 'Ready for a Healthier, Brighter Smile?')}
          </h2>
          <p className="mt-4 text-lg text-primary-100 leading-relaxed">
            {subtitle ?? bilingual(language, 'احجز موعدك اليوم واستمتع برعاية أسنان مريحة تناسب احتياجاتك.', 'Book your appointment today and experience gentle, world-class dental care tailored to you.')}
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mt-8">
            <Link to="/booking" className="inline-flex items-center justify-center gap-2 px-7 py-3.5 bg-white text-primary-700 font-semibold rounded-xl hover:bg-primary-50 transition-all duration-300 shadow-lg hover:shadow-xl hover:-translate-y-0.5">
              <Calendar className="w-5 h-5" />
              {bilingual(language, 'احجز موعدك', 'Book an Appointment')}
            </Link>
            <a href={whatsappLink(bilingual(language, 'مرحباً، أود حجز موعد.', 'Hello, I would like to book an appointment.'))} target="_blank" rel="noopener noreferrer" className="inline-flex items-center justify-center gap-2 px-7 py-3.5 bg-accent-500 text-white font-semibold rounded-xl hover:bg-accent-600 transition-all duration-300 shadow-lg hover:shadow-xl hover:-translate-y-0.5">
              <MessageCircle className="w-5 h-5" />
              {bilingual(language, 'تواصل عبر واتساب', 'Contact via WhatsApp')}
            </a>
            <a href={phoneLink} className="inline-flex items-center justify-center gap-2 px-7 py-3.5 border-2 border-white/30 text-white font-semibold rounded-xl hover:bg-white/10 transition-all duration-300">
              <Phone className="w-5 h-5" />
              {bilingual(language, 'اتصل بنا', 'Call Us')}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
