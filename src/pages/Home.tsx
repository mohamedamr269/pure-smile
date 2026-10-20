import { Link } from 'react-router-dom';
import {
  Calendar,
  MessageCircle,
  Phone,
  Award,
  Microscope,
  ShieldCheck,
  HeartPulse,
  Star,
  ArrowRight,
  CheckCircle2,
} from 'lucide-react';
import {
  clinicInfo,
  services,
  doctors,
  testimonials,
  whatsappLink,
  phoneLink,
} from '../data/clinic';
import CTASection from '../components/CTASection';

export default function Home() {
  return (
    <div className="pt-16 lg:pt-20">
      {/* Hero */}
      <section className="relative overflow-hidden bg-gradient-to-br from-primary-50 via-white to-accent-50 min-h-[calc(100vh-5rem)] flex items-center">
        <div className="absolute inset-0 opacity-[0.03]" style={{ backgroundImage: 'radial-gradient(circle at 25% 25%, #00a3f1 1px, transparent 1px)', backgroundSize: '40px 40px' }} />
        <div className="container-page relative py-12 lg:py-20">
          <div className="grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
            <div className="animate-fade-in-up">
              <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white border border-primary-100 shadow-sm mb-6">
                <div className="flex -space-x-1">
                  {[...Array(5)].map((_, i) => (
                    <Star key={i} className="w-3.5 h-3.5 text-amber-400 fill-amber-400" />
                  ))}
                </div>
                <span className="text-xs font-semibold text-neutral-700">
                  Rated 5.0 by 2,400+ happy patients
                </span>
              </div>

              <h1 className="font-display text-4xl sm:text-5xl lg:text-6xl font-bold text-neutral-900 leading-[1.1]">
                Your Smile Is Our{' '}
                <span className="text-transparent bg-clip-text bg-gradient-to-r from-primary-600 to-accent-500">
                  Passion
                </span>
              </h1>

              <p className="mt-6 text-lg text-neutral-600 leading-relaxed max-w-xl">
                Experience gentle, modern dental care from award-winning specialists. From routine
                cleanings to full smile makeovers, we make every visit calm, comfortable, and
                stress-free.
              </p>

              <div className="flex flex-col sm:flex-row gap-3 mt-8">
                <Link to="/booking" className="btn-primary">
                  <Calendar className="w-5 h-5" />
                  Book an Appointment
                </Link>
                <a href={whatsappLink('Hello, I would like to book an appointment at BrightSmile Dental Clinic.')} target="_blank" rel="noopener noreferrer" className="btn-accent">
                  <MessageCircle className="w-5 h-5" />
                  Contact via WhatsApp
                </a>
                <a href={phoneLink} className="btn-outline">
                  <Phone className="w-5 h-5" />
                  Call Us
                </a>
              </div>

              <div className="flex flex-wrap items-center gap-x-6 gap-y-3 mt-10">
                <div className="flex items-center gap-2 text-sm text-neutral-600">
                  <CheckCircle2 className="w-5 h-5 text-accent-500" />
                  15+ years of experience
                </div>
                <div className="flex items-center gap-2 text-sm text-neutral-600">
                  <CheckCircle2 className="w-5 h-5 text-accent-500" />
                  Certified doctors
                </div>
                <div className="flex items-center gap-2 text-sm text-neutral-600">
                  <CheckCircle2 className="w-5 h-5 text-accent-500" />
                  Modern equipment
                </div>
              </div>
            </div>

            <div className="relative animate-fade-in-up" style={{ animationDelay: '0.15s' }}>
              <div className="relative rounded-3xl overflow-hidden shadow-2xl shadow-primary-900/10">
                <img
                  src="https://images.pexels.com/photos/5355920/pexels-photo-5355920.jpeg?auto=compress&cs=tinysrgb&h=800&w=1000"
                  alt="Modern dental clinic treatment room"
                  className="w-full h-[400px] lg:h-[520px] object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-primary-900/20 to-transparent" />
              </div>
              <div className="absolute -bottom-6 -left-6 bg-white rounded-2xl shadow-xl p-5 border border-neutral-100 hidden sm:block animate-float">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-xl bg-accent-50 flex items-center justify-center">
                    <HeartPulse className="w-6 h-6 text-accent-600" />
                  </div>
                  <div>
                    <p className="font-display font-bold text-2xl text-neutral-900">12,000+</p>
                    <p className="text-sm text-neutral-500">Patients served</p>
                  </div>
                </div>
              </div>
              <div className="absolute -top-6 -right-6 bg-white rounded-2xl shadow-xl p-5 border border-neutral-100 hidden sm:block animate-float" style={{ animationDelay: '1.5s' }}>
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-xl bg-primary-50 flex items-center justify-center">
                    <Award className="w-6 h-6 text-primary-600" />
                  </div>
                  <div>
                    <p className="font-display font-bold text-2xl text-neutral-900">15+</p>
                    <p className="text-sm text-neutral-500">Years experience</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Stats Bar */}
      <section className="bg-white border-y border-neutral-100">
        <div className="container-page py-10">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-8">
            {[
              { icon: Award, value: clinicInfo.stats.yearsExperience + '+', label: 'Years of Experience' },
              { icon: HeartPulse, value: clinicInfo.stats.patientsServed, label: 'Patients Served' },
              { icon: ShieldCheck, value: clinicInfo.stats.doctors, label: 'Certified Doctors' },
              { icon: Star, value: clinicInfo.stats.satisfaction, label: 'Patient Satisfaction' },
            ].map((stat, i) => (
              <div key={i} className="flex items-center gap-4 animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="w-12 h-12 lg:w-14 lg:h-14 rounded-2xl bg-gradient-to-br from-primary-50 to-accent-50 flex items-center justify-center flex-shrink-0">
                  <stat.icon className="w-6 h-6 lg:w-7 lg:h-7 text-primary-600" />
                </div>
                <div>
                  <p className="font-display font-bold text-2xl lg:text-3xl text-neutral-900">{stat.value}</p>
                  <p className="text-sm text-neutral-500">{stat.label}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* About intro */}
      <section className="py-16 lg:py-24">
        <div className="container-page">
          <div className="grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
            <div className="relative">
              <div className="grid grid-cols-2 gap-4">
                <img
                  src="https://images.pexels.com/photos/6809642/pexels-photo-6809642.jpeg?auto=compress&cs=tinysrgb&h=600&w=450"
                  alt="Spacious dental clinic"
                  className="rounded-2xl object-cover w-full h-[280px] lg:h-[340px] shadow-lg"
                />
                <img
                  src="https://images.pexels.com/photos/6812558/pexels-photo-6812558.jpeg?auto=compress&cs=tinysrgb&h=600&w=450"
                  alt="Dental examination"
                  className="rounded-2xl object-cover w-full h-[280px] lg:h-[340px] shadow-lg mt-8"
                />
              </div>
            </div>
            <div>
              <span className="label-eyebrow">Welcome to BrightSmile</span>
              <h2 className="section-title mt-2">
                Compassionate Care Meets Cutting-Edge Technology
              </h2>
              <p className="section-subtitle">
                For over 15 years, BrightSmile Dental Clinic has been a trusted name in family and
                cosmetic dentistry. We combine advanced technology with a gentle, patient-first
                approach to deliver exceptional results in a calming environment.
              </p>
              <div className="grid sm:grid-cols-2 gap-4 mt-8">
                {[
                  { icon: Microscope, title: 'Modern Equipment', text: 'State-of-the-art 3D imaging & digital dentistry' },
                  { icon: ShieldCheck, title: 'Certified Doctors', text: 'Board-certified specialists you can trust' },
                  { icon: HeartPulse, title: 'Pain-Free Approach', text: 'Gentle techniques designed for anxious patients' },
                  { icon: Award, title: 'Award-Winning Care', text: 'Recognized for excellence in patient experience' },
                ].map((item, i) => (
                  <div key={i} className="flex gap-3">
                    <div className="w-10 h-10 rounded-xl bg-primary-50 flex items-center justify-center flex-shrink-0">
                      <item.icon className="w-5 h-5 text-primary-600" />
                    </div>
                    <div>
                      <p className="font-semibold text-neutral-900 text-sm">{item.title}</p>
                      <p className="text-sm text-neutral-500 mt-0.5">{item.text}</p>
                    </div>
                  </div>
                ))}
              </div>
              <Link to="/about" className="inline-flex items-center gap-2 mt-8 text-primary-600 font-semibold hover:gap-3 transition-all">
                Learn more about us
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* Services preview */}
      <section className="py-16 lg:py-24 bg-neutral-50">
        <div className="container-page">
          <div className="text-center max-w-2xl mx-auto mb-12">
            <span className="label-eyebrow">Our Services</span>
            <h2 className="section-title mt-2">Comprehensive Dental Care for Every Need</h2>
            <p className="section-subtitle">
              From routine cleanings to advanced cosmetic procedures, we offer a full range of
              dental services under one roof.
            </p>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {services.map((service, i) => (
              <Link
                key={service.id}
                to="/services"
                className="card card-hover p-6 group animate-fade-in-up"
                style={{ animationDelay: `${i * 0.08}s` }}
              >
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-primary-50 to-accent-50 flex items-center justify-center mb-5 group-hover:scale-110 transition-transform">
                  <img src={service.image} alt={service.title} className="w-full h-full object-cover rounded-2xl" />
                </div>
                <h3 className="font-display font-bold text-lg text-neutral-900 mb-2">{service.title}</h3>
                <p className="text-sm text-neutral-500 leading-relaxed line-clamp-3">{service.description}</p>
                <div className="flex items-center gap-4 mt-4 text-xs text-neutral-400">
                  <span className="flex items-center gap-1"><Clock className="w-3.5 h-3.5" /> {service.duration}</span>
                  <span className="flex items-center gap-1"><HeartPulse className="w-3.5 h-3.5 text-accent-500" /> {service.painLevel}</span>
                </div>
                <span className="inline-flex items-center gap-1 mt-4 text-sm font-semibold text-primary-600 group-hover:gap-2 transition-all">
                  Learn more <ArrowRight className="w-4 h-4" />
                </span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* Doctors preview */}
      <section className="py-16 lg:py-24">
        <div className="container-page">
          <div className="text-center max-w-2xl mx-auto mb-12">
            <span className="label-eyebrow">Meet Our Team</span>
            <h2 className="section-title mt-2">Doctors Who Genuinely Care</h2>
            <p className="section-subtitle">
              Our board-certified specialists bring decades of combined experience and a warm,
              human touch to every appointment.
            </p>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {doctors.map((doc, i) => (
              <div key={doc.id} className="card card-hover overflow-hidden animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="relative h-64 overflow-hidden">
                  <img src={doc.image} alt={doc.name} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" />
                  <div className="absolute inset-0 bg-gradient-to-t from-neutral-900/60 to-transparent" />
                  <p className="absolute bottom-3 left-4 text-white font-display font-semibold text-sm">{doc.specialty}</p>
                </div>
                <div className="p-5">
                  <h3 className="font-display font-bold text-base text-neutral-900">{doc.name}</h3>
                  <p className="text-sm text-neutral-500 mt-1">{doc.experience} experience</p>
                </div>
              </div>
            ))}
          </div>
          <div className="text-center mt-10">
            <Link to="/doctors" className="btn-outline">
              Meet all our doctors
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>
      </section>

      {/* Testimonials preview */}
      <section className="py-16 lg:py-24 bg-gradient-to-br from-primary-50 via-white to-accent-50">
        <div className="container-page">
          <div className="text-center max-w-2xl mx-auto mb-12">
            <span className="label-eyebrow">Patient Stories</span>
            <h2 className="section-title mt-2">Smiles That Speak for Themselves</h2>
            <p className="section-subtitle">
              Thousands of patients have transformed their smiles with us. Here is what they have to
              say.
            </p>
          </div>
          <div className="grid md:grid-cols-3 gap-6">
            {testimonials.slice(0, 3).map((t, i) => (
              <div key={t.id} className="card p-6 animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="flex gap-1 mb-4">
                  {[...Array(t.rating)].map((_, j) => (
                    <Star key={j} className="w-4 h-4 text-amber-400 fill-amber-400" />
                  ))}
                </div>
                <p className="text-sm text-neutral-600 leading-relaxed italic">"{t.review}"</p>
                <div className="flex items-center gap-3 mt-5 pt-5 border-t border-neutral-100">
                  <img src={t.image} alt={t.name} className="w-10 h-10 rounded-full object-cover" />
                  <div>
                    <p className="font-semibold text-sm text-neutral-900">{t.name}</p>
                    <p className="text-xs text-neutral-500">{t.treatment}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="text-center mt-10">
            <Link to="/testimonials" className="btn-outline">
              Read more reviews
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>
      </section>

      <CTASection />
    </div>
  );
}

function Clock({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}
