import { useState } from 'react';
import { Calendar, Clock, ArrowRight, Search, Tag } from 'lucide-react';
import { blogPosts, type BlogPost } from '../data/clinic';
import PageHero from '../components/PageHero';
import CTASection from '../components/CTASection';

function BlogCard({ post, index }: { post: BlogPost; index: number }) {
  return (
    <article
      className="card card-hover overflow-hidden animate-fade-in-up"
      style={{ animationDelay: `${index * 0.08}s` }}
    >
      <div className="relative h-52 overflow-hidden">
        <img
          src={post.image}
          alt={post.title}
          className="w-full h-full object-cover hover:scale-105 transition-transform duration-500"
        />
        <span className="absolute top-4 left-4 px-3 py-1.5 rounded-full bg-white/90 backdrop-blur-sm text-xs font-semibold text-primary-700">
          {post.category}
        </span>
      </div>
      <div className="p-6">
        <div className="flex items-center gap-4 text-xs text-neutral-400 mb-3">
          <span className="flex items-center gap-1.5">
            <Calendar className="w-3.5 h-3.5" />
            {post.date}
          </span>
          <span className="flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5" />
            {post.readTime}
          </span>
        </div>
        <h3 className="font-display font-bold text-lg text-neutral-900 leading-snug mb-2">
          {post.title}
        </h3>
        <p className="text-sm text-neutral-500 leading-relaxed">{post.excerpt}</p>
        <button className="inline-flex items-center gap-1 mt-4 text-sm font-semibold text-primary-600 hover:gap-2 transition-all">
          Read Article
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    </article>
  );
}

export default function Blog() {
  const [query, setQuery] = useState('');
  const [activeCategory, setActiveCategory] = useState('All');

  const categories = ['All', ...Array.from(new Set(blogPosts.map((p) => p.category)))];

  const filtered = blogPosts.filter((post) => {
    const matchesQuery =
      post.title.toLowerCase().includes(query.toLowerCase()) ||
      post.excerpt.toLowerCase().includes(query.toLowerCase());
    const matchesCategory = activeCategory === 'All' || post.category === activeCategory;
    return matchesQuery && matchesCategory;
  });

  const featured = blogPosts[0];

  return (
    <div className="pt-16 lg:pt-20">
      <PageHero
        title="Dental Health Blog"
        subtitle="Expert tips, educational guides, and answers to your dental questions — written by our team of specialists to help you maintain a healthy smile."
        crumbs={[{ label: 'Home', path: '/' }, { label: 'Blog' }]}
      />

      {/* Featured Post */}
      <section className="py-12">
        <div className="container-page">
          <div className="card overflow-hidden grid lg:grid-cols-2 animate-fade-in-up">
            <div className="relative h-64 lg:h-auto overflow-hidden">
              <img src={featured.image} alt={featured.title} className="w-full h-full object-cover" />
              <span className="absolute top-4 left-4 px-3 py-1.5 rounded-full bg-accent-500 text-white text-xs font-semibold">
                Featured
              </span>
            </div>
            <div className="p-8 lg:p-10 flex flex-col justify-center">
              <div className="flex items-center gap-3 text-xs text-neutral-400 mb-4">
                <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primary-50 text-primary-700 font-semibold">
                  <Tag className="w-3 h-3" />
                  {featured.category}
                </span>
                <span className="flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5" />
                  {featured.date}
                </span>
                <span className="flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" />
                  {featured.readTime}
                </span>
              </div>
              <h2 className="font-display text-2xl lg:text-3xl font-bold text-neutral-900 leading-tight mb-3">
                {featured.title}
              </h2>
              <p className="text-neutral-500 leading-relaxed">{featured.excerpt}</p>
              <button className="inline-flex items-center gap-2 mt-6 text-primary-600 font-semibold hover:gap-3 transition-all self-start">
                Read Full Article
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Search & Filter */}
      <section className="pb-4">
        <div className="container-page">
          <div className="flex flex-col lg:flex-row gap-4 items-stretch lg:items-center justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-neutral-400" />
              <input
                type="text"
                placeholder="Search articles..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="input-field pl-12"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {categories.map((cat) => (
                <button
                  key={cat}
                  onClick={() => setActiveCategory(cat)}
                  className={`px-4 py-2 rounded-full text-sm font-medium transition-all duration-200 ${
                    activeCategory === cat
                      ? 'bg-primary-600 text-white'
                      : 'bg-white border border-neutral-200 text-neutral-600 hover:border-primary-200 hover:text-primary-700'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Posts Grid */}
      <section className="py-8 lg:py-12">
        <div className="container-page">
          {filtered.length === 0 ? (
            <div className="text-center py-16">
              <p className="text-neutral-400 text-lg">No articles found matching your search.</p>
            </div>
          ) : (
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {filtered.map((post, i) => (
                <BlogCard key={post.id} post={post} index={i} />
              ))}
            </div>
          )}
        </div>
      </section>

      <CTASection
        title="Have a Dental Question?"
        subtitle="Book a consultation and get personalized advice from our specialists."
      />
    </div>
  );
}
