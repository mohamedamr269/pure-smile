import { Star, Quote } from 'lucide-react';
import { testimonials } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';

export default function Testimonials() {
  const avgRating =
    testimonials.reduce((sum, t) => sum + t.rating, 0) / testimonials.length;

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title="Patient Testimonials"
        subtitle="Real stories from real patients. See how BrightSmile has transformed thousands of smiles and built lasting relationships based on trust."
        crumbs={[{ label: 'Home', path: '/' }, { label: 'Testimonials' }]}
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
            <p className="text-neutral-500 mt-1">Based on {testimonials.length * 400}+ verified reviews</p>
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
                  "{t.review}"
                </p>
                <div className="flex items-center gap-3 pt-5 border-t border-neutral-100">
                  <img src={t.image} alt={t.name} className="w-12 h-12 rounded-full object-cover" />
                  <div>
                    <p className="font-semibold text-sm text-neutral-900">{t.name}</p>
                    <p className="text-xs text-primary-600 font-medium">{t.treatment}</p>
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
            <span className="label-eyebrow">Success Stories</span>
            <h2 className="section-title mt-2">Transformations That Change Lives</h2>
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
        title="Your Success Story Starts Here"
        subtitle="Join thousands of happy patients who transformed their smiles with BrightSmile."
      />
    </div>
  );
}
