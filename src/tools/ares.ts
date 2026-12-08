import { CompanyRegistryData, PersonInfo } from '../types.js';
import { sharedCache } from '../utils/cache.js';
import { fetchJson, HttpError, normalizeIco } from '../utils/http.js';

const ARES_BASE_URL = 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest';

const LEGAL_FORM_MAP: Record<string, string> = {
  '101': 'Podnikající fyzická osoba tuzemská',
  '111': 'Veřejná obchodní společnost',
  '112': 'Společnost s ručením omezeným',
  '113': 'Společnost komanditní',
  '121': 'Akciová společnost',
  '141': 'Obecně prospěšná společnost',
  '205': 'Družstvo',
  '301': 'Státní podnik',
  '421': 'Odštěpný závod zahraniční právnické osoby',
  '706': 'Spolek',
  '721': 'Církevní organizace',
  '801': 'Obec',
};

interface AresAddress {
  textovaAdresa?: string;
}

interface AresSubjectResponse {
  ico?: string;
  dic?: string;
  obchodniJmeno?: string;
  pravniForma?: string | number;
  pravniFormaRos?: string | number;
  sidlo?: AresAddress;
  datumVzniku?: string;
  datumZaniku?: string;
  czNace?: string[];
  czNace2008?: string[];
}

interface AresVrPhysicalPerson {
  jmeno?: string;
  prijmeni?: string;
  datumNarozeni?: string;
  adresa?: AresAddress;
  titulPred?: string;
  titulZa?: string;
}

interface AresVrLegalPerson {
  obchodniJmeno?: string;
  ico?: string;
  adresa?: AresAddress;
}

interface AresVrMember {
  datumZapisu?: string;
  datumVymazu?: string;
  nazevAngazma?: string;
  fyzickaOsoba?: AresVrPhysicalPerson;
  pravnickaOsoba?: AresVrLegalPerson;
  clenstvi?: {
    clenstvi?: {
      vznikClenstvi?: string;
      zanikClenstvi?: string;
    };
    funkce?: {
      nazev?: string;
      vznikFunkce?: string;
      zanikFunkce?: string;
    };
  };
}

interface AresVrOrgan {
  nazevOrganu?: string;
  datumZapisu?: string;
  datumVymazu?: string;
  clenoveOrganu?: AresVrMember[];
}

interface AresVrRecord {
  primarniZaznam?: boolean;
  stavSubjektu?: string;
  statutarniOrgany?: AresVrOrgan[];
}

interface AresVrResponse {
  icoId?: string;
  zaznamy?: AresVrRecord[];
}

interface AresSearchResponse {
  pocetCelkem?: number;
  ekonomickeSubjekty?: AresSubjectResponse[];
}

export interface AresSearchResultItem {
  ico: string;
  name: string;
  address: string;
  legalForm: string;
}

function formatLegalForm(code?: string | number | null): string {
  if (code === undefined || code === null) {
    return 'Neznámá právní forma';
  }

  const normalizedCode = String(code).trim();
  if (!normalizedCode) {
    return 'Neznámá právní forma';
  }

  const label = LEGAL_FORM_MAP[normalizedCode];
  return label ? `${label} (${normalizedCode})` : `Kód ${normalizedCode}`;
}

function toCzechTitleCase(value: string): string {
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      word
        .split('-')
        .map((segment) => {
          if (segment.length === 0) {
            return segment;
          }
          const firstChar = segment.slice(0, 1).toLocaleUpperCase('cs-CZ');
          const restChars = segment.slice(1).toLocaleLowerCase('cs-CZ');
          return `${firstChar}${restChars}`;
        })
        .join('-')
    )
    .join(' ');
}

function stripDiacriticsLower(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function extractNaceActivities(data: AresSubjectResponse): string[] {
  const rawList = data.czNace ?? data.czNace2008 ?? [];
  const unique = new Set<string>();

  for (const item of rawList) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        unique.add(trimmed);
      }
    }
  }

  return Array.from(unique);
}

