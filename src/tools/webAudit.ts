import * as cheerio from 'cheerio';
import { WebPresenceData } from '../types.js';
import { sharedCache } from '../utils/cache.js';
import { fetchText, FetchTextResult } from '../utils/http.js';
import { isSearchConfigured, webSearch } from '../utils/search.js';

const SKIP_DOMAINS = [
  'firmy.cz',
  'justice.cz',
  'kurzy.cz',
  'penize.cz',
  'detail.cz',
  'ares.gov.cz',
  'hlidacstatu.cz',
  'zivefirmy.cz',
  'najisto.centrum.cz',
  'merk.cz',
  'rejstrik-firem.kurzy.cz',
  'podnikatel.cz',
  'cylex.cz',
  'edb.eu',
  'edb.cz',
  'doporucenefirmy.cz',
  'nejremeslnici.cz',
  'nejstav.cz',
  'finmag.cz',
  'chytryrejstrik.cz',
  'epoptavka.cz',
  'finance.cz',
  'rejstrik.cz',
  'obchodnirejstrik.cz',
  'datove-schranky.info',
  'firmy-net.cz',
  'mapy.cz',
  'mapy.com',
  'wikipedia.org',
  'linkedin.com',
  'facebook.com',
  'instagram.com',
  'youtube.com',
  'x.com',
  'twitter.com',
  'tiktok.com',
];

const SOCIAL_DOMAINS = [
  'linkedin.com',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'github.com',
];

const NOISE_EMAIL_DOMAINS = ['sentry.io', 'wixpress.com', 'example.com'];
const ASSET_EMAIL_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js'];

const COMPANY_DOMAIN_REGEX = /\b([a-z0-9-]+\.(?:cz|com|sk|eu|net|org|io|ai|dev))\b/i;
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_REGEX =
  /(?<!\d)(?:(?:\+|00)\d{1,3}[\s-]?\d{3}[\s-]?\d{3}[\s-]?\d{3}|\d{3}[\s-]\d{3}[\s-]\d{3})(?!\d)/g;
const COPYRIGHT_YEAR_REGEX =
  /(?:©|\(c\)|copyright)\s*(?:©|\(c\))?\s*(?:(\d{4})\s*[-–—,/]\s*)?(\d{4})/gi;

function normalizeDomain(rawDomain: string): string | undefined {
  const trimmed = rawDomain.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return undefined;
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(withProtocol);
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!hostname || !hostname.includes('.') || !/^[a-z0-9.-]+$/.test(hostname)) {
      return undefined;
    }
    return hostname;
  } catch {
    return undefined;
  }
}

function isSkippedDomain(hostname: string): boolean {
  return SKIP_DOMAINS.some((skip) => hostname === skip || hostname.endsWith(`.${skip}`));
}

function isNoiseEmail(email: string): boolean {
  if (ASSET_EMAIL_EXTENSIONS.some((ext) => email.endsWith(ext))) {
    return true;
  }

  const atIndex = email.lastIndexOf('@');
  if (atIndex === -1) {
    return true;
  }

  const domain = email.slice(atIndex + 1);
  return NOISE_EMAIL_DOMAINS.some((noise) => domain === noise || domain.endsWith(`.${noise}`));
}

