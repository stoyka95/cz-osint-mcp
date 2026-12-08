import { ReputationData, SearchResultItem } from '../types.js';
import { sharedCache } from '../utils/cache.js';
import { normalizeIco } from '../utils/http.js';
import { isSearchConfigured, webSearch } from '../utils/search.js';

const MAX_MENTIONS = 20;

const REVIEW_PLATFORMS: ReadonlyArray<{ domain: string; label: string }> = [
  { domain: 'firmy.cz', label: 'Firmy.cz' },
  { domain: 'google.com', label: 'Google' },
  { domain: 'heureka.cz', label: 'Heureka.cz' },
  { domain: 'atmoskop.cz', label: 'Atmoskop.cz' },
  { domain: 'trustpilot.com', label: 'Trustpilot' },
  { domain: 'zbozi.cz', label: 'Zboží.cz' },
  { domain: 'jenprace.cz', label: 'JenPráce.cz' },
  { domain: 'refsite.info', label: 'Refsite.info' },
  { domain: 'nejremeslnici.cz', label: 'NejŘemeslníci.cz' },
  { domain: 'doporucenefirmy.cz', label: 'DoporučenéFirmy.cz' },
  { domain: 'zivefirmy.cz', label: 'ŽivéFirmy.cz' },
  { domain: 'nejstav.cz', label: 'NejStav.cz' },
  { domain: 'epoptavka.cz', label: 'ePoptávka.cz' },
];

const NEGATIVE_RISK_KEYWORDS: readonly string[] = [
  'podvod',
  'podvodn',
  'dluh',
  'dluhy',
  'dlužník',
  'exekuce',
  'insolvence',
  'insolvenční',
  'úpadek',
  'konkurs',
  'likvidace',
  'nespokojen',
  'neplatí',
  'nevyplácí',
  'varování',
  'kauza',
  'trestní',
  'pokuta',
  'špatná zkušenost',
  'krach',
  'pohledávk',
];

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED_NEGATIVE_KEYWORDS = NEGATIVE_RISK_KEYWORDS.map((keyword) => {
  const normalized = normalizeForMatch(keyword);
  return {
    keyword,
    regex: new RegExp(`(?:^|[^a-z0-9])${escapeRegex(normalized)}`, 'i'),
  };
});

