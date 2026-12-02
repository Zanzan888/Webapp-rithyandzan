// Optional VirusTotal hash-lookup scanning (free API: 4 req/min, 500/day).
// Files are quarantined until they have a scan result or the admin confirms a
// local AV scan (status: published only after 'clean' or manual confirmation).

export async function vtHashLookup(cfg, sha256Hex) {
  const res = await fetch(`https://www.virustotal.com/api/v3/files/${sha256Hex}`, {
    headers: { 'x-apikey': cfg.VT_API_KEY },
  });
  if (res.status === 404) {
    return { state: 'unknown', stats: null, note: 'Hash not yet known to VirusTotal — perform a local AV scan or upload the file manually at virustotal.com.' };
  }
  if (res.status === 429) {
    return { state: 'rate_limited', stats: null, note: 'VirusTotal rate limit hit — retry later.' };
  }
  if (!res.ok) {
    return { state: 'error', stats: null, note: `VirusTotal lookup failed (${res.status}).` };
  }
  const data = await res.json();
  const stats = data?.data?.attributes?.last_analysis_stats || null;
  const malicious = (stats?.malicious || 0) + (stats?.suspicious || 0);
  return { state: 'done', stats, malicious };
}

export function decidePublication({ vtConfigured, scanState, malicious }) {
  if (!vtConfigured) return 'pending_review'; // admin must confirm local scan
  if (scanState === 'clean') return 'published';
  if (scanState === 'flagged') return 'quarantined';
  if (scanState === 'unknown') return 'pending_review';
  return 'pending_review';
}
