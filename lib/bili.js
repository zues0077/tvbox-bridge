'use strict';

const ORIGIN = 'https://www.bilibili.com';

async function biliJson(fetchDirect, url, headers) {
  const response = await fetchDirect(url, { headers, signal: AbortSignal.timeout(15000), timeoutMs: 15000 });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  if (Number(payload?.code) !== 0) throw new Error(`B站接口错误 ${payload?.code ?? '未知'}`);
  return payload.data || {};
}

// Payload spiders use aid+cid, while the built-in spider uses BV/av IDs or page URLs.
function biliVideoUrl(value) {
  const raw = String(value || '').trim();
  const packed = /^(BV[0-9A-Za-z]{10}|av\d+|\d+)\+(\d+)(?:\+[^+]*\+[^+]*)?$/i.exec(raw);
  if (packed) {
    const id = /^\d+$/.test(packed[1]) ? `av${packed[1]}` : packed[1];
    return `${ORIGIN}/video/${id}?cid=${packed[2]}`;
  }
  if (/^(BV[0-9A-Za-z]{10}|av\d+)$/i.test(raw)) return `${ORIGIN}/video/${raw}`;
  if (/^\d+$/.test(raw)) return `${ORIGIN}/video/av${raw}`;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || !/(^|\.)bilibili\.com$/i.test(url.hostname)) return null;
    if (!/^\/video\/(BV[0-9A-Za-z]{10}|av\d+)(?:\/|$)/i.test(url.pathname)) return null;
    return url.toString();
  } catch { return null; }
}

function createBiliResolver(fetchDirect, userAgent) {
  const request = (url, headers) => biliJson(fetchDirect, url, headers);

  return async function resolveBiliPlayback(value, cookie = '') {
    const canonical = biliVideoUrl(value);
    if (!canonical) return null;
    cookie = String(cookie || '').trim();
    if (cookie.length > 8192 || /[\r\n]/.test(cookie)) throw new Error('B站 Cookie 格式无效');
    const page = new URL(canonical);
    const id = page.pathname.match(/\/(BV[0-9A-Za-z]{10}|av\d+)/i)[1];
    const idParam = /^BV/i.test(id) ? 'bvid' : 'avid';
    const contentId = /^BV/i.test(id) ? id : id.slice(2);
    const headers = { 'User-Agent': userAgent, Referer: canonical, Origin: ORIGIN, Accept: 'application/json, text/plain, */*' };
    let cid = page.searchParams.get('cid');
    if (!cid || !/^\d+$/.test(cid)) {
      const params = new URLSearchParams({ [idParam === 'avid' ? 'aid' : idParam]: contentId });
      const pages = await request(`https://api.bilibili.com/x/player/pagelist?${params}`, headers);
      const pageNumber = Math.max(1, Number.parseInt(page.searchParams.get('p'), 10) || 1);
      const selected = (Array.isArray(pages) ? pages : []).find((part) => Number(part.page) === pageNumber);
      cid = selected?.cid;
    }
    if (!cid) throw new Error('Bilibili 未找到视频分 P');

    let lastError;
    // A stale or expired login must still allow public videos to play anonymously.
    for (const requestCookie of cookie ? [cookie, ''] : ['']) {
      const qualities = requestCookie ? [120, 80, 64, 32, 16] : [64, 32, 16];
      for (const qn of qualities) {
        const params = new URLSearchParams({ [idParam]: contentId, cid: String(cid), qn: String(qn), fnval: '0', fourk: '1', platform: 'html5' });
        try {
          const data = await request(`https://api.bilibili.com/x/player/playurl?${params}`, {
            ...headers, ...(requestCookie ? { Cookie: requestCookie } : {}),
          });
          const segments = data.durl || [];
          // Returning just the first of several FLV segments would truncate the video.
          if (segments.length !== 1 || !/^https?:\/\//i.test(segments[0].url || '') || /\.flv(?:\?|$)/i.test(segments[0].url)) continue;
          return {
            url: segments[0].url,
            headers: { 'User-Agent': userAgent, Referer: `${ORIGIN}/`, Origin: ORIGIN },
            needsParse: false,
            quality: data.quality ?? qn,
          };
        } catch (error) { lastError = error; }
      }
    }
    throw new Error(`Bilibili 播放地址获取失败${lastError ? `：${lastError.message}` : ''}`);
  };
}

function createBiliDetailRepair(fetchDirect, userAgent) {
  return async (detail, id) => {
    const bvid = /^(BV[0-9A-Za-z]{10})(?:@\d+)?$/i.exec(String(id || ''))?.[1];
    if (!bvid || !detail.sources?.some((source) => /相关/.test(source.name))) return detail;
    try {
      const related = await biliJson(fetchDirect, `https://api.bilibili.com/x/web-interface/archive/related?bvid=${bvid}`, {
        'User-Agent': userAgent, Referer: `${ORIGIN}/`,
      });
      const canonicalIds = new Map();
      for (const video of Array.isArray(related) ? related : []) {
        if (!/^BV[0-9A-Za-z]{10}$/i.test(video.bvid || '') || !/^\d+$/.test(String(video.aid)) || !/^\d+$/.test(String(video.cid))) continue;
        const url = `${ORIGIN}/video/${video.bvid}?cid=${video.cid}`;
        canonicalIds.set(`${video.aid}+${video.cid}`, url);
        // Some payloads cast 64-bit IDs to int, including positive values after overflow.
        canonicalIds.set(`${BigInt.asIntN(32, BigInt(video.aid))}+${BigInt.asIntN(32, BigInt(video.cid))}`, url);
      }
      return { ...detail, sources: detail.sources.map((source) => !/相关/.test(source.name) ? source : {
        ...source, episodes: source.episodes.map((episode) => {
          const packed = /^(-?\d+)\+(-?\d+)(?:\+[^+]*\+[^+]*)?$/.exec(episode.url || '');
          const url = packed && canonicalIds.get(`${packed[1]}+${packed[2]}`);
          return url ? { ...episode, url } : episode;
        }),
      }) };
    } catch { return detail; } // A recommendation failure must not block the selected video.
  };
}

module.exports = { biliVideoUrl, createBiliResolver, createBiliDetailRepair };