function extractStatutoryBody(record: AresVrRecord | undefined): {
  statutoryBody: PersonInfo[];
  physicalPersons: PersonInfo[];
} {
  const statutoryBody: PersonInfo[] = [];
  const physicalPersons: PersonInfo[] = [];
  const seenMembers = new Set<string>();

  for (const organ of record?.statutarniOrgany ?? []) {
    if (organ.datumVymazu) {
      continue;
    }

    for (const clen of organ.clenoveOrganu ?? []) {
      if (clen.datumVymazu || clen.clenstvi?.clenstvi?.zanikClenstvi) {
        continue;
      }

      let name = '';
      let birthDate: string | undefined;
      let address: string | undefined;
      let isPhysicalPerson = false;

      if (clen.fyzickaOsoba) {
        const fyz = clen.fyzickaOsoba;
        const firstName = fyz.jmeno ? toCzechTitleCase(fyz.jmeno) : '';
        const lastName = fyz.prijmeni ? toCzechTitleCase(fyz.prijmeni) : '';
        name = [firstName, lastName].filter(Boolean).join(' ').trim();

        if (!name) {
          const fallbackTitleName = [fyz.titulPred?.trim(), fyz.titulZa?.trim()]
            .filter(Boolean)
            .join(' ')
            .trim();
          name = fallbackTitleName;
        }

        birthDate = fyz.datumNarozeni?.trim() || undefined;
        address = fyz.adresa?.textovaAdresa?.trim() || undefined;
        isPhysicalPerson = true;
      } else if (clen.pravnickaOsoba) {
        const prav = clen.pravnickaOsoba;
        name = prav.obchodniJmeno?.trim() || '';
        address = prav.adresa?.textovaAdresa?.trim() || undefined;
      }

      if (!name) {
        continue;
      }

      const role =
        clen.clenstvi?.funkce?.nazev?.trim() ||
        clen.nazevAngazma?.trim() ||
        organ.nazevOrganu?.trim() ||
        'Člen statutárního orgánu';

      const dedupKey = `${name.toLocaleLowerCase('cs-CZ')}|${role.toLocaleLowerCase('cs-CZ')}`;
      if (seenMembers.has(dedupKey)) {
        continue;
      }
      seenMembers.add(dedupKey);

      const person: PersonInfo = {
        name,
        role,
        ...(birthDate ? { birthDate } : {}),
        ...(address ? { address } : {}),
        insolvencyStatus: 'UNKNOWN',
      };

      statutoryBody.push(person);
      if (isPhysicalPerson) {
        physicalPersons.push(person);
      }
    }
  }

  return { statutoryBody, physicalPersons };
}

async function populateOtherCompanies(
  physicalPersons: PersonInfo[],
  excludeIco: string
): Promise<void> {
  const uniqueNames: string[] = [];
  const seenNames = new Set<string>();

  for (const person of physicalPersons) {
    if (!seenNames.has(person.name)) {
      seenNames.add(person.name);
      uniqueNames.push(person.name);
      if (uniqueNames.length >= 5) {
        break;
      }
    }
  }

  await Promise.all(
    uniqueNames.map(async (personName) => {
      try {
        const searchRes = await fetchJson<AresSearchResponse>(
          `${ARES_BASE_URL}/ekonomicke-subjekty/vyhledat`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              obchodniJmeno: personName,
              pocet: 10,
            }),
          }
        );

        const normalizedPersonName = stripDiacriticsLower(personName);
        const seenIcos = new Set<string>();
        const matches: Array<{ ico: string; name: string; role: string }> = [];

        for (const subjekt of searchRes.ekonomickeSubjekty ?? []) {
          const subIco = subjekt.ico?.trim();
          const subName = subjekt.obchodniJmeno?.trim();

          if (!subIco || !subName || subIco === excludeIco || seenIcos.has(subIco)) {
            continue;
          }

          if (stripDiacriticsLower(subName).includes(normalizedPersonName)) {
            seenIcos.add(subIco);
            matches.push({
              ico: subIco,
              name: subName,
              role: 'Související subjekt (ARES shoda jména)',
            });
          }
        }

        if (matches.length > 0) {
          for (const person of physicalPersons) {
            if (person.name === personName) {
              person.otherCompanies = matches;
            }
          }
        }
      } catch (error) {
        console.error(
          `ARES: Nepodařilo se vyhledat související subjekty pro osobu "${personName}":`,
          error
        );
      }
    })
  );
}

