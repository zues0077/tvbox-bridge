'use strict';

const { parseImageRequest } = require('./catalogue');

const integer = (value, fallback) => {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) ? number : fallback;
};

function xmlText(value) {
  return String(value || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (match, cdata, entity) => {
      if (cdata !== undefined) return cdata;
      if (entity[0] !== '#') return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity.toLowerCase()];
      const code = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }).trim();
}

function xmlTag(content, tag) {
  return xmlText(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'i').exec(content)?.[1]);
}

function xmlAttributes(value) {
  return Object.fromEntries([...value.matchAll(/([\w-]+)\s*=\s*(["'])([\s\S]*?)\2/g)]
    .map(match => [match[1].toLowerCase(), xmlText(match[3])]));
}

function parseXmlPage(xml) {
  if (!/<(?:rss|list|video)\b/i.test(xml)) throw new Error('CMS 返回的不是有效 XML 数据');
  const categories = [];
  const cls = /<class\b[^>]*>([\s\S]*?)<\/class\s*>/i.exec(xml)?.[1] || '';
  for (const match of cls.matchAll(/<ty\b([^>]*)>([\s\S]*?)<\/ty\s*>/gi)) {
    const id = xmlAttributes(match[1]).id;
    const name = xmlText(match[2]);
    if (id && name) categories.push({ id, name });
  }
  const list = [];
  for (const match of xml.matchAll(/<video\b[^>]*>([\s\S]*?)<\/video\s*>/gi)) {
    const content = match[1];
    const item = {};
    for (const [key, tag] of Object.entries({ vod_id: 'id', vod_name: 'name', vod_pic: 'pic',
      type_name: 'type', vod_content: 'des', vod_year: 'year', vod_area: 'area',
      vod_actor: 'actor', vod_director: 'director' })) item[key] = xmlTag(content, tag);
    item.vod_remarks = xmlTag(content, 'note') || xmlTag(content, 'state');
    const groups = [...content.matchAll(/<dd\b([^>]*)>([\s\S]*?)<\/dd\s*>/gi)];
    item.vod_play_from = groups.map(group => xmlAttributes(group[1]).flag || '默认线路').join('$$$');
    item.vod_play_url = groups.map(group => xmlText(group[2])).join('$$$');
    if (item.vod_id || item.vod_name) list.push(item);
  }
  const attrs = xmlAttributes(/<list\b([^>]*)>/i.exec(xml)?.[1] || '');
  return { page: integer(attrs.page, 1), pagecount: integer(attrs.pagecount, 1),
    limit: integer(attrs.pagesize || attrs.limit, list.length),
    total: integer(attrs.recordcount || attrs.total, list.length), class: categories, list };
}

function parseJsonPage(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('CMS 返回的不是有效 JSON 数据');
  const nested = obj.data && !Array.isArray(obj.data) && typeof obj.data === 'object' ? obj.data : null;
  const data = nested ? { ...obj, ...nested } : obj;
  const list = Array.isArray(data) ? data : [data.list, data.data, data.items, data.results].find(Array.isArray);
  const categories = [data.class, data.types, data.classes, data.categories].find(Array.isArray);
  if (!list && !categories) throw new Error('CMS 返回数据缺少 list/class');
  const items = (list || []).filter(item => item && typeof item === 'object');
  return { page: integer(data.page, 1), pagecount: integer(data.pagecount, 1),
    total: integer(data.total, items.length), limit: integer(data.limit, items.length || 20),
    class: categories || [], list: items };
}

function parseCmsContent(raw) {
  const content = String(raw || '').trim();
  if (!content) throw new Error('CMS 返回空响应');
  if (/^(?:暂不支持搜索|不支持搜索|搜索已关闭)[。！!\s]*$/.test(content)) throw new Error('CMS 源暂不支持搜索（上游已关闭搜索功能）');
  if (content.startsWith('<')) return parseXmlPage(content);
  let obj;
  try { obj = JSON.parse(content); } catch { throw new Error('CMS 返回的不是有效 JSON/XML 数据'); }
  return parseJsonPage(obj);
}

function cmsEndpoints(site) {
  const candidates = [site.api, site.ext];
  try {
    const ext = JSON.parse(site.ext || '{}');
    candidates.push(ext.url, ext.api, ext.site);
  } catch {}
  return [...new Set(candidates.filter(value => typeof value === 'string' && /^https?:\/\//i.test(value.trim()))
    .map(value => value.trim()))];
}

function cmsImage(pic, site) {
  const image = parseImageRequest(pic);
  if (!image.url) return { pic: '' };
  let url = image.url;
  try { url = new URL(url, cmsEndpoints(site)[0]).href; } catch {}
  const picHeaders = Object.fromEntries(Object.entries(site.header || {}).map(([key, value]) => [key.toLowerCase(), value]));
  Object.assign(picHeaders, image.headers);
  return { pic: url, ...(Object.keys(picHeaders).length ? { picHeaders } : {}) };
}

function createCmsClient(httpGet) {
  const actions = site => site.type === 0 ? ['videolist', 'detail', null] : ['detail', 'videolist', null];
  async function fetchPage(site, query, signal, preferred = actions(site), accept = () => true) {
    const endpoints = cmsEndpoints(site);
    if (!endpoints.length) throw new Error('该站点不是 HTTP CMS 源');
    const ext = String(site.ext || '').trim();
    const extend = ext && !/^https?:\/\//i.test(ext) && !ext.startsWith('{') ? ext : undefined;
    let lastError;
    let fallback;
    for (const endpoint of endpoints) {
      for (const ac of preferred) {
        if (signal?.aborted) throw new Error('aborted');
        try {
          const page = parseCmsContent(await httpGet(endpoint, {
            query: { ...query, ac, extend }, headers: site.header || {}, signal,
          }));
          fallback = fallback || page;
          if (accept(page)) return page;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
        }
      }
    }
    if (fallback) return fallback;
    throw lastError;
  }

  async function home(site) {
    const page = await fetchPage(site, { pg: 1 }, undefined, actions(site), data => data.list.length > 0);
    // MacCMS detail responses often omit classes; request the catalogue separately.
    if (!page.class.length) {
      try {
        const catalogue = await fetchPage(site, {}, undefined, ['list', null], data => data.class.length > 0);
        page.class = catalogue.class;
        if (!page.list.length) page.list = catalogue.list;
      } catch {}
    }
    return page;
  }

  async function detail(site, id) {
    const page = await fetchPage(site, { ids: id }, undefined, actions(site),
      data => data.list.some(item => String(item.vod_id ?? item.id) === String(id) && item.vod_play_url));
    const item = page.list.find(item => String(item.vod_id ?? item.id) === String(id));
    if (!item) throw new Error('未找到详情');
    return item;
  }

  return { home, detail,
    category: (site, tid, pg) => fetchPage(site, { t: tid, pg }),
    // A valid empty search is final, so a fallback cannot replace it with home videos.
    search: (site, wd, pg, signal) => fetchPage(site, { wd, pg }, signal),
  };
}

module.exports = { createCmsClient, cmsImage, parseCmsContent };
