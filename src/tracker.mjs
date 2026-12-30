/**
 * @file capabilities/cap-analytics/src/tracker.mjs
 * @description Tiny (< 1.5 KB) zero-dependency, cookie-less browser tracker
 * emitting Matomo-compatible `/matomo.php` beacons. Honors Do-Not-Track.
 */
export function createTracker({ endpoint = '/matomo.php', siteId = '1' } = {}) {
  function send(extra = {}) {
    if (typeof navigator !== 'undefined' && navigator.doNotTrack === '1') return false;
    const params = new URLSearchParams({
      idsite: String(siteId),
      rec: '1',
      url: typeof location !== 'undefined' ? location.href : '/',
      action_name: typeof document !== 'undefined' ? document.title : '',
      urlref: typeof document !== 'undefined' ? document.referrer : '',
      res: typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : '',
      lang: typeof navigator !== 'undefined' ? navigator.language : '',
      ...extra,
    });
    const target = `${endpoint}?${params.toString()}`;
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      return navigator.sendBeacon(target);
    }
    if (typeof fetch === 'function') {
      void fetch(target, { method: 'GET', keepalive: true });
      return true;
    }
    return false;
  }

  return {
    trackPageView: (title) => send(title ? { action_name: title } : {}),
    trackEvent: (category, action, name = '', value) =>
      send({
        e_c: category,
        e_a: action,
        ...(name ? { e_n: name } : {}),
        ...(value !== undefined ? { e_v: String(value) } : {}),
      }),
    trackGoal: (goalId, revenue) =>
      send({
        idgoal: String(goalId),
        ...(revenue !== undefined ? { revenue: String(revenue) } : {}),
      }),
  };
}
