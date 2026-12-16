#!/usr/bin/env node
/**
 * tvbox-bridge — 简易 TVBox Web 桥
 *
 * 解析路径（TVBox / CatVod 生态）：
 *   1) 拉取 TVBox 配置（支持 JSON / Base64 / <pre> / 多仓 urls）
 *   2) CMS(type 0/1) 站点直接 HTTP 拉取；Spider(type 3 / csp_ / .js) 站点交给
 *      由 companion-build 从 Java 解析层源码构建的 companion-service.jar（本地 CatVod 运行时）
 *   3) 浏览器端展示分类/列表/详情/搜索，并把播放地址经 /api/stream 代理播放
 *
 * 默认只监听 127.0.0.1；容器内用 HOST=0.0.0.0 暴露端口。
 * Docker 中所有外部入口需要 BRIDGE_TOKEN / BRIDGE_TOKENS 鉴权。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');
const { createBiliResolver, createBiliDetailRepair } = require('./lib/bili');
const { materializeScripts } = require('./lib/drpy');
const { createLiveResolver, livePlatform } = require('./lib/live');
const { parseImageRequest, catalogueItem } = require('./lib/catalogue');
const { createCmsClient, cmsImage } = require('./lib/cms');
const { aggregateSearch } = require('./lib/search');
const { sharedTask } = require('./lib/shared-task');
const { PythonRuntime } = require('./lib/python');
const { CredentialStore, netdiskScope, netdiskCredential } = require('./lib/credentials');
const { ConfigStore } = require('./lib/config-store');
const { SiteHealthStore } = require('./lib/site-health');
const { proxyUrl, rewriteProxyBody, isHlsPlaylist } = require('./lib/live-proxy');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const COMPANION_DIST = path.join(ROOT, 'companion', 'dist');
const COMPANION_JAR = path.join(COMPANION_DIST, 'companion-service.jar');
const JAR_CACHE = process.env.JAR_CACHE_DIR || path.join(ROOT, 'companion', 'jars');
/**
 * companion 的用户目录（载荷解密缓存 `~/.tvbox_bridge` 的父目录）。
 * Java 在 Linux 上从 passwd 取 user.home 而不是 $HOME，所以必须显式 -Duser.home，
 * 否则容器里缓存会落到 /home/node 而不是挂载卷上。
 */
