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
          className={`w-full h-full object-cover ${doctor.id === 'dr-youssef-mahmoud' ? 'object-top' : doctor.id === 'dr-demo-09' ? 'object-center' : ''}`}
        />
        <div className="absolute inset-0 bg-gradient-to-t from-neutral-900/70 via-neutral-900/10 to-transparent" />
        <div className="absolute bottom-0 inset-x-0 p-5 text-start">
          <h3 className="font-display font-bold text-xl text-white">{doctor.name}</h3>
          <p className="text-sm text-primary-100 font-medium mt-1">{english ? doctor.specialtyEn : doctor.specialty}</p>
        </div>
      </div>
      <div className="p-6">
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
        title={bilingual(language, 'أطباؤنا', 'Our Doctors')}
        subtitle={bilingual(language, 'هذه ملفات وصور توضيحية لا تمثل أطباء العيادة أو مؤهلاتهم الفعلية.', 'These are fictional profiles and illustrative portraits, not the clinic’s actual doctors or credentials.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'الأطباء', 'Doctors') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          <p className="text-center text-sm text-neutral-500 mb-6">{bilingual(language, 'الصور لأغراض توضيحية ولا تمثل أطباء العيادة.', 'Portraits are illustrative stock photos and do not depict the clinic’s actual doctors.')}</p>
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
              { icon: Briefcase, title: bilingual(language, 'الأطباء والتخصصات', 'Doctors & specialties'), text: bilingual(language, 'تعرّف على التخصصات والخدمات المتاحة.', 'Explore the available specialties and services.') },
              { icon: Briefcase, title: bilingual(language, 'مواعيد العيادة', 'Clinic schedules'), text: bilingual(language, 'تُعرض الأوقات المتاحة حسب جدول الطبيب.', 'Available times are shown from each doctor’s schedule.') },
              { icon: Briefcase, title: bilingual(language, 'أسعار الخدمات', 'Service pricing'), text: bilingual(language, 'تظهر الأسعار المتاحة عند اختيار الطبيب والخدمة.', 'Available prices appear when you choose a doctor and service.') },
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
