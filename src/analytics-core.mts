/**
 * @file capabilities/cap-analytics/src/analytics-core.mts
 * @description Clean-room, zero-dependency, Apache-2.0 analytics core inspired
 * by Matomo's open HTTP tracking wire contract (`matomo.php` query params).
 *
 * ZERO PHP, ZERO MySQL, ZERO GPL code copied, ZERO `node:*` imports,
 * `erasableSyntaxOnly: true`. Runs identically in browsers, workers, and Node.
 */

export interface StoragePort {
  readonly scheme: string;
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<string>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
}

export function createMemoryStoragePort(): StoragePort {
  const map = new Map<string, Uint8Array>();
  return {
    scheme: 'mem',
    async get(key) {
      return map.get(key) ?? null;
    },
    async put(key, bytes) {
      map.set(key, new Uint8Array(bytes));
      return key;
    },
    async has(key) {
      return map.has(key);
    },
    async delete(key) {
      return map.delete(key);
    },
    async list(prefix = '') {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

export type AnalyticsEventKind = 'pageview' | 'event' | 'goal';

export interface ParsedMatomoHit {
  readonly siteId: string;
  readonly rec: boolean;
  readonly dnt: boolean;
  readonly kind: AnalyticsEventKind;
  readonly url: string;
  readonly path: string;
  readonly actionName: string;
  readonly referrer: string | null;
  readonly eventCategory?: string;
  readonly eventAction?: string;
  readonly eventName?: string;
  readonly eventValue?: number;
  readonly goalId?: string;
  readonly revenue?: number;
  readonly resolution?: string;
  readonly lang?: string;
  readonly userAgent: string;
  readonly timestampMs: number;
}

export interface StoredAnalyticsHit {
  readonly siteId: string;
  readonly visitorHash: string;
  readonly kind: AnalyticsEventKind;
  readonly path: string;
  readonly actionName: string;
  readonly referrer: string | null;
  readonly eventKey: string | null;
  readonly eventValue: number | null;
  readonly goalId: string | null;
  readonly revenue: number;
  readonly device: 'desktop' | 'mobile' | 'tablet' | 'bot';
  readonly timestampMs: number;
}

export interface AnalyticsSummary {
  readonly siteId: string;
  readonly totalHits: number;
  readonly uniqueVisitors: number;
  readonly pageviews: number;
  readonly events: number;
  readonly goals: number;
  readonly revenue: number;
  readonly topPages: readonly { readonly path: string; readonly count: number }[];
  readonly topReferrers: readonly { readonly referrer: string; readonly count: number }[];
  readonly topEvents: readonly { readonly event: string; readonly count: number }[];
  readonly devices: Readonly<Record<'desktop' | 'mobile' | 'tablet' | 'bot', number>>;
}

function safePath(rawUrl: string): string {
  if (!rawUrl) return '/';
  try {
    const u = new URL(rawUrl, 'https://awesome-os.local');
    return u.pathname || '/';
  } catch {
    return rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  }
}

export function classifyDevice(ua: string): 'desktop' | 'mobile' | 'tablet' | 'bot' {
  const s = (ua || '').toLowerCase();
  if (/bot|crawl|spider|slurp|headless/.test(s)) return 'bot';
  if (/ipad|tablet/.test(s)) return 'tablet';
  if (/mobi|iphone|android/.test(s)) return 'mobile';
  return 'desktop';
}

/** Matomo 6.x `AIAgents` classification (zero external DB). */
export function classifyAiAgent(ua: string): string | null {
  const s = (ua || '').toLowerCase();
  if (s.includes('gptbot') || s.includes('chatgpt-user') || s.includes('oai-searchbot')) return 'openai';
  if (s.includes('claudebot') || s.includes('claude-web') || s.includes('anthropic')) return 'anthropic';
  if (s.includes('perplexitybot')) return 'perplexity';
  if (s.includes('google-extended') || s.includes('gemini')) return 'google-ai';
  if (s.includes('ccbot')) return 'common-crawl';
  if (s.includes('bytespider')) return 'bytedance';
  return null;
}

/** Matomo 6.x `BotTracking` flag. */
export function isBotUserAgent(ua: string): boolean {
  return classifyDevice(ua) === 'bot' || classifyAiAgent(ua) !== null;
}

/**
 * Parses standard Matomo `matomo.php` query parameters into a normalized hit.
 */
export function parseMatomoQuery(
  params: URLSearchParams,
  meta: { userAgent?: string; lang?: string; dntHeader?: boolean; nowMs?: number } = {},
): ParsedMatomoHit {
  const siteId = (params.get('idsite') ?? '1').trim() || '1';
  const rec = params.get('rec') !== '0';
  const dnt = params.get('dnt') === '1' || meta.dntHeader === true;
  const rawUrl = params.get('url') ?? '';
  const actionName = params.get('action_name') ?? '';
  const referrerRaw = params.get('urlref');
  const referrer = referrerRaw && referrerRaw.trim() ? referrerRaw.trim() : null;
  const eC = params.get('e_c');
  const eA = params.get('e_a');
  const eN = params.get('e_n');
  const eVRaw = params.get('e_v');
  const goalId = params.get('idgoal');
  const revRaw = params.get('revenue');

  let kind: AnalyticsEventKind = 'pageview';
  if (goalId) kind = 'goal';
  else if (eC || eA) kind = 'event';

  const eventValue = eVRaw !== null && eVRaw !== '' && Number.isFinite(Number(eVRaw)) ? Number(eVRaw) : undefined;
  const revenue = revRaw !== null && revRaw !== '' && Number.isFinite(Number(revRaw)) ? Number(revRaw) : undefined;

  return {
    siteId,
    rec,
    dnt,
    kind,
    url: rawUrl,
    path: safePath(rawUrl),
    actionName,
    referrer,
    ...(eC ? { eventCategory: eC } : {}),
    ...(eA ? { eventAction: eA } : {}),
    ...(eN ? { eventName: eN } : {}),
    ...(eventValue !== undefined ? { eventValue } : {}),
    ...(goalId ? { goalId } : {}),
    ...(revenue !== undefined ? { revenue } : {}),
    ...(params.get('res') ? { resolution: params.get('res')! } : {}),
    ...(params.get('lang') ?? meta.lang ? { lang: (params.get('lang') ?? meta.lang)! } : {}),
    userAgent: params.get('ua') ?? meta.userAgent ?? '',
    timestampMs: meta.nowMs ?? Date.now(),
  };
}

/**
 * Computes a cookie-less, daily-salted SHA-256 visitor hash so raw IPs are
 * never stored and cross-day tracking is impossible by design.
 */
export async function computeVisitorHash(input: {
  salt: string;
  siteId: string;
  ip: string;
  userAgent: string;
  lang?: string;
  dayIso: string;
}): Promise<string> {
  const payload = [
    input.salt,
    input.siteId,
    input.ip,
    input.userAgent,
    input.lang ?? '',
    input.dayIso,
  ].join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest).subarray(0, 8), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

function rankMap(map: Map<string, number>, limit = 10): Array<{ key: string; count: number }> {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

export function createAnalyticsStore(
  storage: StoragePort = createMemoryStoragePort(),
  options: { dailySalt?: string } = {},
) {
  const salt = options.dailySalt ?? 'awesome-os-default-daily-salt';
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const hitsKey = (siteId: string) => `analytics/${siteId}/hits.ndjson`;

  async function readHits(siteId: string): Promise<StoredAnalyticsHit[]> {
    const raw = await storage.get(hitsKey(siteId));
    if (!raw) return [];
    const text = dec.decode(raw).trim();
    if (!text) return [];
    return text.split('\n').map((line) => JSON.parse(line) as StoredAnalyticsHit);
  }

  return {
    async record(
      hit: ParsedMatomoHit,
      ip = '0.0.0.0',
    ): Promise<{ accepted: boolean; reason?: string; stored?: StoredAnalyticsHit }> {
      if (!hit.rec) return { accepted: false, reason: 'rec=0' };
      if (hit.dnt) return { accepted: false, reason: 'dnt=1' };

      const dayIso = new Date(hit.timestampMs).toISOString().slice(0, 10);
      const visitorHash = await computeVisitorHash({
        salt,
        siteId: hit.siteId,
        ip,
        userAgent: hit.userAgent,
        lang: hit.lang,
        dayIso,
      });
      const eventKey =
        hit.kind === 'event'
          ? [hit.eventCategory ?? 'default', hit.eventAction ?? 'action', hit.eventName ?? '']
              .filter(Boolean)
              .join(' / ')
          : null;

      const stored: StoredAnalyticsHit = {
        siteId: hit.siteId,
        visitorHash,
        kind: hit.kind,
        path: hit.path,
        actionName: hit.actionName,
        referrer: hit.referrer,
        eventKey,
        eventValue: hit.eventValue ?? null,
        goalId: hit.goalId ?? null,
        revenue: hit.revenue ?? 0,
        device: classifyDevice(hit.userAgent),
        timestampMs: hit.timestampMs,
      };

      const prev = await storage.get(hitsKey(hit.siteId));
      const line = `${JSON.stringify(stored)}\n`;
      const prevText = prev ? dec.decode(prev) : '';
      await storage.put(hitsKey(hit.siteId), enc.encode(prevText + line));
      return { accepted: true, stored };
    },

    async summarize(siteId = '1'): Promise<AnalyticsSummary> {
      const hits = await readHits(siteId);
      const visitors = new Set<string>();
      const pages = new Map<string, number>();
      const refs = new Map<string, number>();
      const events = new Map<string, number>();
      const devices: Record<'desktop' | 'mobile' | 'tablet' | 'bot', number> = {
        desktop: 0,
        mobile: 0,
        tablet: 0,
        bot: 0,
      };

      let pageviews = 0;
      let eventCount = 0;
      let goals = 0;
      let revenue = 0;

      for (const h of hits) {
        visitors.add(h.visitorHash);
        devices[h.device] += 1;
        if (h.kind === 'pageview') {
          pageviews += 1;
          pages.set(h.path, (pages.get(h.path) ?? 0) + 1);
        } else if (h.kind === 'event') {
          eventCount += 1;
          if (h.eventKey) events.set(h.eventKey, (events.get(h.eventKey) ?? 0) + 1);
        } else if (h.kind === 'goal') {
          goals += 1;
          revenue += h.revenue;
        }
        if (h.referrer) refs.set(h.referrer, (refs.get(h.referrer) ?? 0) + 1);
      }

      return {
        siteId,
        totalHits: hits.length,
        uniqueVisitors: visitors.size,
        pageviews,
        events: eventCount,
        goals,
        revenue,
        topPages: rankMap(pages).map((x) => ({ path: x.key, count: x.count })),
        topReferrers: rankMap(refs).map((x) => ({ referrer: x.key, count: x.count })),
        topEvents: rankMap(events).map((x) => ({ event: x.key, count: x.count })),
        devices,
      };
    },
  };
}