const COMPANION_HOME = process.env.COMPANION_HOME || '';
const credentials = new CredentialStore(path.join(COMPANION_HOME || path.join(ROOT, 'companion'), 'credentials.json'));
const configStore = new ConfigStore(path.join(COMPANION_HOME || path.join(ROOT, 'companion'), 'config.json'));
const siteHealth = new SiteHealthStore(path.join(COMPANION_HOME || path.join(ROOT, 'companion'), 'site-health.json'));
const SCRIPT_CACHE = path.join(COMPANION_HOME || path.join(ROOT, 'companion'), 'scripts');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
/** 反向代理/公网部署时用于拼绝对地址；不设则按请求 Host 推断。 */
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const VERSION = (process.env.BRIDGE_VERSION || '').trim() || require('./package.json').version;
const UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 tvbox-bridge/${VERSION}`;

/* ------------------------------------------------------------------ */
/* 出站 HTTP：尊重 HTTPS_PROXY/HTTP_PROXY（Node 自带 fetch 默认不读）      */
/* ------------------------------------------------------------------ */
let externalFetch = fetch;
let proxyMode = '';
try {
  const { ProxyAgent, fetch: undiciFetch } = require('undici');
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy;
  if (proxy) {
    const dispatcher = new ProxyAgent(proxy);
    externalFetch = (url, opts = {}) => undiciFetch(url, { ...opts, dispatcher });
    proxyMode = proxy;
  }
} catch (e) {
  console.warn('[net] undici 不可用，外网请求将直连:', e.message);
}

function isLocal(url) {
  try {
    const h = new URL(url).hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch { return false; }
}

async function attemptFetch(fn, url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const outer = opts.signal;
  const onAbort = () => ctrl.abort();
  if (outer) {
    if (outer.aborted) throw new Error('aborted');
    outer.addEventListener('abort', onAbort, { once: true });
  }
  const timer = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await fn(url, { ...opts, signal: ctrl.signal });
  } finally {
    if (timer) clearTimeout(timer);
    if (outer) outer.removeEventListener('abort', onAbort);
  }
}

/**
 * 外网请求 + 代理回退。
 * 本机代理对部分国内直连站点会 TLS 失败（如 mv.gzlcl.com），而 GitHub 又必须走代理；
 * 因此按场景选择顺序：配置/载荷下载 proxy-first，媒体/解析 direct-first。
 */
async function fetchWithFallback(url, opts = {}, mode = 'proxy-first') {
  if (isLocal(String(url)) || externalFetch === fetch) return fetch(url, opts);
  const order = mode === 'proxy-first' ? [externalFetch, fetch] : [fetch, externalFetch];
  let lastErr;
  for (const fn of order) {
    try {
      return await attemptFetch(fn, url, opts, opts.timeoutMs);
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted) break;
    }
  }
  throw lastErr || new Error('fetch failed');
}

/** 配置 / jar 等墙外资源：优先代理。 */
function fetchOut(url, opts = {}) {
  return fetchWithFallback(url, opts, 'proxy-first');
}

/** 媒体 / CMS / 解析等国内资源：优先直连。 */
function fetchDirect(url, opts = {}) {
  return fetchWithFallback(url, opts, 'direct-first');
}

/* ------------------------------------------------------------------ */
/* 鉴权（环境变量 BRIDGE_TOKEN / BRIDGE_TOKENS）                         */
/* ------------------------------------------------------------------ */
//
// 源码运行未设置时接口开放；Docker 或 BRIDGE_REQUIRE_TOKEN=1 时强制鉴权，
// 即使未配置 token 也拒绝所有外部访问。
// 支持三种传递方式（按优先级）：
//   1. Authorization: Bearer <token>
//   2. X-API-Key: <token>
//   3. 查询参数 ?token=<token>（或简写 ?t=，用于 <video>/hls.js 这类无法加头的场景）
const AUTH_TOKENS = String(process.env.BRIDGE_TOKENS || process.env.BRIDGE_TOKEN || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const AUTH_REQUIRED = process.env.BRIDGE_REQUIRE_TOKEN === '1' || fs.existsSync('/.dockerenv');
const AUTH_ENABLED = AUTH_REQUIRED || AUTH_TOKENS.length > 0;
if (AUTH_REQUIRED && !AUTH_TOKENS.length) {
  console.error('[auth] 强制鉴权模式未配置 BRIDGE_TOKEN(S)，所有外部访问将被拒绝，健康检查不会通过');
} else if (!AUTH_ENABLED) {
  console.warn('[auth] 未设置 BRIDGE_TOKEN(S)，接口无需鉴权（建议仅本机使用）');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function extractToken(req, urlObj) {
  const auth = String(req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  const apiKey = req.headers['x-api-key'];
  if (apiKey) return String(apiKey).trim();
  return urlObj.searchParams.get('token') || urlObj.searchParams.get('t') || '';
}

function authOk(token) {
  if (!AUTH_ENABLED) return true;
  if (!token) return false;
  return AUTH_TOKENS.some((t) => safeEqual(t, token));
}

/** 仅允许本机回环访问（companion 通过 127.0.0.1 拉取预下载的 jar）。 */
function isLoopback(req) {
  const addr = String(req.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** 生成绝对地址：优先 PUBLIC_BASE_URL，其次按请求头推断。 */
function absoluteUrl(req, p) {
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const base = PUBLIC_BASE_URL || `${proto}://${req.headers.host || `${HOST}:${PORT}`}`;
  return base + p;
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function json(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function text(res, status, body, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(String(body), 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': buf.length, 'Access-Control-Allow-Origin': '*' });
  res.end(buf);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new Error('invalid JSON body'); }
}

function b64u(buf) { return Buffer.from(buf).toString('base64url'); }
function unb64u(str) { return Buffer.from(String(str || ''), 'base64url').toString('utf8'); }
function encodeHeaders(h) { try { return b64u(JSON.stringify(h || {})); } catch { return ''; } }
function decodeHeaders(s) { try { return JSON.parse(unb64u(s)); } catch { return {}; } }

function mergeHeaders(...sets) {
  const merged = {};
  for (const headers of sets) {
    for (const [key, value] of Object.entries(headers || {})) merged[key.toLowerCase()] = value;
  }
  return merged;
}

function asInt(v, fallback = 0) {
  const n = Number.parseInt(String(v ?? '').trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function firstString(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* 配置解码（JSON / Base64 / <pre> / 多仓）                              */
/* ------------------------------------------------------------------ */

const PRE_RE = /<pre[^>]*>([\s\S]*?)<\/pre>/i;
const MARKER_RE = /[A-Za-z0-9]{8}\*\*/;

function tryJson(s) { try { return JSON.parse(s); } catch { return undefined; } }
function isStructure(v) { return v && typeof v === 'object'; }

function stripJsonComments(text) {
  let output = '';
  let quoted = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (lineComment) {
      if (char === '\n') { lineComment = false; output += char; }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') { blockComment = false; i++; }
      continue;
    }
    if (quoted) {
      output += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; output += char; continue; }
    if (char === '/' && next === '/') { lineComment = true; i++; continue; }
    if (char === '/' && next === '*') { blockComment = true; i++; continue; }
    output += char;
  }
  return output.replace(/^\uFEFF/, '').trim();
}

function decode2423Config(raw) {
  const hex = String(raw || '').replace(/\s+/g, '').toLowerCase();
  if (!/^2423[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const marker = hex.indexOf('2324', 4);
  if (marker < 4 || (marker - 4) % 2 !== 0) return null;
  const keyText = Buffer.from(hex.slice(4, marker), 'hex').toString('utf8').toLowerCase();
  const ivText = Buffer.from(hex.slice(-26), 'hex').toString('utf8').toLowerCase();
  if (!keyText || Buffer.byteLength(keyText, 'utf8') > 16 || !/^\d{13}$/.test(ivText)) return null;
  const encrypted = hex.slice(marker + 4, hex.length - 26);
  if (!encrypted || encrypted.length % 32 !== 0) return null;
  const key = Buffer.from(keyText.padEnd(16, '0'), 'utf8');
  const iv = Buffer.from(ivText.padEnd(16, '0'), 'utf8');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'hex')), decipher.final()]).toString('utf8');
}

function decodeConfig(raw) {
  let t = String(raw || '').trim();
  if (!t) return null;
  const pre = t.match(PRE_RE);
  if (pre && pre[1].trim()) t = pre[1].trim();

  let v = tryJson(t);
  if (isStructure(v)) return v;

  const marker = t.match(MARKER_RE);
  if (marker) {
    const payload = t.slice(marker.index + marker[0].length).replace(/\s+/g, '');
    try {
      const decoded = Buffer.from(payload, 'base64').toString('utf8');
      v = tryJson(decoded);
      if (isStructure(v)) return v;
    } catch {}
  }

  const compact = t.replace(/[\r\n\s]+/g, '');
  try {
    const decoded = decode2423Config(compact);
    v = decoded && tryJson(stripJsonComments(decoded));
    if (isStructure(v)) return v;
  } catch {}
  try {
    const decoded = Buffer.from(compact, 'base64').toString('utf8');
    v = tryJson(decoded);
    if (isStructure(v)) return v;
  } catch {}

  return null;
}

function resolveAsset(baseUrl, value) {
  if (value === undefined || value === null) return value;
  const raw = String(value).trim();
  if (!raw) return raw;
  if (raw.startsWith('{') || raw.startsWith('[')) return raw; // JSON ext
  if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\//.test(raw)) return raw; // 绝对地址
  if (!baseUrl) return raw;
  try {
    const base = new URL(baseUrl);
    if (raw.startsWith('//')) return `${base.protocol}${raw}`;
    if (raw.startsWith('./') || raw.startsWith('../') || raw.includes('/')) {
      return new URL(raw, base).toString();
    }
  } catch {}
  return raw;
}

/** 站点 jar: `./jar/fan.txt;md5;xxxx` 拆出路径并还原，保留 md5 后缀。 */
function normalizeJar(baseUrl, jar) {
  if (!jar) return undefined;
  const raw = String(jar);
  if (raw.startsWith('{') || raw.startsWith('[')) return raw;
  const idx = raw.indexOf(';md5;');
  const urlPart = idx >= 0 ? raw.slice(0, idx) : raw;
  const suffix = idx >= 0 ? raw.slice(idx) : '';
  return resolveAsset(baseUrl, urlPart) + suffix;
}

function normalizeSites(obj, configUrl) {
  const spider = normalizeJar(configUrl, obj.spider);
  const sites = Array.isArray(obj.sites) ? obj.sites : [];
  const originalKeys = new Set(sites.filter(s => s && typeof s === 'object').map(s => String(s.key ?? '')));
  const usedKeys = new Set();
  const uniqueKey = value => {
    const base = String(value ?? '');
    let key = base;
    let suffix = 2;
    while (usedKeys.has(key) || (key !== base && originalKeys.has(key))) key = `${base}__${suffix++}`;
    usedKeys.add(key);
    return key;
  };
  return sites.map((s) => {
    if (!s || typeof s !== 'object') return null;
    let ext = s.ext;
    if (ext && typeof ext === 'object') ext = JSON.stringify(ext);
    else if (ext !== undefined) ext = String(ext);
    let jar = s.jar ? normalizeJar(configUrl, s.jar) : spider;
    return {
      key: uniqueKey(s.key),
      name: String(s.name ?? s.key ?? ''),
      type: asInt(s.type, 0),
      api: String(s.api ?? ''),
      ext,
      jar,
      searchable: asInt(s.searchable, 1),
      quickSearch: asInt(s.quickSearch, 1),
      filterable: asInt(s.filterable, 1),
      playUrl: s.playUrl ? String(s.playUrl) : undefined,
      categories: Array.isArray(s.categories) ? s.categories.map(String) : undefined,
      header: s.header && typeof s.header === 'object' ? s.header : undefined,
      usesCompanion: false,
      unsupported: false,
    };
  }).filter(Boolean).map((s) => {
    const api = s.api;
    const isJs = api.includes('.js');
    const isPy = /\.py(?:[?#]|$)/i.test(api);
    const isJar = api.startsWith('csp_');
    s.usesCompanion = s.type === 3 || isJs || isPy || isJar;
    s.engine = isPy ? 'python' : s.usesCompanion ? 'java' : 'cms';
    if (isJs || isPy) {
      s.api = resolveAsset(configUrl, s.api);
      if (s.ext && !s.ext.trim().startsWith('{') && (isJs || /^(?:https?:|\.{1,2}\/|\/)/i.test(s.ext))) s.ext = resolveAsset(configUrl, s.ext);
    } else if (!s.usesCompanion) {
      s.api = resolveAsset(configUrl, s.api);
      if (s.ext && /^(?:https?:|\.{1,2}\/|\/)/i.test(s.ext)) s.ext = resolveAsset(configUrl, s.ext);
    }
    return s;
  });
}

function normalizeConfig(obj, configUrl) {
  const sites = normalizeSites(obj, configUrl);
  for (const site of sites) {
    const needsNetdisk = /csp_(Hmys|WoGG|Libvio|Seedhub|S_zps|YpanSo|BpanSo|KkSs|UuSs|MyDrive|Push)(?:Guard)?$/i.test(site.api)
      || /"Cloud-drive"/.test(site.ext || '');
    const loginSite = needsNetdisk && sites.find((entry) =>
      /csp_MyDrive(?:Guard)?$/i.test(entry.api) && entry.jar === site.jar);
    site.loginSiteKey = loginSite ? loginSite.key : '';
  }
  return {
    configUrl,
    spider: normalizeJar(configUrl, obj.spider),
    wallpaper: obj.wallpaper,
    warning: obj.warning,
    sites,
    parses: Array.isArray(obj.parses) ? obj.parses.map((p) => ({
      name: String(p?.name ?? ''),
      type: asInt(p?.type, 0),
      url: String(p?.url ?? ''),
      ext: p?.ext !== undefined ? String(p.ext) : undefined,
      header: p?.header && typeof p.header === 'object' ? p.header : undefined,
    })) : [],
    lives: Array.isArray(obj.lives) ? obj.lives : [],
    flags: Array.isArray(obj.flags) ? obj.flags : [],
  };
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

const state = {
  config: null,           // normalizeConfig 结果
  depotEntries: null,     // 多仓条目
  companion: null,        // { proc, port, ready, logs[] }
  companionInFlight: 0,   // 进行中的 companion 使用数（RPC / 直播代理流）
  companionLastUsedAt: 0, // 最后一次使用 companion 的时间戳
  companionIdleTimer: null,
  loadedSites: new Map(), // key -> {ok, error, at}
  siteLoads: new Map(),
  jarDownloads: new Map(),
  liveProxyScopes: new Map(),
  liveProxyLoads: new Map(),
  liveProxyEpoch: crypto.randomUUID(),
  siteRetests: new Map(), // key -> Promise，复测轮任务去重
  retestQueue: new Map(),  // key -> wd，待复测站点队列
  retestLoop: null,        // 复测循环 Promise
};

const pythonRuntime = new PythonRuntime({
  cacheRoot: path.join(COMPANION_HOME || path.join(ROOT, 'companion'), 'python'),
  proxyBase: `http://127.0.0.1:${PORT}/local/python`,
  fetchSource: async (url, signal) => {
    const response = await fetchOut(url, { timeoutMs: 25000, signal });
    if (!response.ok) throw new Error(`Python 脚本下载失败 HTTP ${response.status}`);
    return response.text();
  },
  log: line => console.log(line),
});

/* ------------------------------------------------------------------ */
/* Companion 进程                                                      */
/* ------------------------------------------------------------------ */

/** companion 空闲回收：JVM 常驻约 240MB，无调用超过该时长就退出，下次调用由 startCompanion 重新拉起。
 *  默认 10 分钟；设为 0 关闭回收。 */
const COMPANION_IDLE_MS = (() => {
  const raw = process.env.COMPANION_IDLE_MS;
  if (raw === undefined || raw === '') return 600000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 600000;
})();

function companionLog(line) {
  const c = state.companion;
  if (!c) return;
  c.logs.push(`${new Date().toISOString()} ${line}`);
  if (c.logs.length > 500) c.logs.splice(0, c.logs.length - 500);
}

/** 标记一次 companion 使用（开始）：计数 +1 并暂停空闲回收计时 */
function beginCompanionUse() {
  state.companionInFlight++;
  state.companionLastUsedAt = Date.now();
  if (state.companionIdleTimer) {
    clearTimeout(state.companionIdleTimer);
    state.companionIdleTimer = null;
  }
}

/** 标记一次 companion 使用（结束）：计数归零后按空闲时长重新排期 */
function endCompanionUse() {
  state.companionInFlight = Math.max(0, state.companionInFlight - 1);
  state.companionLastUsedAt = Date.now();
  if (state.companionInFlight === 0 && state.companion?.port) scheduleCompanionIdle();
}

function scheduleCompanionIdle(delayMs = COMPANION_IDLE_MS) {
  if (!COMPANION_IDLE_MS) return;
  if (state.companionIdleTimer) clearTimeout(state.companionIdleTimer);
  state.companionIdleTimer = setTimeout(releaseIdleCompanion, Math.max(1000, delayMs));
  state.companionIdleTimer.unref?.();
}

function releaseIdleCompanion() {
  state.companionIdleTimer = null;
  const c = state.companion;
  if (!c || !c.port) return;
  if (state.companionInFlight > 0) return; // 调用结束时会重新排期
  const idleFor = Date.now() - (state.companionLastUsedAt || c.startedAt || Date.now());
  if (idleFor < COMPANION_IDLE_MS) { scheduleCompanionIdle(COMPANION_IDLE_MS - idleFor); return; }
  console.log(`[companion] 空闲 ${Math.round(idleFor / 1000)}s，回收 JVM（约 240MB），下次调用时自动拉起`);
  companionLog('[idle] 空闲回收');
  stopCompanion();
  // Spider 载荷加载在 JVM 内存里，进程退出后要重新加载；Python worker 是独立进程，保留其状态
  for (const key of [...state.loadedSites.keys()]) {
    if (siteByKey(key)?.engine !== 'python') state.loadedSites.delete(key);
  }
}

function startCompanion() {
  const c = state.companion;
  if (c && c.port) return Promise.resolve(c.port);
  // 已退出的进程（含空闲回收）不能复用其 ready，需重新 spawn
  if (c && c.ready && !c.exited) return c.ready;
  if (!fs.existsSync(COMPANION_JAR)) {
    return Promise.reject(new Error(`companion jar 不存在: ${COMPANION_JAR}，请先运行 companion-build/build.sh`));
  }
  const proc = spawn('java', [
    // Match Android's default charset for payloads using new String(bytes) / getBytes().
    '-Dfile.encoding=UTF-8',
    // Precise DEX constructor translation preserves bytecode that HotSpot cannot verify.
    '-Xverify:none',
    '-Xms16m', '-Xmx192m', '-XX:MaxMetaspaceSize=96m', '-XX:+UseSerialGC', '-XX:MaxHeapFreeRatio=50', '-XX:MinHeapFreeRatio=20',
    ...(COMPANION_HOME ? [`-Duser.home=${COMPANION_HOME}`] : []),
    '-jar', COMPANION_JAR, '--port=0',
  ], { cwd: COMPANION_DIST, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  const comp = { proc, port: 0, ready: null, logs: [], startedAt: Date.now(), lastError: '', exited: false };
  state.companion = comp;

  comp.ready = new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      comp.lastError = 'companion 启动超时';
      reject(new Error(comp.lastError));
    }, 30000);
    proc.stdout.on('data', (d) => {
      const s = d.toString();
      buf += s;
      s.split(/\r?\n/).forEach((l) => { if (l.trim()) companionLog(l.trim()); });
      const m = buf.match(/\[COMPANION_READY\] PORT=(\d+)/);
      if (m) {
        clearTimeout(timer);
        comp.port = Number(m[1]);
        state.companionLastUsedAt = Date.now();
        if (state.companionInFlight === 0) scheduleCompanionIdle();
        resolve(comp.port);
      }
    });
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      s.split(/\r?\n/).forEach((l) => { if (l.trim()) companionLog('[err] ' + l.trim()); });
      const meaningful = s.split(/\r?\n/).filter(Boolean).pop();
      if (meaningful) comp.lastError = meaningful.slice(0, 400);
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      comp.port = 0;
      comp.exited = true;
      comp.lastError = comp.lastError || `companion exited (${code})`;
      companionLog(`[exit] code=${code}`);
      reject(new Error(comp.lastError));
    });
    proc.on('error', (e) => {
      clearTimeout(timer);
      comp.lastError = String(e.message || e);
      reject(e);
    });
  });
  // 防止未处理的 rejection 打印
  comp.ready.catch(() => {});
  return comp.ready;
}

