'use strict';

const RELEASES_URL = 'https://api.github.com/repos/heshoom/EchoClip/releases/latest';

/**
 * Compares dotted version strings. Returns positive if a > b.
 * "1.2.0" and "v1.2.0" are both fine.
 */
function compareVersions(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Asks GitHub what the latest release is. Resolves with
 * { updateAvailable, version, url, name } or { updateAvailable: false }.
 */
async function checkForUpdate(currentVersion) {
  const response = await fetch(RELEASES_URL, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'EchoClip',
    },
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
  const release = await response.json();
  const latest = String(release.tag_name || release.name || '').replace(/^v/i, '');
  if (!latest) throw new Error('The latest release has no version tag.');
  const newer = compareVersions(latest, currentVersion) > 0;
  return {
    updateAvailable: newer,
    version: latest,
    name: release.name || `EchoClip ${latest}`,
    url: release.html_url || `https://github.com/heshoom/EchoClip/releases/tag/v${latest}`,
  };
}

module.exports = { checkForUpdate, compareVersions };