function detectTechStack(
  html: string,
  $: cheerio.CheerioAPI,
  headers: Headers
): string[] {
  const detected = new Set<string>();
  const htmlLower = html.toLowerCase();

  let generator = '';
  $('meta').each((_, el) => {
    const name = $(el).attr('name')?.trim().toLowerCase();
    if (name === 'generator') {
      const content = $(el).attr('content')?.trim().toLowerCase();
      if (content) {
        generator += ` ${content}`;
      }
    }
  });

  const assetUrlsLower: string[] = [];
  $('script[src]').each((_, el) => {
    const src = $(el).attr('src')?.trim().toLowerCase();
    if (src) {
      assetUrlsLower.push(src);
    }
  });
  $('link[href]').each((_, el) => {
    const href = $(el).attr('href')?.trim().toLowerCase();
    if (href) {
      assetUrlsLower.push(href);
    }
  });

  const serverHeader = (headers.get('server') ?? '').toLowerCase();
  const poweredByHeader = (headers.get('x-powered-by') ?? '').toLowerCase();
  const xGeneratorHeader = (headers.get('x-generator') ?? '').toLowerCase();
  const cfRayHeader = headers.get('cf-ray');
  const vercelIdHeader = headers.get('x-vercel-id');
  const nfRequestIdHeader = headers.get('x-nf-request-id');

  if (
    htmlLower.includes('wp-content') ||
    htmlLower.includes('wp-includes') ||
    generator.includes('wordpress') ||
    xGeneratorHeader.includes('wordpress')
  ) {
    detected.add('WordPress');
  }

  if (htmlLower.includes('woocommerce') || generator.includes('woocommerce')) {
    detected.add('WooCommerce');
  }

  if (
    htmlLower.includes('shoptet') ||
    htmlLower.includes('cdn.myshoptet.com') ||
    generator.includes('shoptet')
  ) {
    detected.add('Shoptet');
  }

  if (
    htmlLower.includes('cdn.shopify.com') ||
    htmlLower.includes('shopify') ||
    generator.includes('shopify')
  ) {
    detected.add('Shopify');
  }

  if (
    htmlLower.includes('wixstatic.com') ||
    htmlLower.includes('wix.com') ||
    generator.includes('wix')
  ) {
    detected.add('Wix');
  }

  if (htmlLower.includes('webnode') || generator.includes('webnode')) {
    detected.add('Webnode');
  }

  if (
    htmlLower.includes('_next/static') ||
    html.includes('__NEXT_DATA__') ||
    poweredByHeader.includes('next.js')
  ) {
    detected.add('Next.js');
  }

  if (htmlLower.includes('/_nuxt/') || html.includes('__NUXT__')) {
    detected.add('Nuxt.js');
  }

  if (
    htmlLower.includes('data-reactroot') ||
    htmlLower.includes('react-dom') ||
    htmlLower.includes('_next')
  ) {
    detected.add('React');
  }

  if (
    htmlLower.includes('data-v-') ||
    html.includes('__VUE__') ||
    assetUrlsLower.some((url) => /(?:^|\/)vue(?:[@.\-/]|$)/.test(url)) ||
    /\bvue(?:\.runtime)?(?:\.global)?(?:\.prod)?(?:\.min)?\.js\b/i.test(html)
  ) {
    detected.add('Vue.js');
  }

  if (htmlLower.includes('ng-version') || htmlLower.includes('app-root')) {
    detected.add('Angular');
  }

  if (
    htmlLower.includes('googletagmanager.com/gtm.js') ||
    /\bGTM-[A-Z0-9]+\b/.test(html)
  ) {
    detected.add('Google Tag Manager');
  }

  if (
    htmlLower.includes('google-analytics.com') ||
    htmlLower.includes('gtag(') ||
    htmlLower.includes('googletagmanager.com/gtag/js') ||
    /['"\s=]G-[A-Z0-9]{6,}\b/.test(html)
  ) {
    detected.add('Google Analytics');
  }

  if (htmlLower.includes('connect.facebook.net') || htmlLower.includes('fbq(')) {
    detected.add('Meta Pixel');
  }

  if (htmlLower.includes('c.seznam.cz') || htmlLower.includes('sklik')) {
    detected.add('Seznam Sklik');
  }

  if (cfRayHeader || serverHeader.includes('cloudflare')) {
    detected.add('Cloudflare');
  }

  if (serverHeader.includes('nginx')) {
    detected.add('Nginx');
  }

  if (serverHeader.includes('apache')) {
    detected.add('Apache');
  }

  if (vercelIdHeader || serverHeader.includes('vercel')) {
    detected.add('Vercel');
  }

  if (serverHeader.includes('netlify') || nfRequestIdHeader) {
    detected.add('Netlify');
  }

  if (
    poweredByHeader.includes('php') ||
    /\.php(?:["'?#\s]|$)/i.test(html)
  ) {
    detected.add('PHP');
  }

  if (poweredByHeader.includes('express')) {
    detected.add('Express');
  }

  return Array.from(detected);
}

function extractEmails($: cheerio.CheerioAPI, html: string): string[] {
  const emails = new Set<string>();

  const addCandidate = (raw: string) => {
    const normalized = raw.trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(normalized)) {
      return;
    }
    if (isNoiseEmail(normalized)) {
      return;
    }
    emails.add(normalized);
  };

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')?.trim();
    if (!href || !href.toLowerCase().startsWith('mailto:')) {
      return;
    }
    const rawAddr = href.slice(7).split('?')[0] ?? '';
    let decoded = rawAddr;
    try {
      decoded = decodeURIComponent(rawAddr);
    } catch {
      // Keep raw value if percent-encoding is malformed
    }
    addCandidate(decoded);
  });

  const sanitizedHtml = html.replace(/\\u003[ce]/gi, ' ');
  const spacedText = sanitizedHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ');

  for (const match of spacedText.matchAll(EMAIL_REGEX)) {
    addCandidate(match[0]);
  }

  for (const match of sanitizedHtml.matchAll(EMAIL_REGEX)) {
    addCandidate(match[0]);
  }

  return Array.from(emails).slice(0, 20);
}

