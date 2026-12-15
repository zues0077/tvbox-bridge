'use strict';

function proxyUrl(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { return null; }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  if (url.username || url.password || url.hash) return null;
  if (url.pathname === '/proxy' && url.searchParams.get('do')) return url;
  if (/^\/proxy\/[A-Za-z0-9_-]+$/.test(url.pathname) && !url.search) return url;
  return null;
}

// Preserve M3U metadata, TXT groups and JSON shapes. Only local proxy addresses
// need this endpoint; public media and HLS resources use the existing stream proxy.
function rewriteProxyBody(body, baseUrl, proxyLink, streamLink, isHls = false) {
  const link = raw => {
    const url = new URL(raw, baseUrl).toString();
    return proxyUrl(url) ? proxyLink(url) : streamLink(url);
  };
  if (isHls) {
    return body.split(/\r?\n/).map(line => {
      const value = line.trim();
      if (!value) return line;
      if (value.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, url) => `URI="${link(url)}"`);
      return link(value);
    }).join('\n');
  }
  return body.replace(/http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/proxy(?:\?[^\s"'<>\\#$]+|\/[A-Za-z0-9_-]+)/g,
    raw => proxyUrl(raw) ? proxyLink(raw) : raw);
}

function isHlsPlaylist(body) {
  return /^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|I-FRAME-STREAM-INF|MEDIA|MAP|KEY|ENDLIST)[:\r\n]/m.test(body);
}

module.exports = { proxyUrl, rewriteProxyBody, isHlsPlaylist };
