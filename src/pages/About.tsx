import { Link } from 'react-router-dom';
import {
  Target,
  Eye,
  Heart,
  ShieldCheck,
  Award,
  Users,
  Clock,
  Sparkles,
  ArrowRight,
  CheckCircle2,
} from 'lucide-react';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';

export default function About() {
  const values = [
    { icon: Heart, title: 'Compassion First', text: 'We treat every patient like family, with empathy and genuine care at the heart of everything we do.' },
    { icon: ShieldCheck, title: 'Safety & Trust', text: 'Hospital-grade sterilization, transparent pricing, and honest recommendations you can rely on.' },
    { icon: Award, title: 'Excellence', text: 'We hold ourselves to the highest clinical standards and continuously invest in advanced training.' },
    { icon: Sparkles, title: 'Innovation', text: 'From 3D imaging to laser dentistry, we embrace the latest technology for better, faster results.' },
  ];

  const whyChooseUs = [
    '15+ years of trusted dental care in the community',
    'Board-certified specialists for every treatment',
    'State-of-the-art equipment and modern facilities',
    'Gentle, pain-free approach for anxious patients',
    'Transparent pricing with no hidden costs',
    'Flexible scheduling, including evenings and weekends',
    'Comprehensive services under one roof',
    'Emergency appointments available same day',
  ];

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title="About BrightSmile"
        subtitle="We are more than a dental clinic — we are a team dedicated to building confidence through healthy, beautiful smiles."
        crumbs={[{ label: 'Home', path: '/' }, { label: 'About' }]}
      />

      {/* Story */}
      <section className="py-16 lg:py-24">
        <div className="container-page">
          <div className="grid lg:grid-cols-2 gap-12 lg:gap-16 items-center">
            <div className="relative">
              <img
                src="https://images.pexels.com/photos/6473194/pexels-photo-6473194.jpeg?auto=compress&cs=tinysrgb&h=700&w=900"
                alt="BrightSmile Dental Clinic interior"
                className="rounded-3xl shadow-xl object-cover w-full h-[420px] lg:h-[500px]"
              />
              <div className="absolute -bottom-6 -right-6 bg-primary-600 text-white rounded-2xl p-6 shadow-2xl hidden sm:block">
                <p className="font-display font-bold text-3xl">15+</p>
                <p className="text-sm text-primary-100">Years of Excellence</p>
              </div>
            </div>
            <div>
              <span className="label-eyebrow">Our Story</span>
              <h2 className="section-title mt-2">
                From a Small Practice to a Trusted Dental Home
              </h2>
              <div className="space-y-4 mt-6 text-neutral-600 leading-relaxed">
                <p>
                  BrightSmile Dental Clinic was founded in 2010 with a simple mission: to provide
                  exceptional dental care in an environment where every patient feels safe, heard,
                  and valued. What started as a two-chair practice has grown into a full-service
                  clinic serving over 12,000 patients.
                </p>
                <p>
                  Through every stage of growth, we have stayed true to our founding values —
                  compassion, transparency, and clinical excellence. We invest in the latest
                  technology not because it is new, but because it makes your experience faster,
                  safer, and more comfortable.
                </p>
                <p>
                  Today, our team of six board-certified specialists works together under one roof
                  to offer everything from routine cleanings to full smile makeovers, ensuring you
                  never need to go anywhere else for your dental care.
                </p>
              </div>
              <Link to="/doctors" className="inline-flex items-center gap-2 mt-8 text-primary-600 font-semibold hover:gap-3 transition-all">
                Meet our doctors
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* Mission & Vision */}
      <section className="py-16 bg-neutral-50">
        <div className="container-page">
          <div className="grid md:grid-cols-2 gap-6 max-w-4xl mx-auto">
            <div className="card p-8 animate-fade-in-up">
              <div className="w-14 h-14 rounded-2xl bg-primary-50 flex items-center justify-center mb-5">
                <Target className="w-7 h-7 text-primary-600" />
              </div>
              <h3 className="font-display font-bold text-xl text-neutral-900 mb-3">Our Mission</h3>
              <p className="text-neutral-600 leading-relaxed">
                To deliver exceptional, patient-centered dental care that improves health, builds
                confidence, and creates lasting relationships — all in a calm, welcoming environment
                where anxiety melts away.
              </p>
            </div>
            <div className="card p-8 animate-fade-in-up" style={{ animationDelay: '0.1s' }}>
              <div className="w-14 h-14 rounded-2xl bg-accent-50 flex items-center justify-center mb-5">
                <Eye className="w-7 h-7 text-accent-600" />
              </div>
              <h3 className="font-display font-bold text-xl text-neutral-900 mb-3">Our Vision</h3>
              <p className="text-neutral-600 leading-relaxed">
                To be the most trusted dental clinic in the region — recognized for clinical
                excellence, innovative technology, and a patient experience that sets the standard
                for modern dentistry.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Core Values */}
      <section className="py-16 lg:py-24">
        <div className="container-page">
          <div className="text-center max-w-2xl mx-auto mb-12">
            <span className="label-eyebrow">What We Stand For</span>
            <h2 className="section-title mt-2">Our Core Values</h2>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {values.map((val, i) => (
              <div key={i} className="card card-hover p-6 text-center animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-primary-50 to-accent-50 flex items-center justify-center mx-auto mb-4">
                  <val.icon className="w-7 h-7 text-primary-600" />
                </div>
                <h3 className="font-display font-semibold text-neutral-900 mb-2">{val.title}</h3>
                <p className="text-sm text-neutral-500 leading-relaxed">{val.text}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Why Choose Us */}
      <section className="py-16 lg:py-24 bg-gradient-to-br from-primary-50 via-white to-accent-50">
        <div className="container-page">
          <div className="grid lg:grid-cols-2 gap-12 items-center">
            <div>
              <img
                src="https://images.pexels.com/photos/6809642/pexels-photo-6809642.jpeg?auto=compress&cs=tinysrgb&h=700&w=900"
                alt="Modern dental clinic"
                className="rounded-3xl shadow-xl object-cover w-full h-[400px] lg:h-[480px]"
              />
            </div>
            <div>
              <span className="label-eyebrow">Why Choose Us</span>
              <h2 className="section-title mt-2">The BrightSmile Difference</h2>
              <p className="section-subtitle">
                We do not just fix teeth — we build relationships. Here is what sets us apart.
              </p>
              <div className="grid sm:grid-cols-2 gap-3 mt-8">
                {whyChooseUs.map((reason, i) => (
                  <div key={i} className="flex items-start gap-2.5 text-sm text-neutral-700 animate-fade-in-up" style={{ animationDelay: `${i * 0.05}s` }}>
                    <CheckCircle2 className="w-5 h-5 text-accent-500 flex-shrink-0 mt-0.5" />
                    {reason}
                  </div>
                ))}
              </div>
              <Link to="/booking" className="btn-primary mt-8">
                Schedule Your Visit
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* Quick stats */}
      <section className="py-16 bg-white">
        <div className="container-page">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-8">
            {[
              { icon: Award, value: '15+', label: 'Years of Experience' },
              { icon: Users, value: '12,000+', label: 'Happy Patients' },
              { icon: Clock, value: '6', label: 'Specialist Doctors' },
              { icon: Sparkles, value: '98%', label: 'Satisfaction Rate' },
            ].map((stat, i) => (
              <div key={i} className="text-center animate-fade-in-up" style={{ animationDelay: `${i * 0.1}s` }}>
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-primary-50 to-accent-50 flex items-center justify-center mx-auto mb-3">
                  <stat.icon className="w-7 h-7 text-primary-600" />
                </div>
                <p className="font-display font-bold text-3xl text-neutral-900">{stat.value}</p>
                <p className="text-sm text-neutral-500 mt-1">{stat.label}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <CTASection />
    </div>
  );
}
