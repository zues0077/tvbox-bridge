(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LivePlaylist = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  function mergeHeaders(...values) {
    const headers = {};
    for (const value of values) {
      for (const [key, item] of Object.entries(value || {})) {
        if (typeof item !== 'string') continue;
        const previous = Object.keys(headers).find(name => name.toLowerCase() === key.toLowerCase());
        if (previous) delete headers[previous];
        Object.defineProperty(headers, key, { value: item, enumerable: true, configurable: true, writable: true });
      }
    }
    return headers;
  }

  function attributes(value) {
    const attrs = {};
    for (const match of value.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)'|([^\s]+))/g)) {
      attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4];
    }
    return attrs;
  }

  function attrHeaders(attrs) {
    const result = {};
    for (const [key, header] of [['http-user-agent', 'User-Agent'], ['http-referrer', 'Referer'], ['http-referer', 'Referer'], ['http-origin', 'Origin']]) {
      if (attrs[key]) result[header] = attrs[key];
    }
    return result;
  }

  function commaIndex(value) {
    let quote = '';
    for (let i = 0; i < value.length; i++) {
      if (value[i] === quote) quote = '';
      else if (!quote && /["']/.test(value[i])) quote = value[i];
      else if (!quote && value[i] === ',') return i;
    }
    return -1;
  }

  function isProxy(raw) {
    try {
      const url = new URL(raw);
      return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        && (url.pathname === '/proxy' || url.pathname.startsWith('/proxy/'));
    } catch { return false; }
  }

  function mediaType(url, contentType = '', bytes = new Uint8Array()) {
    if (/mpegurl/i.test(contentType)) return 'hls';
    if (/flv/i.test(contentType)) return 'flv';
    if (/mp2t|mpegts/i.test(contentType)) return 'ts';
    if (/mp4/i.test(contentType)) return 'mp4';
    const sample = new TextDecoder().decode(bytes.subarray(0, 512)).replace(/^\uFEFF/, '').trimStart();
    if (sample.startsWith('#EXTM3U')) return 'hls';
    if (sample.startsWith('FLV')) return 'flv';
    if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return 'ts';
    if (sample.slice(4, 8) === 'ftyp') return 'mp4';
    const match = /\.(m3u8|flv|ts|mp4)(?:$|[?#])/i.exec(url);
    return match ? { m3u8: 'hls', flv: 'flv', ts: 'ts', mp4: 'mp4' }[match[1].toLowerCase()] : '';
  }

  function parse(input, { baseUrl, bridgeUrl = typeof location === 'object' ? location.href : baseUrl, name = '直播', headers = {} } = {}) {
    const channels = [];
    const byName = new Map();
    function add(item, group = '') {
      const channelName = String(item.name || name);
      const channelGroup = String(item.group || group || '未分组');
      const rawUrls = item.urls ?? item.url ?? [];
      const urls = (Array.isArray(rawUrls) ? rawUrls : [rawUrls]).flatMap(value => {
        const data = typeof value === 'object' && value ? value : { url: String(value) };
        return String(data.url || '').split(/[$#](?=(?:https?|rtmp|rtsp):\/\/)/i).flatMap(raw => {
          const parts = raw.trim().split('|');
          const extra = {};
          for (const [key, value] of new URLSearchParams(parts.slice(1).join('|'))) {
            const header = { 'user-agent': 'User-Agent', referer: 'Referer', referrer: 'Referer', origin: 'Origin' }[key.toLowerCase()];
            if (header) extra[header] = value;
          }
          try {
            const url = new URL(parts[0], /^\/api\/(?:stream|live\/proxy)\?/.test(parts[0]) ? bridgeUrl : baseUrl);
            if (!['http:', 'https:', 'rtmp:', 'rtsp:'].includes(url.protocol)) return [];
            const declaredType = data.type || item.type;
            const type = ['hls', 'flv', 'ts', 'mp4'].includes(declaredType)
              ? declaredType : mediaType('', data.format || item.format || declaredType || '');
            return [{ url: url.href, headers: mergeHeaders(headers, item.header, item.headers,
              item.ua ? { 'User-Agent': item.ua } : {}, data.headers, data.ua ? { 'User-Agent': data.ua } : {}, extra), type }];
          } catch { return []; }
        });
      });
      if (!urls.length) return;
      const key = JSON.stringify([channelGroup, channelName]);
      let channel = byName.get(key);
      if (!channel) {
        channel = { name: channelName, group: channelGroup, logo: String(item.logo || ''), urls: [] };
        channels.push(channel);
        byName.set(key, channel);
      }
      for (const url of urls) {
        if (!channel.urls.some(old => old.url === url.url && JSON.stringify(old.headers) === JSON.stringify(url.headers))) channel.urls.push(url);
      }
    }
    function visit(value, group = '') {
      if (Array.isArray(value)) { value.forEach(item => visit(item, group)); return; }
      if (!value || typeof value !== 'object') return;
      const nested = value.channels || (Array.isArray(value.channel) ? value.channel : null) || value.groups || value.lives || value.list;
      if (nested) visit(nested, value.group || value.name || group);
      else add({ ...value, logo: value.logo || value.pic }, group);
    }
    if (typeof input !== 'string') {
      visit(input);
      return { format: '内嵌频道', channels };
    }
    const body = input.replace(/^\uFEFF/, '').trim();
    if (/^[\[{]/.test(body)) {
      visit(JSON.parse(body));
      return { format: 'JSON', channels };
    }
    if (/^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE|I-FRAME-STREAM-INF|MEDIA|MAP|KEY|ENDLIST)[:\r\n]/m.test(body)) {
      add({ name, url: baseUrl, type: 'hls' });
      return { format: 'HLS', channels };
    }
    if (/^#EXTM3U|^#EXTINF:/m.test(body)) {
      let pending = {}, group = '';
      for (const raw of body.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('#EXTINF:')) {
          const comma = commaIndex(line);
          const attrs = attributes(comma < 0 ? line : line.slice(0, comma));
          pending = { name: comma < 0 ? attrs['tvg-name'] : line.slice(comma + 1).trim(),
            group: attrs['group-title'] || group, logo: attrs['tvg-logo'], headers: attrHeaders(attrs) };
        } else if (line.startsWith('#EXTGRP:')) {
          group = line.slice(8).trim();
          pending.group = group;
        } else if (line.startsWith('#EXTVLCOPT:')) {
          const opts = line.slice(11);
          const equals = opts.indexOf('=');
          if (equals >= 0) pending.headers = mergeHeaders(pending.headers, attrHeaders({ [opts.slice(0, equals).toLowerCase()]: opts.slice(equals + 1) }));
        } else if (line && !line.startsWith('#')) {
          add({ ...pending, url: line }, group);
          pending = {};
        }
      }
      return { format: 'M3U', channels };
    }
    let group = '';
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const comma = line.indexOf(',');
      if (comma < 0) continue;
      const label = line.slice(0, comma).trim();
      const value = line.slice(comma + 1).trim();
      if (value === '#genre#') group = label;
      else if (/^(?:https?|rtmp|rtsp):\/\//i.test(value)) add({ name: label, url: value }, group);
    }
    return { format: 'TXT', channels };
  }

  return { parse, mergeHeaders, isProxy, mediaType };
});
