import { Link } from 'react-router-dom';
import { Calendar, Award, Briefcase, CheckCircle2, GraduationCap } from 'lucide-react';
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
        <div className="space-y-2 mb-5">
          <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wider flex items-center gap-1.5">
            <GraduationCap className="w-4 h-4" />
            {bilingual(language, 'المؤهلات', 'Certifications')}
          </p>
          {(english ? doctor.certificationsEn : doctor.certifications).map((cert, i) => (
            <div key={i} className="flex items-start gap-2 text-sm text-neutral-600">
              <CheckCircle2 className="w-4 h-4 text-accent-500 mt-0.5 flex-shrink-0" />
              {cert}
            </div>
          ))}
        </div>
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
        title={bilingual(language, 'تعرف على أطبائنا', 'Meet Our Doctors')}
        subtitle={bilingual(language, 'يضم فريقنا أطباء متخصصين بخبرة متنوعة واهتمام حقيقي براحة المريض. تعرف على الفريق الذي يعتني بابتسامتك.', 'Our Egyptian dental team brings varied specialist experience and a genuine commitment to patient care. Get to know the team behind your smile.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'الأطباء', 'Doctors') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          <p className="text-center text-sm text-neutral-500 mb-6">{bilingual(language, 'صور توضيحية للديمو وليست صورًا حقيقية لأطباء العيادة.', 'Demo portraits for illustration; these are not photos of the clinic’s actual doctors.')}</p>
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
              { icon: Award, title: 'Board Certified', text: 'Every doctor holds advanced certifications in their specialty' },
              { icon: Briefcase, title: '50+ Years Combined', text: 'Decades of experience across all dental disciplines' },
              { icon: GraduationCap, title: bilingual(language, 'مؤهلات متخصصة', 'Specialist Training'), text: bilingual(language, 'تخصصات طب الأسنان وجراحة الفم وتقويم الأسنان', 'Training across dentistry, oral surgery, and orthodontics') },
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
