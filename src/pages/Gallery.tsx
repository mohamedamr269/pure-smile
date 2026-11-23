import { useState } from 'react';
import { X, ZoomIn } from 'lucide-react';
import { galleryItems, type GalleryItem } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';
import { useLanguage, bilingual } from '../lib/language-context';

const categories: (GalleryItem['category'] | 'All')[] = ['All', 'Clinic', 'Equipment', 'Treatment', 'Smiles'];

export default function Gallery() {
  const { language } = useLanguage();
  const [activeCategory, setActiveCategory] = useState<typeof categories[number]>('All');
  const [lightbox, setLightbox] = useState<GalleryItem | null>(null);

  const filtered =
    activeCategory === 'All'
      ? galleryItems
      : galleryItems.filter((item) => item.category === activeCategory);

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title={bilingual(language, 'معرض العيادة', 'Clinic Gallery')}
        subtitle={bilingual(language, 'جولة مصورة في العيادة وأجهزة طب الأسنان ومساحات الرعاية.', 'Take a visual tour of our clinic, dental equipment, and patient care spaces.')}
        crumbs={[{ label: bilingual(language, 'الرئيسية', 'Home'), path: '/' }, { label: bilingual(language, 'المعرض', 'Gallery') }]}
      />

      <section className="py-12 lg:py-16">
        <div className="container-page">
          <div className="flex flex-wrap justify-center gap-2 mb-10">
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat)}
                className={`px-5 py-2.5 rounded-lg text-sm font-semibold transition-colors duration-200 ${
                  activeCategory === cat
                    ? 'bg-primary-600 text-white'
                    : 'bg-white border border-neutral-200 text-neutral-600 hover:border-primary-200 hover:text-primary-700'
                }`}
              >
                {language === 'ar' ? ({All:'الكل',Clinic:'العيادة',Equipment:'الأجهزة',Treatment:'العلاج',Smiles:'الابتسامات'}[cat] ?? cat) : cat}
              </button>
            ))}
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {filtered.map((item, i) => (
              <button
                key={item.id}
                onClick={() => setLightbox(item)}
                className="group relative rounded-2xl overflow-hidden aspect-[4/3] border border-neutral-200 transition-colors duration-200 animate-fade-in-up"
                style={{ animationDelay: `${i * 0.05}s` }}
              >
                <img
                  src={item.image}
                  alt={item.title}
                  className="w-full h-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-neutral-900/70 via-neutral-900/0 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300" />
                <div className="absolute bottom-0 inset-x-0 p-4 text-start opacity-0 group-hover:opacity-100 transition-opacity duration-200">
                  <p className="text-white font-semibold text-sm">{item.title}</p>
                  <p className="text-primary-200 text-xs">{item.category}</p>
                </div>
                <div className="absolute top-4 end-4 w-9 h-9 rounded-full bg-white/90 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-200">
                  <ZoomIn className="w-4 h-4 text-neutral-700" />
                </div>
              </button>
            ))}
          </div>
        </div>
      </section>

      {lightbox && (
        <div
          className="fixed inset-0 z-[60] bg-neutral-900/90 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
          onClick={() => setLightbox(null)}
        >
          <button
            className="absolute top-6 end-6 w-11 h-11 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-white transition-colors"
            onClick={() => setLightbox(null)}
          >
            <X className="w-6 h-6" />
          </button>
          <div className="max-w-4xl w-full" onClick={(e) => e.stopPropagation()}>
            <img src={lightbox.image} alt={lightbox.title} className="w-full rounded-2xl" />
            <div className="text-center mt-4">
              <p className="text-white font-display font-semibold text-lg">{lightbox.title}</p>
              <p className="text-primary-200 text-sm">{lightbox.category}</p>
            </div>
          </div>
        </div>
      )}

      <CTASection
        title="Come See Our Clinic in Person"
        subtitle={bilingual(language, 'تعرف على أجواء عيادات بيور سمايل واحجز موعدك لزيارتنا.', 'Get to know Pure Smile Dental Clinics and book your visit.')}
      />
    </div>
  );
}
