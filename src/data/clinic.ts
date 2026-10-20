export const clinicInfo = {
  name: 'BrightSmile Dental Clinic',
  tagline: 'Your smile is our passion',
  phone: '+1 (555) 123-4567',
  whatsapp: '15551234567',
  email: 'hello@brightsmiledental.com',
  address: '123 Wellness Avenue, Suite 200, Springfield, CA 90210',
  hours: [
    { day: 'Monday – Friday', time: '8:00 AM – 7:00 PM' },
    { day: 'Saturday', time: '9:00 AM – 5:00 PM' },
    { day: 'Sunday', time: 'Closed' },
  ],
  social: {
    facebook: 'https://facebook.com',
    instagram: 'https://instagram.com',
    twitter: 'https://twitter.com',
    youtube: 'https://youtube.com',
  },
  mapEmbedUrl:
    'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3306.033576757654!2d-118.40035968478585!3d34.05032128060506!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x80c2bc1d6f2e9b9b%3A0x0!2sBeverly%20Hills%2C%20CA!5e0!3m2!1sen!2sus!4v1700000000000',
  stats: {
    yearsExperience: 15,
    patientsServed: '12,000+',
    doctors: 6,
    satisfaction: '98%',
  },
};

export const whatsappLink = (message: string) =>
  `https://wa.me/${clinicInfo.whatsapp}?text=${encodeURIComponent(message)}`;

export const phoneLink = `tel:${clinicInfo.phone.replace(/[^+\d]/g, '')}`;

export type Service = {
  id: string;
  title: string;
  description: string;
  duration: string;
  painLevel: 'Painless' | 'Mild' | 'Moderate';
  painScale: number;
  icon: string;
  image: string;
};

