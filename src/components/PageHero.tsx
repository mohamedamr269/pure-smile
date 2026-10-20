import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';

type Crumb = {
  label: string;
  path?: string;
};

type Props = {
  title: string;
  subtitle?: string;
  crumbs: Crumb[];
};

export default function PageHero({ title, subtitle, crumbs }: Props) {
  return (
    <section className="pt-28 lg:pt-36 pb-12 lg:pb-16 bg-gradient-to-br from-primary-50 via-white to-accent-50">
      <div className="container-page">
        <nav className="flex items-center gap-2 text-sm mb-5">
          {crumbs.map((crumb, i) => (
            <span key={i} className="flex items-center gap-2">
              {crumb.path ? (
                <Link to={crumb.path} className="text-primary-600 hover:text-primary-700 font-medium">
                  {crumb.label}
                </Link>
              ) : (
                <span className="text-neutral-500 font-medium">{crumb.label}</span>
              )}
              {i < crumbs.length - 1 && <ChevronRight className="w-4 h-4 text-neutral-300" />}
            </span>
          ))}
        </nav>
        <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold text-neutral-900 leading-tight animate-fade-in-up">
          {title}
        </h1>
        {subtitle && (
          <p className="mt-4 text-base sm:text-lg text-neutral-500 leading-relaxed max-w-2xl animate-fade-in-up">
            {subtitle}
          </p>
        )}
      </div>
    </section>
  );
}
