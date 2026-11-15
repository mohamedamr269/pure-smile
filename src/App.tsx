import { BrowserRouter, Routes, Route } from 'react-router-dom';
import Navbar from './components/Navbar';
import Footer from './components/Footer';
import ChatWidget from './components/ChatWidget';
import ScrollToTop from './components/ScrollToTop';
import Home from './pages/Home';
import Services from './pages/Services';
import Doctors from './pages/Doctors';
import Booking from './pages/Booking';
import AppointmentSelfService from './pages/AppointmentSelfService';
import Staff from './pages/Staff';
import Testimonials from './pages/Testimonials';
import Gallery from './pages/Gallery';
import About from './pages/About';
import Blog from './pages/Blog';
import Contact from './pages/Contact';
import Feedback from './pages/Feedback';
import { LanguageProvider } from './lib/language';

function App() {
  return (
    <LanguageProvider>
    <BrowserRouter>
      <ScrollToTop />
      <Navbar />
      <main className="pt-16 lg:pt-20">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/services" element={<Services />} />
          <Route path="/doctors" element={<Doctors />} />
          <Route path="/booking" element={<Booking />} />
          <Route path="/appointment" element={<AppointmentSelfService />} />
          <Route path="/appointment/:token" element={<AppointmentSelfService />} />
          <Route path="/staff" element={<Staff />} />
          <Route path="/testimonials" element={<Testimonials />} />
          <Route path="/gallery" element={<Gallery />} />
          <Route path="/about" element={<About />} />
          <Route path="/blog" element={<Blog />} />
          <Route path="/contact" element={<Contact />} />
          <Route path="/feedback" element={<Feedback />} />
          <Route path="*" element={<Home />} />
        </Routes>
      </main>
      <Footer />
      <ChatWidget />
    </BrowserRouter>
    </LanguageProvider>
  );
}

export default App;