function extractPhones($: cheerio.CheerioAPI, visibleText: string): string[] {
  const phones = new Set<string>();

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')?.trim();
    if (!href || !href.toLowerCase().startsWith('tel:')) {
      return;
    }

    let rawPhone = href.slice(4);
    try {
      rawPhone = decodeURIComponent(rawPhone);
    } catch {
      // Keep raw value if percent-encoding is malformed
    }

    const normalized = rawPhone.replace(/\s+/g, ' ').trim();
    const digitsOnly = normalized.replace(/\D/g, '');
    if (digitsOnly.length >= 9 && digitsOnly.length <= 15) {
      phones.add(normalized);
    }
  });

  for (const match of visibleText.matchAll(PHONE_REGEX)) {
    const normalized = match[0].replace(/\s+/g, ' ').trim();
    if (normalized) {
      phones.add(normalized);
    }
  }

  return Array.from(phones).slice(0, 15);
}

function extractSocialLinks($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const links = new Set<string>();

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')?.trim();
    if (!href || href.startsWith('#')) {
      return;
    }

    const lowerHref = href.toLowerCase();
    if (
      lowerHref.startsWith('mailto:') ||
      lowerHref.startsWith('tel:') ||
      lowerHref.startsWith('javascript:')
    ) {
      return;
    }

    try {
      const parsed = new URL(href, baseUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return;
      }

      const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
      const isSocial = SOCIAL_DOMAINS.some(
        (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
      );
      if (!isSocial) {
        return;
      }

      const pathLower = parsed.pathname.toLowerCase();
      if (
        pathLower.includes('sharer.php') ||
        pathLower.includes('/sharer') ||
        pathLower.includes('/intent/') ||
        pathLower.includes('/dialog/share') ||
        pathLower.includes('/sharearticle') ||
        pathLower === '/share'
      ) {
        return;
      }

      parsed.hash = '';
      links.add(parsed.toString());
    } catch {
      // Ignore malformed URLs
    }
  });

  return Array.from(links).slice(0, 15);
}

function extractLatestCopyrightYear(text: string, currentYear: number): number | undefined {
  let latestYear: number | undefined;

  for (const match of text.matchAll(COPYRIGHT_YEAR_REGEX)) {
    for (const rawYear of [match[1], match[2]]) {
      if (!rawYear) {
        continue;
      }
      const year = Number(rawYear);
      if (year >= 1995 && year <= currentYear + 1) {
        if (latestYear === undefined || year > latestYear) {
          latestYear = year;
        }
      }
    }
  }

  return latestYear;
}

