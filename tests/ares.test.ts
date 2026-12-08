import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fetchAresData, searchAresByName } from '../src/tools/ares.js';
import { sharedCache } from '../src/utils/cache.js';

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? 'OK' : status === 404 ? 'Not Found' : 'Bad Request',
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ARES module', () => {
  beforeEach(() => {
    sharedCache.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('parses basic ARES + VR response, filters historical members, and title-cases Czech names', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, body });

      if (url.endsWith('/ekonomicke-subjekty/27082440')) {
        return jsonResponse({
          ico: '27082440',
          dic: 'CZ27082440',
          obchodniJmeno: 'Alza.cz a.s.',
          pravniForma: '121',
          sidlo: { textovaAdresa: 'Jankovcova 1522/53, Holešovice, 170 00 Praha 7' },
          datumVzniku: '2003-08-26',
          czNace: ['47910', '46510', '47910'],
        });
      }

      if (url.endsWith('/ekonomicke-subjekty-vr/27082440')) {
        return jsonResponse({
          icoId: '27082440',
          zaznamy: [
            {
              primarniZaznam: false,
              stavSubjektu: 'VYMAZANY',
              statutarniOrgany: [],
            },
            {
              primarniZaznam: true,
              stavSubjektu: 'AKTIVNI',
              statutarniOrgany: [
                {
                  nazevOrganu: 'Představenstvo (historické)',
                  datumVymazu: '2010-01-01',
                  clenoveOrganu: [
                    {
                      fyzickaOsoba: { jmeno: 'HISTORICKÝ', prijmeni: 'ČLEN' },
                    },
                  ],
                },
                {
                  nazevOrganu: 'Představenstvo',
                  clenoveOrganu: [
                    {
                      nazevAngazma: 'Předseda představenstva',
                      fyzickaOsoba: {
                        titulPred: 'Ing.',
                        jmeno: 'ALEŠ',
                        prijmeni: 'ZAVORAL',
                        datumNarozeni: '1976-01-01',
                        adresa: { textovaAdresa: 'Praha 7' },
                      },
                      clenstvi: {
                        funkce: { nazev: 'Předseda představenstva' },
                      },
                    },
                    {
                      // Duplicate active entry for same person & role should be deduplicated
                      fyzickaOsoba: {
                        jmeno: 'ALEŠ',
                        prijmeni: 'ZAVORAL',
                      },
                      clenstvi: {
                        funkce: { nazev: 'Předseda představenstva' },
                      },
                    },
                    {
                      // Deleted member via datumVymazu
                      datumVymazu: '2022-05-10',
                      fyzickaOsoba: {
                        jmeno: 'TOMÁŠ',
                        prijmeni: 'HAVRYLUK',
                      },
                      clenstvi: {
                        funkce: { nazev: 'Místopředseda představenstva' },
                      },
                    },
                    {
                      // Ended membership via zanikClenstvi
                      fyzickaOsoba: {
                        jmeno: 'JAN',
                        prijmeni: 'NOVÁK',
                      },
                      clenstvi: {
                        clenstvi: { zanikClenstvi: '2023-01-15' },
                        funkce: { nazev: 'Člen představenstva' },
                      },
                    },
                    {
                      fyzickaOsoba: {
                        jmeno: 'ŠÁRKA EVA',
                        prijmeni: 'DVOŘÁKOVÁ-ČERNÁ',
                      },
                      clenstvi: {
                        funkce: { nazev: 'Členka představenstva' },
                      },
                    },
                    {
                      pravnickaOsoba: {
                        obchodniJmeno: 'L.S. Investments Limited',
                        adresa: { textovaAdresa: 'Nikósie, Kypr' },
                      },
                      nazevAngazma: 'Člen správní rady',
                    },
                  ],
                },
              ],
            },
          ],
        });
      }

      if (url.endsWith('/ekonomicke-subjekty/vyhledat')) {
        return jsonResponse({ ekonomickeSubjekty: [] });
      }

      return jsonResponse({}, 404);
    }) as typeof fetch;

    const result = await fetchAresData(' 270 82 440 ');

    assert.equal(result.ico, '27082440');
    assert.equal(result.dic, 'CZ27082440');
    assert.equal(result.name, 'Alza.cz a.s.');
    assert.equal(result.legalForm, 'Akciová společnost (121)');
    assert.equal(result.address, 'Jankovcova 1522/53, Holešovice, 170 00 Praha 7');
    assert.equal(result.foundedDate, '2003-08-26');
    assert.equal(result.isActive, true);
    assert.deepEqual(result.naceActivities, ['47910', '46510']);

    assert.equal(result.statutoryBody.length, 3);
    assert.deepEqual(result.statutoryBody[0], {
      name: 'Aleš Zavoral',
      role: 'Předseda představenstva',
      birthDate: '1976-01-01',
      address: 'Praha 7',
      insolvencyStatus: 'UNKNOWN',
    });
    assert.deepEqual(result.statutoryBody[1], {
      name: 'Šárka Eva Dvořáková-Černá',
      role: 'Členka představenstva',
      insolvencyStatus: 'UNKNOWN',
    });
    assert.deepEqual(result.statutoryBody[2], {
      name: 'L.S. Investments Limited',
      role: 'Člen správní rady',
      address: 'Nikósie, Kypr',
      insolvencyStatus: 'UNKNOWN',
    });

    // Cached second call should not trigger any additional fetch
    const callCountAfterFirst = calls.length;
    const cachedResult = await fetchAresData('27082440');
    assert.deepEqual(cachedResult, result);
    assert.equal(calls.length, callCountAfterFirst);
  });

  it('marks company inactive when VR stavSubjektu is ZANIKLY or VYMAZANY', async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/ekonomicke-subjekty/00000123')) {
        return jsonResponse({
          ico: '00000123',
          obchodniJmeno: 'Zaniklá firma s.r.o.',
          pravniForma: '112',
          sidlo: { textovaAdresa: 'Brno' },
          datumVzniku: '2001-01-01',
        });
      }
      if (url.endsWith('/ekonomicke-subjekty-vr/00000123')) {
        return jsonResponse({
          zaznamy: [
            {
              primarniZaznam: true,
              stavSubjektu: 'ZANIKLY',
              statutarniOrgany: [],
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const result = await fetchAresData('123');
    assert.equal(result.ico, '00000123');
    assert.equal(result.legalForm, 'Společnost s ručením omezeným (112)');
    assert.equal(result.isActive, false);
  });

  it('throws a clean Czech error on 404 and rejects invalid ICO', async () => {
    globalThis.fetch = (async () => {
      return jsonResponse({ kod: 'NENALEZENO' }, 404);
    }) as typeof fetch;

    await assert.rejects(
      () => fetchAresData('99999999'),
      (err: Error) => {
        assert.equal(err.message, 'Subjekt s IČO 99999999 nebyl v registru ARES nalezen.');
        return true;
      }
    );

    await assert.rejects(
      () => fetchAresData('ABC123'),
      (err: Error) => {
        assert.match(err.message, /Neplatný formát IČO/);
        return true;
      }
    );
  });

  it('handles 404 from VR gracefully (e.g. OSVC) and extracts otherCompanies with diacritics-insensitive matching', async () => {
    // Part A: VR returns 404 for OSVC
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith('/ekonomicke-subjekty/11223344')) {
        return jsonResponse({
          ico: '11223344',
          obchodniJmeno: 'Petr Novotný',
          pravniForma: '101',
          sidlo: { textovaAdresa: 'Plzeň' },
          datumVzniku: '2015-03-10',
          czNace2008: ['62010'],
        });
      }

      if (url.endsWith('/ekonomicke-subjekty-vr/11223344')) {
        return jsonResponse({ kod: 'NENALEZENO' }, 404);
      }

      return jsonResponse({}, 404);
    }) as typeof fetch;

    const osvcResult = await fetchAresData('11223344');
    assert.equal(osvcResult.name, 'Petr Novotný');
    assert.equal(osvcResult.legalForm, 'Podnikající fyzická osoba tuzemská (101)');
    assert.deepEqual(osvcResult.naceActivities, ['62010']);
    assert.deepEqual(osvcResult.statutoryBody, []);

    // Part B: VR present + otherCompanies extraction with diacritics-insensitive matching
    sharedCache.clear();
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith('/ekonomicke-subjekty/55667788')) {
        return jsonResponse({
          ico: '55667788',
          obchodniJmeno: 'Tech Alpha s.r.o.',
          pravniForma: '999',
          sidlo: { textovaAdresa: 'Ostrava' },
          datumVzniku: '2020-01-01',
        });
      }

      if (url.endsWith('/ekonomicke-subjekty-vr/55667788')) {
        return jsonResponse({
          zaznamy: [
            {
              primarniZaznam: true,
              stavSubjektu: 'AKTIVNI',
              statutarniOrgany: [
                {
                  nazevOrganu: 'Jednatel',
                  clenoveOrganu: [
                    {
                      fyzickaOsoba: { jmeno: 'LUKÁŠ', prijmeni: 'ŘÍHA' },
                      nazevAngazma: 'Jednatel',
                    },
                  ],
                },
              ],
            },
          ],
        });
      }

      if (url.endsWith('/ekonomicke-subjekty/vyhledat')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { obchodniJmeno?: string };
        assert.equal(parsed.obchodniJmeno, 'Lukáš Říha');

        return jsonResponse({
          ekonomickeSubjekty: [
            { ico: '55667788', obchodniJmeno: 'Lukáš Říha' }, // same IČO -> filtered out
            { ico: '77777777', obchodniJmeno: 'Ing. Lukas Riha' }, // diacritics-insensitive match
            { ico: '88888888', obchodniJmeno: 'LUKÁŠ ŘÍHA - stavby' }, // match
            { ico: '99999999', obchodniJmeno: 'Úplně Jiná Firma s.r.o.' }, // non-match -> filtered out
          ],
        });
      }

      return jsonResponse({}, 404);
    }) as typeof fetch;

    const companyResult = await fetchAresData('55667788');
    assert.equal(companyResult.legalForm, 'Kód 999');
    assert.equal(companyResult.statutoryBody.length, 1);
    assert.deepEqual(companyResult.statutoryBody[0].otherCompanies, [
      {
        ico: '77777777',
        name: 'Ing. Lukas Riha',
        role: 'Související subjekt (ARES shoda jména)',
      },
      {
        ico: '88888888',
        name: 'LUKÁŠ ŘÍHA - stavby',
        role: 'Související subjekt (ARES shoda jména)',
      },
    ]);
  });

  it('searchAresByName maps results and validates empty queries', async () => {
    let capturedBody = '';
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return jsonResponse({
        pocetCelkem: 2,
        ekonomickeSubjekty: [
          {
            ico: '27082440',
            obchodniJmeno: 'Alza.cz a.s.',
            sidlo: { textovaAdresa: 'Praha 7' },
            pravniForma: '121',
          },
          {
            ico: '01234567',
            obchodniJmeno: 'Alza Test s.r.o.',
            sidlo: { textovaAdresa: 'Brno' },
            pravniFormaRos: '112',
          },
        ],
      });
    }) as typeof fetch;

    const results = await searchAresByName('  Alza  ', 3);
    assert.deepEqual(JSON.parse(capturedBody), {
      obchodniJmeno: 'Alza',
      pocet: 3,
    });
    assert.deepEqual(results, [
      {
        ico: '27082440',
        name: 'Alza.cz a.s.',
        address: 'Praha 7',
        legalForm: 'Akciová společnost (121)',
      },
      {
        ico: '01234567',
        name: 'Alza Test s.r.o.',
        address: 'Brno',
        legalForm: 'Společnost s ručením omezeným (112)',
      },
    ]);

    await assert.rejects(
      () => searchAresByName('   '),
      (err: Error) => {
        assert.match(err.message, /nesmí být prázdný/);
        return true;
      }
    );
  });
});
