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
  kodAdresnihoMista?: number;
  nazevUlice?: string;
  cisloDomovni?: number;
  cisloOrientacni?: number;
  nazevObce?: string;
  psc?: number;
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

interface AresVrPodil {
  datumZapisu?: string;
  datumVymazu?: string;
  velikostPodilu?: {
    typObnos?: string;
    hodnota?: string;
  };
}

interface AresVrSpolecnik {
  datumZapisu?: string;
  datumVymazu?: string;
  podil?: AresVrPodil[];
  osoba?: AresVrMember;
}

interface AresVrSpolecniciGroup {
  datumZapisu?: string;
  datumVymazu?: string;
  spolecnik?: AresVrSpolecnik[];
}

interface AresVrRecord {
  primarniZaznam?: boolean;
  stavSubjektu?: string;
  statutarniOrgany?: AresVrOrgan[];
  spolecnici?: AresVrSpolecniciGroup[];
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

interface TrackedPhysicalPerson {
  person: PersonInfo;
  addressCode?: number;
}

function normalizeAddressForCompare(address?: string): string {
  if (!address) {
    return '';
  }
  return stripDiacriticsLower(address)
    .replace(/\s+/g, ' ')
    .replace(/,\s*/g, ', ');
}

function extractAddressAnchor(address?: string): string {
  const normalized = normalizeAddressForCompare(address);
  if (!normalized) {
    return '';
  }
  // Take first segment (street + house number, e.g. "radimovicka 1423/31")
  const firstPart = normalized.split(',')[0]?.trim() ?? '';
  return firstPart;
}

function isSamePersonAddress(
  personAddress: string | undefined,
  personAddressCode: number | undefined,
  subjectAddress: AresAddress | undefined
): boolean {
  if (
    personAddressCode !== undefined &&
    subjectAddress?.kodAdresnihoMista !== undefined &&
    personAddressCode === subjectAddress.kodAdresnihoMista
  ) {
    return true;
  }

  const subjectText = subjectAddress?.textovaAdresa;
  if (!personAddress || !subjectText) {
    return false;
  }

  const normPerson = normalizeAddressForCompare(personAddress);
  const normSubject = normalizeAddressForCompare(subjectText);
  if (normPerson === normSubject) {
    return true;
  }

  const personAnchor = extractAddressAnchor(personAddress);
  const subjectAnchor = extractAddressAnchor(subjectText);
  if (personAnchor.length >= 6 && personAnchor === subjectAnchor) {
    return true;
  }

  return false;
}

function formatShareRole(podily?: AresVrPodil[]): string {
  const activePodil = (podily ?? []).find((p) => !p.datumVymazu);
  const hodnota = activePodil?.velikostPodilu?.hodnota?.trim();
  const typ = activePodil?.velikostPodilu?.typObnos?.trim().toUpperCase();
  if (!hodnota) {
    return 'Společník';
  }
  if (typ === 'PROCENTA') {
    return `Společník (${hodnota} %)`;
  }
  return `Společník (podíl ${hodnota})`;
}

function extractPersonFromVrMember(clen: AresVrMember): {
  name: string;
  birthDate?: string;
  address?: string;
  addressCode?: number;
  isPhysicalPerson: boolean;
} {
  if (clen.fyzickaOsoba) {
    const fyz = clen.fyzickaOsoba;
    const firstName = fyz.jmeno ? toCzechTitleCase(fyz.jmeno) : '';
    const lastName = fyz.prijmeni ? toCzechTitleCase(fyz.prijmeni) : '';
    let name = [firstName, lastName].filter(Boolean).join(' ').trim();

    if (!name) {
      name = [fyz.titulPred?.trim(), fyz.titulZa?.trim()].filter(Boolean).join(' ').trim();
    }

    return {
      name,
      birthDate: fyz.datumNarozeni?.trim() || undefined,
      address: fyz.adresa?.textovaAdresa?.trim() || undefined,
      addressCode: fyz.adresa?.kodAdresnihoMista,
      isPhysicalPerson: true,
    };
  }

  if (clen.pravnickaOsoba) {
    const prav = clen.pravnickaOsoba;
    return {
      name: prav.obchodniJmeno?.trim() || '',
      address: prav.adresa?.textovaAdresa?.trim() || undefined,
      addressCode: prav.adresa?.kodAdresnihoMista,
      isPhysicalPerson: false,
    };
  }

  return { name: '', isPhysicalPerson: false };
}

function extractStatutoryBody(record: AresVrRecord | undefined): {
  statutoryBody: PersonInfo[];
  physicalPersons: TrackedPhysicalPerson[];
} {
  const statutoryBody: PersonInfo[] = [];
  const physicalPersons: TrackedPhysicalPerson[] = [];
  const seenRoleKeys = new Set<string>();
  const personByIdentity = new Map<string, PersonInfo>();

  const registerMember = (clen: AresVrMember, role: string, mergeIntoExisting: boolean) => {
    const extracted = extractPersonFromVrMember(clen);
    if (!extracted.name) {
      return;
    }

    const identityKey = `${extracted.name.toLocaleLowerCase('cs-CZ')}|${extracted.birthDate ?? ''}`;
    if (mergeIntoExisting) {
      const existing = personByIdentity.get(identityKey);
      if (existing) {
        const existingRoles = existing.role.split(',').map((r) => r.trim().toLocaleLowerCase('cs-CZ'));
        if (!existingRoles.includes(role.toLocaleLowerCase('cs-CZ'))) {
          existing.role = `${existing.role}, ${role}`;
        }
        return;
      }
    }

    const dedupKey = `${extracted.name.toLocaleLowerCase('cs-CZ')}|${role.toLocaleLowerCase('cs-CZ')}`;
    if (seenRoleKeys.has(dedupKey)) {
      return;
    }
    seenRoleKeys.add(dedupKey);

    const person: PersonInfo = {
      name: extracted.name,
      role,
      ...(extracted.birthDate ? { birthDate: extracted.birthDate } : {}),
      ...(extracted.address ? { address: extracted.address } : {}),
      insolvencyStatus: 'UNKNOWN',
    };

    statutoryBody.push(person);
    if (!personByIdentity.has(identityKey)) {
      personByIdentity.set(identityKey, person);
    }
    if (extracted.isPhysicalPerson) {
      physicalPersons.push({ person, addressCode: extracted.addressCode });
    }
  };

  for (const organ of record?.statutarniOrgany ?? []) {
    if (organ.datumVymazu) {
      continue;
    }

    for (const clen of organ.clenoveOrganu ?? []) {
      if (clen.datumVymazu || clen.clenstvi?.clenstvi?.zanikClenstvi) {
        continue;
      }

      const role =
        clen.clenstvi?.funkce?.nazev?.trim() ||
        clen.nazevAngazma?.trim() ||
        organ.nazevOrganu?.trim() ||
        'Člen statutárního orgánu';

      registerMember(clen, role, false);
    }
  }

  for (const group of record?.spolecnici ?? []) {
    if (group.datumVymazu) {
      continue;
    }

    for (const spolecnik of group.spolecnik ?? []) {
      if (spolecnik.datumVymazu || !spolecnik.osoba || spolecnik.osoba.datumVymazu) {
        continue;
      }

      const role = formatShareRole(spolecnik.podil);
      registerMember(spolecnik.osoba, role, true);
    }
  }

  return { statutoryBody, physicalPersons };
}

async function populateOtherCompanies(
  physicalPersons: TrackedPhysicalPerson[],
  excludeIco: string
): Promise<void> {
  const uniquePersons: TrackedPhysicalPerson[] = [];
  const seenKeys = new Set<string>();

  for (const entry of physicalPersons) {
    const key = `${entry.person.name}|${entry.person.address ?? ''}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniquePersons.push(entry);
      if (uniquePersons.length >= 5) {
        break;
      }
    }
  }

  await Promise.all(
    uniquePersons.map(async ({ person, addressCode }) => {
      try {
        const searchRes = await fetchJson<AresSearchResponse>(
          `${ARES_BASE_URL}/ekonomicke-subjekty/vyhledat`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              obchodniJmeno: person.name,
              pocet: 20,
            }),
          }
        );

        const normalizedPersonName = stripDiacriticsLower(person.name);
        const hasKnownAddress = Boolean(person.address || addressCode !== undefined);
        const seenIcos = new Set<string>();
        const matches: Array<{ ico: string; name: string; role: string }> = [];

        for (const subjekt of searchRes.ekonomickeSubjekty ?? []) {
          const subIco = subjekt.ico?.trim();
          const subName = subjekt.obchodniJmeno?.trim();

          if (!subIco || !subName || subIco === excludeIco || seenIcos.has(subIco)) {
            continue;
          }

          if (!stripDiacriticsLower(subName).includes(normalizedPersonName)) {
            continue;
          }

          const addressVerified = isSamePersonAddress(person.address, addressCode, subjekt.sidlo);
          if (hasKnownAddress && !addressVerified) {
            continue;
          }

          seenIcos.add(subIco);
          const statusSuffix = subjekt.datumZaniku ? ' (zaniklý)' : '';
          matches.push({
            ico: subIco,
            name: subName,
            role: addressVerified
              ? `Ověřený související subjekt (shoda jména a adresy)${statusSuffix}`
              : `Související subjekt (ARES shoda jména)${statusSuffix}`,
          });
        }

        if (matches.length > 0) {
          for (const target of physicalPersons) {
            if (target.person.name === person.name && target.person.address === person.address) {
              target.person.otherCompanies = matches;
            }
          }
        }
      } catch (error) {
        console.error(
          `ARES: Nepodařilo se vyhledat související subjekty pro osobu "${person.name}":`,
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
    let physicalPersons: TrackedPhysicalPerson[] = [];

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
