/**
 * @file capabilities/cap-analytics/src/server.mts
 * @description Zero-dependency `node:http` Matomo-wire-compatible collector &
 * live analytics dashboard server.
 *
 * Endpoints:
 *   - `GET  /matomo.php`  — Matomo beacon endpoint (`204` or 1x1 GIF)
 *   - `GET  /api/stats`   — Aggregated KPIs & breakdowns JSON
 *   - `GET  /tracker.mjs` — Cookie-less browser tracker
 *   - `GET  /`            — Live `--osm-*` dashboard
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  createAnalyticsStore,
  parseMatomoQuery,
  type StoragePort,
} from './analytics-core.mts';
import { SqliteAnalyticsStore } from './sqlite-store.mts';

const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

const here = dirname(fileURLToPath(import.meta.url));

function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Awesome-OS Analytics (Matomo-wire, Zero-PHP)</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0b0e14; color: #e6edf6; font: 14px/1.5 system-ui, sans-serif; padding: 24px; }
  h1 { font-size: 18px; margin-bottom: 4px; }
  .sub { font: 12px ui-monospace, monospace; color: #8b9bb5; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: #161d2e; border: 1px solid #243047; border-radius: 10px; padding: 14px; }
  .val { font: 700 24px ui-monospace, monospace; color: #38bdf8; }
  .lbl { font: 11px ui-monospace, monospace; color: #8b9bb5; text-transform: uppercase; }
  pre { background: #070a10; border: 1px solid #243047; border-radius: 8px; padding: 14px; font: 12px/1.5 ui-monospace, monospace; color: #93c5fd; overflow: auto; }
</style>
</head>
<body>
<h1>awesome-os / cap-analytics <span style="color:#38bdf8">// Matomo-wire</span></h1>
<div class="sub">Zero PHP · Zero MySQL · Zero cookies · Daily-salted SHA-256 · Honors DNT</div>
<div class="grid" id="kpis"></div>
<pre id="raw">Loading...</pre>
<script type="module">
  const data = await fetch('/api/stats?idsite=1').then((r) => r.json());
  document.getElementById('kpis').innerHTML = [
    ['Total Hits', data.totalHits],
    ['Unique Visitors', data.uniqueVisitors],
    ['Pageviews', data.pageviews],
    ['Events', data.events],
    ['Goals', data.goals],
  ].map(([l, v]) => '<div class="card"><div class="val">' + v + '</div><div class="lbl">' + l + '</div></div>').join('');
  document.getElementById('raw').textContent = JSON.stringify(data, null, 2);
</script>
</body>
</html>`;
}

export interface AnalyticsServerOptions {
  readonly dailySalt?: string;
  readonly dbPath?: string;
}

export class AnalyticsServer {
  readonly store: SqliteAnalyticsStore | ReturnType<typeof createAnalyticsStore>;
  readonly #server: http.Server;

  constructor(storage?: StoragePort, options: AnalyticsServerOptions = {}) {
    this.store = storage
      ? createAnalyticsStore(storage, options)
      : new SqliteAnalyticsStore(options.dbPath ?? ':memory:', { dailySalt: options.dailySalt });
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res);
    });
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<{ url: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, host, () => resolve());
    });
    const addr = this.#server.address() as AddressInfo;
    return { url: `http://${host}:${addr.port}`, port: addr.port };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    if (this.store instanceof SqliteAnalyticsStore) {
      this.store.close();
    }
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml());
      return;
    }

    if (req.method === 'GET' && u.pathname === '/tracker.mjs') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(readFileSync(join(here, 'tracker.mjs'), 'utf8'));
      return;
    }

    if ((req.method === 'GET' || req.method === 'POST') && u.pathname === '/matomo.php') {
      const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '0.0.0.0');
      const dntHeader = req.headers.dnt === '1';
      const defaultUa = req.headers['user-agent'] ?? '';
      const defaultLang = req.headers['accept-language']?.split(',')[0] ?? '';

      let handledBulk = false;
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyText = Buffer.concat(chunks).toString('utf8').trim();
        if (bodyText.startsWith('{')) {
          try {
            const parsed = JSON.parse(bodyText) as { requests?: unknown[] };
            if (Array.isArray(parsed.requests)) {
              handledBulk = true;
              for (const entry of parsed.requests) {
                if (typeof entry !== 'string') continue;
                const qs = entry.startsWith('?') ? entry.slice(1) : entry;
                const hit = parseMatomoQuery(new URLSearchParams(qs), {
                  userAgent: defaultUa,
                  lang: defaultLang,
                  dntHeader,
                });
                await this.store.record(hit, ip);
              }
            }
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid bulk JSON body' }));
            return;
          }
        }
      }

      if (!handledBulk) {
        const hit = parseMatomoQuery(u.searchParams, {
          userAgent: defaultUa,
          lang: defaultLang,
          dntHeader,
        });
        await this.store.record(hit, ip);
      }

      if (u.searchParams.get('send_image') === '1') {
        res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
        res.end(TRANSPARENT_GIF);
      } else {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      }
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/stats') {
      const siteId = u.searchParams.get('idsite') ?? '1';
      const summary = await this.store.summarize(siteId);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(summary));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }
}