export async function fetchAresData(ico: string): Promise<CompanyRegistryData> {
  const normalizedIco = normalizeIco(ico);
  const cacheKey = `ares:company:${normalizedIco}`;

  return sharedCache.getOrSet<CompanyRegistryData>(cacheKey, async () => {
    let basicData: AresSubjectResponse;
    try {
      basicData = await fetchJson<AresSubjectResponse>(
        `${ARES_BASE_URL}/ekonomicke-subjekty/${normalizedIco}`
      );
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        throw new Error(`Subjekt s IČO ${normalizedIco} nebyl v registru ARES nalezen.`);
      }
      throw error;
    }

    let isActive = !basicData.datumZaniku;
    let statutoryBody: PersonInfo[] = [];
    let physicalPersons: PersonInfo[] = [];

    try {
      const vrData = await fetchJson<AresVrResponse>(
        `${ARES_BASE_URL}/ekonomicke-subjekty-vr/${normalizedIco}`
      );
      const primaryRecord =
        vrData.zaznamy?.find((record) => record.primarniZaznam) ?? vrData.zaznamy?.[0];

      if (
        primaryRecord?.stavSubjektu === 'ZANIKLY' ||
        primaryRecord?.stavSubjektu === 'VYMAZANY'
      ) {
        isActive = false;
      }

      const extracted = extractStatutoryBody(primaryRecord);
      statutoryBody = extracted.statutoryBody;
      physicalPersons = extracted.physicalPersons;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) {
        console.error(
          `ARES: Chyba při načítání veřejného rejstříku (VR) pro IČO ${normalizedIco}:`,
          error
        );
      }
    }

    if (physicalPersons.length > 0) {
      await populateOtherCompanies(physicalPersons, normalizedIco);
    }

    return {
      ico: basicData.ico ?? normalizedIco,
      dic: basicData.dic || undefined,
      name: basicData.obchodniJmeno ?? 'Neznámý název',
      legalForm: formatLegalForm(basicData.pravniForma ?? basicData.pravniFormaRos),
      address: basicData.sidlo?.textovaAdresa ?? '',
      foundedDate: basicData.datumVzniku ?? '',
      isActive,
      naceActivities: extractNaceActivities(basicData),
      statutoryBody,
    };
  });
}

export async function searchAresByName(
  query: string,
  limit = 5
): Promise<AresSearchResultItem[]> {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error('Vyhledávací dotaz (název subjektu) nesmí být prázdný.');
  }

  const trimmedQuery = query.trim();
  const resolvedLimit =
    Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 100) : 5;
  const cacheKey = `ares:search:${resolvedLimit}:${trimmedQuery}`;

  return sharedCache.getOrSet<AresSearchResultItem[]>(cacheKey, async () => {
    const response = await fetchJson<AresSearchResponse>(
      `${ARES_BASE_URL}/ekonomicke-subjekty/vyhledat`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          obchodniJmeno: trimmedQuery,
          pocet: resolvedLimit,
        }),
      }
    );

    return (response.ekonomickeSubjekty ?? []).map((subjekt) => ({
      ico: subjekt.ico ?? '',
      name: subjekt.obchodniJmeno ?? '',
      address: subjekt.sidlo?.textovaAdresa ?? '',
      legalForm: formatLegalForm(subjekt.pravniForma ?? subjekt.pravniFormaRos),
    }));
  });
}
