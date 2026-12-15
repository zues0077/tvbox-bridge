'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { sharedTask } = require('./shared-task');

function pythonSourceUrls(value) {
  const url = String(value);
  const github = /https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)/.exec(url);
  const raw = github ? `https://raw.githubusercontent.com/${github[1]}/${github[2]}/${github[3]}` : url;
  if (!/https:\/\/raw\.githubusercontent\.com\//.test(raw)) return [raw];
  const prefix = github ? url.slice(0, github.index) : '';
  return [...new Set([prefix ? prefix + raw : raw, raw, 'https://ghproxy.net/' + raw])];
}
function defaultPythonExecutable() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const venvPython = path.join(__dirname, '..', '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
  if (fs.existsSync(venvPython)) return venvPython;
  return process.platform === 'win32' ? 'python' : 'python3';
}


class PythonRuntime {
  constructor({ cacheRoot, fetchSource, proxyBase, executable = defaultPythonExecutable(), log = () => {} }) {
    Object.assign(this, { cacheRoot, fetchSource, proxyBase, executable, log });
    this.workers = new Map();
    this.loads = new Map();
    this.downloads = new Map();
    this.proxySites = new Map();
  }

  async download(url, directory, filename, signal) {
    const file = path.join(directory, filename);
    if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 600000) return file;
    const text = await sharedTask(this.downloads, url, async downloadSignal => {
      const controller = new AbortController();
      const combined = AbortSignal.any([downloadSignal, controller.signal]);
      try {
        return await Promise.any(pythonSourceUrls(url).map(async candidate => {
          const source = await this.fetchSource(candidate, combined);
          if (/^\s*(?:<!doctype|<html)/i.test(source)) throw new Error('Python API 返回了网页，未返回脚本');
          return source;
        }));
      } finally { controller.abort(); }
    }, signal).catch(error => {
      signal?.throwIfAborted();
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
      if (error instanceof AggregateError) throw new Error('Python 脚本下载失败：' + error.errors.map(item => item.message).join('；'));
      throw error;
    });
    signal?.throwIfAborted();
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
  }

  createWorker(site, directory) {
    const cache = path.join(directory, 'cache');
    const id = path.basename(directory);
    this.proxySites.set(id, site);
    const proxy = `${this.proxyBase}/${id}?do=python`;
    const proc = spawn(this.executable, ['-u', path.join(__dirname, '..', 'python', 'worker.py')], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', TVBOX_PY_CACHE: cache, TVBOX_PY_PROXY: proxy },
    });
    const worker = { proc, pending: new Map(), ready: false, next: 0, buffer: '' };
    const maxWorkers = Math.max(1, Number(process.env.PY_MAX_WORKERS) || 12);
    while (this.workers.size >= maxWorkers) {
      const victim = [...this.workers.entries()].find(([, w]) => !w.pending.size);
      if (!victim) break;
      this.closeWorker(victim[0], victim[1], new Error('Python 来源超出并发上限回收'));
    }
    this.workers.set(site, worker);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      worker.buffer += chunk;
      let end;
      while ((end = worker.buffer.indexOf('\n')) >= 0) {
        const line = worker.buffer.slice(0, end); worker.buffer = worker.buffer.slice(end + 1);
        let reply;
        try { reply = JSON.parse(line); } catch { this.closeWorker(site, worker, new Error('Python RPC 响应格式无效')); return; }
        const pending = worker.pending.get(reply.id);
        if (pending) Object.hasOwn(reply, 'error') ? pending.reject(new Error(`${reply.errorType}: ${reply.error}`)) : pending.resolve(reply.data);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => this.log(`[python:${site.key}] ${String(chunk).trim().slice(0, 1500)}`));
    proc.on('error', error => this.closeWorker(site, worker, new Error(`Python 启动失败：${error.message}；可用 PYTHON_BIN 指定解释器`)));
    proc.on('exit', () => this.closeWorker(site, worker, new Error('Python 来源进程已退出')));
    proc.stdin.on('error', error => this.closeWorker(site, worker, error));
    return worker;
  }

  closeWorker(site, worker, error) {
    if (worker.closed) return;
    worker.closed = true;
    clearTimeout(worker.idleTimer);
    if (this.workers.get(site) === worker) this.workers.delete(site);
    for (const pending of worker.pending.values()) pending.reject(error);
    worker.proc.kill();
  }

  async rpc(site, worker, method, params, signal, timeoutMs = 120000) {
    signal?.throwIfAborted();
    clearTimeout(worker.idleTimer);
    const id = ++worker.next;
    let abort;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        worker.pending.set(id, { resolve, reject });
        abort = () => {
          const reason = signal?.reason;
          const timedOut = !reason || reason.name === 'TimeoutError' || /timeout/i.test(String(reason.message || ''));
          // 超时带上 method 与实际等待时长：区分「站点慢」和「超时预算被压得太短」
          const err = timedOut ? new Error(`Python 调用超时（${method} 超过 ${timeoutMs}ms）`) : reason;
          this.closeWorker(site, worker, err);
        };
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(abort, timeoutMs);
        worker.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.pending.delete(id);
      if (this.workers.get(site) === worker && !worker.pending.size) {
        worker.idleTimer = setTimeout(() => this.closeWorker(site, worker, new Error('Python 来源闲置回收')), Number(process.env.PY_IDLE_MS) || 60000);
        worker.idleTimer.unref();
      }
    }
  }

  async load(site, signal) {
    signal?.throwIfAborted();
    if (this.workers.get(site)?.ready) return { ok: true };
    return sharedTask(this.loads, site, async loadSignal => {
      loadSignal = AbortSignal.any([loadSignal, AbortSignal.timeout(120000)]);
      const directory = path.join(this.cacheRoot, crypto.createHash('sha256').update(site.api + '\0' + site.key).digest('hex').slice(0, 24));
      const file = await this.download(site.api, directory, 'source.py', loadSignal);
      const worker = this.createWorker(site, directory);
      try {
        const result = await this.rpc(site, worker, 'load', { file }, loadSignal);
        const dependencies = result.dependencies || [];
        if (!Array.isArray(dependencies)) throw new Error('Python getDependence 必须返回依赖文件列表');
        for (const dependency of dependencies) {
          const dep = String(dependency);
          const url = new URL(/\.py$/i.test(dep) ? dep : dep + '.py', pythonSourceUrls(site.api)[0]).href;
          const name = decodeURIComponent(new URL(url).pathname.split('/').pop());
          if (!/^[\w\u0080-\uffff-]+\.py$/.test(name)) throw new Error('Python 依赖文件名无效');
          await this.download(url, directory, name, loadSignal);
        }
        await this.rpc(site, worker, 'init', { ext: site.ext ?? '' }, loadSignal);
        worker.ready = true;
        return { ok: true };
      } catch (error) { this.closeWorker(site, worker, error); throw error; }
    }, signal);
  }

  async call(site, method, params, signal, timeoutMs = 120000) {
    const deadline = params.deadline ? Math.min(Date.now() + timeoutMs, params.deadline) : Date.now() + timeoutMs;
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    await this.load(site, signal);
    signal?.throwIfAborted();
    const converted = { ...params };
    for (const key of ['filter', 'quick']) if (key in converted) converted[key] = converted[key] === true || converted[key] === 'true';
    if (typeof converted.extend === 'string') { try { converted.extend = JSON.parse(converted.extend); } catch { converted.extend = {}; } }
    delete converted.deadline;
    return this.rpc(site, this.workers.get(site), method, converted, signal, Math.max(1, deadline - Date.now()));
  }

  close() {
    const error = new Error('Python 运行时已关闭');
    for (const tasks of [this.loads, this.downloads]) {
      for (const entry of tasks.values()) entry.controller.abort(error);
      tasks.clear();
    }
    for (const [site, worker] of this.workers) this.closeWorker(site, worker, new Error('Python 运行时已关闭'));
    this.proxySites.clear();
  }
}

module.exports = { PythonRuntime, pythonSourceUrls };
