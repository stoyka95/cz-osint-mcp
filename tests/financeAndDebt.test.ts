import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { checkPersonInsolvency, fetchFinancialRisks } from '../src/tools/financeAndDebt.js';
import type { PersonInfo } from '../src/types.js';
import { sharedCache } from '../src/utils/cache.js';

const originalFetch = globalThis.fetch;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeXmlResponse(xml: string, status = 200): Response {
  return new Response(xml, {
    status,
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
  });
}

function makeIsirWs2Xml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">
      <stav>
        <pocetVysledku>0</pocetVysledku>
        <kodChyby>WS2</kodChyby>
        <textChyby>Prázdný výsledek</textChyby>
      </stav>
    </ns2:getIsirWsCuzkDataResponse>
  </soapenv:Body>
</soapenv:Envelope>`;
}

describe('financeAndDebt module', () => {
  beforeEach(() => {
    sharedCache.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('1. parses reliable VAT payer, standard (with/without prefix) & non-standard bank accounts with leading zeros, and ISIR WS2 clean', async () => {
    const capturedRequests: Array<{ url: string; body?: string; headers?: HeadersInit }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      capturedRequests.push({ url, body, headers: init?.headers });

      if (url.includes('ares.gov.cz')) {
        return makeJsonResponse({
          ico: '00270824',
          dic: 'CZ00270824',
          seznamRegistraci: {
            stavZdrojeDph: 'AKTIVNI',
          },
        });
      }

      if (url.includes('isir.justice.cz')) {
        return makeXmlResponse(makeIsirWs2Xml());
      }

      if (url.includes('adisrws.mfcr.cz')) {
        return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <StatusNespolehlivyPlatceResponse xmlns="http://adis.mfcr.cz/rozhraniCRPDPH/">
      <status statusCode="0" statusText="OK"/>
      <statusPlatceDPH dic="00270824" nespolehlivyPlatce="NE" cisloFu="2001">
        <zverejneneUcty>
          <ucet datumZverejneni="2020-01-01">
            <standardniUcet predcisli="000019" cislo="0123456789" kodBanky="0100"/>
          </ucet>
          <ucet datumZverejneni="2021-06-15">
            <standardniUcet cislo="0098765432" kodBanky="0800"/>
          </ucet>
          <ucet datumZverejneni="2022-03-10">
            <nestandardniUcet cislo="DE89370400440532013000"/>
          </ucet>
        </zverejneneUcty>
      </statusPlatceDPH>
    </StatusNespolehlivyPlatceResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const result = await fetchFinancialRisks('270824');

    assert.equal(result.vatPayer, true);
    assert.equal(result.unreliableVatPayer, false);
    assert.deepEqual(result.bankAccounts, [
      '000019-0123456789/0100',
      '0098765432/0800',
      'DE89370400440532013000',
    ]);
    assert.deepEqual(result.insolvencyRecords, []);
    assert.deepEqual(result.riskFlags, []);

    const isirReq = capturedRequests.find((r) => r.url.includes('isir.justice.cz'));
    assert.ok(isirReq?.body);
    assert.match(
      isirReq.body,
      /<ic>00270824<\/ic><maxPocetVysledku>20<\/maxPocetVysledku><filtrAktualniRizeni>F<\/filtrAktualniRizeni>/
    );

    const adisReq = capturedRequests.find((r) => r.url.includes('adisrws.mfcr.cz'));
    assert.ok(adisReq?.body);
    assert.match(adisReq.body, /<dic>00270824<\/dic>/);
  });

  it('2. flags unreliable VAT payer (ANO) and missing bank accounts', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);

      if (url.includes('ares.gov.cz')) {
        return makeJsonResponse({
          ico: '12345678',
          dic: 'CZ12345678',
          seznamRegistraci: { stavZdrojeDph: 'AKTIVNI' },
        });
      }

      if (url.includes('isir.justice.cz')) {
        return makeXmlResponse(makeIsirWs2Xml());
      }

      if (url.includes('adisrws.mfcr.cz')) {
        return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <StatusNespolehlivyPlatceResponse xmlns="http://adis.mfcr.cz/rozhraniCRPDPH/">
      <status statusCode="0" statusText="OK"/>
      <statusPlatceDPH dic="12345678" nespolehlivyPlatce="ANO" datumZverejneniNespolehlivosti="2024-02-01">
        <zverejneneUcty/>
      </statusPlatceDPH>
    </StatusNespolehlivyPlatceResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const result = await fetchFinancialRisks('12345678', 'CZ12345678');

    assert.equal(result.vatPayer, true);
    assert.equal(result.unreliableVatPayer, true);
    assert.deepEqual(result.bankAccounts, []);
    assert.ok(result.riskFlags.includes('Nespolehlivý plátce DPH'));
    assert.ok(result.riskFlags.includes('Firma nemá zveřejněný bankovní účet'));
  });

  it('3. handles ADIS unreachable (ENOTFOUND) gracefully using ARES VAT status without throwing', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);

      if (url.includes('ares.gov.cz')) {
        return makeJsonResponse({
          ico: '87654321',
          dic: 'CZ87654321',
          seznamRegistraci: { stavZdrojeDph: 'AKTIVNI' },
        });
      }

      if (url.includes('isir.justice.cz')) {
        return makeXmlResponse(makeIsirWs2Xml());
      }

      if (url.includes('adisrws.mfcr.cz')) {
        const err = new Error('getaddrinfo ENOTFOUND adisrws.mfcr.cz') as Error & { code: string };
        err.code = 'ENOTFOUND';
        throw err;
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const result = await fetchFinancialRisks('87654321');

    assert.equal(result.vatPayer, true);
    assert.equal(result.unreliableVatPayer, null);
    assert.deepEqual(result.bankAccounts, []);
    assert.deepEqual(result.insolvencyRecords, []);
    assert.ok(
      result.riskFlags.includes(
        'Registr DPH (ADIS) dočasně nedostupný – spolehlivost plátce a bankovní účty nelze ověřit'
      )
    );
    assert.ok(!result.riskFlags.includes('Firma nemá zveřejněný bankovní účet'));
  });

  it('4. detects active and historical ISIR insolvency records for company and statutory body person (stripping academic titles)', async () => {
    const isirRequests: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : '';

      if (url.includes('ares.gov.cz')) {
        return makeJsonResponse({
          ico: '55556666',
          seznamRegistraci: { stavZdrojeDph: 'NEAKTIVNI' },
        });
      }

      if (url.includes('isir.justice.cz')) {
        isirRequests.push(body);

        // Company query by IC
        if (body.includes('<ic>55556666</ic>')) {
          return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">
      <data>
        <cisloSenatu>15</cisloSenatu>
        <druhVec>INS</druhVec>
        <bcVec>0123</bcVec>
        <rocnik>2025</rocnik>
        <nazevOrganizace>Dluznik s.r.o.</nazevOrganizace>
        <druhStavKonkursu>UPADEK</druhStavKonkursu>
        <urlDetailRizeni>https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=999</urlDetailRizeni>
      </data>
      <data>
        <cisloSenatu>12</cisloSenatu>
        <druhVec>INS</druhVec>
        <bcVec>456</bcVec>
        <rocnik>2019</rocnik>
        <nazevOrganizace>Dluznik s.r.o.</nazevOrganizace>
        <druhStavKonkursu>PRAVOMOCNE_UKONCENA</druhStavKonkursu>
        <datumPmUkonceniUpadku>2020-05-10</datumPmUkonceniUpadku>
      </data>
      <stav>
        <pocetVysledku>2</pocetVysledku>
      </stav>
    </ns2:getIsirWsCuzkDataResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
        }

        // Person query: Novák Jan (with title stripped)
        if (body.includes('<nazevOsoby>Novák</nazevOsoby>') && body.includes('<jmeno>Jan</jmeno>')) {
          return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">
      <data>
        <cisloSenatu>32</cisloSenatu>
        <druhVec>INS</druhVec>
        <bcVec>789</bcVec>
        <rocnik>2018</rocnik>
        <druhStavKonkursu>ODSKRTNUTA</druhStavKonkursu>
        <datumPmUkonceniUpadku>2019-01-15</datumPmUkonceniUpadku>
        <urlDetailRizeni>https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=111</urlDetailRizeni>
      </data>
      <stav>
        <pocetVysledku>1</pocetVysledku>
      </stav>
    </ns2:getIsirWsCuzkDataResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
        }

        // Person query: Dvořák Petr (active insolvency)
        if (body.includes('<nazevOsoby>Dvořák</nazevOsoby>') && body.includes('<jmeno>Petr</jmeno>')) {
          return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">
      <data>
        <druhVec>INS</druhVec>
        <bcVec>101</bcVec>
        <rocnik>2024</rocnik>
        <druhStavKonkursu>MORATORIUM</druhStavKonkursu>
      </data>
      <stav>
        <pocetVysledku>1</pocetVysledku>
      </stav>
    </ns2:getIsirWsCuzkDataResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
        }
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const personHistorical: PersonInfo = {
      name: 'Ing. Jan Novák, Ph.D.',
      role: 'Jednatel',
      birthDate: '1980-04-12',
      insolvencyStatus: 'UNKNOWN',
    };

    const personActive: PersonInfo = {
      name: 'doc. JUDr. Petr Dvořák, CSc., MBA',
      role: 'Jednatel',
      insolvencyStatus: 'UNKNOWN',
    };

    const singleCheck = await checkPersonInsolvency(personHistorical);
    assert.equal(singleCheck.status, 'HISTORICAL_INSOLVENCY');
    assert.deepEqual(singleCheck.records, [
      {
        spisovaZnacka: '32 INS 789/2018',
        status: 'ODSKRTNUTA (ukončeno 2019-01-15)',
        url: 'https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=111',
      },
    ]);

    // Verify XSD element order for person query with birthDate
    const novakRequest = isirRequests.find((b) => b.includes('<nazevOsoby>Novák</nazevOsoby>'));
    assert.ok(novakRequest);
    assert.match(
      novakRequest,
      /<nazevOsoby>Novák<\/nazevOsoby><jmeno>Jan<\/jmeno><datumNarozeni>1980-04-12<\/datumNarozeni><maxPocetVysledku>10<\/maxPocetVysledku><filtrAktualniRizeni>F<\/filtrAktualniRizeni><vyhledatPresnouShoduJmen>T<\/vyhledatPresnouShoduJmen><vyhledatBezDiakritiky>T<\/vyhledatBezDiakritiky><maxRelevanceVysledku>4<\/maxRelevanceVysledku>/
    );

    const riskResult = await fetchFinancialRisks('55556666', undefined, [
      personHistorical,
      personActive,
    ]);

    assert.equal(riskResult.vatPayer, false);
    assert.equal(riskResult.unreliableVatPayer, null);
    assert.equal(riskResult.insolvencyRecords.length, 2);
    assert.deepEqual(riskResult.insolvencyRecords[0], {
      spisovaZnacka: '15 INS 0123/2025 (Dluznik s.r.o.)',
      status: 'UPADEK',
      url: 'https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=999',
    });
    assert.deepEqual(riskResult.insolvencyRecords[1], {
      spisovaZnacka: '12 INS 456/2019 (Dluznik s.r.o.)',
      status: 'PRAVOMOCNE_UKONCENA (ukončeno 2020-05-10)',
      url: 'https://isir.justice.cz/isir/common/index.do',
    });

    assert.ok(riskResult.riskFlags.includes('Aktivní insolvenční řízení'));
    assert.ok(riskResult.riskFlags.includes('Historické insolvenční řízení v ISIR'));
    assert.ok(
      riskResult.riskFlags.includes(
        'Statutární orgán (Ing. Jan Novák, Ph.D.) má historické insolvenční řízení v ISIR'
      )
    );
    assert.ok(
      riskResult.riskFlags.includes(
        'Statutární orgán (doc. JUDr. Petr Dvořák, CSc., MBA) má aktivní insolvenční řízení'
      )
    );

    // Verify XSD element order for person query without birthDate uses maxRelevanceVysledku = 6
    const dvorakRequest = isirRequests.find((b) => b.includes('<nazevOsoby>Dvořák</nazevOsoby>'));
    assert.ok(dvorakRequest);
    assert.match(
      dvorakRequest,
      /<nazevOsoby>Dvořák<\/nazevOsoby><jmeno>Petr<\/jmeno><maxPocetVysledku>10<\/maxPocetVysledku><filtrAktualniRizeni>F<\/filtrAktualniRizeni><vyhledatPresnouShoduJmen>T<\/vyhledatPresnouShoduJmen><vyhledatBezDiakritiky>T<\/vyhledatBezDiakritiky><maxRelevanceVysledku>6<\/maxRelevanceVysledku>/
    );
  });

  it('5. handles legal entities, single-token names, and ISIR WS3 error cleanly in checkPersonInsolvency', async () => {
    globalThis.fetch = (async (): Promise<Response> => {
      return makeXmlResponse(`<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">
      <stav>
        <kodChyby>WS3</kodChyby>
        <textChyby>Příliš krátký řetězec pro vyhledávání</textChyby>
      </stav>
    </ns2:getIsirWsCuzkDataResponse>
  </soapenv:Body>
</soapenv:Envelope>`);
    }) as typeof fetch;

    const legalEntityRes = await checkPersonInsolvency({
      name: 'Holding Partner s.r.o.',
      role: 'Jednatel',
      insolvencyStatus: 'UNKNOWN',
    });
    assert.deepEqual(legalEntityRes, { status: 'UNKNOWN', records: [] });

    const singleTokenRes = await checkPersonInsolvency({
      name: 'Ing. Novák',
      role: 'Jednatel',
      insolvencyStatus: 'UNKNOWN',
    });
    assert.deepEqual(singleTokenRes, { status: 'UNKNOWN', records: [] });

    const ws3Res = await checkPersonInsolvency({
      name: 'Jan Li',
      role: 'Jednatel',
      insolvencyStatus: 'UNKNOWN',
    });
    assert.deepEqual(ws3Res, { status: 'UNKNOWN', records: [] });
  });
});
