/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'IBM Plex Sans Arabic', 'system-ui', 'sans-serif'],
        display: ['IBM Plex Sans Arabic', 'Inter', 'system-ui', 'sans-serif'],
      },
      colors: {
        primary: {
          50: '#eef7f5',
          100: '#d9eeea',
          200: '#b7ded7',
          300: '#87c7bd',
          400: '#50a99f',
          500: '#168b87',
          600: '#087f82',
          700: '#066a6d',
          800: '#07565a',
          900: '#10484b',
          950: '#082e31',
        },
        accent: {
          50: '#ecfdf7',
          100: '#d1faeb',
          200: '#a7f3d9',
          300: '#6ee7c0',
          400: '#34d3a6',
          500: '#10b98a',
          600: '#05966c',
          700: '#04785a',
          800: '#065f4a',
          900: '#064e3e',
          950: '#022c23',
        },
        neutral: {
          50: '#f7f8f6',
          100: '#eff2f0',
          200: '#dce4e0',
          300: '#c4d0ca',
          400: '#9aa9a3',
          500: '#687873',
          600: '#4b5b57',
          700: '#34443f',
          800: '#26342f',
          900: '#17211f',
          950: '#101816',
        },
      },
      animation: {
        'fade-in': 'fadeIn 0.6s ease-out',
        'fade-in-up': 'fadeInUp 0.6s ease-out',
        'fade-in-down': 'fadeInDown 0.6s ease-out',
        'scale-in': 'scaleIn 0.4s ease-out',
        'slide-in-right': 'slideInRight 0.5s ease-out',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        fadeInUp: {
          '0%': { opacity: '0', transform: 'translateY(20px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        fadeInDown: {
          '0%': { opacity: '0', transform: 'translateY(-20px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.95)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
        slideInRight: {
          '0%': { opacity: '0', transform: 'translateX(20px)' },
          '100%': { opacity: '1', transform: 'translateX(0)' },
        },
      },
    },
  },
  plugins: [],
};
