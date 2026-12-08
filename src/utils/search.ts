import * as cheerio from 'cheerio';
import { SearchResultItem } from '../types.js';
import { sharedCache } from './cache.js';
import { fetchJson, fetchText } from './http.js';

export type SearchProvider = 'serper' | 'tavily' | 'seznam-free' | 'none';

interface SerperResponse {
  organic?: Array<{
    title?: string;
    link?: string;
    snippet?: string;
  }>;
}

interface TavilyResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
  }>;
}

function getApiKey(): string {
  return process.env.SEARCH_API_KEY?.trim() ?? '';
}

function isFreeFallbackDisabled(): boolean {
  return process.env.SEARCH_DISABLE_FALLBACK?.trim().toLowerCase() === 'true';
}

export function getActiveSearchProvider(): SearchProvider {
  const apiKey = getApiKey();
  if (apiKey.length > 0) {
    const configured = process.env.SEARCH_PROVIDER?.trim().toLowerCase();
    if (configured === 'tavily') {
      return 'tavily';
    }
    if (configured === 'serper') {
      return 'serper';
    }
    return apiKey.startsWith('tvly-') ? 'tavily' : 'serper';
  }

  return isFreeFallbackDisabled() ? 'none' : 'seznam-free';
}

export function isSearchConfigured(): boolean {
  return getActiveSearchProvider() !== 'none';
}

async function searchViaSeznamFree(query: string, maxResults: number): Promise<SearchResultItem[]> {
  const url = `https://search.seznam.cz/?q=${encodeURIComponent(query)}`;
  const { text: html } = await fetchText(url, {
    retries: 1,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      'Accept-Language': 'cs-CZ,cs;q=0.9,en;q=0.8',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  const $ = cheerio.load(html);
  const results: SearchResultItem[] = [];
  const seenUrls = new Set<string>();

  $('h3 a[href^="http"]').each((_, el) => {
    if (results.length >= maxResults) {
      return;
    }

    const href = $(el).attr('href')?.trim() ?? '';
    const title = $(el).text().replace(/\s+/g, ' ').trim();
    if (!href || !title) {
      return;
    }

    if (
      href.includes('search.seznam.cz') ||
      href.includes('utm_content=card-similar') ||
      title === 'Lidé také hledají'
    ) {
      return;
    }

    let normalizedKey = href;
    try {
      const parsed = new URL(href);
      parsed.hash = '';
      normalizedKey = `${parsed.origin}${parsed.pathname}${parsed.search}`.toLowerCase();
    } catch {
      // Keep raw href if URL parsing fails
    }

    if (seenUrls.has(normalizedKey)) {
      return;
    }
    seenUrls.add(normalizedKey);

    const container = $(el).closest('article, li, div');
    const rawSnippet = container.text().replace(/\s+/g, ' ').trim();
    const withoutTitle = rawSnippet.startsWith(title)
      ? rawSnippet.slice(title.length).trim()
      : rawSnippet;
    const cleanedSnippet = withoutTitle.replace(/Neobsahuje\s[\s\S]*$/i, '').trim();

    results.push({
      title,
      url: href,
      snippet: cleanedSnippet.slice(0, 260),
    });
  });

  return results;
}

export async function webSearch(query: string, maxResults = 8): Promise<SearchResultItem[]> {
  const provider = getActiveSearchProvider();
  if (provider === 'none') {
    return [];
  }

  const normalizedQuery = query.trim();
  if (!normalizedQuery) {
    return [];
  }

  const apiKey = getApiKey();
  const cacheKey = `search:${provider}:${maxResults}:${normalizedQuery}`;

  return sharedCache.getOrSet<SearchResultItem[]>(cacheKey, async () => {
    try {
      if (provider === 'seznam-free') {
        return await searchViaSeznamFree(normalizedQuery, maxResults);
      }

      if (provider === 'tavily') {
        const data = await fetchJson<TavilyResponse>('https://api.tavily.com/search', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            api_key: apiKey,
            query: normalizedQuery,
            max_results: maxResults,
            search_depth: 'basic',
          }),
        });

        return (data.results ?? [])
          .filter((item): item is { title?: string; url: string; content?: string } => Boolean(item.url))
          .map((item) => ({
            title: item.title?.trim() ?? '',
            url: item.url.trim(),
            snippet: item.content?.trim() ?? '',
          }));
      }

      const data = await fetchJson<SerperResponse>('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': apiKey,
        },
        body: JSON.stringify({
          q: normalizedQuery,
          gl: 'cz',
          hl: 'cs',
          num: maxResults,
        }),
      });

      return (data.organic ?? [])
        .filter((item): item is { title?: string; link: string; snippet?: string } => Boolean(item.link))
        .map((item) => ({
          title: item.title?.trim() ?? '',
          url: item.link.trim(),
          snippet: item.snippet?.trim() ?? '',
        }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[search] Vyhledávání (${provider}) selhalo pro dotaz "${normalizedQuery}": ${message}`);
      return [];
    }
  });
}