function tryNormalizeIco(rawIco: string): string {
  const trimmed = rawIco.trim();
  if (!trimmed) {
    return '';
  }

  try {
    return normalizeIco(trimmed);
  } catch {
    return trimmed;
  }
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const port = parsed.port ? `:${parsed.port}` : '';
    return `${protocol}//${hostname}${port}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function detectReviewPlatform(rawUrl: string): string | null {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    for (const platform of REVIEW_PLATFORMS) {
      if (hostname === platform.domain || hostname.endsWith(`.${platform.domain}`)) {
        return platform.label;
      }
    }
    return null;
  } catch {
    const lower = rawUrl.toLowerCase();
    for (const platform of REVIEW_PLATFORMS) {
      if (lower.includes(platform.domain)) {
        return platform.label;
      }
    }
    return null;
  }
}

function formatReviewSummary(platform: string, item: SearchResultItem): string {
  const title = item.title.trim() || item.url.trim();
  const snippet = item.snippet.trim();
  const url = item.url.trim();

  return snippet
    ? `[${platform}] ${title} — ${snippet} (${url})`
    : `[${platform}] ${title} (${url})`;
}

function findMatchedNegativeKeywords(text: string): string[] {
  const normalizedText = normalizeForMatch(text);
  const matched: string[] = [];

  for (const entry of COMPILED_NEGATIVE_KEYWORDS) {
    if (entry.regex.test(normalizedText)) {
      matched.push(entry.keyword);
    }
  }

  return matched;
}

export async function searchReputation(
  companyName: string,
  ico: string,
  personNames: string[] = []
): Promise<ReputationData> {
  if (!isSearchConfigured()) {
    return {
      reviewsSummary: [
        'Vyhledávání reputace vyžaduje nastavený SEARCH_API_KEY (Serper.dev nebo Tavily API).',
      ],
      mentionsAndCollaborations: [],
      negativeFlags: [],
    };
  }

  const cleanCompanyName = companyName.trim();
  const cleanIco = tryNormalizeIco(ico);
  const cleanPersonNames = personNames
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .slice(0, 2);

  const cacheKey = `reputation:${cleanIco}:${cleanCompanyName}:${cleanPersonNames.join(',')}`;

  return sharedCache.getOrSet<ReputationData>(cacheKey, async () => {
    const reviewsQuery = cleanCompanyName
      ? `"${cleanCompanyName}" recenze OR zkušenosti OR hodnocení`
      : '';

    let riskQuery = '';
    if (cleanCompanyName && cleanIco) {
      riskQuery = `"${cleanCompanyName}" OR "${cleanIco}" dluhy OR exekuce OR podvod OR insolvence`;
    } else if (cleanCompanyName) {
      riskQuery = `"${cleanCompanyName}" dluhy OR exekuce OR podvod OR insolvence`;
    } else if (cleanIco) {
      riskQuery = `"${cleanIco}" dluhy OR exekuce OR podvod OR insolvence`;
    }

    const referencesQuery = cleanCompanyName
      ? `"${cleanCompanyName}" reference OR spolupráce OR "případová studie"`
      : '';

    const personQuery =
      cleanPersonNames.length > 0
        ? `(${cleanPersonNames.map((name) => `"${name}"`).join(' OR ')}) dluhy OR exekuce OR podvod OR kauza OR insolvence`
        : '';

    const queryEntries: Array<{ kind: 'reviews' | 'risk' | 'references' | 'person'; query: string }> = [
      { kind: 'reviews', query: reviewsQuery },
      { kind: 'risk', query: riskQuery },
      { kind: 'references', query: referencesQuery },
      { kind: 'person', query: personQuery },
    ].filter((entry): entry is { kind: 'reviews' | 'risk' | 'references' | 'person'; query: string } =>
      entry.query.length > 0
    );

    if (queryEntries.length === 0) {
      return {
        reviewsSummary: [],
        mentionsAndCollaborations: [],
        negativeFlags: [],
      };
    }

    const settled = await Promise.allSettled(
      queryEntries.map((entry) => webSearch(entry.query))
    );

    const reviewsSummary: string[] = [];
    const seenReviewUrls = new Set<string>();
    const mentionsByUrl = new Map<string, { title: string; url: string; snippet: string }>();
    const negativeMatchesByUrl = new Map<
      string,
      { title: string; url: string; keywords: Set<string> }
    >();

function buildRelevanceTargets(
  companyName: string,
  ico: string,
  personNames: string[]
): { coreName: string; nameTokens: string[]; ico: string; personTargets: string[] } {
  const strippedLegal = companyName
    .replace(/\b(?:s\.?\s*r\.?\s*o\.?|a\.?\s*s\.?|v\.?\s*o\.?\s*s\.?|k\.?\s*s\.?|spol\.?\s*s\s*r\.?\s*o\.?|z\.?\s*s\.?)\b/gi, ' ')
    .replace(/[.,()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const coreName = normalizeForMatch(strippedLegal || companyName);
  const nameTokens = coreName
    .split(' ')
    .filter((token) => token.length >= 3);

  const personTargets = personNames
    .map((name) => normalizeForMatch(name))
    .filter((name) => name.length >= 4);

  return {
    coreName,
    nameTokens,
    ico: ico.replace(/^0+/, '') || ico,
    personTargets,
  };
}

function isResultRelevant(
  haystack: string,
  targets: ReturnType<typeof buildRelevanceTargets>,
  kind: 'reviews' | 'risk' | 'references' | 'person'
): boolean {
  const norm = normalizeForMatch(haystack);

  if (targets.ico && targets.ico.length >= 6 && norm.includes(targets.ico)) {
    return true;
  }

  if (targets.coreName.length >= 3 && norm.includes(targets.coreName)) {
    return true;
  }

  if (targets.nameTokens.length >= 2) {
    const matchedTokens = targets.nameTokens.filter((token) => norm.includes(token));
    if (matchedTokens.length >= 2) {
      return true;
    }
  } else if (targets.nameTokens.length === 1 && targets.nameTokens[0].length >= 4) {
    if (norm.includes(targets.nameTokens[0])) {
      return true;
    }
  }

  if (kind === 'person' || targets.personTargets.length > 0) {
    for (const person of targets.personTargets) {
      if (norm.includes(person)) {
        return true;
      }
      const parts = person.split(' ').filter((p) => p.length >= 3);
      if (parts.length >= 2 && parts.every((p) => norm.includes(p))) {
        return true;
      }
    }
  }

  return false;
}

    const relevanceTargets = buildRelevanceTargets(cleanCompanyName, cleanIco, cleanPersonNames);

    for (let i = 0; i < queryEntries.length; i++) {
      const outcome = settled[i];
      if (!outcome || outcome.status !== 'fulfilled') {
        continue;
      }

      const kind = queryEntries[i].kind;
      const items = outcome.value;

      for (const rawItem of items) {
        const url = rawItem.url.trim();
        if (!url) {
          continue;
        }

        const normUrl = normalizeUrl(url);
        const title = rawItem.title.trim();
        const snippet = rawItem.snippet.trim();

        if (!isResultRelevant(`${title} ${snippet} ${url}`, relevanceTargets, kind)) {
          continue;
        }

        if (kind === 'reviews') {
          const platform = detectReviewPlatform(url);
          if (platform && !seenReviewUrls.has(normUrl)) {
            seenReviewUrls.add(normUrl);
            reviewsSummary.push(
              formatReviewSummary(platform, { title, url, snippet })
            );
          }
        }

        if (!mentionsByUrl.has(normUrl) && mentionsByUrl.size < MAX_MENTIONS) {
          mentionsByUrl.set(normUrl, {
            title,
            url,
            snippet,
          });
        }

        const matchedKeywords = findMatchedNegativeKeywords(`${title} ${snippet}`);
        if (matchedKeywords.length > 0) {
          const existing = negativeMatchesByUrl.get(normUrl);
          if (existing) {
            for (const kw of matchedKeywords) {
              existing.keywords.add(kw);
            }
          } else {
            negativeMatchesByUrl.set(normUrl, {
              title: title || '(bez názvu)',
              url,
              keywords: new Set(matchedKeywords),
            });
          }
        }
      }
    }

    const negativeFlags: string[] = [];
    const seenFlagStrings = new Set<string>();

    for (const entry of negativeMatchesByUrl.values()) {
      const flag = `Riziková zmínka (${Array.from(entry.keywords).join(', ')}): ${entry.title} — ${entry.url}`;
      if (!seenFlagStrings.has(flag)) {
        seenFlagStrings.add(flag);
        negativeFlags.push(flag);
      }
    }

    return {
      reviewsSummary,
      mentionsAndCollaborations: Array.from(mentionsByUrl.values()),
      negativeFlags,
    };
  });
}
