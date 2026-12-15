'use strict';
const { setMaxListeners } = require('node:events');

const PER_SITE_TIMEOUT_MS = Number(process.env.SEARCH_SITE_TIMEOUT_MS) || 8000;

/**
 * 并发池聚合搜索。返回 { suspects, skipped }：
 *   suspects — 本轮失败/超时的站点（[{key,name,error,timedOut}]），供后续复测
 *   skipped  — 因为总超时还没轮到就被截断的站点（同样算 suspects）
 */
async function aggregateSearch({ sites, wd, search, emit, signal, timeoutMs = 30000,
  concurrency: concurrencyOpt, perSiteMs: perSiteMsOpt }) {
  let completed = 0;
  let failed = 0;
  let count = 0;
  let timedOut = 0;
  const eligible = sites.filter(site => !site.unsupported && Number(site.searchable ?? 1) > 0);
  const controller = new AbortController();
  setMaxListeners(0, controller.signal);
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(new Error('聚合搜索已达到总超时')), timeoutMs);
  let rejectAbort;
  const aborted = new Promise((_, reject) => rejectAbort = reject);
  aborted.catch(() => {});
  controller.signal.addEventListener('abort', () => rejectAbort(controller.signal.reason), { once: true });
  if (controller.signal.aborted) rejectAbort(controller.signal.reason);
  const seen = new Set();
  const attempted = new Set();
  const suspects = [];
  if (!signal?.aborted) emit({ event: 'start', total: eligible.length, wd, timeoutMs });
  try {
    // 全站无上限并发会瞬间堆出 322 个 Python worker + 全部 JS/JAR 调用，内存实测冲到 2.7GB。
    // 这里用有限并发池 + 单站短超时：保留广覆盖，同时把同时在跑的站点任务压到可控范围。
    const concurrency = Math.max(1, Number(concurrencyOpt) || Number(process.env.SEARCH_CONCURRENCY) || 48);
    const perSiteMs = Math.max(1000, Number(perSiteMsOpt) || Number(process.env.SEARCH_SITE_TIMEOUT_MS) || PER_SITE_TIMEOUT_MS);
    let cursor = 0;
    const runOne = async site => {
      let localTimer;
      attempted.add(site.key);
      try {
        const siteSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(perSiteMs)]);
        const localAbort = new Promise((_, reject) => {
          localTimer = setTimeout(() => reject(new Error('单站搜索超时')), perSiteMs + 1000);
        });
        localAbort.catch(() => {});
        const page = await Promise.race([search(site, wd, siteSignal, deadline), aborted, localAbort]);
        if (signal?.aborted) return;
        const list = (page.list || []).filter(item => {
          if (!item.id || item.action || item.searchKeyword || String(item.tag).toLowerCase() === 'folder') return false;
          const identity = JSON.stringify([site.key, item.id]);
          if (seen.has(identity)) return false;
          seen.add(identity);
          return true;
        }).map(item => ({ ...item, site: { key: site.key, name: site.name } }));
        count += list.length;
        emit({ event: 'source', site: { key: site.key, name: site.name }, list,
          page: page.page || 1, pagecount: page.pagecount || 1,
          completed: ++completed, total: eligible.length, failed, count });
      } catch (error) {
        if (signal?.aborted) return;
        const timeout = controller.signal.aborted;
        if (timeout) timedOut++;
        failed++;
        suspects.push({ key: site.key, name: site.name, error: String(error?.message || error), timedOut: timeout });
        emit({ event: 'source', site: { key: site.key, name: site.name }, list: [],
          error: String(error?.message || error), timedOut: timeout,
          completed: ++completed, total: eligible.length, failed, count });
      } finally {
        clearTimeout(localTimer);
      }
    };
    const worker = async () => {
      for (;;) {
        if (controller.signal.aborted) return;
        const index = cursor++;
        if (index >= eligible.length) return;
        await runOne(eligible[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, eligible.length) }, worker));
    // 总超时截断时还没轮到的站点：本轮没测过，不算失败，只回报数量（不算 suspects）
    let pending = 0;
    if (!signal?.aborted) {
      for (const site of eligible) if (!attempted.has(site.key)) pending++;
    }
    if (!signal?.aborted) emit({ event: 'done', completed, total: eligible.length, failed, count, timedOut, pending, timeoutMs });
    return { completed, failed, count, timedOut, pending, total: eligible.length, suspects };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

module.exports = { aggregateSearch };
