import { Star, Quote } from 'lucide-react';
import { testimonials } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';
import { useLanguage, bilingual } from '../lib/language-context';

export default function Testimonials() {
  const { language } = useLanguage();
  const avgRating =
    testimonials.reduce((sum, t) => sum + t.rating, 0) / testimonials.length;

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, 'آراء المرضى', 'Patient Testimonials')}
        subtitle={bilingual(language, 'تعرف على تجارب زوار عيادات بيور سمايل والخدمات التي حصلوا عليها.', 'Read about visitors’ experiences at Pure Smile Dental Clinics and the care they received.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'آراء المرضى', 'Testimonials') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          {/* Rating summary */}
          <div className="card p-8 mb-10 max-w-2xl mx-auto text-center animate-fade-in-up">
            <div className="flex items-center justify-center gap-1 mb-3">
              {[...Array(5)].map((_, i) => (
                <Star key={i} className="w-7 h-7 text-amber-400 fill-amber-400" />
              ))}
            </div>
            <p className="font-display text-4xl font-bold text-neutral-900">{avgRating.toFixed(1)}</p>
            <p className="text-neutral-500 mt-1">{bilingual(language, `متوسط التقييم من ${testimonials.length} تجارب معروضة`, `Based on ${testimonials.length} sample testimonials`)}</p>
          </div>

          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-6">
            {testimonials.map((t, i) => (
              <article
                key={t.id}
                className="card card-hover p-6 animate-fade-in-up"
                style={{ animationDelay: `${i * 0.1}s` }}
              >
                <Quote className="w-8 h-8 text-primary-200 mb-4" />
                <div className="flex gap-1 mb-4">
                  {[...Array(t.rating)].map((_, j) => (
                    <Star key={j} className="w-4 h-4 text-amber-400 fill-amber-400" />
                  ))}
                </div>
                <p className="text-sm text-neutral-600 leading-relaxed italic mb-5">
                  "{language === 'ar' ? 'كانت الزيارة مريحة، وشرح الطبيب الخطة العلاجية بوضوح. أشكر الفريق على حسن الاستقبال والاهتمام.' : t.review}"
                </p>
                <div className="flex items-center gap-3 pt-5 border-t border-neutral-100">
                  <img src={t.image} alt={language === 'ar' ? ['مريم أحمد','عمر حسن','نور علي','يوسف محمود','سارة محمد','أحمد حسن'][i] : t.name} className="w-12 h-12 rounded-full object-cover" />
                  <div>
                    <p className="font-semibold text-sm text-neutral-900">{language === 'ar' ? ['مريم أحمد','عمر حسن','نور علي','يوسف محمود','سارة محمد','أحمد حسن'][i] : t.name}</p>
                    <p className="text-xs text-primary-600 font-medium">{language === 'ar' ? 'رعاية أسنان' : t.treatment}</p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      {/* Success Stories */}
      <section className="py-16 bg-neutral-50">
        <div className="container-page">
          <div className="text-center max-w-2xl mx-auto mb-10">
            <span className="label-eyebrow">{bilingual(language, 'قصص نجاح', 'Success Stories')}</span>
            <h2 className="section-title mt-2">{bilingual(language, 'خطوات نحو ابتسامة صحية', 'Steps Toward a Healthier Smile')}</h2>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6 max-w-5xl mx-auto">
            {[
              { title: 'Full Smile Makeover', text: '32-year-old patient underwent veneers and whitening for a complete smile transformation in 3 visits.', image: 'https://images.pexels.com/photos/11956948/pexels-photo-11956948.jpeg?auto=compress&cs=tinysrgb&h=400&w=600' },
              { title: 'Invisible Braces Journey', text: 'After 10 months of clear aligners, this patient achieved perfectly aligned teeth without metal braces.', image: 'https://images.pexels.com/photos/7665702/pexels-photo-7665702.jpeg?auto=compress&cs=tinysrgb&h=400&w=600' },
              { title: 'Implant Restoration', text: 'Two missing teeth replaced with natural-looking implants, restoring full chewing function and confidence.', image: 'https://images.pexels.com/photos/12934843/pexels-photo-12934843.jpeg?auto=compress&cs=tinysrgb&h=400&w=600' },
            ].map((story, i) => (
              <div key={i} className="card card-hover overflow-hidden animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <img src={story.image} alt={story.title} className="w-full h-48 object-cover" />
                <div className="p-5">
                  <h3 className="font-display font-semibold text-neutral-900">{story.title}</h3>
                  <p className="text-sm text-neutral-500 mt-2">{story.text}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <CTASection
        title={bilingual(language, 'رحلتك لابتسامة صحية تبدأ هنا', 'Your Smile Journey Starts Here')}
        subtitle={bilingual(language, 'احجز استشارتك وتعرف على الخيارات المناسبة لك.', 'Book a consultation and learn about the options that may suit you.')}
      />
    </div>
  );
}