function buildLastUpdatedHint(
  footerText: string,
  visibleText: string,
  headers: Headers
): string | undefined {
  const currentYear = new Date().getFullYear();
  const copyrightYear =
    extractLatestCopyrightYear(footerText, currentYear) ??
    extractLatestCopyrightYear(visibleText, currentYear);

  if (copyrightYear !== undefined) {
    if (copyrightYear < currentYear - 2) {
      return `Patrně zastaralý web (copyright v patičce: ${copyrightYear})`;
    }
    return `Aktuální copyright v patičce: ${copyrightYear}`;
  }

  const lastModified = headers.get('last-modified')?.trim();
  if (lastModified) {
    return `Last-Modified hlavička: ${lastModified}`;
  }

  return undefined;
}

async function resolveTargetDomain(
  companyName: string,
  knownDomain?: string
): Promise<{ domain?: string; searchUsed: boolean }> {
  if (knownDomain && knownDomain.trim().length > 0) {
    const normalized = normalizeDomain(knownDomain);
    if (normalized) {
      return { domain: normalized, searchUsed: false };
    }
  }

  const nameMatch = companyName.match(COMPANY_DOMAIN_REGEX);
  if (nameMatch?.[1]) {
    const extracted = normalizeDomain(nameMatch[1]);
    if (extracted) {
      return { domain: extracted, searchUsed: false };
    }
  }

  const searchConfigured = isSearchConfigured();
  if (searchConfigured && companyName.trim().length > 0) {
    const results = await webSearch(`${companyName.trim()} oficiální web`, 6);
    for (const item of results) {
      const candidate = normalizeDomain(item.url);
      if (candidate && !isSkippedDomain(candidate)) {
        return { domain: candidate, searchUsed: true };
      }
    }
  }

  return { domain: undefined, searchUsed: searchConfigured };
}

async function fetchHomepage(domain: string): Promise<FetchTextResult | undefined> {
  try {
    return await fetchText(`https://${domain}`, { retries: 1 });
  } catch {
    try {
      return await fetchText(`http://${domain}`, { retries: 1 });
    } catch {
      return undefined;
    }
  }
}

export async function auditCompanyWeb(
  companyName: string,
  knownDomain?: string
): Promise<WebPresenceData> {
  const cacheKey = `webAudit:${companyName.trim().toLowerCase()}:${(knownDomain ?? '').trim().toLowerCase()}`;

  return sharedCache.getOrSet<WebPresenceData>(cacheKey, async () => {
    const { domain, searchUsed } = await resolveTargetDomain(companyName, knownDomain);

    if (!domain) {
      return {
        isReachable: false,
        hasSsl: false,
        detectedTechStack: [],
        extractedEmails: [],
        extractedPhones: [],
        socialLinks: [],
        lastUpdatedHint: searchUsed
          ? 'Oficiální doména nebyla ve vyhledávání nalezena'
          : 'Doménu nelze vyhledat bez SEARCH_API_KEY (zadejte knownDomain)',
      };
    }

    const result = await fetchHomepage(domain);
    if (!result) {
      return {
        domain,
        isReachable: false,
        hasSsl: false,
        detectedTechStack: [],
        extractedEmails: [],
        extractedPhones: [],
        socialLinks: [],
      };
    }

    const html = result.text;
    const $ = cheerio.load(html);

    const $visible = cheerio.load(html);
    $visible('script, style, noscript').remove();
    const visibleText = $visible('body').text() || $visible.root().text();
    const footerText = $visible('footer').text();

    const detectedTechStack = detectTechStack(html, $, result.headers);
    const extractedEmails = extractEmails($, html);
    const extractedPhones = extractPhones($, visibleText);
    const socialLinks = extractSocialLinks($, result.finalUrl);
    const lastUpdatedHint = buildLastUpdatedHint(footerText, visibleText, result.headers);

    return {
      domain,
      isReachable: true,
      hasSsl: result.finalUrl.toLowerCase().startsWith('https://'),
      detectedTechStack,
      extractedEmails,
      extractedPhones,
      socialLinks,
      ...(lastUpdatedHint !== undefined ? { lastUpdatedHint } : {}),
    };
  });
}