function stopCompanion() {
  if (state.companionIdleTimer) {
    clearTimeout(state.companionIdleTimer);
    state.companionIdleTimer = null;
  }
  const c = state.companion;
  if (!c || !c.proc) return;
  // 立即标记为已退出，避免 kill 到 exit 事件之间到达的调用复用这个即将退出的端口
  c.port = 0;
  c.exited = true;
  const proc = c.proc;
  try { proc.kill(); } catch {}
}

function companionCall(urlPath, body, timeoutMs = 150000, signal) {
  if (!state.companion || !state.companion.port) throw new Error('companion 未运行');
  signal?.throwIfAborted();
  beginCompanionUse();
  const base = `http://127.0.0.1:${state.companion.port}`;
  const rpcId = signal || urlPath.startsWith('/spider/') ? crypto.randomUUID() : undefined;
  const cancel = () => {
    fetch(base + '/spider/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rpcId }), signal: AbortSignal.timeout(3000) }).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  return fetch(base + urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...(rpcId ? { rpcId } : {}) }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  }).then(async (r) => {
    const txt = await r.text();
    let data;
    try { data = JSON.parse(txt); } catch { data = { code: -99, error: txt.slice(0, 500) }; }
    return { status: r.status, data };
  }).finally(() => {
    signal?.removeEventListener('abort', cancel);
    endCompanionUse();
  });
}

