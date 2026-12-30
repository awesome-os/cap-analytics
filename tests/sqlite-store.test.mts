import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyAiAgent,
  isBotUserAgent,
  parseMatomoQuery,
} from '../src/analytics-core.mts';
import { SqliteAnalyticsStore } from '../src/sqlite-store.mts';

test('SqliteAnalyticsStore collapses Matomo 6.x schema into 6 WAL tables with sessions, AI agents, and bounce rate', async () => {
  const store = new SqliteAnalyticsStore(':memory:', { dailySalt: 'sqlite-test' });
  try {
    store.upsertSite({ id: 1, name: 'Awesome-OS Org', mainUrl: 'https://awesome-os.github.io/' });
    const baseMs = Date.parse('2026-12-30T08:00:00.000Z');

    // Same visitor within 30-min window -> 1 visit, 2 actions (not a bounce)
    await store.record(
      parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=https://awesome-os.github.io/&action_name=Home&urlref=https://github.com/'), {
        userAgent: 'Mozilla/5.0 Chrome/140',
        nowMs: baseMs,
      }),
      '10.0.0.1',
    );
    await store.record(
      parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=https://awesome-os.github.io/infra/&action_name=Infra'), {
        userAgent: 'Mozilla/5.0 Chrome/140',
        nowMs: baseMs + 60_000,
      }),
      '10.0.0.1',
    );
    await store.record(
      parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&idgoal=1&revenue=25'), {
        userAgent: 'Mozilla/5.0 Chrome/140',
        nowMs: baseMs + 120_000,
      }),
      '10.0.0.1',
      { orderId: 'ord-001', items: [{ sku: 'cap-1', qty: 1, price: 25 }] },
    );

    // AI agent visit (single action -> bounce + classified as openai)
    assert.equal(classifyAiAgent('Mozilla/5.0 GPTBot/1.2'), 'openai');
    assert.equal(isBotUserAgent('Mozilla/5.0 ClaudeBot/1.0'), true);
    await store.record(
      parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=https://awesome-os.github.io/engineering/'), {
        userAgent: 'Mozilla/5.0 GPTBot/1.2',
        nowMs: baseMs + 180_000,
      }),
      '20.0.0.2',
    );

    // DNT hit is dropped
    const dnt = await store.record(
      parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=/private&dnt=1'), { nowMs: baseMs }),
      '30.0.0.3',
    );
    assert.equal(dnt.accepted, false);

    const summary = store.summarize('1');
    assert.equal(summary.visits, 2);
    assert.equal(summary.uniqueVisitors, 2);
    assert.equal(summary.totalHits, 4);
    assert.equal(summary.pageviews, 3);
    assert.equal(summary.goals, 1);
    assert.equal(summary.revenue, 25);
    assert.equal(summary.bounceRate, 50);
    assert.equal(summary.bots, 1);
    assert.equal(summary.aiAgents.openai, 1);
    assert.equal(summary.topReferrers[0]?.referrer, 'https://github.com/');
  } finally {
    store.close();
  }
});
