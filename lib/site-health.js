'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * 站点健康记录（只标记，不删除站点配置）。
 *
 * 聚合搜索超时/失败的站点在「复测」轮里再试一次：
 *   - 复测成功      → 清掉该站点的记录（连续失败计数归零）
 *   - 失败          → strikes + 1；连续 strikes >= 阈值(默认 3) 时标记 disabled
 *   - disabled 的站点从后续聚合搜索里跳过，但 config.json 里的配置原样保留，
 *     可通过 /api/sites/health 查看或一键恢复。
 */
const DEFAULT_STRIKES = Math.max(1, Number(process.env.SITE_HEALTH_STRIKES) || 3);

function emptyData() {
  return { version: 1, updatedAt: null, sites: {} };
}

function validData(data) {
  return !!data && data.version === 1 && data.sites && typeof data.sites === 'object' && !Array.isArray(data.sites);
}

class SiteHealthStore {
  constructor(file, { strikes = DEFAULT_STRIKES } = {}) {
    this.file = file;
    this.strikes = strikes;
    this.data = emptyData();
    if (fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (validData(data)) this.data = data;
      } catch { /* 文件损坏就重建，不影响启动 */ }
    }
  }

  save() {
    this.data.updatedAt = new Date().toISOString();
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      console.error('[site-health] 保存失败:', error.message);
      try { fs.unlinkSync(temp); } catch {}
    }
  }

  get(key) { return this.data.sites[key] || null; }

  isDisabled(key) { return !!this.data.sites[key]?.disabled; }

  disabledKeys() { return Object.keys(this.data.sites).filter((k) => this.data.sites[k]?.disabled); }

  /** 一次成功：清掉连续失败记录 */
  recordOk(key) {
    if (!this.data.sites[key]) return null;
    delete this.data.sites[key];
    this.save();
    return null;
  }

  /** 一次失败：strikes+1，达到阈值标记 disabled（不删除站点本身） */
  recordFail(key, reason) {
    const now = new Date().toISOString();
    const rec = this.data.sites[key] || { strikes: 0, firstFailAt: now };
    rec.strikes = (rec.strikes || 0) + 1;
    rec.lastError = String(reason || '').slice(0, 200);
    rec.lastFailAt = now;
    if (rec.strikes >= this.strikes) {
      rec.disabled = true;
      rec.disabledAt = rec.disabledAt || now;
    }
    this.data.sites[key] = rec;
    this.save();
    return rec;
  }

  /** 清掉一个站点的记录 */
  reset(key) {
    if (!this.data.sites[key]) return false;
    delete this.data.sites[key];
    this.save();
    return true;
  }

  clear() {
    this.data = emptyData();
    this.save();
  }

  /** 手动禁用 / 恢复 */
  setDisabled(key, disabled) {
    if (!disabled) return this.reset(key);
    const rec = this.data.sites[key] || { strikes: this.strikes, firstFailAt: new Date().toISOString() };
    rec.strikes = Math.max(rec.strikes || 0, this.strikes);
    rec.disabled = true;
    rec.disabledAt = rec.disabledAt || new Date().toISOString();
    if (!rec.lastError) rec.lastError = '手动禁用';
    this.data.sites[key] = rec;
    this.save();
    return rec;
  }
}

module.exports = { SiteHealthStore, DEFAULT_STRIKES };
