/**
 * @file capabilities/cap-analytics/src/sqlite-store.mts
 * @description Zero-dependency SQLite analytics store (`node:sqlite` `DatabaseSync`,
 * WAL mode) collapsing Matomo `6.x-dev`'s 27+ MySQL tables into 6 clean tables:
 *   - `sites`
 *   - `goals`
 *   - `actions`      (deduped URL / title / event string dictionary)
 *   - `visits`       (30-min session window, daily-salted hash, AI/bot flags)
 *   - `hits`         (pageviews, events, timing/perf, custom dimensions)
 *   - `conversions`  (goals & ecommerce orders with JSON items)
 *
 * ZERO PHP, ZERO MySQL, ZERO npm dependencies, `erasableSyntaxOnly: true`.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  classifyAiAgent,
  classifyDevice,
  computeVisitorHash,
  isBotUserAgent,
  type AnalyticsSummary,
  type ParsedMatomoHit,
} from './analytics-core.mts';

const SESSION_WINDOW_MS = 30 * 60 * 1000;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Default Site',
  main_url TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  currency TEXT NOT NULL DEFAULT 'USD',
  config_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS goals (
  site_id INTEGER NOT NULL,
  id INTEGER NOT NULL,
  name TEXT NOT NULL,
  match_attr TEXT NOT NULL DEFAULT 'manually',
  pattern TEXT NOT NULL DEFAULT '',
  pattern_type TEXT NOT NULL DEFAULT 'exact',
  revenue REAL NOT NULL DEFAULT 0,
  allow_multiple INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, id)
);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  value TEXT NOT NULL,
  UNIQUE (type, value)
);

CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  visitor_hash TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_action_at INTEGER NOT NULL,
  referrer TEXT,
  device TEXT NOT NULL,
  res TEXT,
  lang TEXT,
  is_bot INTEGER NOT NULL DEFAULT 0,
  ai_agent TEXT,
  action_count INTEGER NOT NULL DEFAULT 0,
  dims_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_visits_lookup
  ON visits (site_id, visitor_hash, last_action_at DESC);

CREATE TABLE IF NOT EXISTS hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  visit_id INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  action_id INTEGER REFERENCES actions(id),
  name_id INTEGER REFERENCES actions(id),
  event_cat TEXT,
  event_act TEXT,
  event_name TEXT,
  value REAL,
  perf_ms REAL,
  dims_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_hits_site_ts ON hits (site_id, ts DESC);

CREATE TABLE IF NOT EXISTS conversions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id INTEGER NOT NULL,
  visit_id INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL,
  order_id TEXT,
  ts INTEGER NOT NULL,
  revenue REAL NOT NULL DEFAULT 0,
  items_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_conversions_site_ts ON conversions (site_id, ts DESC);
`;

export interface SqliteAnalyticsSummary extends AnalyticsSummary {
  readonly visits: number;
  readonly bounceRate: number;
  readonly bots: number;
  readonly aiAgents: Readonly<Record<string, number>>;
}

export class SqliteAnalyticsStore {
  readonly db: DatabaseSync;
  readonly #salt: string;

  constructor(filename = ':memory:', options: { dailySalt?: string } = {}) {
    this.db = new DatabaseSync(filename);
    this.db.exec(SCHEMA_SQL);
    this.#salt = options.dailySalt ?? 'awesome-os-default-daily-salt';
  }

  upsertSite(site: { id: number; name: string; mainUrl?: string; timezone?: string; currency?: string }): void {
    this.db
      .prepare(
        `INSERT INTO sites (id, name, main_url, timezone, currency)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, main_url=excluded.main_url, timezone=excluded.timezone, currency=excluded.currency`,
      )
      .run(site.id, site.name, site.mainUrl ?? '', site.timezone ?? 'UTC', site.currency ?? 'USD');
  }

  #internAction(type: string, value: string): number | null {
    if (!value) return null;
    this.db.prepare('INSERT OR IGNORE INTO actions (type, value) VALUES (?, ?)').run(type, value);
    const row = this.db
      .prepare('SELECT id FROM actions WHERE type = ? AND value = ?')
      .get(type, value) as { id: number } | undefined;
    return row ? row.id : null;
  }

  async record(
    hit: ParsedMatomoHit,
    ip = '0.0.0.0',
    extra: { orderId?: string; items?: readonly unknown[]; perfMs?: number; dims?: Record<string, string> } = {},
  ): Promise<{ accepted: boolean; reason?: string; visitId?: number; hitId?: number }> {
    if (!hit.rec) return { accepted: false, reason: 'rec=0' };
    if (hit.dnt) return { accepted: false, reason: 'dnt=1' };

    const siteIdNum = Number.parseInt(hit.siteId, 10) || 1;
    const dayIso = new Date(hit.timestampMs).toISOString().slice(0, 10);
    const visitorHash = await computeVisitorHash({
      salt: this.#salt,
      siteId: hit.siteId,
      ip,
      userAgent: hit.userAgent,
      lang: hit.lang,
      dayIso,
    });

    const aiAgent = classifyAiAgent(hit.userAgent);
    const isBot = isBotUserAgent(hit.userAgent) ? 1 : 0;
    const device = classifyDevice(hit.userAgent);
    const dimsJson = JSON.stringify(extra.dims ?? {});

    // Reuse active visit within 30-min sliding window, else start a new one.
    const cutoff = hit.timestampMs - SESSION_WINDOW_MS;
    const existingVisit = this.db
      .prepare(
        `SELECT id FROM visits
         WHERE site_id = ? AND visitor_hash = ? AND last_action_at >= ?
         ORDER BY last_action_at DESC LIMIT 1`,
      )
      .get(siteIdNum, visitorHash, cutoff) as { id: number } | undefined;

    let visitId: number;
    if (existingVisit) {
      visitId = existingVisit.id;
      this.db
        .prepare('UPDATE visits SET last_action_at = ?, action_count = action_count + 1 WHERE id = ?')
        .run(hit.timestampMs, visitId);
    } else {
      const res = this.db
        .prepare(
          `INSERT INTO visits (site_id, visitor_hash, started_at, last_action_at, referrer, device, res, lang, is_bot, ai_agent, action_count, dims_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          siteIdNum,
          visitorHash,
          hit.timestampMs,
          hit.timestampMs,
          hit.referrer,
          device,
          hit.resolution ?? null,
          hit.lang ?? null,
          isBot,
          aiAgent,
          dimsJson,
        );
      visitId = Number(res.lastInsertRowid);
    }

    const actionId = this.#internAction('url', hit.path);
    const nameId = this.#internAction('title', hit.actionName);

    const hitRes = this.db
      .prepare(
        `INSERT INTO hits (site_id, visit_id, ts, kind, action_id, name_id, event_cat, event_act, event_name, value, perf_ms, dims_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        siteIdNum,
        visitId,
        hit.timestampMs,
        hit.kind,
        actionId,
        nameId,
        hit.eventCategory ?? null,
        hit.eventAction ?? null,
        hit.eventName ?? null,
        hit.eventValue ?? null,
        extra.perfMs ?? null,
        dimsJson,
      );

    if (hit.kind === 'goal') {
      this.db
        .prepare(
          `INSERT INTO conversions (site_id, visit_id, goal_id, order_id, ts, revenue, items_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          siteIdNum,
          visitId,
          hit.goalId ?? '0',
          extra.orderId ?? null,
          hit.timestampMs,
          hit.revenue ?? 0,
          JSON.stringify(extra.items ?? []),
        );
    }

    return { accepted: true, visitId, hitId: Number(hitRes.lastInsertRowid) };
  }

  summarize(siteId = '1'): SqliteAnalyticsSummary {
    const siteIdNum = Number.parseInt(siteId, 10) || 1;
    const visitStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS visits,
           COUNT(DISTINCT visitor_hash) AS unique_visitors,
           SUM(CASE WHEN action_count <= 1 THEN 1 ELSE 0 END) AS bounces,
           SUM(CASE WHEN is_bot = 1 THEN 1 ELSE 0 END) AS bots
         FROM visits WHERE site_id = ?`,
      )
      .get(siteIdNum) as {
      visits: number;
      unique_visitors: number;
      bounces: number | null;
      bots: number | null;
    };

    const hitStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_hits,
           SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
           SUM(CASE WHEN kind = 'event' THEN 1 ELSE 0 END) AS events
         FROM hits WHERE site_id = ?`,
      )
      .get(siteIdNum) as { total_hits: number; pageviews: number | null; events: number | null };

    const convStats = this.db
      .prepare(
        `SELECT COUNT(*) AS goals, COALESCE(SUM(revenue), 0) AS revenue
         FROM conversions WHERE site_id = ?`,
      )
      .get(siteIdNum) as { goals: number; revenue: number };

    const topPages = this.db
      .prepare(
        `SELECT a.value AS path, COUNT(*) AS count
         FROM hits h JOIN actions a ON a.id = h.action_id
         WHERE h.site_id = ? AND h.kind = 'pageview'
         GROUP BY a.value ORDER BY count DESC, path ASC LIMIT 10`,
      )
      .all(siteIdNum) as Array<{ path: string; count: number }>;

    const topReferrers = this.db
      .prepare(
        `SELECT referrer, COUNT(*) AS count
         FROM visits WHERE site_id = ? AND referrer IS NOT NULL
         GROUP BY referrer ORDER BY count DESC, referrer ASC LIMIT 10`,
      )
      .all(siteIdNum) as Array<{ referrer: string; count: number }>;

    const topEvents = this.db
      .prepare(
        `SELECT
           COALESCE(event_cat, 'default') || ' / ' || COALESCE(event_act, 'action') ||
             CASE WHEN event_name IS NOT NULL AND event_name != '' THEN ' / ' || event_name ELSE '' END AS event,
           COUNT(*) AS count
         FROM hits WHERE site_id = ? AND kind = 'event'
         GROUP BY event ORDER BY count DESC, event ASC LIMIT 10`,
      )
      .all(siteIdNum) as Array<{ event: string; count: number }>;

    const deviceRows = this.db
      .prepare('SELECT device, COUNT(*) AS count FROM visits WHERE site_id = ? GROUP BY device')
      .all(siteIdNum) as Array<{ device: 'desktop' | 'mobile' | 'tablet' | 'bot'; count: number }>;
    const devices: Record<'desktop' | 'mobile' | 'tablet' | 'bot', number> = {
      desktop: 0,
      mobile: 0,
      tablet: 0,
      bot: 0,
    };
    for (const r of deviceRows) devices[r.device] = r.count;

    const aiRows = this.db
      .prepare(
        'SELECT ai_agent, COUNT(*) AS count FROM visits WHERE site_id = ? AND ai_agent IS NOT NULL GROUP BY ai_agent',
      )
      .all(siteIdNum) as Array<{ ai_agent: string; count: number }>;
    const aiAgents: Record<string, number> = {};
    for (const r of aiRows) aiAgents[r.ai_agent] = r.count;

    const visits = visitStats.visits ?? 0;
    const bounces = visitStats.bounces ?? 0;

    return {
      siteId,
      totalHits: hitStats.total_hits ?? 0,
      uniqueVisitors: visitStats.unique_visitors ?? 0,
      pageviews: hitStats.pageviews ?? 0,
      events: hitStats.events ?? 0,
      goals: convStats.goals ?? 0,
      revenue: convStats.revenue ?? 0,
      visits,
      bounceRate: visits > 0 ? Math.round((bounces / visits) * 1000) / 10 : 0,
      bots: visitStats.bots ?? 0,
      aiAgents,
      topPages,
      topReferrers,
      topEvents,
      devices,
    };
  }

  close(): void {
    this.db.close();
  }
}
