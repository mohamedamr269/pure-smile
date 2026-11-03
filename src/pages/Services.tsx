import { Link } from 'react-router-dom';
import {
  Sparkles,
  Sun,
  Anchor,
  AlignHorizontalJustifyCenter,
  ShieldCheck,
  Star,
  Clock,
  HeartPulse,
  Calendar,
} from 'lucide-react';
import { services, type Service } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';
import { useLanguage, bilingual } from '../lib/language-context';

const iconMap: Record<string, React.ComponentType<{ className?: string }>> = {
  Sparkles,
  Sun,
  Anchor,
  AlignHorizontalJustifyCenter,
  ShieldCheck,
  Star,
};

function PainIndicator({ level }: { level: number }) {
  const max = 5;
  return (
    <div className="flex items-center gap-1">
      {[...Array(max)].map((_, i) => (
        <div
          key={i}
          className={`w-2 h-2 rounded-full ${
            i < level
              ? level <= 1
                ? 'bg-accent-500'
                : level <= 3
                  ? 'bg-amber-400'
                  : 'bg-orange-400'
              : 'bg-neutral-200'
          }`}
        />
      ))}
    </div>
  );
}

function ServiceCard({ service, index }: { service: Service; index: number }) {
  const { language } = useLanguage();
  const english = language === 'en';
  const serviceNames: Record<string, string> = { 'Teeth Cleaning': 'تنظيف الأسنان', 'Teeth Whitening': 'تبييض الأسنان', 'Dental Implants': 'زراعة الأسنان', Orthodontics: 'تقويم الأسنان', 'Root Canal Treatment': 'علاج الجذور وحشو العصب', 'Cosmetic Dentistry (Hollywood Smile)': 'تجميل الأسنان والابتسامة' };
  const Icon = iconMap[service.icon] ?? Sparkles;
  return (
    <article
      id={service.id}
      className="card card-hover overflow-hidden scroll-mt-24 animate-fade-in-up"
      style={{ animationDelay: `${index * 0.1}s` }}
    >
      <div className="grid sm:grid-cols-2 gap-0">
        <div className="relative h-56 sm:h-full min-h-[220px] overflow-hidden">
          <img
            src={service.image}
            alt={service.title}
            className="w-full h-full object-cover hover:scale-105 transition-transform duration-500"
          />
          <div className="absolute top-4 left-4 w-12 h-12 rounded-xl bg-white/90 backdrop-blur-sm flex items-center justify-center shadow-lg">
            <Icon className="w-6 h-6 text-primary-600" />
          </div>
        </div>
        <div className="p-6 lg:p-7 flex flex-col">
          <h3 className="font-display font-bold text-xl text-neutral-900 mb-2">{english ? service.title : (serviceNames[service.title] ?? service.title)}</h3>
          <p className="text-sm text-neutral-500 leading-relaxed">{english ? service.description : 'خطة علاج مناسبة لاحتياجاتك يقدمها فريقنا باستخدام تقنيات حديثة، مع الاهتمام براحتك في كل خطوة.'}</p>

          <div className="grid grid-cols-2 gap-3 mt-5">
            <div className="bg-neutral-50 rounded-xl p-3">
              <div className="flex items-center gap-1.5 text-xs text-neutral-400 mb-1">
                <Clock className="w-3.5 h-3.5" />
                {bilingual(language, 'المدة', 'Duration')}
              </div>
              <p className="text-sm font-semibold text-neutral-900">{service.duration}</p>
            </div>
            <div className="bg-neutral-50 rounded-xl p-3">
              <div className="flex items-center gap-1.5 text-xs text-neutral-400 mb-1">
                <HeartPulse className="w-3.5 h-3.5" />
                {bilingual(language, 'مستوى الألم', 'Pain Level')}
              </div>
              <div className="flex items-center gap-2">
                <PainIndicator level={service.painScale} />
                <span className="text-sm font-semibold text-neutral-900">{english ? service.painLevel : ({Painless: 'بدون ألم', Mild: 'بسيط', Moderate: 'متوسط'}[service.painLevel])}</span>
              </div>
            </div>
          </div>

          <Link to="/booking" className="btn-primary mt-5 text-sm py-2.5 self-start">
            <Calendar className="w-4 h-4" />
            {bilingual(language, 'احجز الآن', 'Book Now')}
          </Link>
        </div>
      </div>
    </article>
  );
}

export default function Services() {
  const { language } = useLanguage();
  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, 'خدمات طب الأسنان', 'Our Dental Services')}
        subtitle={bilingual(language, 'من التنظيف الدوري إلى تجميل الابتسامة، نقدم مجموعة متكاملة من علاجات الأسنان بتقنيات حديثة وخطوات تراعي راحتك.', 'From routine cleanings to complete smile transformations, we offer a full spectrum of dental treatments using modern technology and gentle techniques.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'الخدمات', 'Services') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          <div className="grid lg:grid-cols-3 gap-6 mb-12">
            {[
              { icon: ShieldCheck, title: bilingual(language, 'تعقيم آمن', 'Safe & Sterile'), text: bilingual(language, 'إجراءات تعقيم للحفاظ على سلامتك', 'Sterilization procedures for your safety') },
              { icon: HeartPulse, title: bilingual(language, 'رعاية مريحة', 'Comfortable Care'), text: bilingual(language, 'خطوات لطيفة تراعي راحة المريض', 'Gentle techniques centered on comfort') },
              { icon: Star, title: bilingual(language, 'أطباء متخصصون', 'Specialist Dentists'), text: bilingual(language, 'خبرات متخصصة في علاجات الأسنان', 'Specialist experience across dental treatments') },
            ].map((item, i) => (
              <div key={i} className="flex items-start gap-4 card p-6 animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-primary-50 to-accent-50 flex items-center justify-center flex-shrink-0">
                  <item.icon className="w-6 h-6 text-primary-600" />
                </div>
                <div>
                  <h3 className="font-display font-semibold text-neutral-900">{item.title}</h3>
                  <p className="text-sm text-neutral-500 mt-1">{item.text}</p>
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-6">
            {services.map((service, i) => (
              <ServiceCard key={service.id} service={service} index={i} />
            ))}
          </div>
        </div>
      </section>

      <CTASection
        title="Not Sure Which Treatment You Need?"
        subtitle="Book a free consultation and our specialists will recommend the best plan for your smile."
      />
    </div>
  );
}
