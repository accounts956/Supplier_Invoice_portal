// ✅ NEW FILE — keep-alive for Render's free tier (sleeps after ~15 min without inbound traffic).
// Pings this service's own /api/health every 10 minutes while it is running.
// URL comes from KEEP_ALIVE_URL, or Render's automatic RENDER_EXTERNAL_URL. Nothing hardcoded.
const INTERVAL_MS = 10 * 60 * 1000;

function startKeepAlive() {
  const base = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) {
    console.log('[keep-alive] disabled (no KEEP_ALIVE_URL / RENDER_EXTERNAL_URL)');
    return;
  }
  const url = `${base.replace(/\/$/, '')}/api/health`;

  const ping = () =>
    fetch(url, { signal: AbortSignal.timeout(30000) })
      .then((r) => console.log('[keep-alive] ping', r.status))
      .catch((e) => console.warn('[keep-alive] ping failed:', e.message));

  setInterval(ping, INTERVAL_MS).unref();
  console.log('[keep-alive] started, pinging', url, 'every 10 min');
}

module.exports = startKeepAlive;
