export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body?: string;

  constructor(message: string, status: number, url: string, body?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

export interface FetchTextResult {
  text: string;
  status: number;
  finalUrl: string;
  headers: Headers;
}

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; cz-osint-mcp/1.0)';
const DEFAULT_TIMEOUT_MS = 10000;
const RETRYABLE_STATUS_CODES = new Set([408, 429]);

function getDefaultTimeoutMs(): number {
  const envTimeout = Number(process.env.HTTP_TIMEOUT_MS);
  return Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS;
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status) || (status >= 500 && status <= 599);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithRetry(url: string, options: FetchOptions = {}): Promise<Response> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = getDefaultTimeoutMs(),
    retries = 2,
    retryDelayMs = 400,
  } = options;

  const mergedHeaders: Record<string, string> = {
    'User-Agent': DEFAULT_USER_AGENT,
    ...headers,
  };

  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        headers: mergedHeaders,
        body,
        signal: controller.signal,
        redirect: 'follow',
      });

      clearTimeout(timer);

      if (!isRetryableStatus(response.status) || attempt === retries) {
        return response;
      }

      // Consume response body before retrying so sockets can be reused cleanly
      await response.arrayBuffer().catch(() => undefined);
    } catch (error) {
      clearTimeout(timer);
      lastError = error;

      if (attempt === retries) {
        break;
      }
    }

    const backoffMs = retryDelayMs * Math.pow(2, attempt);
    await sleep(backoffMs);
  }

  if (lastError instanceof Error) {
    if (lastError.name === 'AbortError') {
      throw new Error(`HTTP request timed out after ${timeoutMs} ms for ${url}`);
    }
    throw lastError;
  }

  throw new Error(`HTTP request failed for ${url}`);
}

export async function fetchJson<T>(url: string, options: FetchOptions = {}): Promise<T> {
  const response = await fetchWithRetry(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...options.headers,
    },
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => undefined);
    throw new HttpError(
      `HTTP ${response.status} ${response.statusText} při dotazu na ${url}`,
      response.status,
      url,
      errorBody
    );
  }

  return (await response.json()) as T;
}

export async function fetchText(url: string, options: FetchOptions = {}): Promise<FetchTextResult> {
  const response = await fetchWithRetry(url, options);
  const text = await response.text();

  if (!response.ok) {
    throw new HttpError(
      `HTTP ${response.status} ${response.statusText} při dotazu na ${url}`,
      response.status,
      url,
      text
    );
  }

  return {
    text,
    status: response.status,
    finalUrl: response.url || url,
    headers: response.headers,
  };
}

export function normalizeIco(rawIco: string): string {
  if (typeof rawIco !== 'string') {
    throw new Error('Neplatný formát IČO. Očekává se řetězec obsahující 1 až 8 číslic.');
  }

  const cleaned = rawIco.trim().replace(/[\s-]+/g, '');
  if (!/^\d{1,8}$/.test(cleaned)) {
    throw new Error(`Neplatný formát IČO "${rawIco}". IČO musí obsahovat 1 až 8 číslic.`);
  }

  return cleaned.padStart(8, '0');
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}