function companionGet(urlPath, query = {}, timeoutMs = 35000) {
  if (!state.companion || !state.companion.port) throw new Error('companion 未运行');
  beginCompanionUse();
  const url = new URL(`http://127.0.0.1:${state.companion.port}${urlPath}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).then(async (r) => {
    const txt = await r.text();
    let data;
    try { data = JSON.parse(txt); } catch { data = { code: -99, error: txt.slice(0, 500) }; }
    return { status: r.status, data };
  }).finally(() => endCompanionUse());
}

/* ------------------------------------------------------------------ */
/* Spider 站点                                                          */
/* ------------------------------------------------------------------ */

function siteByKey(key) {
  if (!state.config) return null;
  return state.config.sites.find((s) => s.key === key) || null;
}

async function loadSpiderSite(site, signal, deadline) {
  signal?.throwIfAborted();
  if (!site.usesCompanion) return { ok: true };
  if (site.unsupported) return { ok: false, error: '当前来源类型暂不支持' };
  if (site.engine === 'python') {
    const result = await pythonRuntime.load(site, signal);
    if (siteByKey(site.key) === site) state.loadedSites.set(site.key, { ...result, at: Date.now() });
    return result;
  }
  const prev = state.loadedSites.get(site.key);
  if (prev && prev.ok) return prev;

  // Different sources initialize in parallel; identical source loads share work.
  return sharedTask(state.siteLoads, site, async signal => {
    signal?.throwIfAborted();
    await startCompanion();
    signal.throwIfAborted();
    let jarSpec = site.jar;
    if (/\.js(?:[?#]|$)/i.test(site.api) && /^https?:\/\//i.test(site.ext || '')) {
      const scripts = await materializeScripts(site, SCRIPT_CACHE, PORT, async (url) => {
        signal.throwIfAborted();
        const response = await fetchOut(url, { timeoutMs: 30000, signal });
        if (!response.ok) throw new Error(`JS 脚本下载失败：HTTP ${response.status}`);
        return await response.text();
      });
      site.runtimeApi = scripts.api;
      site.runtimeExt = scripts.ext;
      jarSpec = '';
    } else try {
      jarSpec = await sharedTask(state.jarDownloads, site.jar, downloadSignal => materializeJar(site, downloadSignal), signal);
    } catch (e) {
      signal.throwIfAborted();
      console.warn('[jar] 预下载失败，交回 companion 直连:', e.message);
      companionLog('[jar] pre-download failed: ' + e.message);
    }
    signal.throwIfAborted();
    const res = await companionCall('/spider/load', {
      key: site.key, api: site.runtimeApi || site.api, ext: site.runtimeExt ?? site.ext ?? '', jar: jarSpec ?? '',
      timeoutMs: String(deadline ? Math.max(1, deadline - Date.now()) : 180000),
    }, 190000, signal);
    const ok = res.status === 200 && res.data && res.data.code === 0;
    const nativeInitFailed = /JNI_OnLoad requested exit_group/.test(res.data?.detail || '');
    const out = { ok, error: ok ? '' : nativeInitFailed ? '原生库初始化失败，当前运行环境尚不兼容此源'
      : (res.data?.error || res.data?.detail || `HTTP ${res.status}`),
      ...(ok ? {} : { stage: res.data?.stage || '', detail: res.data?.detail || '' }), at: Date.now() };
    if (siteByKey(site.key) === site) state.loadedSites.set(site.key, out);
    return out;
  }, signal);
}

/** 把远程 spider jar 预下载到本地，再以 localhost URL 交给 companion（走系统代理）。 */
async function materializeJar(site, signal) {
  const spec = site.jar;
  if (!spec || !/^https?:\/\//i.test(spec.split(';md5;')[0])) return spec;
  const idx = spec.indexOf(';md5;');
  const url = idx >= 0 ? spec.slice(0, idx) : spec;
  const md5 = idx >= 0 ? spec.slice(idx + 5).trim().toLowerCase() : '';
  fs.mkdirSync(JAR_CACHE, { recursive: true });
  const name = (md5 || crypto.createHash('md5').update(url).digest('hex')) + '.jar';
  const file = path.join(JAR_CACHE, name);

  if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
    const res = await fetchOut(url, { timeoutMs: 120000, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const actual = crypto.createHash('md5').update(buf).digest('hex');
    if (md5 && actual !== md5) throw new Error(`md5 不符（期望 ${md5}，实际 ${actual}）`);
    fs.writeFileSync(file, buf);
    companionLog(`[jar] downloaded ${name} (${buf.length} bytes)`);
  }
  // companion 与本进程同机，固定用回环地址（HOST 可能是 0.0.0.0）
  return `http://127.0.0.1:${PORT}/local/jar/${name}${md5 ? `;md5;${md5}` : ''}`;
}

async function spiderCall(site, method, params = {}, timeoutMs = 120000, signal) {
  if (site.engine === 'python') return pythonRuntime.call(site, method, params, signal, timeoutMs);
  const load = await loadSpiderSite(site, signal, params.deadline);
  signal?.throwIfAborted();
  if (!load.ok) throw new Error(`站点加载失败: ${load.error || 'unknown'}`);
  const { deadline, ...callParams } = params;
  const remainingMs = deadline ? Math.max(1, deadline - Date.now()) : timeoutMs;
  const body = {
    siteKey: site.key, api: site.runtimeApi || site.api, ext: site.runtimeExt ?? site.ext ?? '', jar: site.runtimeApi ? '' : site.jar ?? '',
    method, timeoutMs: String(Math.min(timeoutMs, remainingMs)), ...callParams,
    netdiskCredentials: credentials.netdiskValues(netdiskScope(site)),
  };
  const res = await companionCall('/spider/call', body, timeoutMs + 15000, signal);
  if (!res.data || res.data.code !== 0) {
    const msg = res.data?.error || res.data?.detail || `HTTP ${res.status}`;
    throw new Error(`${msg}${res.data?.stage ? ` (stage=${res.data.stage})` : ''}`);
  }
  const data = res.data.data;
  if (typeof data === 'string') {
    try { return JSON.parse(data); } catch { return data; }
  }
  return data ?? {};
}

/* ------------------------------------------------------------------ */
/* CMS 站点                                                             */
/* ------------------------------------------------------------------ */

async function httpGet(url, { query, headers = {}, timeout = 25000, signal } = {}) {
  const u = new URL(url);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
  }
  const deadline = AbortSignal.timeout(timeout);
  const res = await fetchDirect(u, {
    headers: mergeHeaders({ 'User-Agent': UA, Accept: 'application/json, text/xml, application/xml, text/html, */*' }, headers),
    timeoutMs: externalFetch === fetch ? timeout : Math.ceil(timeout / 2),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${u}`);
  return res.text();
}

const cms = createCmsClient(httpGet);

function parsePlaySources(obj) {
  const from = firstString(obj.vod_play_from);
  const url = firstString(obj.vod_play_url);
  const sources = [];
  if (!url) return sources;
  const urlGroups = url.split('$$$');
  const fromNames = urlGroups.map((_, i) => from.split('$$$')[i] || '默认线路');
  fromNames.forEach((name, i) => {
    const group = urlGroups[i] || '';
    const episodes = [];
    for (const ep of group.split('#')) {
      const s = ep.trim();
      if (!s) continue;
      const idx = s.indexOf('$');
      if (idx >= 0) {
        const epName = s.slice(0, idx).trim();
        const epUrl = s.slice(idx + 1).trim();
        if (epUrl) episodes.push({ name: epName || '正片', url: epUrl });
      } else {
        episodes.push({ name: '正片', url: s });
      }
    }
    if (episodes.length) sources.push({ name: name.trim() || '默认线路', episodes });
  });
  return sources;
}

async function cmsDetail(site, id) {
  const detail = normalizeDetail({ list: [await cms.detail(site, id)] }, site);
  // CMS catalogues commonly put web share pages before their direct media line.
  detail.sources.sort((a, b) => Number(isDirectMedia(b.episodes[0]?.url || ''))
    - Number(isDirectMedia(a.episodes[0]?.url || '')));
  return detail;
}

/* ------------------------------------------------------------------ */
/* 播放解析                                                             */
/* ------------------------------------------------------------------ */

function isDirectMedia(url) {
  const l = url.toLowerCase();
  return /\.(m3u8|mp4|flv|ts|mkv)([?#@]|$)/.test(l) || l.startsWith('rtmp://') || l.startsWith('rtsp://');
}

/**
 * 加固载荷会把真实播放地址包成 `http://127.0.0.1:9978/proxy?do=m3u8&url=...`
 * 或 `/proxy/<base64url>`（本应由载荷侧的 GuardProxyServer 改写）。
 * Web 端没有该本地服务，这里直接把内层 url 取出来。
 */
function unwrapLocalProxy(raw) {
  let url = String(raw || '');
  for (let depth = 0; depth < 3; depth++) {
    let u;
    try { u = new URL(url); } catch { return url; }
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) return url;
    if (!u.pathname.startsWith('/proxy')) return url;
    let inner = u.searchParams.get('url');
    if (inner) return decodeURIComponent(inner);
    const tail = u.pathname.replace(/^\/proxy\/?/, '');
    if (!tail) return url;
    try {
      const decoded = Buffer.from(tail, 'base64url').toString('utf8').replace(/^\?/, '');
      const params = new URLSearchParams(decoded);
      inner = params.get('url');
      if (inner) return decodeURIComponent(inner);
    } catch { return url; }
    return url;
  }
  return url;
}

async function runParser(parses, rawUrl, headers = {}) {
  for (const p of parses) {
    if (p.type !== 1 || !p.url) continue;
    try {
      const target = p.url + rawUrl;
      const res = await fetchDirect(target, {
        headers: mergeHeaders({ 'User-Agent': UA }, p.header, headers),
        timeoutMs: 15000,
      });
      if (!res.ok) continue;
      const t = await res.text();
      let obj;
      try { obj = JSON.parse(t); } catch { continue; }
      const url = firstString(obj.url, obj?.data?.url);
      if (url) return { url, headers: p.header || {} };
    } catch {}
  }
  return null;
}

function isBiliSite(site) {
  return /bili/i.test(String(site?.api || '')) || /哔哩|哔哔/.test(String(site?.name || ''));
}

const resolveBiliPlayback = createBiliResolver(fetchDirect, UA);
const repairBiliDetail = createBiliDetailRepair(fetchDirect, UA);
const resolveLivePlayback = createLiveResolver(fetchDirect, UA);

async function spiderPlay(site, flag, id, options = {}) {
  const live = await resolveLivePlayback(site, id);
  if (live) return live;
  if (isBiliSite(site)) {
    const resolved = await resolveBiliPlayback(id, options.biliCookie);
    if (resolved) return resolved;
  }
  const data = await spiderCall(site, 'playerContent', { flag, id }, 120000);
  let rawUrl = firstString(data.url);
  if (!rawUrl) throw new Error('Spider 未返回播放地址');
  rawUrl = unwrapLocalProxy(rawUrl);
  const parse = asInt(data.parse, 0);
  const jx = asInt(data.jx, 0);
  if (firstString(data.playUrl)) throw new Error('暂不支持 Spider 网页解析前缀(playUrl)');
  let headers = {};
  if (typeof data.header === 'string' && data.header.trim()) {
    try { headers = JSON.parse(data.header); } catch {}
  } else if (data.header && typeof data.header === 'object') {
    headers = data.header;
  }
  if (isBiliSite(site)) {
    const resolved = await resolveBiliPlayback(rawUrl, String(options.biliCookie || '').trim());
    if (resolved) return resolved;
  }
  if (parse === 1 || jx === 1) {
    const resolved = await runParser(state.config?.parses || [], rawUrl, headers);
    if (!resolved) throw new Error('解析接口均未返回可播放地址');
    return { url: resolved.url, headers: { ...headers, ...resolved.headers }, needsParse: true };
  }
  return { url: rawUrl, headers, needsParse: false,
    isLive: !!livePlatform(site, rawUrl) || /^csp_Alllive(?:Guard)?$/i.test(site.api) };
}

async function cmsPlay(site, rawUrl) {
  const media = cmsImage(rawUrl, site);
  const url = media.pic;
  const headers = media.picHeaders || {};
  if (!url) throw new Error('CMS 未返回播放地址');
  if (isDirectMedia(url)) return { url, headers, needsParse: false };
  // Some direct media endpoints have no file extension. Inspect a small response
  // before deciding that the address needs a JSON parser.
  if (/^https?:\/\//i.test(url)) {
    try {
      const upstream = await fetchDirect(url, {
        headers: { 'user-agent': UA, ...headers, range: 'bytes=0-511' },
        signal: AbortSignal.timeout(8000), redirect: 'follow',
      });
      let type;
      try {
        const ct = upstream.headers.get('content-type') || '';
        if (upstream.ok) {
          if (/mpegurl/i.test(ct)) type = 'hls';
          else if (/video\/mp4/i.test(ct)) type = 'mp4';
          else if (/video\/(?:x-)?flv/i.test(ct)) type = 'flv';
          else if (/video\/mp2t/i.test(ct)) type = 'ts';
          else if (/octet-stream|text\/plain/i.test(ct)) {
            const reader = upstream.body.getReader();
            try {
              const bytes = Buffer.from((await reader.read()).value || []);
              if (bytes.toString('utf8').trimStart().startsWith('#EXTM3U')) type = 'hls';
              else if (bytes.subarray(4, 8).toString() === 'ftyp') type = 'mp4';
            } finally { await reader.cancel(); }
          }
        }
      } finally { if (upstream.body && !upstream.body.locked) await upstream.body.cancel(); }
      if (type) return { url: upstream.url || url, headers, type, needsParse: false };
    } catch {}
  }
  const parses = state.config?.parses || [];
  const resolved = await runParser(site.playUrl ? [{ type: 1, url: site.playUrl }, ...parses] : parses, url, headers);
  if (resolved) return { url: resolved.url, headers: mergeHeaders(headers, resolved.headers), needsParse: true };
  throw new Error('CMS 播放地址需要解析，但解析接口未返回可播放地址，请切换直链线路或配置 JSON 解析接口');
}

/* ------------------------------------------------------------------ */
/* 媒体代理                                                             */
/* ------------------------------------------------------------------ */

/**
 * 生成代理播放地址。开启鉴权时把调用方的 token 一并写进 URL，
 * 这样 hls.js / <video> 这类无法自定义请求头的客户端也能通过鉴权，
 * 且子清单、分片、AES key 的改写会沿用同一个 token。
 */
function proxyStreamUrl(url, headers = {}, token = '') {
  if (!url) return '';
  const parts = [`u=${encodeURIComponent(b64u(url))}`];
  if (headers && Object.keys(headers).length) parts.push(`h=${encodeURIComponent(encodeHeaders(headers))}`);
  if (AUTH_ENABLED && token) parts.push(`t=${encodeURIComponent(token)}`);
  return `/api/stream?${parts.join('&')}`;
}

async function handleLiveProxy(req, res, params) {
  if (!state.config) throw new HttpError(400, '尚未加载配置');
  const config = state.config;
  let scope, source;
  let rawUrl = params.url;
  if (params.scope) {
    scope = state.liveProxyScopes.get(String(params.scope));
    if (!scope || scope.config !== config) throw new HttpError(404, '直播代理已失效，请重新获取频道清单');
  } else {
    if (params.name !== undefined) {
      source = config.lives.find(live => live?.name === String(params.name));
      if (!source) throw new HttpError(404, '直播源不存在');
    } else if (params.index !== undefined) {
      if (!/^\d+$/.test(String(params.index))) throw new HttpError(400, 'index 必须是从 0 开始的直播源序号');
      source = config.lives[Number(params.index)];
      if (!source) throw new HttpError(404, '直播源不存在');
    } else if (rawUrl) {
      source = config.lives.find(live => live?.url === rawUrl);
    } else {
      throw new HttpError(400, '缺少直播源 name、index 或代理 url');
    }
    rawUrl = rawUrl || source?.url;
    const jar = source?.jar ? normalizeJar(config.configUrl, source.jar) : config.spider;
    if (!jar) throw new HttpError(422, '配置未提供直播代理 jar（spider）');
    const headers = { ...(source?.header || {}) };
    if (source?.ua) headers['User-Agent'] = source.ua;
    const id = crypto.createHash('sha256').update(JSON.stringify([state.liveProxyEpoch, jar, headers])).digest('hex').slice(0, 24);
    scope = state.liveProxyScopes.get(id);
    if (!scope) {
      scope = { id, jar, headers, config, companion: null, port: 0 };
      state.liveProxyScopes.set(id, scope);
    }
  }
  const target = proxyUrl(rawUrl);
  if (!target) throw new HttpError(400, 'url 必须是本地 /proxy?do=... 或 /proxy/<base64url> 地址');

  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.on('close', disconnect);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240000)]);
  // 直播代理在整条流生命周期内直接走 companion 的端口，期间禁止空闲回收
  let holdingCompanion = false;
  try {
    await startCompanion();
    beginCompanionUse();
    holdingCompanion = true;
    signal.throwIfAborted();
    if (scope.companion !== state.companion || !scope.port) {
      await sharedTask(state.liveProxyLoads, scope, async loadSignal => {
        const companion = state.companion;
        const jar = await sharedTask(state.jarDownloads, scope.jar,
          downloadSignal => materializeJar({ jar: scope.jar }, downloadSignal), loadSignal);
        const result = await companionCall('/spider/proxy/load', {
          key: scope.id, jar, timeoutMs: '180000',
        }, 190000, loadSignal);
        if (result.status !== 200 || result.data?.code !== 0 || !Number.isInteger(result.data.port)) {
          throw new HttpError(result.status === 504 ? 504 : 502, '直播代理载荷加载失败', {
            stage: result.data?.stage || '', detail: result.data?.detail || result.data?.error || '',
          });
        }
        scope.companion = companion;
        scope.port = result.data.port;
      }, signal);
    }
    if (state.config !== config) throw new HttpError(409, '配置已切换，请重新获取频道清单');
    // Always select this jar's actual port; the subscription may hard-code 9978.
    target.hostname = '127.0.0.1';
    target.port = String(scope.port);
    const headers = { 'User-Agent': UA, ...scope.headers };
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(target, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]), redirect: 'error' });
    if (!upstream.ok && upstream.status !== 206) {
      throw new HttpError(upstream.status >= 400 ? upstream.status : 502, '直播代理请求失败', {
        detail: (await upstream.text()).slice(0, 500),
      });
    }
    const proxyLink = url => {
      const query = new URLSearchParams({ scope: scope.id, url });
      if (AUTH_ENABLED && req.authToken) query.set('t', req.authToken);
      return absoluteUrl(req, '/api/live/proxy?' + query);
    };
    const streamLink = url => absoluteUrl(req, proxyStreamUrl(url, scope.headers, req.authToken || ''));
    const ct = upstream.headers.get('content-type') || 'application/octet-stream';
    const textual = /text|json|mpegurl|xml/i.test(ct);
    if (textual) {
      const body = await upstream.text();
      if (!body.trim()) throw new HttpError(502, '直播代理返回空内容', { stage: 'proxy' });
      const hls = isHlsPlaylist(body);
      const rewritten = rewriteProxyBody(body, target, proxyLink, streamLink, hls);
      res.setHeader('Cache-Control', 'no-store');
      return text(res, upstream.status, rewritten, hls ? 'application/vnd.apple.mpegurl; charset=utf-8' : ct);
    }
    const out = { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) out[name] = value;
    }
    res.writeHead(upstream.status, out);
    const stream = require('stream').Readable.fromWeb(upstream.body);
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy()).pipe(res);
    await new Promise(resolve => res.once('close', resolve));
  } catch (e) {
    if (controller.signal.aborted) return;
    if (signal.aborted || e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new HttpError(504, '直播代理请求超时', { hint: '可通过 /api/ui/events 检查来源是否在等待登录操作' });
    }
    if (e.status) throw e;
    throw new HttpError(502, '直播代理解析失败', { detail: e.message });
  } finally {
    res.removeListener('close', disconnect);
    if (holdingCompanion) endCompanionUse();
  }
}

