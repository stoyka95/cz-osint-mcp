import { SearchResultItem } from '../types.js';
import { sharedCache } from './cache.js';
import { fetchJson } from './http.js';

type SearchProvider = 'serper' | 'tavily';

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

function resolveProvider(apiKey: string): SearchProvider {
  const configured = process.env.SEARCH_PROVIDER?.trim().toLowerCase();
  if (configured === 'tavily') {
    return 'tavily';
  }
  if (configured === 'serper') {
    return 'serper';
  }
  return apiKey.startsWith('tvly-') ? 'tavily' : 'serper';
}

export function isSearchConfigured(): boolean {
  return getApiKey().length > 0;
}

export async function webSearch(query: string, maxResults = 8): Promise<SearchResultItem[]> {
  const apiKey = getApiKey();
  if (!apiKey) {
    return [];
  }

  const normalizedQuery = query.trim();
  if (!normalizedQuery) {
    return [];
  }

  const provider = resolveProvider(apiKey);
  const cacheKey = `search:${provider}:${maxResults}:${normalizedQuery}`;

  return sharedCache.getOrSet<SearchResultItem[]>(cacheKey, async () => {
    try {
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
