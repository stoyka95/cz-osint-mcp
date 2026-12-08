import { XMLParser } from 'fast-xml-parser';
import type { FinancialRiskData, PersonInfo } from '../types.js';
import { sharedCache } from '../utils/cache.js';
import { escapeXml, fetchJson, fetchText, normalizeIco, toArray } from '../utils/http.js';

const ARES_SUBJECT_URL = 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty';
const ISIR_SOAP_URL = 'https://isir.justice.cz:8443/isir_cuzk_ws/IsirWsCuzkService';
const ADIS_SOAP_URL = 'https://adisrws.mfcr.cz/dpr/axis2/services/rozhraniCRPDPH.rozhraniCRPDPHSOAP';
const ISIR_FALLBACK_DETAIL_URL = 'https://isir.justice.cz/isir/common/index.do';

const ENDED_INSOLVENCY_STATES = new Set([
  'ODSKRTNUTA',
  'MYLNY_ZAPIS',
  'SKONCENA',
  'UKONCENO',
  'PRAVOMOCNE_UKONCENA',
]);

const ACADEMIC_TITLE_TOKENS = new Set([
  'ing.',
  'ing',
  'mgr.',
  'mgr',
  'judr.',
  'judr',
  'mudr.',
  'mudr',
  'phdr.',
  'phdr',
  'rndr.',
  'rndr',
  'paeddr.',
  'paeddr',
  'bc.',
  'bc',
  'ph.d.',
  'ph.d',
  'phd',
  'mba',
  'csc.',
  'csc',
  'drsc.',
  'drsc',
  'doc.',
  'doc',
  'prof.',
  'prof',
  'dis.',
  'dis',
  'arch.',
]);

const LEGAL_ENTITY_PATTERN =
  /(?:^|\s)(?:s\.\s*r\.\s*o\.|a\.\s*s\.|v\.\s*o\.\s*s\.|k\.\s*s\.|spol\.)(?:\s|$|,)/i;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
});

interface AresSubjectResponse {
  dic?: string;
  seznamRegistraci?: {
    stavZdrojeDph?: string;
  };
}

interface AresVatInfo {
  dic?: string;
  aresVatActive: boolean;
}

interface IsirDataItem {
  cisloSenatu?: string;
  druhVec?: string;
  bcVec?: string;
  rocnik?: string;
  nazevOrganizace?: string;
  druhStavKonkursu?: string;
  datumPmUkonceniUpadku?: string;
  urlDetailRizeni?: string;
}

interface IsirStav {
  pocetVysledku?: string;
  kodChyby?: string;
  textChyby?: string;
}

interface IsirResponseBody {
  data?: IsirDataItem | IsirDataItem[];
  stav?: IsirStav;
}

interface IsirSoapEnvelope {
  Envelope?: {
    Body?: {
      getIsirWsCuzkDataResponse?: IsirResponseBody;
      Fault?: {
        faultstring?: string;
      };
    };
  };
}

interface AdisAccountElement {
  '@_predcisli'?: string;
  '@_cislo'?: string;
  '@_kodBanky'?: string;
}

interface AdisUcetItem {
  standardniUcet?: AdisAccountElement | AdisAccountElement[];
  nestandardniUcet?: AdisAccountElement | AdisAccountElement[];
}

interface AdisPlatceDph {
  '@_dic'?: string;
  '@_nespolehlivyPlatce'?: string;
  zverejneneUcty?:
    | {
        ucet?: AdisUcetItem | AdisUcetItem[];
      }
    | string;
}

interface AdisResponseBody {
  status?: {
    '@_statusCode'?: string;
    '@_statusText'?: string;
  };
  statusPlatceDPH?: AdisPlatceDph | AdisPlatceDph[];
}

interface AdisSoapEnvelope {
  Envelope?: {
    Body?: {
      StatusNespolehlivyPlatceResponse?: AdisResponseBody;
      Fault?: {
        faultstring?: string;
      };
    };
  };
}

type InsolvencyRecord = FinancialRiskData['insolvencyRecords'][number];

interface IsirParsedResult {
  ok: boolean;
  status: PersonInfo['insolvencyStatus'];
  records: InsolvencyRecord[];
  hasActive: boolean;
  hasHistorical: boolean;
}

