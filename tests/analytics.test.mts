import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyDevice,
  createAnalyticsStore,
  parseMatomoQuery,
} from '../src/analytics-core.mts';
import { AnalyticsServer } from '../src/server.mts';

test('parseMatomoQuery handles pageviews, events, goals, and DNT', () => {
  const pv = parseMatomoQuery(
    new URLSearchParams('idsite=1&rec=1&url=https://awesome-os.github.io/infra/&action_name=Infra&urlref=https://github.com/'),
  );
  assert.equal(pv.kind, 'pageview');
  assert.equal(pv.path, '/infra/');
  assert.equal(pv.referrer, 'https://github.com/');

  const ev = parseMatomoQuery(
    new URLSearchParams('idsite=1&rec=1&e_c=ui&e_a=click&e_n=launch&e_v=3'),
  );
  assert.equal(ev.kind, 'event');
  assert.equal(ev.eventCategory, 'ui');
  assert.equal(ev.eventValue, 3);

  const goal = parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&idgoal=2&revenue=49'));
  assert.equal(goal.kind, 'goal');
  assert.equal(goal.goalId, '2');
  assert.equal(goal.revenue, 49);

  assert.equal(classifyDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)'), 'mobile');
  assert.equal(classifyDevice('Googlebot/2.1'), 'bot');
});

test('createAnalyticsStore enforces DNT, hashes visitors daily, and aggregates KPIs', async () => {
  const store = createAnalyticsStore(undefined, { dailySalt: 'test-salt' });
  const nowMs = Date.parse('2026-12-30T08:00:00.000Z');

  const dntHit = parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=/secret&dnt=1'), { nowMs });
  assert.equal((await store.record(dntHit, '1.2.3.4')).accepted, false);

  await store.record(parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=/home'), { userAgent: 'Chrome', nowMs }), '1.2.3.4');
  await store.record(parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&url=/docs'), { userAgent: 'Chrome', nowMs }), '1.2.3.4');
  await store.record(parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&e_c=cli&e_a=probe'), { userAgent: 'iPhone', nowMs }), '5.6.7.8');
  await store.record(parseMatomoQuery(new URLSearchParams('idsite=1&rec=1&idgoal=1&revenue=10'), { userAgent: 'Chrome', nowMs }), '1.2.3.4');

  const summary = await store.summarize('1');
  assert.equal(summary.totalHits, 4);
  assert.equal(summary.uniqueVisitors, 2);
  assert.equal(summary.pageviews, 2);
  assert.equal(summary.events, 1);
  assert.equal(summary.goals, 1);
  assert.equal(summary.revenue, 10);
  assert.equal(summary.devices.desktop, 3);
  assert.equal(summary.devices.mobile, 1);
});

test('AnalyticsServer serves Matomo-compatible /matomo.php, /tracker.mjs, dashboard, and /api/stats', async () => {
  const srv = new AnalyticsServer(undefined, { dailySalt: 'srv-salt' });
  const { url } = await srv.listen(0);
  try {
    const html = await fetch(`${url}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /cap-analytics/);

    const tracker = await fetch(`${url}/tracker.mjs`);
    assert.equal(tracker.status, 200);
    assert.match(await tracker.text(), /createTracker/);

    const r1 = await fetch(`${url}/matomo.php?idsite=1&rec=1&url=https://awesome-os.github.io/&action_name=Home`);
    assert.equal(r1.status, 204);

    const r2 = await fetch(`${url}/matomo.php?idsite=1&rec=1&e_c=nav&e_a=open&send_image=1`);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('content-type'), 'image/gif');

    const r3 = await fetch(`${url}/matomo.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [
          '?idsite=1&rec=1&url=https://awesome-os.github.io/bulk-1',
          '?idsite=1&rec=1&e_c=bulk&e_a=send',
        ],
      }),
    });
    assert.equal(r3.status, 204);

    const stats = (await (await fetch(`${url}/api/stats?idsite=1`)).json()) as {
      totalHits: number;
      pageviews: number;
      events: number;
    };
    assert.equal(stats.totalHits, 4);
    assert.equal(stats.pageviews, 2);
    assert.equal(stats.events, 2);
  } finally {
    await srv.close();
  }
});
