import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { auditCompanyWeb } from '../src/tools/webAudit.js';
import { sharedCache } from '../src/utils/cache.js';

const originalFetch = globalThis.fetch;
const originalSearchApiKey = process.env.SEARCH_API_KEY;
const originalSearchProvider = process.env.SEARCH_PROVIDER;
const originalDisableFallback = process.env.SEARCH_DISABLE_FALLBACK;

beforeEach(() => {
  sharedCache.clear();
  delete process.env.SEARCH_API_KEY;
  delete process.env.SEARCH_PROVIDER;
  delete process.env.SEARCH_DISABLE_FALLBACK;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalSearchApiKey === undefined) {
    delete process.env.SEARCH_API_KEY;
  } else {
    process.env.SEARCH_API_KEY = originalSearchApiKey;
  }
  if (originalSearchProvider === undefined) {
    delete process.env.SEARCH_PROVIDER;
  } else {
    process.env.SEARCH_PROVIDER = originalSearchProvider;
  }
  if (originalDisableFallback === undefined) {
    delete process.env.SEARCH_DISABLE_FALLBACK;
  } else {
    process.env.SEARCH_DISABLE_FALLBACK = originalDisableFallback;
  }
  sharedCache.clear();
});

describe('auditCompanyWeb', () => {
  it('extracts domain from company name without SEARCH_API_KEY and parses tech stack, contacts, socials, and outdated copyright', async () => {
    const html = `
      <!doctype html>
      <html lang="cs">
        <head>
          <meta name="generator" content="WordPress 6.5" />
          <script src="https://www.googletagmanager.com/gtm.js?id=GTM-ABC123"></script>
          <link rel="stylesheet" href="/wp-content/themes/alza/style.css" />
        </head>
        <body>
          <header>
            <a href="mailto:Info@Alza.cz?subject=Dotaz">Napište nám</a>
            <a href="tel:+420 225 340 111">Zavolejte</a>
          </header>
          <main data-id="123456789">
            <p>Technická podpora: podpora@alza.cz nebo +420 777 888 999.</p>
            <p>Ignorovaný obrázek icon@2x.png a interní error@sentry.io nebo test@example.com.</p>
            <p>Číslo objednávky bez mezer: 987654321.</p>
            <a href="https://www.facebook.com/alza.cz">Facebook</a>
            <a href="https://www.facebook.com/sharer/sharer.php?u=https://alza.cz">Sdílet</a>
            <a href="https://www.linkedin.com/company/alza-cz/#about">LinkedIn</a>
            <a href="https://instagram.com/alza_cz">Instagram</a>
          </main>
          <footer>
            <p>&copy; 2019 Alza.cz a.s. Všechna práva vyhrazena.</p>
          </footer>
        </body>
      </html>
    `;

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          server: 'cloudflare',
          'cf-ray': '8abc123-PRG',
        },
      });
    }) as typeof fetch;

    const result = await auditCompanyWeb('Alza.cz a.s.');

    assert.equal(requestedUrls[0], 'https://alza.cz');
    assert.equal(result.domain, 'alza.cz');
    assert.equal(result.isReachable, true);
    assert.equal(result.hasSsl, true);

    assert.ok(result.detectedTechStack.includes('WordPress'));
    assert.ok(result.detectedTechStack.includes('Google Tag Manager'));
    assert.ok(result.detectedTechStack.includes('Cloudflare'));

    assert.deepEqual(result.extractedEmails, ['info@alza.cz', 'podpora@alza.cz']);
    assert.deepEqual(result.extractedPhones, ['+420 225 340 111', '+420 777 888 999']);
    assert.deepEqual(result.socialLinks, [
      'https://www.facebook.com/alza.cz',
      'https://www.linkedin.com/company/alza-cz/',
      'https://instagram.com/alza_cz',
    ]);
    assert.equal(result.lastUpdatedHint, 'Patrně zastaralý web (copyright v patičce: 2019)');
  });

  it('falls back to HTTP when HTTPS fails and sets hasSsl to false', async () => {
    const html = `
      <html>
        <body>
          <p>Kontakt: obchod@mojefirma.cz, tel: 222 333 444</p>
        </body>
      </html>
    `;

    const attemptedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      attemptedUrls.push(url);
      if (url.startsWith('https://')) {
        throw new Error('SSL handshake failed');
      }
      const res = new Response(html, {
        status: 200,
        headers: {
          server: 'nginx',
          'last-modified': 'Wed, 15 Jan 2025 10:00:00 GMT',
        },
      });
      Object.defineProperty(res, 'url', { value: 'http://mojefirma.cz/' });
      return res;
    }) as typeof fetch;

    const result = await auditCompanyWeb('Moje Firma s.r.o.', 'https://mojefirma.cz/o-nas?a=1');

    assert.ok(attemptedUrls.some((u) => u === 'https://mojefirma.cz'));
    assert.ok(attemptedUrls.some((u) => u === 'http://mojefirma.cz'));
    assert.equal(result.domain, 'mojefirma.cz');
    assert.equal(result.isReachable, true);
    assert.equal(result.hasSsl, false);
    assert.ok(result.detectedTechStack.includes('Nginx'));
    assert.deepEqual(result.extractedEmails, ['obchod@mojefirma.cz']);
    assert.deepEqual(result.extractedPhones, ['222 333 444']);
    assert.equal(result.lastUpdatedHint, 'Last-Modified hlavička: Wed, 15 Jan 2025 10:00:00 GMT');
  });

  it('returns isReachable: false cleanly when both HTTPS and HTTP fail', async () => {
    globalThis.fetch = (async () => {
      throw new Error('ENOTFOUND');
    }) as typeof fetch;

    const result = await auditCompanyWeb('Nedostupná s.r.o.', 'nedostupna.example.cz');

    assert.deepEqual(result, {
      domain: 'nedostupna.example.cz',
      isReachable: false,
      hasSsl: false,
      detectedTechStack: [],
      extractedEmails: [],
      extractedPhones: [],
      socialLinks: [],
    });
  });

  it('returns clean WebPresenceData without throwing when knownDomain and domain in name are missing and search fallback is disabled', async () => {
    process.env.SEARCH_DISABLE_FALLBACK = 'true';
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('Should not fetch');
    }) as typeof fetch;

    const result = await auditCompanyWeb('Neznámá Společnost s.r.o.');

    assert.equal(fetchCalled, false);
    assert.deepEqual(result, {
      isReachable: false,
      hasSsl: false,
      detectedTechStack: [],
      extractedEmails: [],
      extractedPhones: [],
      socialLinks: [],
      lastUpdatedHint: 'Doménu nelze vyhledat bez SEARCH_API_KEY (zadejte knownDomain)',
    });
  });

  it('resolves official domain via webSearch skipping aggregators when SEARCH_API_KEY is configured', async () => {
    process.env.SEARCH_API_KEY = 'test-serper-key';
    const currentYear = new Date().getFullYear();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://google.serper.dev/search') {
        return new Response(
          JSON.stringify({
            organic: [
              { title: 'Firmy.cz', link: 'https://www.firmy.cz/detail/123', snippet: '' },
              { title: 'Justice', link: 'https://or.justice.cz/ias/ui/rejstrik', snippet: '' },
              { title: 'LinkedIn', link: 'https://www.linkedin.com/company/test', snippet: '' },
              { title: 'Oficiální web', link: 'https://sub.testfirma.cz/uvod', snippet: '' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url === 'https://sub.testfirma.cz') {
        const html = `
          <html>
            <head>
              <script src="/_next/static/chunks/main.js"></script>
            </head>
            <body>
              <div id="__NEXT_DATA__">{}</div>
              <footer>Copyright 2020–${currentYear} Test Firma</footer>
            </body>
          </html>
        `;
        const res = new Response(html, {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'x-vercel-id': 'fra1::12345',
          },
        });
        Object.defineProperty(res, 'url', { value: 'https://sub.testfirma.cz/' });
        return res;
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const result = await auditCompanyWeb('Test Firma s.r.o.');

    assert.equal(result.domain, 'sub.testfirma.cz');
    assert.equal(result.isReachable, true);
    assert.equal(result.hasSsl, true);
    assert.ok(result.detectedTechStack.includes('Next.js'));
    assert.ok(result.detectedTechStack.includes('React'));
    assert.ok(result.detectedTechStack.includes('Vercel'));
    assert.equal(result.lastUpdatedHint, `Aktuální copyright v patičce: ${currentYear}`);
  });
});
