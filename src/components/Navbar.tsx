import { Link, useLocation } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { Menu, X, Phone, Calendar } from 'lucide-react';
import { navLinks, clinicInfo, phoneLink } from '../data/clinic';
import { useLanguage, bilingual } from '../lib/language-context';

export default function Navbar() {
  const [isOpen, setIsOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const mobileNavRef = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const { language, setLanguage } = useLanguage();
  const english = language === 'en';

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20);
    window.addEventListener('scroll', onScroll);
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    setIsOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        requestAnimationFrame(() => menuToggleRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  useEffect(() => {
    mobileNavRef.current?.toggleAttribute('inert', !isOpen);
  }, [isOpen]);

  return (
    <header
      className={`fixed inset-x-0 top-0 z-50 transition-colors duration-150 ${
        scrolled
          ? 'bg-white border-b border-neutral-200'
          : 'bg-white/95 border-b border-transparent'
      }`}
    >
      <nav className="container-page flex items-center justify-between h-16 lg:h-20">
        <Link to="/" className="flex items-center gap-2 group">
          <div className="w-10 h-10 rounded-xl bg-primary-700 flex items-center justify-center text-white font-display font-semibold text-lg transition-colors group-hover:bg-primary-800">
            {bilingual(language, 'ب', 'P')}
          </div>
          <span className="font-display font-bold text-lg lg:text-xl text-neutral-900 hidden sm:block">
            {bilingual(language, 'بيور سمايل', 'Pure Smile')}
          </span>
        </Link>

        <div className="hidden lg:flex items-center gap-1">
          {navLinks.map((link) => (
            <Link
              key={link.path}
              to={link.path}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors duration-150 ${
                location.pathname === link.path
                  ? 'text-primary-700 bg-primary-50'
                  : 'text-neutral-600 hover:text-primary-700 hover:bg-neutral-50'
              }`}
            >
              {english ? link.labelEn : link.label}
            </Link>
          ))}
        </div>

        <div className="hidden lg:flex items-center gap-3">
          <button type="button" onClick={() => setLanguage(english ? 'ar' : 'en')} className="btn-outline text-sm py-2 px-3" aria-label={english ? 'Switch to Arabic' : 'Switch to English'}>{english ? 'العربية' : 'English'}</button>
          <a href={phoneLink} className="btn-ghost text-sm">
            <Phone className="w-4 h-4" />
            {clinicInfo.phone}
          </a>
          <Link to="/booking" className="btn-primary text-sm py-2.5 px-5">
            <Calendar className="w-4 h-4" />
            {bilingual(language, 'احجز موعدك', 'Book Appointment')}
          </Link>
        </div>

        <button
          ref={menuToggleRef}
          onClick={() => setIsOpen(!isOpen)}
          className="lg:hidden p-2.5 rounded-lg text-neutral-700 hover:bg-neutral-100 transition-colors"
          aria-label={isOpen ? bilingual(language, 'إغلاق القائمة', 'Close menu') : bilingual(language, 'فتح القائمة', 'Open menu')}
          aria-expanded={isOpen}
          aria-controls="mobile-navigation"
        >
          {isOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
        </button>
      </nav>

      <div
        id="mobile-navigation"
        ref={mobileNavRef}
        data-open={isOpen}
        aria-hidden={!isOpen}
        className="mobile-nav-panel absolute inset-x-0 top-full border-t border-neutral-200 bg-white lg:hidden"
      >
        <div className="container-page py-4 flex flex-col gap-1">
          <button type="button" onClick={() => setLanguage(english ? 'ar' : 'en')} className="btn-outline mt-2 w-full">{english ? 'العربية' : 'English'}</button>
          {navLinks.map((link) => (
            <Link
              key={link.path}
              to={link.path}
              className={`px-4 py-3 rounded-lg text-base font-medium transition-colors duration-150 ${
                location.pathname === link.path
                  ? 'text-primary-700 bg-primary-50'
                  : 'text-neutral-700 hover:bg-neutral-50'
              }`}
            >
              {english ? link.labelEn : link.label}
            </Link>
          ))}
          <Link to="/booking" className="btn-primary mt-3 w-full">
            <Calendar className="w-5 h-5" />
            {bilingual(language, 'احجز موعدك', 'Book Appointment')}
          </Link>
          <a href={phoneLink} className="btn-outline mt-2 w-full">
            <Phone className="w-5 h-5" />
            {clinicInfo.phone}
          </a>
        </div>
      </div>
    </header>
  );
}