export const services: Service[] = [
  {
    id: 'teeth-cleaning',
    title: 'Teeth Cleaning',
    description:
      'A gentle, thorough cleaning that removes plaque and tartar buildup, leaving your teeth fresh and your gums healthy. Recommended every six months.',
    duration: '30–45 min',
    painLevel: 'Painless',
    painScale: 1,
    icon: 'Sparkles',
    image:
      'https://images.pexels.com/photos/6502543/pexels-photo-6502543.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'teeth-whitening',
    title: 'Teeth Whitening',
    description:
      'Brighten your smile by several shades in a single visit using safe, professional-grade whitening technology. No enamel damage, just radiant results.',
    duration: '60–90 min',
    painLevel: 'Painless',
    painScale: 1,
    icon: 'Sun',
    image:
      'https://images.pexels.com/photos/12934843/pexels-photo-12934843.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'dental-implants',
    title: 'Dental Implants',
    description:
      'Replace missing teeth with permanent, natural-looking implants that restore full chewing function and prevent bone loss. Built to last a lifetime.',
    duration: '2–3 visits',
    painLevel: 'Mild',
    painScale: 3,
    icon: 'Anchor',
    image:
      'https://images.pexels.com/photos/6812463/pexels-photo-6812463.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'orthodontics',
    title: 'Orthodontics',
    description:
      'Straighten crooked teeth and correct bite issues with modern braces or clear aligners. We offer discreet options for adults and teens alike.',
    duration: '6–18 months',
    painLevel: 'Mild',
    painScale: 2,
    icon: 'AlignHorizontalJustifyCenter',
    image:
      'https://images.pexels.com/photos/7665702/pexels-photo-7665702.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'root-canal',
    title: 'Root Canal Treatment',
    description:
      'Save a damaged or infected tooth with a comfortable root canal procedure. We use advanced anesthesia to ensure the experience is calm and pain-free.',
    duration: '60–90 min',
    painLevel: 'Moderate',
    painScale: 4,
    icon: 'ShieldCheck',
    image:
      'https://images.pexels.com/photos/5355834/pexels-photo-5355834.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'cosmetic-dentistry',
    title: 'Cosmetic Dentistry (Hollywood Smile)',
    description:
      'Transform your entire smile with custom veneers, bonding, and contouring. Achieve that flawless, camera-ready look tailored to your facial features.',
    duration: '2–3 visits',
    painLevel: 'Painless',
    painScale: 1,
    icon: 'Star',
    image:
      'https://images.pexels.com/photos/3946837/pexels-photo-3946837.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
];

export type Doctor = {
  id: string;
  name: string;
  specialty: string;
  experience: string;
  certifications: string[];
  bio: string;
  image: string;
};

export const doctors: Doctor[] = [
  {
    id: 'dr-sarah-mitchell',
    name: 'Dr. Sarah Mitchell',
    specialty: 'Cosmetic & Restorative Dentistry',
    experience: '16 years',
    certifications: ['DDS, UCLA School of Dentistry', 'AACD Accredited Member', 'Invisalign Diamond Provider'],
    bio: 'Dr. Mitchell believes every smile tells a story. With over a decade of experience in cosmetic dentistry, she combines artistry with precision to create natural, confident smiles. She is passionate about helping anxious patients feel at ease.',
    image:
      'https://images.pexels.com/photos/5355864/pexels-photo-5355864.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'dr-james-chen',
    name: 'Dr. James Chen',
    specialty: 'Dental Implants & Oral Surgery',
    experience: '14 years',
    certifications: ['DMD, Harvard School of Dental Medicine', 'ICOI Fellow', 'Board-Certified Implantologist'],
    bio: 'Dr. Chen is a leader in implant dentistry, having placed over 3,000 implants with a 99% success rate. His calm, methodical approach makes even the most complex procedures feel straightforward and stress-free.',
    image:
      'https://images.pexels.com/photos/37458054/pexels-photo-37458054.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'dr-emily-rodriguez',
    name: 'Dr. Emily Rodriguez',
    specialty: 'Orthodontics & Invisalign',
    experience: '11 years',
    certifications: ['DDS, NYU College of Dentistry', 'MS Orthodontics, University of Michigan', 'Invisalign Elite Provider'],
    bio: 'Dr. Rodriguez transforms smiles with a gentle, personalized approach. She specializes in clear aligners and modern braces, helping patients of all ages achieve perfectly aligned teeth without discomfort.',
    image:
      'https://images.pexels.com/photos/6627836/pexels-photo-6627836.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'dr-michael-okafor',
    name: 'Dr. Michael Okafor',
    specialty: 'Endodontics & Root Canal Therapy',
    experience: '13 years',
    certifications: ['DDS, University of Pennsylvania', 'Endodontic Specialty Certificate', 'AAE Active Member'],
    bio: 'Dr. Okafor is known for his virtually painless root canal treatments. He uses the latest 3D imaging and rotary technology to make procedures faster, safer, and more comfortable than patients ever expect.',
    image:
      'https://images.pexels.com/photos/37458046/pexels-photo-37458046.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
];

export type Testimonial = {
  id: string;
  name: string;
  treatment: string;
  rating: number;
  review: string;
  image: string;
};

export const testimonials: Testimonial[] = [
  {
    id: 't1',
    name: 'Jennifer Adams',
    treatment: 'Hollywood Smile Veneers',
    rating: 5,
    review:
      'I was terrified of getting veneers, but Dr. Mitchell made the entire process effortless. The results are absolutely stunning — I can not stop smiling. This clinic truly changed my life.',
    image:
      'https://images.pexels.com/photos/11956948/pexels-photo-11956948.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
  {
    id: 't2',
    name: 'Robert Thompson',
    treatment: 'Dental Implants',
    rating: 5,
    review:
      'After losing two teeth in an accident, I thought I would never feel confident again. Dr. Chen placed my implants in two visits and I felt zero pain. They look and feel completely natural.',
    image:
      'https://images.pexels.com/photos/6102841/pexels-photo-6102841.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
  {
    id: 't3',
    name: 'Maria Santos',
    treatment: 'Invisalign Treatment',
    rating: 5,
    review:
      'Dr. Rodriguez guided me through 10 months of Invisalign and the results are perfect. The whole team is warm, professional, and always on time. I recommend BrightSmile to everyone I know.',
    image:
      'https://images.pexels.com/photos/3042160/pexels-photo-3042160.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
  {
    id: 't4',
    name: 'David Park',
    treatment: 'Root Canal Treatment',
    rating: 5,
    review:
      'I was dreading my root canal but Dr. Okafor was incredible. The procedure was completely painless and took less than an hour. The clinic is modern, clean, and everyone makes you feel relaxed.',
    image:
      'https://images.pexels.com/photos/9271168/pexels-photo-9271168.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
  {
    id: 't5',
    name: 'Lisa Wang',
    treatment: 'Teeth Whitening',
    rating: 5,
    review:
      'My teeth went up five shades in one session. The team explained everything clearly and checked on my comfort throughout. I have been coming here for three years and would never go anywhere else.',
    image:
      'https://images.pexels.com/photos/7077368/pexels-photo-7077368.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
  {
    id: 't6',
    name: 'Ahmed Hassan',
    treatment: 'Orthodontics',
    rating: 5,
    review:
      'My son needed braces and Dr. Rodriguez was so patient and kind with him. The whole experience was smooth and the results are amazing. The payment plan was very reasonable too.',
    image:
      'https://images.pexels.com/photos/8436560/pexels-photo-8436560.jpeg?auto=compress&cs=tinysrgb&h=300&w=300',
  },
];

export type GalleryItem = {
  id: string;
  title: string;
  category: 'Clinic' | 'Equipment' | 'Treatment' | 'Smiles';
  image: string;
};

export const galleryItems: GalleryItem[] = [
  { id: 'g1', title: 'Reception & Waiting Area', category: 'Clinic', image: 'https://images.pexels.com/photos/6473194/pexels-photo-6473194.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g2', title: 'Modern Treatment Room', category: 'Clinic', image: 'https://images.pexels.com/photos/5355920/pexels-photo-5355920.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g3', title: 'Advanced Dental Chair', category: 'Equipment', image: 'https://images.pexels.com/photos/6502543/pexels-photo-6502543.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g4', title: 'Diagnostic Equipment', category: 'Equipment', image: 'https://images.pexels.com/photos/7789680/pexels-photo-7789680.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g5', title: 'Sterile Treatment Suite', category: 'Treatment', image: 'https://images.pexels.com/photos/6809642/pexels-photo-6809642.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g6', title: 'Digital X-Ray Room', category: 'Equipment', image: 'https://images.pexels.com/photos/6812463/pexels-photo-6812463.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g7', title: 'Smile Makeover Result', category: 'Smiles', image: 'https://images.pexels.com/photos/11956948/pexels-photo-11956948.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g8', title: 'Routine Checkup', category: 'Treatment', image: 'https://images.pexels.com/photos/6812558/pexels-photo-6812558.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g9', title: 'Spacious Clinic Floor', category: 'Clinic', image: 'https://images.pexels.com/photos/9062525/pexels-photo-9062525.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g10', title: 'Confident New Smile', category: 'Smiles', image: 'https://images.pexels.com/photos/12934843/pexels-photo-12934843.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g11', title: 'Precision Instruments', category: 'Equipment', image: 'https://images.pexels.com/photos/6812492/pexels-photo-6812492.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
  { id: 'g12', title: 'Comfortable Patient Care', category: 'Treatment', image: 'https://images.pexels.com/photos/3946837/pexels-photo-3946837.jpeg?auto=compress&cs=tinysrgb&h=650&w=940' },
];

export type BlogPost = {
  id: string;
  title: string;
  excerpt: string;
  category: string;
  date: string;
  readTime: string;
  image: string;
};

export const blogPosts: BlogPost[] = [
  {
    id: 'teeth-whitening-safe',
    title: 'Is Teeth Whitening Safe? Everything You Need to Know',
    excerpt:
      'Professional teeth whitening is one of the safest cosmetic dental procedures when performed by a qualified dentist. Here is why it is safer than over-the-counter kits and what to expect.',
    category: 'Cosmetic Dentistry',
    date: 'Oct 12, 2025',
    readTime: '5 min read',
    image: 'https://images.pexels.com/photos/12934843/pexels-photo-12934843.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'when-do-you-need-braces',
    title: 'When Do You Need Braces? 7 Signs to Watch For',
    excerpt:
      'Crooked teeth, bite issues, and jaw pain are common signs you might benefit from orthodontic treatment. Learn how to spot the signs early — for kids and adults.',
    category: 'Orthodontics',
    date: 'Oct 5, 2025',
    readTime: '6 min read',
    image: 'https://images.pexels.com/photos/7665702/pexels-photo-7665702.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'post-treatment-care',
    title: 'Post-Treatment Dental Care: A Complete Guide',
    excerpt:
      'Just had a dental procedure? Proper aftercare is crucial for fast healing and long-lasting results. Follow these expert tips to protect your investment and stay comfortable.',
    category: 'General Dentistry',
    date: 'Sep 28, 2025',
    readTime: '7 min read',
    image: 'https://images.pexels.com/photos/5355834/pexels-photo-5355834.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'implants-vs-bridges',
    title: 'Dental Implants vs. Bridges: Which Is Right for You?',
    excerpt:
      'Both options replace missing teeth, but they work very differently. We break down the pros, cons, costs, and longevity to help you make an informed decision.',
    category: 'Restorative Dentistry',
    date: 'Sep 20, 2025',
    readTime: '8 min read',
    image: 'https://images.pexels.com/photos/6812463/pexels-photo-6812463.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'overcoming-dental-anxiety',
    title: 'Overcoming Dental Anxiety: Tips for a Stress-Free Visit',
    excerpt:
      'Dental fear affects millions of people. The good news? Modern dentistry has made visits more comfortable than ever. Here are practical strategies to feel calm in the chair.',
    category: 'Patient Care',
    date: 'Sep 15, 2025',
    readTime: '5 min read',
    image: 'https://images.pexels.com/photos/6502629/pexels-photo-6502629.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
  {
    id: 'daily-dental-routine',
    title: 'The Perfect Daily Dental Routine in 5 Simple Steps',
    excerpt:
      'A great smile starts at home. Build a five-minute daily routine that prevents cavities, keeps gums healthy, and maintains that fresh-from-the-dentist feeling.',
    category: 'Preventive Care',
    date: 'Sep 8, 2025',
    readTime: '4 min read',
    image: 'https://images.pexels.com/photos/9951404/pexels-photo-9951404.jpeg?auto=compress&cs=tinysrgb&h=650&w=940',
  },
];

export const navLinks = [
  { label: 'Home', path: '/' },
  { label: 'Services', path: '/services' },
  { label: 'Doctors', path: '/doctors' },
  { label: 'Gallery', path: '/gallery' },
  { label: 'Testimonials', path: '/testimonials' },
  { label: 'Blog', path: '/blog' },
  { label: 'About', path: '/about' },
  { label: 'Contact', path: '/contact' },
];
