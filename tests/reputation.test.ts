import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { searchReputation } from '../src/tools/reputation.js';
import { sharedCache } from '../src/utils/cache.js';

describe('searchReputation', () => {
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

  it('returns graceful message without HTTP calls when SEARCH_API_KEY is missing and fallback is disabled', async () => {
    process.env.SEARCH_DISABLE_FALLBACK = 'true';
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called');
    }) as typeof fetch;

    const result = await searchReputation('Testovací s.r.o.', '12345678', ['Jan Novák']);

    assert.equal(fetchCalled, false);
    assert.deepEqual(result, {
      reviewsSummary: [
        'Vyhledávání reputace vyžaduje nastavený SEARCH_API_KEY (Serper.dev nebo Tavily API).',
      ],
      mentionsAndCollaborations: [],
      negativeFlags: [],
    });
  });

  it('extracts review platforms, deduplicates URLs, and flags negative keywords from Serper results', async () => {
    process.env.SEARCH_API_KEY = 'test-serper-key';
    process.env.SEARCH_PROVIDER = 'serper';

    const capturedQueries: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      assert.equal(url, 'https://google.serper.dev/search');

      const body = JSON.parse(String(init?.body ?? '{}')) as { q?: string };
      const query = body.q ?? '';
      capturedQueries.push(query);

      if (query.includes('recenze OR zkušenosti')) {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: 'Ukázková Firma s.r.o. – hodnocení zákazníků',
                link: 'https://www.firmy.cz/detail/123456-ukazkova-firma',
                snippet: 'Hodnocení 4,7 z 5 hvězdiček na základě 42 recenzí.',
              },
              {
                title: 'Ukázková Firma na Atmoskopu',
                link: 'https://www.atmoskop.cz/nazory-na-zamestnavatele/123456-ukazkova-firma',
                snippet: 'Zaměstnanci hodnotí firmu kladně.',
              },
              {
                title: 'Nezávislý blog o firmách',
                link: 'https://blog.example.cz/clanek-o-firme/',
                snippet: 'Článek zmiňuje Ukázková Firma v kontextu trhu.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (query.includes('dluhy OR exekuce OR podvod OR insolvence')) {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: 'Varování před praktikami Ukázková Firma',
                link: 'https://forum.example.cz/varovani-ukazkova-firma',
                snippet: 'Pozor na podvod, firma má dluhy a hrozí jí exekuce.',
              },
              {
                // Duplicate URL with trailing slash & without www. compared to review query
                title: 'Ukázková Firma s.r.o. – detail',
                link: 'https://firmy.cz/detail/123456-ukazkova-firma/',
                snippet: 'Duplicitní záznam bez negativních zmínek.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (query.includes('reference OR spolupráce')) {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: 'Případová studie spolupráce s Partner a.s.',
                link: 'https://www.partner.cz/reference/ukazkova-firma',
                snippet: 'Úspěšná dodávka IT řešení v roce 2025.',
              },
              {
                // Duplicate URL from reviews query
                title: 'Nezávislý blog o firmách (kopie)',
                link: 'https://blog.example.cz/clanek-o-firme#comments',
                snippet: 'Stejná URL s kotvou.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ organic: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await searchReputation('Ukázková Firma s.r.o.', '27074358');

    // Without personNames, only 3 queries should run
    assert.equal(capturedQueries.length, 3);

    // Recognized review platforms only
    assert.equal(result.reviewsSummary.length, 2);
    assert.match(result.reviewsSummary[0], /^\[Firmy\.cz\] Ukázková Firma s\.r\.o\./);
    assert.match(result.reviewsSummary[1], /^\[Atmoskop\.cz\] Ukázková Firma na Atmoskopu/);

    // Deduplicated URLs across all queries:
    // 1. firmy.cz/detail/123456-ukazkova-firma
    // 2. atmoskop.cz/...
    // 3. blog.example.cz/clanek-o-firme
    // 4. forum.example.cz/varovani-ukazkova-firma
    // 5. partner.cz/reference/ukazkova-firma
    assert.equal(result.mentionsAndCollaborations.length, 5);

    // Negative keywords flagged
    assert.equal(result.negativeFlags.length, 1);
    assert.ok(result.negativeFlags[0].includes('podvod'));
    assert.ok(result.negativeFlags[0].includes('exekuce'));
    assert.ok(result.negativeFlags[0].includes('dluhy'));
    assert.ok(result.negativeFlags[0].includes('https://forum.example.cz/varovani-ukazkova-firma'));
  });

  it('runs person risk query when personNames is provided and captures person-related negative mentions', async () => {
    process.env.SEARCH_API_KEY = 'test-serper-key';
    process.env.SEARCH_PROVIDER = 'serper';

    const capturedQueries: string[] = [];

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { q?: string };
      const query = body.q ?? '';
      capturedQueries.push(query);

      if (query.includes('kauza')) {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: 'Kauza jednatele Jan Novák v insolvenčním řízení',
                link: 'https://zpravy.example.cz/kauza-jan-novak',
                snippet: 'Jednatel čelí obvinění z podvodu a má pohledávky po splatnosti.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ organic: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await searchReputation('Alfa Beta s.r.o.', '123456', [
      'Jan Novák',
      'Petr Svoboda',
      'Třetí Osoba',
    ]);

    assert.equal(capturedQueries.length, 4);
    const personQuery = capturedQueries.find((q) => q.includes('kauza'));
    assert.ok(personQuery, 'Expected person risk query to be executed');
    assert.ok(personQuery.includes('"Jan Novák"'));
    assert.ok(personQuery.includes('"Petr Svoboda"'));
    assert.equal(personQuery.includes('Třetí Osoba'), false);

    assert.equal(result.negativeFlags.length, 1);
    assert.ok(result.negativeFlags[0].includes('kauza'));
    assert.ok(result.negativeFlags[0].includes('podvod'));
    assert.ok(result.negativeFlags[0].includes('pohledávk'));
    assert.ok(result.negativeFlags[0].includes('https://zpravy.example.cz/kauza-jan-novak'));
  });

  it('matches diacritics-insensitive negative keywords and caches results', async () => {
    process.env.SEARCH_API_KEY = 'test-serper-key';
    process.env.SEARCH_PROVIDER = 'serper';

    let fetchCallCount = 0;

    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetchCallCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { q?: string };
      const query = body.q ?? '';

      if (query.includes('recenze OR zkušenosti')) {
        return new Response(
          JSON.stringify({
            organic: [
              {
                title: 'Heureka recenze obchodu Test Eshop',
                link: 'https://obchody.heureka.cz/test/recenze/',
                snippet: 'Spatna zkusenost, obchod neplati vracene penize.',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ organic: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const first = await searchReputation('Test Eshop s.r.o.', 'invalid-ico');
    assert.equal(fetchCallCount, 3);
    assert.equal(first.reviewsSummary.length, 1);
    assert.match(first.reviewsSummary[0], /^\[Heureka\.cz\]/);
    assert.equal(first.negativeFlags.length, 1);
    assert.ok(first.negativeFlags[0].includes('špatná zkušenost'));
    assert.ok(first.negativeFlags[0].includes('neplatí'));

    // Second call should hit sharedCache
    const second = await searchReputation('Test Eshop s.r.o.', 'invalid-ico');
    assert.equal(fetchCallCount, 3);
    assert.deepEqual(second, first);
  });
});
