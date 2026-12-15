'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function credentialError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function validateCredential(value, { empty = false } = {}) {
  if (typeof value !== 'string' || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) {
    throw credentialError('凭据必须是最多 8192 字符的单行字符串');
  }
  value = value.trim();
  if (!empty && !value) throw credentialError('缺少 Cookie/Token');
  return value;
}

function netdiskCredential(body) {
  const provider = body.provider;
  if (!['quark', 'uc', 'ali'].includes(provider)) throw credentialError('provider 必须是 quark、uc 或 ali');
  const field = provider === 'ali' ? 'token' : 'cookie';
  const value = validateCredential(body[field]);
  // Cloud-drive adapters otherwise silently ignore these values.
  if (provider === 'ali' && value.length !== 32) throw credentialError('阿里网盘需要 32 字符的 refresh_token');
  if (provider !== 'ali' && !/(?:^|;\s*)__pus=[^;\s]+/.test(value)) throw credentialError('夸克/UC 需要包含 __pus 的完整 Cookie');
  return { provider, value };
}

function netdiskScope(site) {
  return crypto.createHash('sha256').update(site.jar || 'builtin').digest('hex');
}

class CredentialStore {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, bili: null, netdisk: {} };
    if (fs.existsSync(file)) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.version !== 1 || !data.netdisk || typeof data.netdisk !== 'object' || Array.isArray(data.netdisk)) throw new Error();
        if (data.bili) validateCredential(data.bili.cookie);
        for (const [scope, entries] of Object.entries(data.netdisk)) {
          if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error();
          for (const [provider, entry] of Object.entries(entries)) {
            netdiskCredential({ provider, [provider === 'ali' ? 'token' : 'cookie']: entry.value });
          }
        }
        this.data = data;
      } catch { throw new Error('凭据文件读取失败，请检查 credentials.json（不会覆盖原文件）'); }
    }
  }

  persist(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
      this.data = data;
    } catch {
      throw credentialError('凭据保存失败，请检查数据目录写入权限', 500);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }

  biliStatus() {
    return { configured: !!this.data.bili?.cookie, updatedAt: this.data.bili?.updatedAt || null };
  }

  setBili(cookie) {
    cookie = validateCredential(cookie, { empty: true });
    this.persist({ ...this.data, bili: cookie ? { cookie, updatedAt: new Date().toISOString() } : null });
    return this.biliStatus();
  }

  resolveBiliCookie(override) {
    // An explicit empty string requests anonymous playback; omission uses the saved cookie.
    return override === undefined ? (this.data.bili?.cookie || '') : validateCredential(override, { empty: true });
  }

  netdiskValues(scope) {
    return Object.fromEntries(Object.entries(this.data.netdisk[scope] || {}).map(([provider, entry]) => [provider, entry.value]));
  }

  netdiskStatus(scope) {
    const entries = this.data.netdisk[scope] || {};
    return Object.fromEntries(['quark', 'uc', 'ali'].map(provider => [provider, {
      configured: !!entries[provider], updatedAt: entries[provider]?.updatedAt || null,
    }]));
  }

  setNetdisk(scope, provider, value) {
    netdiskCredential({ provider, [provider === 'ali' ? 'token' : 'cookie']: value });
    const entries = { ...this.data.netdisk[scope], [provider]: { value, updatedAt: new Date().toISOString() } };
    this.persist({ ...this.data, netdisk: { ...this.data.netdisk, [scope]: entries } });
    return this.netdiskStatus(scope)[provider];
  }
}

module.exports = { CredentialStore, netdiskScope, netdiskCredential };
