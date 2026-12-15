'use strict';

const crypto = require('crypto');
const vm = require('vm');
const md5 = value => crypto.createHash('md5').update(String(value)).digest('hex');

function livePlatform(site, id) {
  try {
    const url = new URL(String(id || '').split('@@')[0]);
    for (const platform of ['huya', 'douyu']) {
      if (url.hostname === `${platform}.com` || url.hostname.endsWith(`.${platform}.com`)) return platform;
    }
  } catch {}
  let source = [site?.key, site?.name, site?.ext].join(' ');
  try { source = decodeURIComponent(source); } catch {}
  if (/huya\.com|虎牙|(?:^|[/\s])huya(?:[.\s]|$)/i.test(source)) return 'huya';
  if (/douyu\.com|斗鱼|(?:^|[/\s])douyu(?:[.\s]|$)/i.test(source)) return 'douyu';
  return '';
}

function roomId(id, platform) {
  const value = String(id || '').split('@@')[0];
  if (/^\d+$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.hostname === `${platform}.com` || url.hostname.endsWith(`.${platform}.com`)) {
      return url.pathname.match(/^\/(\d+)(?:\/|$)/)?.[1] || '';
    }
  } catch {}
  return '';
}

function huyaStreamUrl(line, type = 'Hls', now = Date.now()) {
  const url = new URL(`${line[`s${type}Url`]}/${line.sStreamName}.${line[`s${type}UrlSuffix`]}`);
  url.protocol = 'https:';
  const params = new URLSearchParams(line[`s${type}AntiCode`]);
  const template = Buffer.from(params.get('fm') || '', 'base64').toString('utf8');
  if (!template.includes('$0')) throw new Error('虎牙返回了无法识别的取流签名');
  const uid = '1462220000000';
  const seqid = String(Number(uid) + now);
  const hash = md5(`${seqid}|${params.get('ctype')}|${params.get('t')}`);
  params.set('wsSecret', md5(template.replace('$0', uid).replace('$1', line.sStreamName)
    .replace('$2', hash).replace('$3', params.get('wsTime'))));
  params.delete('fm');
  params.set('u', uid);
  params.set('seqid', seqid);
  params.set('ratio', '2000');
  params.set('ver', '1');
  url.search = params.toString();
  return url.toString();
}

function douyuSign(source, rid, did, timestamp) {
  const context = vm.createContext({ rid, did, timestamp,
    CryptoJS: { MD5: value => ({ toString: () => md5(value) }) } });
  vm.runInContext(source, context, { timeout: 3000 });
  const result = vm.runInContext('ub98484234(rid, did, timestamp)', context, { timeout: 3000 });
  if (typeof result !== 'string' || !new URLSearchParams(result).has('sign')) {
    throw new Error('斗鱼未返回有效的取流签名');
  }
  return new URLSearchParams(result);
}

function createLiveResolver(fetchMedia, userAgent) {
  async function json(url, options = {}) {
    const response = await fetchMedia(url, { ...options,
      headers: { 'User-Agent': userAgent, ...options.headers }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`直播接口 HTTP ${response.status}`);
    return response.json();
  }
  return async (site, id) => {
    // Aggregators such as Alllive already return signed CDN media URLs.
    // Keep their playerContent headers instead of treating a stream as a room page.
    try {
      const url = new URL(String(id || ''));
      if (/^https?:$/.test(url.protocol) && /\.(?:flv|m3u8|mp4|ts|mkv)$/i.test(url.pathname)) return null;
    } catch {}
    const platform = livePlatform(site, id);
    if (!platform) return null;
    const rid = roomId(id, platform);
    if (!rid) throw new Error('无法识别直播房间号');
    if (platform === 'huya') {
      const profile = await json(`https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid=${rid}`);
      const lines = profile.data?.stream?.baseSteamInfoList || [];
      if (!lines.length) throw new Error('虎牙直播间未开播或不存在');
      const headers = { 'User-Agent': userAgent, Referer: `https://www.huya.com/${rid}` };
      for (const line of lines.slice(0, 5)) {
        try {
          const url = huyaStreamUrl(line);
          const response = await fetchMedia(url, { headers, signal: AbortSignal.timeout(8000) });
          if (response.ok && (await response.text()).trimStart().startsWith('#EXTM3U')) {
            return { url, headers, needsParse: false, isLive: true };
          }
          await response.body?.cancel().catch(() => {});
        } catch {}
      }
      throw new Error('虎牙直播线路暂时不可用');
    }
    const enc = await json(`https://www.douyu.com/swf_api/homeH5Enc?rids=${rid}`);
    const source = enc.data?.[`room${rid}`];
    if (!source) throw new Error('斗鱼直播间不存在或签名接口不可用');
    const params = douyuSign(source, rid, '10000000000000000000000000001501', String(Math.floor(Date.now() / 1000)));
    params.set('cdn', 'ws-h5');
    params.set('rate', '2');
    params.set('iar', '1');
    params.set('ive', '0');
    const headers = { 'User-Agent': userAgent, Referer: `https://www.douyu.com/${rid}` };
    const response = await json(`https://www.douyu.com/lapi/live/getH5Play/${rid}`, {
      method: 'POST', body: params.toString(), headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (response.error !== 0 || !response.data?.rtmp_url || !response.data?.rtmp_live) {
      throw new Error(`斗鱼无法取流：${response.msg || '直播间未开播'}`);
    }
    const url = new URL(`${response.data.rtmp_url.replace(/\/$/, '')}/${response.data.rtmp_live}`).toString();
    if (!/^https?:/.test(url)) throw new Error('斗鱼返回了不支持的直播协议');
    return { url, headers, needsParse: false, isLive: true };
  };
}

module.exports = { createLiveResolver, livePlatform, roomId, huyaStreamUrl, douyuSign };
