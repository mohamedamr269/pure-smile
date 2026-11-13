import { Link } from 'react-router-dom';
import {
  Phone,
  Mail,
  MapPin,
  Clock,
  Facebook,
  Instagram,
  Twitter,
  Youtube,
  Calendar,
  MessageCircle,
} from 'lucide-react';
import { clinicInfo, navLinks, whatsappLink, phoneLink } from '../data/clinic';
import { useLanguage, bilingual } from '../lib/language-context';

export default function Footer() {
  const { language } = useLanguage();
  const english = language === 'en';
  return (
    <footer className="bg-neutral-900 text-neutral-300 pt-16 pb-8">
      <div className="container-page">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-10 lg:gap-8">
          <div className="lg:col-span-1">
            <div className="flex items-center gap-2 mb-4">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-primary-500 to-primary-700 flex items-center justify-center text-white font-display font-bold text-lg">
                {bilingual(language, 'ب', 'P')}
              </div>
              <span className="font-display font-bold text-xl text-white">{bilingual(language, 'بيور سمايل', 'Pure Smile')}</span>
            </div>
            <p className="text-sm leading-relaxed text-neutral-400 mb-6">
              {english ? `${clinicInfo.taglineEn}. We provide compassionate dental care for the whole family in a welcoming environment.` : `${clinicInfo.tagline}. نقدم رعاية متكاملة لأسنان الأسرة بأحدث الأساليب وفي أجواء مريحة.`}
            </p>
            <div className="flex gap-3">
              <a href={clinicInfo.social.facebook} target="_blank" rel="noopener noreferrer" className="w-9 h-9 rounded-lg bg-neutral-800 flex items-center justify-center hover:bg-primary-600 transition-colors" aria-label="Facebook">
                <Facebook className="w-4 h-4" />
              </a>
              <a href={clinicInfo.social.instagram} target="_blank" rel="noopener noreferrer" className="w-9 h-9 rounded-lg bg-neutral-800 flex items-center justify-center hover:bg-primary-600 transition-colors" aria-label="Instagram">
                <Instagram className="w-4 h-4" />
              </a>
              <a href={clinicInfo.social.twitter} target="_blank" rel="noopener noreferrer" className="w-9 h-9 rounded-lg bg-neutral-800 flex items-center justify-center hover:bg-primary-600 transition-colors" aria-label="Twitter">
                <Twitter className="w-4 h-4" />
              </a>
              <a href={clinicInfo.social.youtube} target="_blank" rel="noopener noreferrer" className="w-9 h-9 rounded-lg bg-neutral-800 flex items-center justify-center hover:bg-primary-600 transition-colors" aria-label="YouTube">
                <Youtube className="w-4 h-4" />
              </a>
            </div>
          </div>

          <div>
            <h4 className="font-display font-semibold text-white mb-4 text-base">{bilingual(language, 'روابط سريعة', 'Quick Links')}</h4>
            <ul className="space-y-2.5">
              {navLinks.map((link) => (
                <li key={link.path}>
                  <Link to={link.path} className="text-sm text-neutral-400 hover:text-primary-400 transition-colors">
                    {english ? link.labelEn : link.label}
                  </Link>
                </li>
              ))}
              <li>
                <Link to="/feedback" className="text-sm text-neutral-400 hover:text-primary-400 transition-colors">
                  {english ? 'Share Your Feedback' : 'شاركنا رأيك'}
                </Link>
              </li>
              <li>
                <Link to="/staff" className="text-sm text-neutral-400 hover:text-primary-400 transition-colors">
                  {english ? 'Staff Portal' : 'بوابة الموظفين'}
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h4 className="font-display font-semibold text-white mb-4 text-base">{bilingual(language, 'تواصل معنا', 'Contact')}</h4>
            <ul className="space-y-3">
              <li className="flex items-start gap-3 text-sm">
                <MapPin className="w-4 h-4 mt-0.5 text-primary-400 flex-shrink-0" />
                <span className="text-neutral-400">{english ? clinicInfo.addressEn : clinicInfo.address}</span>
              </li>
              <li className="flex items-center gap-3 text-sm">
                <Phone className="w-4 h-4 text-primary-400 flex-shrink-0" />
                <a href={phoneLink} className="text-neutral-400 hover:text-primary-400 transition-colors">{clinicInfo.phone}</a>
              </li>
              <li className="flex items-center gap-3 text-sm">
                <Mail className="w-4 h-4 text-primary-400 flex-shrink-0" />
                <a href={`mailto:${clinicInfo.email}`} className="text-neutral-400 hover:text-primary-400 transition-colors">{clinicInfo.email}</a>
              </li>
            </ul>
          </div>

          <div>
            <h4 className="font-display font-semibold text-white mb-4 text-base">{bilingual(language, 'مواعيد العمل', 'Working Hours')}</h4>
            <ul className="space-y-2.5">
              {clinicInfo.hours.map((h) => (
                <li key={h.day} className="flex items-start gap-3 text-sm">
                  <Clock className="w-4 h-4 mt-0.5 text-primary-400 flex-shrink-0" />
                  <div>
                    <p className="text-neutral-300 font-medium">{english ? h.dayEn : h.day}</p>
                    <p className="text-neutral-500">{english ? h.timeEn : h.time}</p>
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex gap-2 mt-5">
              <Link to="/booking" className="btn-primary text-xs py-2.5 px-4 flex-1">
                <Calendar className="w-4 h-4" />
                {bilingual(language, 'احجز الآن', 'Book Now')}
              </Link>
              <a href={whatsappLink('Hello, I would like to book an appointment.')} target="_blank" rel="noopener noreferrer" className="btn-accent text-xs py-2.5 px-4 flex-1">
                <MessageCircle className="w-4 h-4" />
                WhatsApp
              </a>
            </div>
          </div>
        </div>

        <div className="border-t border-neutral-800 mt-12 pt-6 flex flex-col sm:flex-row items-center justify-between gap-4">
          <p className="text-sm text-neutral-500">
            © {new Date().getFullYear()} {english ? clinicInfo.nameEn : clinicInfo.name}. {bilingual(language, 'جميع الحقوق محفوظة.', 'All rights reserved.')}
          </p>
          <p className="text-sm text-neutral-500">
            {english ? clinicInfo.taglineEn : clinicInfo.tagline}
          </p>
        </div>
      </div>
    </footer>
  );
}
