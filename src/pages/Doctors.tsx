import { Link } from 'react-router-dom';
import { Calendar, Briefcase } from 'lucide-react';
import { doctors, type Doctor } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';
import { useLanguage, bilingual } from '../lib/language-context';

function DoctorCard({ doctor, index, language }: { doctor: Doctor; index: number; language: 'ar' | 'en' }) {
  const english = language === 'en';
  return (
    <article
      className="card card-hover overflow-hidden animate-fade-in-up"
      style={{ animationDelay: `${index * 0.1}s` }}
    >
      <div className="relative h-80 overflow-hidden">
        <img
          src={doctor.image}
          alt={bilingual(language, `صورة توضيحية للدكتور ${doctor.name}`, `Illustrative stock photo for ${doctor.nameEn}`)}
          className={`w-full h-full object-cover hover:scale-105 transition-transform duration-500 ${doctor.id === 'dr-youssef-mahmoud' ? 'object-top' : ''}`}
        />
        <div className="absolute inset-0 bg-gradient-to-t from-neutral-900/70 via-neutral-900/10 to-transparent" />
        <div className="absolute bottom-0 left-0 right-0 p-5">
          <h3 className="font-display font-bold text-xl text-white">{doctor.name}</h3>
          <p className="text-sm text-primary-100 font-medium mt-1">{english ? doctor.specialtyEn : doctor.specialty}</p>
        </div>
      </div>
      <div className="p-6">
        <div className="flex items-center gap-4 text-sm text-neutral-500 mb-4">
          <span className="flex items-center gap-1.5">
            <Briefcase className="w-4 h-4 text-primary-500" />
            {english ? doctor.experienceEn : doctor.experience}
          </span>
        </div>
        <p className="text-sm text-neutral-600 leading-relaxed mb-4">{english ? doctor.bioEn : doctor.bio}</p>
        <Link to="/booking" className="btn-primary w-full text-sm py-2.5">
          <Calendar className="w-4 h-4" />
          {bilingual(language, 'احجز مع', 'Book with')} {english ? doctor.nameEn : doctor.name}
        </Link>
      </div>
    </article>
  );
}

export default function Doctors() {
  const { language } = useLanguage();
  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, 'نماذج الأطباء — DEMO', 'Doctor Profiles — DEMO')}
        subtitle={bilingual(language, 'هذه ملفات وصور توضيحية تجريبية وليست أسماء أو مؤهلات أطباء العيادة الفعليين.', 'These are fictional showcase profiles and illustrative portraits, not the clinic’s actual doctors or credentials.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'الأطباء', 'Doctors') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          <p className="text-center text-sm text-neutral-500 mb-6">{bilingual(language, 'صور Pexels توضيحية مرخّصة للديمو؛ لا تمثل أطباء حقيقيين في العيادة.', 'Licensed Pexels stock portraits for this demo; they do not depict actual clinic clinicians.')}</p>
          <div className="grid sm:grid-cols-2 lg:grid-cols-2 gap-6 lg:gap-8 max-w-5xl mx-auto">
            {doctors.map((doc, i) => (
              <DoctorCard key={doc.id} doctor={doc} index={i} language={language} />
            ))}
          </div>
        </div>
      </section>

      <section className="py-16 bg-neutral-50">
        <div className="container-page">
          <div className="grid sm:grid-cols-3 gap-6 max-w-4xl mx-auto">
            {[
              { icon: Briefcase, title: bilingual(language, '١٠ ملفات تجريبية', '10 demo profiles'), text: bilingual(language, 'أسماء وصور وتخصصات توضيحية للاختبار والعرض.', 'Fictional names, stock portraits, and sample specialties for demos.') },
              { icon: Briefcase, title: bilingual(language, 'مواعيد تجريبية', 'Sample schedules'), text: bilingual(language, 'الدوام المعروض بيانات تجريبية قابلة للتعديل من الإدارة.', 'Displayed working hours are synthetic and can be changed by administrators.') },
              { icon: Briefcase, title: bilingual(language, 'الأسعار تجريبية', 'Demo pricing'), text: bilingual(language, 'الأسعار استرشادية وليست قائمة أسعار معتمدة للعيادة.', 'Prices are indicative examples, not the clinic’s approved price list.') },
            ].map((item, i) => (
              <div key={i} className="text-center animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="w-14 h-14 rounded-2xl bg-white shadow-sm border border-neutral-100 flex items-center justify-center mx-auto mb-4">
                  <item.icon className="w-7 h-7 text-primary-600" />
                </div>
                <h3 className="font-display font-semibold text-neutral-900">{item.title}</h3>
                <p className="text-sm text-neutral-500 mt-1">{item.text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <CTASection
        title={bilingual(language, 'اختر الطبيب المناسب لك', 'Find the Right Doctor for You')}
        subtitle={bilingual(language, 'احجز استشارة مع أحد أطباء التخصص وابدأ أول خطوة نحو ابتسامة صحية.', 'Book a consultation with any of our specialists and take the first step toward your best smile.')}
      />
    </div>
  );
}