interface AdisParsedResult {
  ok: boolean;
  vatPayer: boolean;
  unreliableVatPayer: boolean | null;
  bankAccounts: string[];
}

async function fetchAresVatEnrichment(normalizedIco: string): Promise<AresVatInfo> {
  const cacheKey = `finance:ares:${normalizedIco}`;
  const cached = sharedCache.get<AresVatInfo>(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const data = await fetchJson<AresSubjectResponse>(`${ARES_SUBJECT_URL}/${normalizedIco}`);
    const result: AresVatInfo = {
      dic: typeof data.dic === 'string' && data.dic.trim() ? data.dic.trim() : undefined,
      aresVatActive: data.seznamRegistraci?.stavZdrojeDph === 'AKTIVNI',
    };
    sharedCache.set(cacheKey, result);
    return result;
  } catch {
    return { aresVatActive: false };
  }
}

function buildIsirSoapEnvelope(innerXml: string): string {
  return (
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:typ="http://isirws.cca.cz/types/">` +
    `<soapenv:Header/>` +
    `<soapenv:Body>` +
    `<typ:getIsirWsCuzkDataRequest>${innerXml}</typ:getIsirWsCuzkDataRequest>` +
    `</soapenv:Body>` +
    `</soapenv:Envelope>`
  );
}

function parseIsirSoapResponse(xmlText: string): IsirParsedResult {
  const parsed = xmlParser.parse(xmlText) as IsirSoapEnvelope;
  const body = parsed?.Envelope?.Body;

  if (body?.Fault) {
    console.error(`ISIR SOAP Fault: ${body.Fault.faultstring ?? 'Neznámá chyba'}`);
    return { ok: false, status: 'UNKNOWN', records: [], hasActive: false, hasHistorical: false };
  }

  const response = body?.getIsirWsCuzkDataResponse;
  if (!response) {
    console.error('ISIR SOAP odpověď neobsahuje getIsirWsCuzkDataResponse.');
    return { ok: false, status: 'UNKNOWN', records: [], hasActive: false, hasHistorical: false };
  }

  const errorCode = response.stav?.kodChyby?.trim();
  if (errorCode === 'WS2') {
    return { ok: true, status: 'CLEAN', records: [], hasActive: false, hasHistorical: false };
  }

  if (errorCode) {
    console.error(
      `ISIR chyba ${errorCode}: ${response.stav?.textChyby ?? 'Neznámý chybový kód ISIR'}`
    );
    return { ok: false, status: 'UNKNOWN', records: [], hasActive: false, hasHistorical: false };
  }

  const items = toArray(response.data);
  if (items.length === 0) {
    return { ok: true, status: 'CLEAN', records: [], hasActive: false, hasHistorical: false };
  }

  let hasActive = false;
  let hasHistorical = false;
  const records: InsolvencyRecord[] = [];

  for (const item of items) {
    const baseSpis = `${item.cisloSenatu ?? ''} ${item.druhVec ?? 'INS'} ${item.bcVec ?? ''}/${item.rocnik ?? ''}`.trim();
    const spisovaZnacka =
      baseSpis + (item.nazevOrganizace ? ` (${item.nazevOrganizace})` : '');

    const rawState = String(item.druhStavKonkursu ?? '').trim();
    const endedDate = String(item.datumPmUkonceniUpadku ?? '').trim();
    const isEnded =
      Boolean(endedDate) || ENDED_INSOLVENCY_STATES.has(rawState.toUpperCase());

    if (isEnded) {
      hasHistorical = true;
    } else {
      hasActive = true;
    }

    const status = `${rawState || 'NEZNAMY'}${endedDate ? ` (ukončeno ${endedDate})` : ''}`;
    const url = item.urlDetailRizeni?.trim() || ISIR_FALLBACK_DETAIL_URL;

    records.push({ spisovaZnacka, status, url });
  }

  const overallStatus: PersonInfo['insolvencyStatus'] = hasActive
    ? 'ACTIVE_INSOLVENCY'
    : 'HISTORICAL_INSOLVENCY';

  return {
    ok: true,
    status: overallStatus,
    records,
    hasActive,
    hasHistorical,
  };
}

async function queryIsirSoap(innerXml: string): Promise<IsirParsedResult> {
  const envelope = buildIsirSoapEnvelope(innerXml);
  try {
    const { text } = await fetchText(ISIR_SOAP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: '""',
      },
      body: envelope,
    });
    return parseIsirSoapResponse(text);
  } catch (error) {
    console.error(
      `ISIR dotaz selhal: ${error instanceof Error ? error.message : String(error)}`
    );
    return { ok: false, status: 'UNKNOWN', records: [], hasActive: false, hasHistorical: false };
  }
}

async function queryCompanyInsolvency(normalizedIco: string): Promise<IsirParsedResult> {
  const cacheKey = `finance:isir:company:${normalizedIco}`;
  const cached = sharedCache.get<IsirParsedResult>(cacheKey);
  if (cached) {
    return cached;
  }

  const innerXml =
    `<ic>${escapeXml(normalizedIco)}</ic>` +
    `<maxPocetVysledku>20</maxPocetVysledku>` +
    `<filtrAktualniRizeni>F</filtrAktualniRizeni>`;

  const result = await queryIsirSoap(innerXml);
  if (result.ok) {
    sharedCache.set(cacheKey, result);
  }
  return result;
}

function parsePersonName(rawName: string): { jmeno: string; nazevOsoby: string } | null {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return null;
  }

  if (LEGAL_ENTITY_PATTERN.test(rawName)) {
    return null;
  }

  const withoutEtBc = rawName
    .replace(/,/g, ' ')
    .replace(/(?:^|\s)et\s+Bc\.(?=\s|$)/gi, ' ');

  const tokens = withoutEtBc
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && !ACADEMIC_TITLE_TOKENS.has(token.toLowerCase()));

  if (tokens.length < 2) {
    return null;
  }

  const nazevOsoby = tokens[tokens.length - 1];
  const jmeno = tokens.slice(0, -1).join(' ');

  if (!jmeno || !nazevOsoby) {
    return null;
  }

  return { jmeno, nazevOsoby };
}

export async function checkPersonInsolvency(
  person: PersonInfo
): Promise<{ status: PersonInfo['insolvencyStatus']; records: FinancialRiskData['insolvencyRecords'] }> {
  const parsedName = parsePersonName(person.name);
  if (!parsedName) {
    return { status: 'UNKNOWN', records: [] };
  }

  const { jmeno, nazevOsoby } = parsedName;
  const birthDate =
    typeof person.birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(person.birthDate.trim())
      ? person.birthDate.trim()
      : undefined;

  const otherIcos = (person.otherCompanies ?? [])
    .map((c) => c.ico.trim())
    .filter((c) => /^\d{1,8}$/.test(c))
    .slice(0, 3);

  const cacheKey = `finance:isir:person:${jmeno.toLowerCase()}|${nazevOsoby.toLowerCase()}|${birthDate ?? ''}|${otherIcos.join(',')}`;
  const cached = sharedCache.get<{
    status: PersonInfo['insolvencyStatus'];
    records: FinancialRiskData['insolvencyRecords'];
  }>(cacheKey);
  if (cached) {
    return cached;
  }

  const datumNarozeniXml = birthDate
    ? `<datumNarozeni>${escapeXml(birthDate)}</datumNarozeni>`
    : '';
  const maxRelevance = birthDate ? '4' : '6';

  const innerXml =
    `<nazevOsoby>${escapeXml(nazevOsoby)}</nazevOsoby>` +
    `<jmeno>${escapeXml(jmeno)}</jmeno>` +
    datumNarozeniXml +
    `<maxPocetVysledku>10</maxPocetVysledku>` +
    `<filtrAktualniRizeni>F</filtrAktualniRizeni>` +
    `<vyhledatPresnouShoduJmen>T</vyhledatPresnouShoduJmen>` +
    `<vyhledatBezDiakritiky>T</vyhledatBezDiakritiky>` +
    `<maxRelevanceVysledku>${maxRelevance}</maxRelevanceVysledku>`;

  const [primaryResult, ...otherIcoResults] = await Promise.all([
    queryIsirSoap(innerXml),
    ...otherIcos.map((otherIco) => queryCompanyInsolvency(normalizeIco(otherIco))),
  ]);

  const allRecords: InsolvencyRecord[] = [];
  const seenSpis = new Set<string>();
  let hasActive = primaryResult.hasActive;
  let hasHistorical = primaryResult.hasHistorical;
  let allOk = primaryResult.ok;

  for (const res of [primaryResult, ...otherIcoResults]) {
    if (!res.ok) {
      allOk = false;
    }
    if (res.hasActive) {
      hasActive = true;
    }
    if (res.hasHistorical) {
      hasHistorical = true;
    }
    for (const rec of res.records) {
      const key = `${rec.spisovaZnacka}|${rec.url}`;
      if (!seenSpis.has(key)) {
        seenSpis.add(key);
        allRecords.push(rec);
      }
    }
  }

  const status: PersonInfo['insolvencyStatus'] = hasActive
    ? 'ACTIVE_INSOLVENCY'
    : hasHistorical
      ? 'HISTORICAL_INSOLVENCY'
      : allOk
        ? 'CLEAN'
        : 'UNKNOWN';

  const output = {
    status,
    records: allRecords,
  };

  if (allOk) {
    sharedCache.set(cacheKey, output);
  }

  return output;
}

async function queryAdisVatStatus(
  cleanDic: string,
  aresVatActive: boolean
): Promise<AdisParsedResult> {
  const cacheKey = `finance:adis:${cleanDic}:${aresVatActive ? '1' : '0'}`;
  const cached = sharedCache.get<AdisParsedResult>(cacheKey);
  if (cached) {
    return cached;
  }

  const soapBody =
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soapenv:Body>` +
    `<StatusNespolehlivyPlatceRequest xmlns="http://adis.mfcr.cz/rozhraniCRPDPH/">` +
    `<dic>${escapeXml(cleanDic)}</dic>` +
    `</StatusNespolehlivyPlatceRequest>` +
    `</soapenv:Body>` +
    `</soapenv:Envelope>`;

  try {
    const { text } = await fetchText(ADIS_SOAP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: '""',
      },
      body: soapBody,
    });

    const parsed = xmlParser.parse(text) as AdisSoapEnvelope;
    const body = parsed?.Envelope?.Body;
    if (body?.Fault) {
      console.error(`ADIS SOAP Fault: ${body.Fault.faultstring ?? 'Neznámá chyba'}`);
      return { ok: false, vatPayer: Boolean(aresVatActive || cleanDic), unreliableVatPayer: null, bankAccounts: [] };
    }

    const response = body?.StatusNespolehlivyPlatceResponse;
    if (!response) {
      console.error('ADIS SOAP odpověď neobsahuje StatusNespolehlivyPlatceResponse.');
      return { ok: false, vatPayer: Boolean(aresVatActive || cleanDic), unreliableVatPayer: null, bankAccounts: [] };
    }

    const statusCode = response.status?.['@_statusCode']?.trim();
    if (statusCode === '2' || statusCode === '3') {
      console.error(
        `ADIS dočasně nedostupný (statusCode=${statusCode}): ${response.status?.['@_statusText'] ?? ''}`
      );
      return { ok: false, vatPayer: Boolean(aresVatActive || cleanDic), unreliableVatPayer: null, bankAccounts: [] };
    }

    const platce = toArray(response.statusPlatceDPH)[0];
    if (!platce) {
      const result: AdisParsedResult = {
        ok: true,
        vatPayer: Boolean(aresVatActive),
        unreliableVatPayer: null,
        bankAccounts: [],
      };
      sharedCache.set(cacheKey, result);
      return result;
    }

    const nespolehlivy = platce['@_nespolehlivyPlatce']?.trim().toUpperCase();
    let vatPayer = Boolean(aresVatActive);
    let unreliableVatPayer: boolean | null = null;

    if (nespolehlivy === 'ANO') {
      vatPayer = true;
      unreliableVatPayer = true;
    } else if (nespolehlivy === 'NE') {
      vatPayer = true;
      unreliableVatPayer = false;
    } else if (nespolehlivy === 'NENALEZEN') {
      vatPayer = Boolean(aresVatActive);
      unreliableVatPayer = null;
    }

    const bankAccounts: string[] = [];
    const uctyContainer =
      typeof platce.zverejneneUcty === 'object' && platce.zverejneneUcty !== null
        ? platce.zverejneneUcty
        : undefined;

    for (const ucet of toArray(uctyContainer?.ucet)) {
      for (const std of toArray(ucet.standardniUcet)) {
        const cislo = std['@_cislo'];
        const kodBanky = std['@_kodBanky'];
        if (cislo && kodBanky) {
          const predcisli = std['@_predcisli'];
          bankAccounts.push(`${predcisli ? `${predcisli}-` : ''}${cislo}/${kodBanky}`);
        }
      }
      for (const nonStd of toArray(ucet.nestandardniUcet)) {
        const cislo = nonStd['@_cislo'];
        if (cislo) {
          bankAccounts.push(`${cislo}`);
        }
      }
    }

    const result: AdisParsedResult = {
      ok: true,
      vatPayer,
      unreliableVatPayer,
      bankAccounts,
    };
    sharedCache.set(cacheKey, result);
    return result;
  } catch (error) {
    console.error(
      `ADIS dotaz selhal: ${error instanceof Error ? error.message : String(error)}`
    );
    return {
      ok: false,
      vatPayer: Boolean(aresVatActive || cleanDic),
      unreliableVatPayer: null,
      bankAccounts: [],
    };
  }
}