function rewritePlaylist(body, baseUrl, headers, token) {
  const replace = (u) => {
    try {
      const abs = new URL(u, baseUrl).toString();
      return proxyStreamUrl(abs, headers, token);
    } catch { return u; }
  };
  return body.split(/\r?\n/).map((line) => {
    const s = line.trim();
    if (!s) return line;
    if (s.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${replace(u)}"`);
    }
    return replace(s);
  }).join('\n');
}

async function handleStream(req, res, urlObj) {
  const target = unb64u(urlObj.searchParams.get('u'));
  if (!target || !/^https?:\/\//i.test(target)) return json(res, 400, { error: '缺少有效 url' });
  const extra = decodeHeaders(urlObj.searchParams.get('h'));
  const headers = mergeHeaders({ 'User-Agent': UA }, extra);
  if (req.headers.range) headers.range = req.headers.range;

  let upstream;
  try {
    upstream = await fetchDirect(target, { headers, redirect: 'follow' });
  } catch (e) {
    return json(res, 502, { error: '拉流失败: ' + e.message });
  }
  if (!upstream.ok && upstream.status !== 206) {
    const body = await upstream.text().catch(() => '');
    return json(res, upstream.status, { error: `上游 ${upstream.status}`, detail: body.slice(0, 300), url: target });
  }

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  const finalUrl = upstream.url || target;
  let isPlaylist = /mpegurl|x-mpegurl/i.test(ct) || new URL(finalUrl).pathname.toLowerCase().endsWith('.m3u8');
  let plainBody;
  if (!isPlaylist && /^text\/plain\b/.test(ct)) {
    plainBody = await upstream.text();
    isPlaylist = isHlsPlaylist(plainBody);
  }

  if (isPlaylist) {
    let body = plainBody ?? await upstream.text();
    body = rewritePlaylist(body, finalUrl, extra, req.authToken || '');
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    return res.end(buf);
  }
  if (plainBody !== undefined) return text(res, upstream.status, plainBody, ct);

  const passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
  const out = { 'Access-Control-Allow-Origin': '*' };
  for (const h of passHeaders) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  if (!out['content-type']) out['content-type'] = 'application/octet-stream';
  res.writeHead(upstream.status, out);
  if (req.method === 'HEAD') return res.end();
  const { Readable } = require('stream');
  const stream = Readable.fromWeb(upstream.body);
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}

async function handleImage(req, res, urlObj) {
  const image = parseImageRequest(unb64u(urlObj.searchParams.get('u')));
  const extra = decodeHeaders(urlObj.searchParams.get('h'));
  const headers = mergeHeaders(extra, image.headers);
  const target = image.url;
  if (!target || !/^https?:\/\//i.test(target)) return json(res, 400, { error: '缺少有效 url' });
  try {
    const upstream = await fetchDirect(target, {
      headers: { 'user-agent': UA, referer: urlObj.searchParams.get('r') || '', ...headers },
      timeoutMs: 20000,
    });
    if (!upstream.ok) return json(res, upstream.status, { error: '图片拉取失败' });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Content-Length': buf.length,
      'Cache-Control': headers.cookie || headers.authorization ? 'private, no-store' : 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  } catch (e) {
    json(res, 502, { error: e.message });
  }
}

/* ------------------------------------------------------------------ */
/* 业务路由                                                             */
/* ------------------------------------------------------------------ */

async function setConfigFromUrl(configUrl) {
  const res = await fetchOut(configUrl, {
    headers: { 'User-Agent': UA, Accept: '*/*' },
    timeoutMs: 30000,
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`配置拉取失败 HTTP ${res.status}`);
  const raw = await res.text();
  const decoded = decodeConfig(raw);
  if (!decoded) throw new Error('配置无法解码（不是有效的 TVBox JSON/Base64/<pre>）');
  return applyConfigSnapshot(decoded, configUrl);
}

function applyConfigSnapshot(decoded, configUrl, persist = true) {
  // 多仓：{"urls":[{"name","url"}]}
  if (decoded && !Array.isArray(decoded) && Array.isArray(decoded.urls)) {
    const entries = decoded.urls.map((e) => {
      const name = String(e?.name ?? '').trim();
      const u = String(e?.url ?? '').trim();
      return { name: name || u, url: resolveAsset(configUrl, u) };
    }).filter((e) => /^https?:\/\//i.test(e.url));
    if (!entries.length) throw new Error('多仓清单为空');
    if (persist) configStore.save(configUrl, decoded);
    state.depotEntries = entries;
    state.config = null;
    state.liveProxyScopes.clear();
    state.liveProxyEpoch = crypto.randomUUID();
    state.loadedSites.clear();
    pythonRuntime.close();
    return { kind: 'depot', entries, configUrl };
  }
  if (Array.isArray(decoded)) throw new Error('配置顶层是数组，当前仅支持对象配置');

  const config = normalizeConfig(decoded, configUrl);
  if (persist) configStore.save(configUrl, decoded);
  state.config = config;
  state.liveProxyScopes.clear();
  state.liveProxyEpoch = crypto.randomUUID();
  state.depotEntries = null;
  state.loadedSites.clear();
  pythonRuntime.close();
  return {
    kind: 'config',
    configUrl,
    siteCount: config.sites.length,
    parseCount: config.parses.length,
    liveCount: config.lives.length,
    spider: config.spider,
    sites: config.sites.map((s) => ({
      key: s.key, name: s.name, type: s.type, api: s.api,
      usesCompanion: s.usesCompanion, unsupported: s.unsupported, engine: s.engine,
      searchable: s.searchable,
      loginSiteKey: s.loginSiteKey,
    })),
  };
}

async function getPage(site, kind, params) {
  if (site.usesCompanion) {
    if (kind === 'home') {
      const home = await spiderCall(site, 'homeContent', { filter: String(params.filter ?? true) });
      if (site.engine === 'python' && !home?.list?.length) {
        const videos = await spiderCall(site, 'homeVideoContent');
        if (videos?.list?.length) return { ...home, list: videos.list };
      }
      return home;
    }
    if (kind === 'category') return await spiderCall(site, 'categoryContent', {
      tid: params.tid, pg: String(params.pg ?? 1), filter: String(params.filter ?? true),
      extend: params.extend || {},
    });
    if (kind === 'search') return await spiderCall(site, 'searchContent', {
      wd: params.wd, quick: String(params.quick ?? false), pg: String(params.pg ?? 1),
      deadline: params.deadline,
    }, params.timeoutMs ?? 120000, params.signal);
  }
  if (kind === 'home') return await cms.home(site);
  if (kind === 'category') return await cms.category(site, params.tid, params.pg ?? 1);
  if (kind === 'search') return await cms.search(site, params.wd, params.pg ?? 1, params.signal);
  throw new Error('未知请求');
}

function normalizePage(data, site) {
  const d = data && typeof data === 'object' ? data : {};
  const list = Array.isArray(d.list) ? d.list : [];
  const cls = Array.isArray(d.class) ? d.class : [];
  return {
    page: asInt(d.page, 1),
    pagecount: asInt(d.pagecount, 1),
    total: asInt(d.total, list.length),
    limit: asInt(d.limit, list.length || 20),
    categories: cls.map((c) => ({
      id: firstString(c.type_id, c.id, c.class_id, c.tid),
      name: firstString(c.type_name, c.name, c.class_name, c.tname),
    })).filter((c) => c.id && c.name),
    list: list.map((item) => ({
      id: firstString(item.vod_id, item.id),
      name: firstString(item.vod_name, item.name),
      ...(site && !site.usesCompanion ? cmsImage(firstString(item.vod_pic, item.pic), site)
        : { pic: firstString(item.vod_pic, item.pic) }),
      remarks: firstString(item.vod_remarks, item.remarks, item.note),
      typeName: firstString(item.type_name, item.typeName, item.vod_class, item.type),
      year: firstString(item.vod_year, item.year),
      area: firstString(item.vod_area, item.area),
      score: firstString(item.vod_score, item.score, item.rating),
      tag: firstString(item.vod_tag, item.tag),
      action: firstString(item.action),
    })).filter((i) => i.id || i.name || i.action).map(item => catalogueItem(item, site)),
  };
}

function normalizeDetail(data, site) {
  const list = data?.list;
  const raw = Array.isArray(list) ? list[0] : (data && typeof data === 'object' ? data : null);
  if (!raw) throw new Error('详情为空');
  const sources = parsePlaySources(raw);
  return {
    item: {
      id: firstString(raw.vod_id, raw.id),
      name: firstString(raw.vod_name, raw.name),
      ...(site && !site.usesCompanion ? cmsImage(firstString(raw.vod_pic, raw.pic), site)
        : { pic: firstString(raw.vod_pic, raw.pic) }),
      remarks: firstString(raw.vod_remarks, raw.remarks, raw.note),
      typeName: firstString(raw.type_name, raw.typeName, raw.vod_class, raw.type),
      year: firstString(raw.vod_year, raw.year),
      area: firstString(raw.vod_area, raw.area),
      actor: firstString(raw.vod_actor, raw.actor),
      director: firstString(raw.vod_director, raw.director),
      content: firstString(raw.vod_content, raw.content, raw.des),
      score: firstString(raw.vod_score, raw.score, raw.rating),
    },
    sources,
  };
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function mediaType(url) {
  const l = String(url || '').toLowerCase();
  if (l.includes('.m3u8')) return 'hls';
  if (l.includes('.mp4')) return 'mp4';
  if (l.includes('.flv')) return 'flv';
  if (/\.ts(\?|$)/.test(l)) return 'ts';
  if (l.startsWith('rtmp://')) return 'rtmp';
  if (l.startsWith('rtsp://')) return 'rtsp';
  return 'other';
}

function requireConfig() {
  if (!state.config) throw new HttpError(400, '尚未加载配置，请先调用 POST /api/config');
}

function findSite(key) {
  const k = String(key || '').trim();
  if (!k) return null;
  return siteByKey(k) || state.config?.sites.find((s) => s.name === k)
    || state.config?.sites.find((s) => s.name.includes(k)) || null;
}

async function fetchDetail(site, id) {
  if (site.usesCompanion) {
    const detail = normalizeDetail(await spiderCall(site, 'detailContent', { id: String(id) }));
    return isBiliSite(site) ? repairBiliDetail(detail, id) : detail;
  }
  return await cmsDetail(site, String(id));
}

async function playByFlag(site, flag, id, options = {}) {
  if (isBiliSite(site)) options = { ...options, biliCookie: credentials.resolveBiliCookie(options.biliCookie) };
  return site.usesCompanion ? await spiderPlay(site, flag, id, options) : await cmsPlay(site, id);
}

/**
 * 一步解析：片名（或 id）→ 详情 → 选线路/选集 → playerContent → 可直接播放的地址。
 * 第三方只需一次调用即可拿到 stream。
 */
async function resolvePlayback(req, body) {
  requireConfig();
  const t0 = Date.now();
  const site = findSite(firstString(body.site, body.key, body.siteKey));
  if (!site) throw new HttpError(404, `站点不存在: ${firstString(body.site, body.key, body.siteKey) || '(空)'}`);

  let item = null;
  let detail;
  const vid = firstString(body.id, body.vodId, body.vod_id);
  if (vid) {
    detail = await fetchDetail(site, vid);
  } else {
    const wd = firstString(body.name, body.wd, body.keyword, body.q);
    if (!wd) throw new HttpError(400, '缺少 name（片名）或 id（影片 ID）');
    let list = normalizePage(await getPage(site, 'search', { wd, pg: 1, quick: false })).list;
    if (!list.length) {
      // 部分源不支持搜索（searchContent 恒空），退回首页 + 首个分类里按片名匹配
      list = await findByName(site, wd);
    }
    if (!list.length) throw new HttpError(404, `站点「${site.name}」未搜索到「${wd}」`);
    item = list[asInt(body.pick, 0)] || list[0];
    detail = await fetchDetail(site, item.id);
  }

  const sources = detail.sources || [];
  if (!sources.length) throw new HttpError(502, `「${detail.item?.name || vid}」没有可播放线路`);

  const wantSource = firstString(body.source, body.flag, body.line);
  let si = body.sourceIndex !== undefined ? asInt(body.sourceIndex, 0) : -1;
  if (si < 0) {
    si = wantSource ? sources.findIndex((s) => s.name === wantSource || s.name.includes(wantSource)) : 0;
  }
  if (si < 0 || si >= sources.length) si = 0;
  const source = sources[si];
  const episodes = source.episodes || [];
  if (!episodes.length) throw new HttpError(502, `线路「${source.name}」没有选集`);

  const wantEpUrl = firstString(body.episodeUrl, body.epUrl);
  const wantEp = firstString(body.episode, body.ep, body.index);
  let ei = -1;
  if (wantEpUrl) ei = episodes.findIndex((e) => e.url === wantEpUrl);
  else if (wantEp) {
    ei = episodes.findIndex((e) => e.name === wantEp);
    if (ei < 0) {
      const n = asInt(wantEp, -1);
      if (n >= 0) ei = n;
    }
  }
  if (ei < 0) ei = 0;
  const episode = episodes[ei];

  const play = await playByFlag(site, source.name, episode.url, { biliCookie: body.biliCookie });
  const stream = proxyStreamUrl(play.url, play.headers || {}, req.authToken || '');

  return {
    site: { key: site.key, name: site.name, type: site.type, api: site.api },
    item: detail.item || item,
    source: { index: si, name: source.name, episodeCount: episodes.length },
    episode: { index: ei, name: episode.name, url: episode.url },
    url: play.url,
    type: play.type || mediaType(play.url),
    headers: play.headers || {},
    needsParse: !!play.needsParse,
    isLive: !!play.isLive,
    stream,
    streamUrl: absoluteUrl(req, stream),
    alternatives: sources.map((s, i) => ({ index: i, name: s.name, episodeCount: s.episodes.length })),
    elapsedMs: Date.now() - t0,
  };
}

function firstContentCategory(categories) {
  return categories.find((category) => !/登录|登陆|搜索|配置|设置|说明|帮助/i.test(String(category?.name || '')))
    || categories[0]
    || null;
}

/**
 * 片名兜底：搜索接口不可用时，用首页 + 首个分类的列表做子串匹配。
 * 只做精确/包含匹配，避免把不相干的片子当成结果。
 */
async function findByName(site, wd) {
  const kw = String(wd).toLowerCase();
  const seen = new Set();
  const out = [];
  const collect = (list) => {
    for (const it of list || []) {
      const name = String(it.name || '').toLowerCase();
      if (!name || seen.has(it.id)) continue;
      if (name === kw || name.includes(kw) || kw.includes(name)) {
        seen.add(it.id);
        out.push(it);
      }
    }
  };
  try {
    const home = normalizePage(await getPage(site, 'home', {}));
    collect(home.list);
    const firstCategory = firstContentCategory(home.categories || []);
    if (!out.length && firstCategory) {
      const cat = normalizePage(await getPage(site, 'category', { tid: firstCategory.id, pg: 1 }));
      collect(cat.list);
    }
  } catch {}
  return out;
}

function healthStatus() {
  return {
    status: 'ok',
    version: VERSION,
    auth: AUTH_ENABLED,
    companion: { running: !!state.companion?.port },
    configLoaded: !!state.config,
    sites: state.config?.sites.length || 0,
  };
}

/* ------------------------------------------------------------------ */
/* 站点健康复测（只标记，不删除站点）                                     */
/* ------------------------------------------------------------------ */

const RETEST_CONCURRENCY = Math.max(1, Number(process.env.RETEST_CONCURRENCY) || 12);
const RETEST_SITE_TIMEOUT_MS = Math.max(1000, Number(process.env.RETEST_SITE_TIMEOUT_MS) || 12000);
// Spider(companion) 站点：Python/Java 的 load+init 常要十多秒（例：看片狂人 init 逐个探测 7 个镜像 28s，
// 含下载/加载本地实测 ~38s），12s/45s 都会把「本身健康但慢」的站点误判失败。默认给 90s：留足 init + 搜索。
const RETEST_COMPANION_TIMEOUT_MS = Math.max(1000, Number(process.env.RETEST_COMPANION_TIMEOUT_MS) || 90000);
const RETEST_TOTAL_TIMEOUT_MS = Math.max(5000, Number(process.env.RETEST_TOTAL_TIMEOUT_MS) || 400000);

/** 对单个站点做一次实测（与聚合搜索等价的一次搜索调用，成功即返回，失败抛错） */
async function retestSite(site, wd, timeoutMs) {
  await getPage(site, 'search', {
    wd, pg: 1, quick: false, timeoutMs, deadline: Date.now() + timeoutMs, signal: AbortSignal.timeout(timeoutMs),
  });
}

/** 站点该用多久的复测超时：显式传入就按传入值；
 *  否则 Spider 站点（Python/Java）用 45s（load+init 常要 20s 以上），CMS 用 12s。 */
function retestTimeoutFor(site, override) {
  if (override) return override;
  return site.usesCompanion ? RETEST_COMPANION_TIMEOUT_MS : RETEST_SITE_TIMEOUT_MS;
}

/**
 * 一轮低速复测：并发比聚合搜索低、单站超时更长，只测给定 key 列表。
 * 成功 → 清掉该站点的连续失败计数；失败 → strikes+1，连续达到阈值后标记 disabled。
 * 返回里的 skippedKeys 是因本轮总时限没轮到、需要下一轮再测的站点（不计失败）。
 */
async function runRetestBatch(keys, wd, { concurrency = RETEST_CONCURRENCY,
  siteTimeoutMs = 0, totalMs = RETEST_TOTAL_TIMEOUT_MS } = {}) {
  const deadlineAt = Date.now() + totalMs;
  const sites = keys.map((k) => siteByKey(k)).filter(Boolean);
  const summary = { total: sites.length, ok: 0, failed: 0, skipped: 0, disabled: 0,
    newlyDisabled: [], skippedKeys: [], results: [] };
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= sites.length) return;
      const site = sites[index];
      if (Date.now() >= deadlineAt) { summary.skipped++; summary.skippedKeys.push(site.key); continue; }
      const budget = retestTimeoutFor(site, siteTimeoutMs);
      const ms = Math.max(1000, Math.min(budget, deadlineAt - Date.now()));
      try {
        await retestSite(site, wd, ms);
        siteHealth.recordOk(site.key);
        summary.ok++;
        summary.results.push({ key: site.key, name: site.name, ok: true });
      } catch (e) {
        const rec = siteHealth.recordFail(site.key, e?.message || String(e));
        summary.failed++;
        if (rec?.disabled) { summary.disabled++; summary.newlyDisabled.push(site.key); }
        summary.results.push({ key: site.key, name: site.name, ok: false,
          error: String(e?.message || e).slice(0, 200), strikes: rec?.strikes, disabled: !!rec?.disabled });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, sites.length) }, worker));
  return summary;
}

// 每批 48 个：并发 12 × 最慢 90s → 4 波 ≈ 360s，配合下面 totalMs=400s 能在单批内跑完
const RETEST_PASS_SIZE = Math.max(1, Number(process.env.RETEST_PASS_SIZE) || 48);

/** 把疑似站点丢进后台复测队列（同一 key 只保留一次，已有复测循环就合并进去） */
function queueRetest(keys, wd) {
  if (!wd) return 0;
  let queued = 0;
  for (const key of keys) {
    if (!siteByKey(key)) continue;
    if (siteHealth.isDisabled(key)) continue; // 已禁用的站点不再自动复测，需手动 reset/retest
    state.retestQueue.set(key, wd);
    queued++;
  }
  if (queued && !state.retestLoop) {
    state.retestLoop = (async () => {
      try {
        while (state.retestQueue.size) {
          const entries = [...state.retestQueue.entries()];
          state.retestQueue.clear();
          const byWd = new Map();
          for (const [key, keyword] of entries) {
            if (!byWd.has(keyword)) byWd.set(keyword, []);
            byWd.get(keyword).push(key);
          }
          for (const [keyword, list] of byWd) {
            // 分段：一轮复测太多会把总时限耗光，剩下的留到下一段继续
            for (let i = 0; i < list.length; i += RETEST_PASS_SIZE) {
              const chunk = list.slice(i, i + RETEST_PASS_SIZE);
              const summary = await runRetestBatch(chunk, keyword);
              console.log(`[site-health] 复测「${keyword}」(${i + 1}-${i + chunk.length}/${list.length}): `
                + `${summary.ok} 正常 / ${summary.failed} 失败 / 新增禁用 ${summary.newlyDisabled.length}`
                + (summary.skipped ? ` / 顺延 ${summary.skipped}` : ''));
              for (const key of summary.skippedKeys) state.retestQueue.set(key, keyword);
            }
          }
        }
      } catch (e) {
        console.error('[site-health] 复测循环异常:', e.message || e);
      } finally {
        state.retestLoop = null;
      }
    })();
  }
  return queued;
}

async function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;
  const body = req.method === 'POST' ? await readJsonBody(req) : {};
  // GET 允许用查询参数调用同一批接口，方便 curl / 第三方快速集成
  if (req.method === 'GET') {
    for (const [k, v] of urlObj.searchParams) {
      if (k !== 'token' && k !== 't' && !(k in body)) body[k] = v;
    }
  }

  if (p === '/api/health' && req.method === 'GET') {
    return json(res, 200, healthStatus());
  }

  if (p === '/api/status' && req.method === 'GET') {
    return json(res, 200, {
      version: VERSION,
      auth: AUTH_ENABLED,
      companion: state.companion ? {
        running: !!state.companion.port,
        port: state.companion.port,
        startedAt: state.companion.startedAt,
        lastError: state.companion.lastError,
      } : null,
      configLoaded: !!state.config,
      configUrl: state.config?.configUrl || configStore.data?.configUrl || null,
      sites: state.config?.sites.length || 0,
      loadedSites: [...state.loadedSites.entries()].map(([key, v]) => ({ key, ...v })),
    });
  }

  if (p === '/api/logs' && req.method === 'GET') {
    return json(res, 200, { logs: state.companion?.logs || [] });
  }

  if (p === '/api/credentials/bili' || p === '/api/credentials/netdisk') {
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'POST'].includes(req.method)) {
      res.setHeader('Allow', 'GET, POST');
      return json(res, 405, { error: '仅支持 GET 和 POST' });
    }
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: '请求体必须是 JSON 对象' });
      if (p === '/api/credentials/bili') {
        const status = req.method === 'POST' ? credentials.setBili(body.cookie) : credentials.biliStatus();
        return json(res, 200, { ok: true, ...status });
      }
      if (!state.config) return json(res, 400, { error: '尚未加载配置' });
      if (!body.key) return json(res, 400, { error: '缺少站点 key' });
      const site = siteByKey(body.key);
      if (!site) return json(res, 404, { error: '站点不存在' });
      const scope = netdiskScope(site);
      if (req.method === 'GET') return json(res, 200, { key: site.key, providers: credentials.netdiskStatus(scope) });
      if (!site.usesCompanion || site.unsupported || site.engine === 'python' || /\.js(?:[?#]|$)/i.test(site.api)) {
        return json(res, 422, { error: '当前网盘凭据接口仅支持 Java Cloud-drive 来源' });
      }
      const { provider, value } = netdiskCredential(body);
      const result = await spiderCall(site, 'setNetdiskCredential', { provider, credential: value });
      if (!result?.applied) return json(res, 422, { error: '此来源不支持直接注入网盘凭据，请重建 companion 或使用来源登录流程' });
      const status = credentials.setNetdisk(scope, provider, value);
      return json(res, 200, { ok: true, key: site.key, provider, applied: true, adapter: result.adapter, ...status });
    } catch (e) {
      // Credential values must not appear in responses or server logs, including third-party errors.
      return json(res, e.status || 502, { error: e.status ? e.message : '网盘凭据应用失败，请确认来源支持 Cloud-drive 且 companion 已重新构建' });
    }
  }

  if (p === '/api/ui/events' && req.method === 'POST') {
    if (!state.companion?.port) return json(res, 503, { error: 'companion 未运行' });
    const after = Number.isFinite(Number(body.after)) ? Math.trunc(Number(body.after)) : -1;
    const wait = Math.max(0, Math.min(25000, asInt(body.wait, 20000)));
    try {
      const result = await companionGet('/ui/events', { after, wait }, wait + 5000);
      return json(res, result.status, result.data);
    } catch (e) {
      return json(res, 502, { error: e.message || String(e) });
    }
  }

  if (p === '/api/ui/input' && req.method === 'POST') {
    if (!state.companion?.port) return json(res, 503, { error: 'companion 未运行' });
    try {
      const result = await companionCall('/ui/input', body, 10000);
      return json(res, result.status, result.data);
    } catch (e) {
      return json(res, 502, { error: e.message || String(e) });
    }
  }

  if (p === '/api/config' && req.method === 'POST') {
    const configUrl = String(body.url || '').trim();
    if (!configUrl) return json(res, 400, { error: '缺少配置地址' });
    try {
      const out = await setConfigFromUrl(configUrl);
      return json(res, 200, out);
    } catch (e) {
      return json(res, e.status || 502, { error: e.message });
    }
  }

  if (p === '/api/live/proxy') {
    if (!['GET', 'POST'].includes(req.method)) return json(res, 405, { error: '仅支持 GET 和 POST' });
    try {
      return await handleLiveProxy(req, res, body);
    } catch (e) {
      return json(res, e.status || 502, { error: e.message, ...e.extra });
    }
  }

  if (p === '/api/lives' && req.method === 'GET') {
    if (!state.config) return json(res, 400, { error: '尚未加载配置' });
    return json(res, 200, {
      configUrl: state.config.configUrl,
      lives: state.config.lives,
    });
  }

  if (p === '/api/sites' && req.method === 'GET') {
    if (!state.config) return json(res, 400, { error: '尚未加载配置' });
    return json(res, 200, {
      configUrl: state.config.configUrl,
      sites: state.config.sites.map((s) => ({
        key: s.key, name: s.name, type: s.type, api: s.api,
        usesCompanion: s.usesCompanion, unsupported: s.unsupported, engine: s.engine,
        searchable: s.searchable,
        loginSiteKey: s.loginSiteKey,
        loaded: s.engine === 'python' ? !!pythonRuntime.workers.get(s)?.ready : !!state.loadedSites.get(s.key)?.ok,
        health: siteHealth.get(s.key) || null,
      })),
    });
  }

  if (p === '/api/sites/health' && req.method === 'GET') {
    const keys = siteHealth.disabledKeys();
    return json(res, 200, {
      strikesThreshold: siteHealth.strikes,
      updatedAt: siteHealth.data.updatedAt,
      disabled: keys.map((key) => ({ key, ...siteHealth.get(key), name: siteByKey(key)?.name || '' })),
      marked: Object.entries(siteHealth.data.sites).map(([key, r]) => ({
        key, name: siteByKey(key)?.name || '', ...r,
      })),
    });
  }

  if (p === '/api/sites/health' && req.method === 'POST') {
    // 手动操作：{ key, disabled: true|false } / { reset: true } / { resetAll: true } / { retest: [keys], wd }
    try {
      if (body.resetAll) { siteHealth.clear(); return json(res, 200, { ok: true, cleared: true }); }
      if (Array.isArray(body.retest) || body.retestAll) {
        const wd = String(body.wd || '').trim() || '庆余年';
        const keys = body.retestAll
          ? [...new Set([...Object.keys(siteHealth.data.sites), ...siteHealth.disabledKeys()])]
          : body.retest.map(String);
        if (!keys.length) return json(res, 400, { error: '没有可复测的站点' });
        const summary = await runRetestBatch(keys, wd, {
          concurrency: asInt(body.concurrency, RETEST_CONCURRENCY) || RETEST_CONCURRENCY,
          siteTimeoutMs: asInt(body.siteTimeoutMs, 0),
          totalMs: asInt(body.totalMs, RETEST_TOTAL_TIMEOUT_MS) || RETEST_TOTAL_TIMEOUT_MS,
        });
        return json(res, 200, { ok: true, wd, companionTimeoutMs: RETEST_COMPANION_TIMEOUT_MS,
          siteTimeoutMs: RETEST_SITE_TIMEOUT_MS, ...summary });
      }
      const key = String(body.key || '').trim();
      if (body.reset) {
        if (!key) return json(res, 400, { error: '缺少 key' });
        const cleared = siteHealth.reset(key);
        return json(res, 200, { ok: true, key, cleared });
      }
      if (!key) return json(res, 400, { error: '缺少 key' });
      if (!siteByKey(key)) return json(res, 404, { error: '站点不存在: ' + key });
      const rec = siteHealth.setDisabled(key, body.disabled !== false);
      return json(res, 200, { ok: true, key, health: rec });
    } catch (e) {
      return json(res, 500, { error: e.message || String(e) });
    }
  }

  if (p === '/api/resolve') {
    try {
      return json(res, 200, await resolvePlayback(req, body));
    } catch (e) {
      const status = e.status || 500;
      return json(res, status, { error: e.message || String(e), ...(e.extra || {}) });
    }
  }

  if (p === '/api/search/aggregate' && req.method === 'POST') {
    if (!state.config) return json(res, 400, { error: '尚未加载配置' });
    const wd = String(body.wd || '').trim();
    if (!wd || wd.length > 200) return json(res, 400, { error: '请输入 1–200 字的搜索关键词' });
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.on('close', disconnect);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, 15000);
    const allSites = state.config.sites;
    const disabledBefore = siteHealth.disabledKeys();
    // disabled 的站点不进聚合搜索（配置原样保留，可在 /api/sites/health 里恢复）
    const sites = disabledBefore.length ? allSites.filter((s) => !siteHealth.isDisabled(s.key)) : allSites;
    try {
      const result = await aggregateSearch({ sites, wd, signal: controller.signal,
        search: async (site, keyword, signal, deadline) => normalizePage(await getPage(site, 'search', {
          wd: keyword, pg: 1, quick: false, timeoutMs: 30000, signal, deadline,
        }), site),
        emit: event => { if (!res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`); },
      });
      // 复测轮：本轮失败/超时的站点（不含总超时没轮到的），低速重测后再决定是否标记禁用
      if (result?.suspects?.length) {
        const queued = queueRetest(result.suspects.map((s) => s.key), wd);
        if (!res.destroyed) res.write(`data: ${JSON.stringify({ event: 'retest', queued, total: result.suspects.length })}\n\n`);
      }
    } finally {
      clearInterval(heartbeat);
      res.removeListener('close', disconnect);
      res.end();
    }
    return;
  }

  const needsSite = ['/api/site/load', '/api/home', '/api/category', '/api/detail', '/api/search', '/api/play', '/api/action'];
  if (needsSite.includes(p)) {
    if (!state.config) return json(res, 400, { error: '尚未加载配置' });
    const site = findSite(body.key || body.site);
    if (!site) return json(res, 404, { error: '站点不存在: ' + (body.key || body.site) });
    try {
      if (p === '/api/site/load') {
        const r = await loadSpiderSite(site);
        return json(res, r.ok ? 200 : 500, { ...r, site: site.key });
      }
      if (p === '/api/action') {
        if (!site.usesCompanion || site.unsupported) return json(res, 400, { error: '该站点不支持 Spider 动作' });
        const action = String(body.action || '');
        if (!action) return json(res, 400, { error: '缺少 action' });
        const result = await spiderCall(site, 'action', { action }, 120000);
        return json(res, 200, { ok: true, site: site.key, result });
      }
      if (p === '/api/home') {
        const r = normalizePage(await getPage(site, 'home', body), site);
        return json(res, 200, r);
      }
      if (p === '/api/category') {
        const r = normalizePage(await getPage(site, 'category', body), site);
        return json(res, 200, r);
      }
      if (p === '/api/search') {
        const r = normalizePage(await getPage(site, 'search', body), site);
        return json(res, 200, r);
      }
      if (p === '/api/detail') {
        const r = await fetchDetail(site, body.id || body.vodId);
        return json(res, 200, { ...r, site: { key: site.key, name: site.name } });
      }
      if (p === '/api/play') {
        const r = await playByFlag(site, String(body.flag || ''), String(body.id || ''), { biliCookie: body.biliCookie });
        const stream = proxyStreamUrl(r.url, r.headers || {}, req.authToken || '');
        return json(res, 200, {
          ...r,
          type: r.type || mediaType(r.url),
          stream,
          streamUrl: absoluteUrl(req, stream),
        });
      }
    } catch (e) {
      return json(res, 500, { error: e.message || String(e), site: site.key });
    }
  }

  return json(res, 404, { error: '未知接口: ' + p });
}

/* ------------------------------------------------------------------ */
/* 静态文件                                                             */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlObj) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return json(res, 405, { error: '仅支持 GET 和 HEAD' });
  }
  const isDebug = urlObj.pathname === '/debug' || urlObj.pathname === '/debug/';
  const rel = isDebug ? '/index.html' : decodeURIComponent(urlObj.pathname);
  const file = path.resolve(PUBLIC, '.' + rel);
  const relative = path.relative(PUBLIC, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return text(res, 403, 'forbidden');
  // HTML 只通过 /debug 提供，阻止 /index.html 及编码、反斜杠等旧入口。
  if (!isDebug && path.extname(file).toLowerCase() === '.html') return text(res, 404, 'not found');
  fs.readFile(file, (err, data) => {
    if (err) return text(res, 404, 'not found');
    if (isDebug && req.authToken && authOk(req.authToken)) {
      const encoded = encodeURIComponent(req.authToken);
      const html = data.toString('utf8')
        .replace('</head>', `<meta name="bridge-token" content="${encoded}" /></head>`)
        .replace(/\b(href|src)="(\/(?:css|js|vendor)\/[^\"]+)"/g, (_, attr, resource) => {
          const separator = resource.includes('?') ? '&amp;' : '?';
          return `${attr}="${resource}${separator}t=${encoded}"`;
        });
      data = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': isDebug || AUTH_REQUIRED ? 'no-store' : 'no-cache',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                            */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || HOST}`);
  try {
    // 浏览器跨域预检不携带 Token，只返回 CORS 元数据；实际请求仍需鉴权。
    const isPreflight = req.headers.origin && req.headers['access-control-request-method'];
    if (req.method === 'OPTIONS' && (!AUTH_REQUIRED || isPreflight)) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Key',
        'Access-Control-Max-Age': '86400',
      });
      return res.end();
    }

    const token = extractToken(req, urlObj);
    req.authToken = token;

    // 内部回环路由供 companion / Python 使用，不接受外部访问。
    const isInternal = /^\/local\/(?:js|python|jar)\//.test(urlObj.pathname);
    if (isInternal && !isLoopback(req)) return json(res, 403, { error: 'forbidden' });
    const isApi = urlObj.pathname.startsWith('/api/');
    const isPublicApi = urlObj.pathname === '/api/health';
    const needsAuth = AUTH_REQUIRED || (isApi && !isPublicApi);
    if (!isInternal && needsAuth && !authOk(token)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="tvbox-bridge"');
      return json(res, 401, {
        error: token ? 'token 无效' : '缺少鉴权信息',
        hint: '使用 Authorization: Bearer <token>、X-API-Key: <token> 或 ?token=<token>',
      });
    }

    res.setHeader('Referrer-Policy', 'no-referrer');
    if (urlObj.pathname === '/') {
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.setHeader('Allow', 'GET, HEAD');
        return json(res, 405, { error: '仅支持 GET 和 HEAD' });
      }
      return json(res, 200, healthStatus());
    }
    if (urlObj.pathname === '/api/stream') return await handleStream(req, res, urlObj);
    if (urlObj.pathname === '/api/img') return await handleImage(req, res, urlObj);
    if (urlObj.pathname === '/vendor/mpegts.js') {
      const file = require.resolve('mpegts.js/dist/mpegts.js');
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': data.length });
      return res.end(data);
    }
    if (urlObj.pathname.startsWith('/local/js/')) {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden' });
      const match = /^\/local\/js\/([a-f0-9]{24})\/([a-f0-9]{24}\.js)$/.exec(urlObj.pathname);
      if (!match) return json(res, 404, { error: 'JS 脚本不存在' });
      const file = path.join(SCRIPT_CACHE, match[1], match[2]);
      if (!fs.existsSync(file)) return json(res, 404, { error: 'JS 脚本不存在' });
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': data.length });
      return res.end(data);
    }
    if (urlObj.pathname.startsWith('/local/python/')) {
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden' });
      const match = /^\/local\/python\/([a-f0-9]{24})$/.exec(urlObj.pathname);
      const site = match && pythonRuntime.proxySites.get(match[1]);
      if (!site || siteByKey(site.key) !== site) return json(res, 404, { error: 'Python 代理不存在' });
      const params = Object.fromEntries(urlObj.searchParams);
      params.header = req.headers;
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.on('close', disconnect);
      try {
        const result = await pythonRuntime.call(site, 'localProxy', params, controller.signal, 30000);
        const proxy = Array.isArray(result) ? { code: result[0], type: result[1], body: result[2], headers: result[3] } : result;
        const body = proxy.base64 ? Buffer.from(proxy.body, 'base64') : Buffer.from(String(proxy.body ?? ''));
        const headers = { ...proxy.headers, 'Content-Type': proxy.type || 'application/octet-stream', 'Content-Length': body.length };
        for (const header of Object.keys(headers)) if (/^(?:transfer-encoding|connection)$/i.test(header)) delete headers[header];
        res.writeHead(asInt(proxy.code, 200), headers);
        res.end(body);
      } finally { res.removeListener('close', disconnect); }
      return;
    }
    if (urlObj.pathname.startsWith('/local/jar/')) {
      // 仅供本机 companion 拉取预下载 jar，不对外暴露
      if (!isLoopback(req)) return json(res, 403, { error: 'forbidden' });
      const name = path.basename(decodeURIComponent(urlObj.pathname.slice('/local/jar/'.length)));
      const file = path.join(JAR_CACHE, name);
      if (!file.startsWith(JAR_CACHE) || !fs.existsSync(file)) return json(res, 404, { error: 'jar 不存在' });
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
      return res.end(data);
    }
    if (isApi) return await handleApi(req, res, urlObj);
    return serveStatic(req, res, urlObj);
  } catch (e) {
    console.error('[server]', e);
    if (!res.headersSent) json(res, 500, { error: e.message || String(e) });
    else res.destroy();
  }
});

// 同步恢复已成功加载的快照，监听端口前就绪；不依赖配置源联网，也不预热 Spider。
if (configStore.data) {
  const restored = applyConfigSnapshot(configStore.data.config, configStore.data.configUrl, false);
  console.log(`[config] 已恢复保存的${restored.kind === 'depot' ? `多仓清单（${restored.entries.length} 个仓库）` : `配置（${restored.siteCount} 个站点）`}`);
}

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`[tvbox-bridge] http://${shown}:${PORT} (listen ${HOST}:${PORT})`);
  console.log(`[tvbox-bridge] 鉴权: ${AUTH_ENABLED ? `已开启（${AUTH_TOKENS.length} 个 token）` : '未开启'}`);
  console.log(`[tvbox-bridge] 出站代理: ${proxyMode || '直连'}`);
  console.log(`[tvbox-bridge] companion: ${fs.existsSync(COMPANION_JAR) ? COMPANION_JAR : '未构建（先运行 companion-build/build.sh）'}`);
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n[tvbox-bridge] shutdown');
  stopCompanion();
  pythonRuntime.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', stopCompanion);
process.on('exit', () => pythonRuntime.close());
