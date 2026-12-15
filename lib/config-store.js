'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function validSnapshot(data) {
  if (!data || data.version !== 1 || typeof data.configUrl !== 'string'
    || !data.config || typeof data.config !== 'object' || Array.isArray(data.config)) return false;
  try { return ['http:', 'https:'].includes(new URL(data.configUrl).protocol); }
  catch { return false; }
}

class ConfigStore {
  constructor(file) {
    this.file = file;
    this.data = null;
    if (fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!validSnapshot(data)) throw new Error();
        this.data = data;
      } catch {
        throw new Error('配置文件读取失败，请检查 config.json（不会覆盖原文件）');
      }
    }
  }

  save(configUrl, config) {
    const data = { version: 1, configUrl, config, savedAt: new Date().toISOString() };
    if (!validSnapshot(data)) throw Object.assign(new Error('配置快照无效'), { status: 400 });
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
      this.data = data;
    } catch {
      throw Object.assign(new Error('配置保存失败，请检查数据目录写入权限'), { status: 500 });
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }
}

module.exports = { ConfigStore };
