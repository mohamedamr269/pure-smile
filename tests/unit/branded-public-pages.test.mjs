// Branded public-page checks (issue #36).
//
// The public site must present the clinic in both Arabic and English as
// "Pure Smile": the clinic name in the central data file and the page
// metadata (document titles, index.html SEO title/description), the public
// phone number with a working tel link, the Facebook and Instagram links,
// and the chatbot launcher artwork. The supplied icon asset is launcher
// artwork only — it must never be used as the site logo.
//
// These checks run on Node 22: the central clinic data is imported
// directly (type-stripped) and page components are asserted at source
// level, so there is no browser, network, Supabase, or build dependency.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8');

const { clinicInfo, doctors, phoneLink, whatsappLink } = await import(
  pathToFileURL(join(repoRoot, 'src', 'data', 'clinic.ts')).href
);

const INDEX_HTML = read('index.html');
const LANGUAGE_TSX = read(join('src', 'lib', 'language.tsx'));
const NAVBAR = read(join('src', 'components', 'Navbar.tsx'));
const FOOTER = read(join('src', 'components', 'Footer.tsx'));
const CHAT_WIDGET = read(join('src', 'components', 'ChatWidget.tsx'));

const ARABIC_NAME = 'عيادات بيور سمايل';
const ENGLISH_NAME = 'Pure Smile Dental Clinics';
const PUBLIC_PHONE = '+20 10 18418390';
// Local-format public phone upgraded to its international tel: form.
const TEL_LINK = 'tel:+201018418390';
const FACEBOOK_URL = 'https://www.facebook.com/PureSmileTestv01';
const INSTAGRAM_URL = 'https://www.instagram.com/puresmile218/';
const CHATBOT_ICON_PATH = '/pure-smile-chatbot-icon.jpeg';

describe('Arabic public branding (issue #36)', () => {
  test('central clinic data carries the Arabic Pure Smile name', () => {
    assert.equal(clinicInfo.name, `${ARABIC_NAME} لطب الأسنان`);
    assert.ok(clinicInfo.name.includes(ARABIC_NAME));
  });

  test('index.html SEO title and description use the Arabic brand name', () => {
    assert.ok(INDEX_HTML.includes(`<title>${ARABIC_NAME} لطب الأسنان | القاهرة الجديدة</title>`));
    assert.ok(INDEX_HTML.includes(`${ARABIC_NAME} لطب الأسنان بالقاهرة الجديدة`));
    assert.ok(!INDEX_HTML.includes('ابتسامة القاهرة'), 'old brand name is gone from page metadata');
  });

  test('social link previews use Pure Smile website imagery instead of builder branding', () => {
    const siteImage = 'https://images.pexels.com/photos/5355920/pexels-photo-5355920.jpeg';
    assert.ok(INDEX_HTML.includes('property="og:image"'), 'Open Graph image is configured');
    assert.ok(INDEX_HTML.includes('name="twitter:image"'), 'Twitter image is configured');
    assert.ok(INDEX_HTML.includes(siteImage), 'preview image comes from an image already used on the website');
    assert.ok(!INDEX_HTML.toLowerCase().includes('bolt.new'), 'builder branding is absent from page metadata');
    assert.ok(INDEX_HTML.includes('property="og:url" content="https://pure-smile-clinic-egypt.vercel.app/"'));
  });

  test('document titles in language.tsx use the Arabic brand name', () => {
    assert.ok(LANGUAGE_TSX.includes(`${ARABIC_NAME} لطب الأسنان | القاهرة الجديدة`));
  });

  test('Navbar brand mark shows the Arabic short brand name', () => {
    assert.ok(NAVBAR.includes("bilingual(language, 'بيور سمايل', 'Pure Smile')"));
  });
});

describe('English public branding (issue #36)', () => {
  test('central clinic data carries the English Pure Smile name', () => {
    assert.equal(clinicInfo.nameEn, ENGLISH_NAME);
  });

  test('document titles in language.tsx use the English brand name', () => {
    assert.ok(LANGUAGE_TSX.includes("'Pure Smile Dental Clinics | New Cairo'"));
  });

  test('Footer brand mark shows the English short brand name', () => {
    assert.ok(FOOTER.includes("bilingual(language, 'بيور سمايل', 'Pure Smile')"));
  });
});

describe('public phone and tel link (issue #36)', () => {
  test('public phone is +20 10 18418390', () => {
    assert.equal(clinicInfo.phone, PUBLIC_PHONE);
  });

  test('phoneLink is a working international tel link', () => {
    assert.equal(phoneLink, TEL_LINK);
  });

  test('WhatsApp contact uses the updated clinic phone number', () => {
    assert.equal(clinicInfo.whatsapp, '201018418390');
    assert.equal(whatsappLink('hello').split('?')[0], 'https://wa.me/201018418390');
  });

  test('navbar and footer render the phone through phoneLink', () => {
    assert.ok(NAVBAR.includes('href={phoneLink}'), 'navbar call button uses the tel link');
    assert.ok(FOOTER.includes('href={phoneLink}'), 'footer contact uses the tel link');
  });
});

describe('booking doctor display', () => {
  test('static doctor names do not show the internal DEMO marker', () => {
    assert.ok(doctors.every((doctor) => !doctor.name.includes('[DEMO]')));
    assert.ok(doctors.every((doctor) => !doctor.nameEn.includes('[DEMO]')));
  });

  test('Ahmed Ali and Karim Samir use different portraits', () => {
    const ahmed = doctors.find((doctor) => doctor.name === 'د. أحمد علي');
    const karim = doctors.find((doctor) => doctor.name === 'د. كريم سمير');

    assert.ok(ahmed, 'Ahmed Ali exists in the booking catalog');
    assert.ok(karim, 'Karim Samir exists in the booking catalog');
    assert.notEqual(ahmed.image, karim.image);
  });
});

describe('social links (issue #36)', () => {
  test('facebook points at the Pure Smile page', () => {
    assert.equal(clinicInfo.social.facebook, FACEBOOK_URL);
    assert.ok(FOOTER.includes('clinicInfo.social.facebook'), 'footer renders the facebook link');
  });

  test('Instagram icon stays visible and links to instagram.com', () => {
    assert.equal(clinicInfo.social.instagram, INSTAGRAM_URL);
    assert.ok(FOOTER.includes('clinicInfo.social.instagram'), 'footer renders the instagram link');
    assert.ok(FOOTER.includes('aria-label="Instagram"'), 'Instagram icon stays visible in the footer');
  });
});

describe('chatbot launcher artwork (issue #36)', () => {
  test('the chat widget launcher uses the supplied Pure Smile icon asset', () => {
    assert.ok(CHAT_WIDGET.includes(CHATBOT_ICON_PATH), 'launcher <img> references the icon asset');
    assert.ok(
      existsSync(join(repoRoot, 'public', 'pure-smile-chatbot-icon.jpeg')),
      'the icon asset is shipped from public/',
    );
  });

  test('the icon asset is launcher artwork only — never the site logo', () => {
    assert.ok(!NAVBAR.includes(CHATBOT_ICON_PATH), 'navbar logo must not reuse the chatbot icon');
    assert.ok(!FOOTER.includes(CHATBOT_ICON_PATH), 'footer logo must not reuse the chatbot icon');
  });
});
