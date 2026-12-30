# `@awesome-os/cap-analytics`

Zero-dependency, **Apache-2.0**, clean-room analytics capability compatible with Matomo's HTTP tracking wire contract (`/matomo.php`).

- **Zero PHP, zero MySQL, zero npm dependencies**
- **6-table `node:sqlite` WAL store** (`sites`, `goals`, `actions`, `visits`, `hits`, `conversions`) instead of Matomo's 27+ MySQL tables
- **Matomo 6.x wire compatibility**: pageviews, custom events (`e_c`, `e_a`, `e_n`, `e_v`), goals/revenue (`idgoal`, `revenue`), bulk `POST /matomo.php` JSON `{ requests: [...] }`, and 1×1 GIF (`send_image=1`) or `204` responses
- **`AIAgents` & `BotTracking` classification**: lightweight User-Agent detection (OpenAI, Anthropic, Perplexity, Google AI, Common Crawl, ByteDance, generic bots) with zero external DB
- **Privacy by design**: cookie-less, daily-salted SHA-256 visitor hashes (no raw IP storage, no cross-day tracking) and strict `DNT: 1` / `dnt=1` / `rec=0` honoring

## Scope & Honest Limitations

This package is a focused, minimal tracking collector and summary store:

- It is **not** a full Matomo replacement — there is no PHP UI, plugin marketplace, multi-user RBAC, scheduled email reports, heatmaps, session recordings, or GeoIP database.
- `src/analytics-core.mts` has zero `node:*` imports and `erasableSyntaxOnly: true`, so it runs in browsers, workers, and Node.
- `src/sqlite-store.mts` uses Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode) and requires Node `>=24`.
- `src/server.mts` defaults to `SqliteAnalyticsStore` (`:memory:` by default, or pass `{ dbPath }` for persistence). A `StoragePort` can still be passed as the first constructor argument for NDJSON-backed storage.
- `src/tracker.mjs` is a tiny (< 1.5 KB) zero-dependency, cookie-less browser beacon client.

## Endpoints (`AnalyticsServer`)

| Method & Path | Description |
| --- | --- |
| `GET /matomo.php` | Matomo beacon collector (`204` or 1×1 GIF with `send_image=1`) |
| `POST /matomo.php` | Single or bulk JSON `{ requests: ["?idsite=1&..."] }` collector |
| `GET /api/stats?idsite=1` | Aggregated KPIs, visits, bounce rate, bots, AI agents, top pages/referrers/events |
| `GET /tracker.mjs` | Cookie-less browser tracker module |
| `GET /` | Minimal live HTML dashboard |

## Usage

```ts
import { AnalyticsServer } from './src/server.mts';

const server = new AnalyticsServer(undefined, {
  dbPath: './analytics.db', // optional; defaults to ':memory:'
  dailySalt: process.env.ANALYTICS_SALT,
});

const { url } = await server.listen(8080);
console.log(`Listening on ${url}`);
```

## Tests

```bash
npm test
# or directly:
node --test tests/*.test.mts
```

## License

Apache-2.0 — see [LICENSE](./LICENSE).