export async function fetchFinancialRisks(
  ico: string,
  dic?: string,
  persons?: PersonInfo[]
): Promise<FinancialRiskData> {
  const normalizedIco = normalizeIco(ico);
  const personsToCheck = Array.isArray(persons) ? persons.slice(0, 5) : [];

  const [aresInfo, companyIsir, personChecks] = await Promise.all([
    fetchAresVatEnrichment(normalizedIco),
    queryCompanyInsolvency(normalizedIco),
    Promise.allSettled(personsToCheck.map((person) => checkPersonInsolvency(person))),
  ]);

  const resolvedDic = (typeof dic === 'string' && dic.trim() ? dic.trim() : undefined) ?? aresInfo.dic;
  const cleanDic = resolvedDic ? resolvedDic.replace(/^CZ/i, '').trim() : '';

  const riskFlags: string[] = [];

  if (!companyIsir.ok) {
    riskFlags.push('Insolvenční rejstřík (ISIR) dočasně nedostupný');
  } else {
    if (companyIsir.hasActive) {
      riskFlags.push('Aktivní insolvenční řízení');
    }
    if (companyIsir.hasHistorical) {
      riskFlags.push('Historické insolvenční řízení v ISIR');
    }
  }

  for (let i = 0; i < personChecks.length; i++) {
    const check = personChecks[i];
    const person = personsToCheck[i];
    if (check.status === 'fulfilled') {
      if (check.value.status === 'ACTIVE_INSOLVENCY') {
        riskFlags.push(`Statutární orgán (${person.name}) má aktivní insolvenční řízení`);
      } else if (check.value.status === 'HISTORICAL_INSOLVENCY') {
        riskFlags.push(`Statutární orgán (${person.name}) má historické insolvenční řízení v ISIR`);
      }
    }
  }

  let vatPayer = Boolean(aresInfo.aresVatActive);
  let unreliableVatPayer: boolean | null = null;
  let bankAccounts: string[] = [];

  if (cleanDic) {
    const adisResult = await queryAdisVatStatus(cleanDic, aresInfo.aresVatActive);
    vatPayer = adisResult.vatPayer;
    unreliableVatPayer = adisResult.unreliableVatPayer;
    bankAccounts = adisResult.bankAccounts;

    if (!adisResult.ok) {
      riskFlags.push(
        'Registr DPH (ADIS) dočasně nedostupný – spolehlivost plátce a bankovní účty nelze ověřit'
      );
    } else {
      if (unreliableVatPayer === true) {
        riskFlags.push('Nespolehlivý plátce DPH');
      }
      if (vatPayer && bankAccounts.length === 0) {
        riskFlags.push('Firma nemá zveřejněný bankovní účet');
      }
    }
  }

  return {
    vatPayer,
    unreliableVatPayer,
    bankAccounts,
    insolvencyRecords: companyIsir.records,
    riskFlags,
  };
}
