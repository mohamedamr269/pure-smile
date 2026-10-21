import { useState } from 'react';
import { Phone, Mail, MapPin, Clock, MessageCircle, Send, Loader2, CheckCircle2, AlertCircle } from 'lucide-react';
import { clinicInfo, whatsappLink, phoneLink } from '../data/clinic';
import PageHero from '../components/PageHero';
import { supabase, isDemoMode } from '../lib/supabase';

export default function Contact() {
  const [form, setForm] = useState({ name: '', email: '', message: '' });
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.email.trim() || !form.message.trim()) {
      setError('Please fill in all fields.');
      return;
    }
    setSubmitting(true);
    setError(null);
    if (isDemoMode || !supabase) {
      setSuccess(true);
      setForm({ name: '', email: '', message: '' });
      setSubmitting(false);
      return;
    }
    try {
      const { error: dbError } = await supabase.from('appointments').insert({
        full_name: form.name,
        phone: 'N/A',
        email: form.email,
        service: 'General Inquiry',
        doctor: 'Any available doctor',
        appointment_date: new Date().toISOString().split('T')[0],
        appointment_time: 'N/A',
        notes: form.message,
      });
      if (dbError) throw dbError;
      setSuccess(true);
      setForm({ name: '', email: '', message: '' });
    } catch {
      setError('Something went wrong. Please try again or contact us via WhatsApp.');
    } finally {
      setSubmitting(false);
    }
  };

  const contactCards = [
    { icon: Phone, title: 'Phone', value: clinicInfo.phone, href: phoneLink, accent: 'primary' },
    { icon: Mail, title: 'Email', value: clinicInfo.email, href: `mailto:${clinicInfo.email}`, accent: 'accent' },
    { icon: MapPin, title: 'Address', value: clinicInfo.address, href: '#map', accent: 'primary' },
  ];

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title="Contact Us"
        subtitle="We are here to help. Reach out with any questions, book an appointment, or just say hello — we would love to hear from you."
        crumbs={[{ label: 'Home', path: '/' }, { label: 'Contact' }]}
      />

      {/* Contact Cards */}
      <section className="py-12">
        <div className="container-page">
          <div className="grid sm:grid-cols-3 gap-6">
            {contactCards.map((card, i) => (
              <a
                key={i}
                href={card.href}
                className={`card card-hover p-6 flex items-center gap-4 animate-fade-in-up ${card.accent === 'primary' ? 'hover:border-primary-200' : 'hover:border-accent-200'}`}
                style={{ animationDelay: `${i * 0.1}s` }}
              >
                <div className={`w-14 h-14 rounded-2xl flex items-center justify-center flex-shrink-0 ${card.accent === 'primary' ? 'bg-primary-50' : 'bg-accent-50'}`}>
                  <card.icon className={`w-7 h-7 ${card.accent === 'primary' ? 'text-primary-600' : 'text-accent-600'}`} />
                </div>
                <div>
                  <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wider">{card.title}</p>
                  <p className="font-semibold text-neutral-900 mt-1">{card.value}</p>
                </div>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* Contact Form + Map */}
      <section className="py-8 lg:py-12">
        <div className="container-page">
          <div className="grid lg:grid-cols-2 gap-8">
            {/* Form */}
            <div className="card p-6 lg:p-8">
              <h2 className="font-display font-bold text-2xl text-neutral-900 mb-2">Send Us a Message</h2>
              <p className="text-sm text-neutral-500 mb-6">
                Fill out the form below and we will get back to you within 24 hours.
              </p>

              {success ? (
                <div className="flex flex-col items-center text-center py-8 animate-scale-in">
                  <div className="w-16 h-16 rounded-full bg-accent-50 flex items-center justify-center mb-4">
                    <CheckCircle2 className="w-8 h-8 text-accent-600" />
                  </div>
                  <h3 className="font-display font-semibold text-lg text-neutral-900">Message Sent!</h3>
                  <p className="text-sm text-neutral-500 mt-2">We will get back to you shortly.</p>
                  <button onClick={() => setSuccess(false)} className="btn-outline mt-5 text-sm">
                    Send Another
                  </button>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                  {error && (
                    <div className="flex items-center gap-2 p-3 rounded-xl bg-red-50 border border-red-100 text-sm text-red-700">
                      <AlertCircle className="w-4 h-4 flex-shrink-0" />
                      {error}
                    </div>
                  )}
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">Full Name</label>
                    <input
                      type="text"
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder="John Doe"
                      className="input-field"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">Email Address</label>
                    <input
                      type="email"
                      value={form.email}
                      onChange={(e) => setForm({ ...form, email: e.target.value })}
                      placeholder="john@example.com"
                      className="input-field"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-neutral-700 mb-2 block">Message</label>
                    <textarea
                      value={form.message}
                      onChange={(e) => setForm({ ...form, message: e.target.value })}
                      placeholder="How can we help you?"
                      rows={4}
                      className="input-field resize-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="btn-primary w-full disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {submitting ? (
                      <><Loader2 className="w-5 h-5 animate-spin" /> Sending...</>
                    ) : (
                      <><Send className="w-5 h-5" /> Send Message</>
                    )}
                  </button>
                  <a
                    href={whatsappLink('Hello, I have a question about your dental services.')}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn-accent w-full"
                  >
                    <MessageCircle className="w-5 h-5" />
                    Chat on WhatsApp
                  </a>
                </form>
              )}
            </div>

            {/* Info & Map */}
            <div className="space-y-6">
              <div className="card p-6 lg:p-8">
                <h3 className="font-display font-bold text-lg text-neutral-900 mb-5">Working Hours</h3>
                <div className="space-y-3">
                  {clinicInfo.hours.map((h) => (
                    <div key={h.day} className="flex items-center justify-between py-2 border-b border-neutral-100 last:border-0">
                      <span className="flex items-center gap-2 text-sm text-neutral-600">
                        <Clock className="w-4 h-4 text-primary-500" />
                        {h.day}
                      </span>
                      <span className="text-sm font-semibold text-neutral-900">{h.time}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div id="map" className="card overflow-hidden">
                <div className="p-5 border-b border-neutral-100">
                  <h3 className="font-display font-bold text-lg text-neutral-900 flex items-center gap-2">
                    <MapPin className="w-5 h-5 text-primary-600" />
                    Find Us
                  </h3>
                  <p className="text-sm text-neutral-500 mt-1">{clinicInfo.address}</p>
                </div>
                <iframe
                  src={clinicInfo.mapEmbedUrl}
                  width="100%"
                  height="300"
                  style={{ border: 0 }}
                  loading="lazy"
                  referrerPolicy="no-referrer-when-downgrade"
                  title="Clinic Location"
                />
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
