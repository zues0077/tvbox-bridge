'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const biliCookieKey = 'tvbox.biliCookie';
  const storedBiliCookie = sessionStorage.getItem(biliCookieKey) || localStorage.getItem(biliCookieKey) || '';
  if (storedBiliCookie) sessionStorage.setItem(biliCookieKey, storedBiliCookie);
  localStorage.removeItem(biliCookieKey);

  const pageToken = document.querySelector('meta[name="bridge-token"]')?.content;
  const query = new URLSearchParams(location.search);
  const initialToken = pageToken ? decodeURIComponent(pageToken) : query.get('token') || query.get('t');
  if (initialToken) localStorage.setItem('tvbox.token', initialToken);

  const configUrlKey = 'tvbox.configUrl';
  const rememberedConfigUrl = localStorage.getItem(configUrlKey);
  if (rememberedConfigUrl) $('configUrl').value = rememberedConfigUrl;

  const state = {
    configUrl: '',
    token: localStorage.getItem('tvbox.token') || '',
    biliCookie: storedBiliCookie,
    biliCookieConfigured: false,
    authRequired: false,
    sites: [],
    biliOnly: false,
    sitesById: new Map(),
    site: null,
    categories: [],
    mode: 'home',
    tid: '',
    wd: '',
    pg: 1,
    pagecount: 1,
    detail: null,
    detailGeneration: 0,
    searchController: null,
    searchGeneration: 0,
    activeSource: 0,
    hls: null,
    flv: null,
    uiCursor: -1,
    uiPollGeneration: 0,
    uiDialogs: new Map(),
    activeUiDialog: null,
    logs: [],
    view: 'vod',
    lives: [],
    liveIndex: -1,
    liveChannels: [],
    liveController: null,
    liveGeneration: 0,
    liveListGeneration: 0,
    liveLimit: 120,
    livePlayController: null,
    playGeneration: 0,
    playerKind: '',
  };

  /* ---------------- 日志 ---------------- */
  function log(msg) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    state.logs.push(line);
    if (state.logs.length > 300) state.logs.shift();
    $('logs').textContent = state.logs.join('\n');
    $('logs').scrollTop = $('logs').scrollHeight;
    $('logCount').textContent = `(${state.logs.length})`;
  }

  function toast(msg, ms = 4200) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), ms);
  }

  function setStatus(text, kind = '', detail = '') {
    const s = $('statusLine');
    s.className = 'status-line' + (kind === 'error' ? ' error' : '');
    s.replaceChildren();
    if (kind) {
      const dot = el('span', `dot ${kind}`);
      s.append(dot);
    }
    s.append(document.createTextNode(text));
    if (detail) {
      const d = el('div', 'muted', detail);
      d.style.marginTop = '4px';
      d.style.fontSize = '12px';
      s.append(d);
    }
  }

  /* ---------------- API ---------------- */
  async function api(path, body, { quiet = false, method = 'POST' } = {}) {
    const started = performance.now();
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(body || {}) }),
      });
    } catch (e) {
      log(`✗ ${path} fetch 失败: ${e.message}`);
      throw e;
    }
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 400) }; }
    const ms = Math.round(performance.now() - started);
    if (!quiet) log(`${res.ok ? '✓' : '✗'} ${path} ${res.status} ${ms}ms ${res.ok ? '' : (data.error || '')}`);
    if (res.status === 401) {
      state.authRequired = true;
      toast('需要 API Token：请在右上角填写后重试');
      setStatus('未通过鉴权', 'fail', '服务端已开启 BRIDGE_TOKEN，请在右上角填写 API Token');
    }
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function syncBiliCookie() {
    try {
      let status = await api('/api/credentials/bili', null, { method: 'GET', quiet: true });
      // Migrate the previous browser-only setting once, without replacing an existing server setting.
      if (!status.configured && state.biliCookie) {
        status = await api('/api/credentials/bili', { cookie: state.biliCookie }, { quiet: true });
      }
      state.biliCookieConfigured = status.configured;
      state.biliCookie = '';
      sessionStorage.removeItem(biliCookieKey);
      updateLoginConfig();
    } catch (e) { log('B站 Cookie 状态同步失败: ' + e.message); }
  }

  /* ---------------- 配置 ---------------- */
  function rememberConfigUrl(url) {
    const value = url.trim();
    if (value) localStorage.setItem(configUrlKey, value);
    else localStorage.removeItem(configUrlKey);
  }

  function useConfigUrl(url) {
    state.configUrl = url;
    $('configUrl').value = url;
    rememberConfigUrl(url);
  }

  async function loadConfig(url) {
    cancelAggregateSearch();
    resetLives();
    const btn = $('loadConfig');
    btn.disabled = true;
    setStatus('正在拉取配置…', 'loading');
    try {
      const data = await api('/api/config', { url });
      useConfigUrl(data.configUrl || url);
      if (data.kind === 'depot') {
        renderDepot(data.entries);
        setStatus(`多仓清单：${data.entries.length} 个仓库，请选择后加载`, 'ok');
        log(`多仓: ${data.entries.map((e) => e.name).join(' | ')}`);
      } else {
        $('depotBar').classList.add('hidden');
        applySites(data.sites || []);
        await refreshLives();
        setStatus(`已加载配置：${data.siteCount} 个站点 / ${data.parseCount} 条解析`, 'ok',
          data.spider ? `spider: ${data.spider}` : '');
        log(`配置站点类型: ${summarizeTypes(data.sites)}`);
      }
    } catch (e) {
      setStatus('配置加载失败', 'fail', e.message);
      toast('配置加载失败：' + e.message);
    } finally {
      btn.disabled = false;
    }
  }

  function summarizeTypes(sites) {
    const c = {};
    (sites || []).forEach((s) => { const k = s.engine === 'python' ? 'python' : s.usesCompanion ? 'spider' : 'cms'; c[k] = (c[k] || 0) + 1; });
    return Object.entries(c).map(([k, v]) => `${k}=${v}`).join(', ');
  }

  function isBiliSite(site) {
    return /bili/i.test(String(site?.api || '')) || /哔哩|哔哔/.test(String(site?.name || ''));
  }

  const loginCategoryId = '__bridge_login__';

  function netdiskLoginSite(site) {
    if (!site?.usesCompanion || site.unsupported || isBiliSite(site)) return null;
    return state.sitesById.get(site.loginSiteKey) || null;
  }

  function withLoginCategory(categories) {
    const result = [...categories];
    if ((isBiliSite(state.site) || netdiskLoginSite(state.site))
        && !result.some((category) => /登[录陆入]|配置/.test(category.name))) {
      result.unshift({ id: loginCategoryId, name: '登录配置' });
    }
    return result;
  }

  function updateLoginConfig() {
    const category = state.categories.find((entry) => entry.id === state.tid);
    const inLogin = state.mode === 'category' && /登[录陆入]|配置/.test(category?.name || '');
    const bili = inLogin && isBiliSite(state.site);
    const netdisk = inLogin && netdiskLoginSite(state.site);
    $('loginConfigPanel').classList.toggle('hidden', !bili && !netdisk);
    $('loginConfigNote').textContent = bili
      ? '公开视频无需登录即可播放。需要时可在这里配置 B 站 Cookie。'
      : '选择使用的网盘，再按来源提示扫码或填写登录信息。登录完成后返回影片重试播放。';
    const button = $('biliCookieBtn');
    button.classList.toggle('hidden', !bili);
    button.textContent = `B站 Cookie${state.biliCookieConfigured || state.biliCookie ? ' · 已设置' : ''}`;
    $('netdiskLoginBtn').classList.toggle('hidden', !netdisk || netdisk.key === state.site?.key);
  }
  function isUtilityCategory(category) {
    return /登[录陆入]|搜索|配置|设置|说明|帮助/i.test(String(category?.name || ''));
  }

  function firstContentCategory(categories) {
    return categories.find((category) => !isUtilityCategory(category)) || categories[0] || null;
  }


  function renderDepot(entries) {
    state.depotEntries = entries;
    const bar = $('depotBar');
    const sel = $('depotSelect');
    sel.replaceChildren();
    entries.forEach((e, i) => {
      const o = el('option', '', `${e.name} — ${e.url}`);
      o.value = String(i);
      sel.append(o);
    });
    bar.classList.remove('hidden');
    log(`多仓条目: ${entries.map((e) => e.name).join(' | ')}`);
    // 自动加载第一个仓库，减少一步操作
    loadDepot(entries[0].url);
  }

  async function loadDepot(url) {
    if (!url) return;
    resetLives();
    const btn = $('loadDepot');
    btn.disabled = true;
    try {
      const data = await api('/api/config', { url });
      useConfigUrl(data.configUrl || url);
      if (data.kind === 'depot') { renderDepot(data.entries); return; }
      $('depotBar').classList.add('hidden');
      applySites(data.sites || []);
      await refreshLives();
      setStatus(`已加载仓库：${data.siteCount} 个站点 / ${data.parseCount} 条解析`, 'ok');
    } catch (e) {
      setStatus('仓库加载失败', 'fail', e.message);
    } finally {
      btn.disabled = false;
    }
  }

  function applySites(sites) {
    cancelAggregateSearch();
    stopUiPolling();
    state.sites = sites;
    state.biliOnly = false;
    state.sitesById = new Map(sites.map((s) => [s.key, s]));
    state.site = null;
    state.categories = [];
    $('siteTitle').textContent = '请选择站点';
    updateLoginConfig();

    $('siteMeta').textContent = '';
    $('grid').replaceChildren(el('div', 'empty', '选择左侧站点后加载首页'));
    $('categoryBar').replaceChildren();
    $('pager').classList.add('hidden');
    renderSiteList();
  }

  function isBiliSource(site) {
    return /^csp_bili(?:guard)?$/i.test(String(site.api || ''));
  }

  function renderSiteList() {
    const filter = $('siteFilter').value.trim().toLowerCase();
    const list = $('siteList');
    const biliButton = $('biliOnlyToggle');
    const biliCount = state.sites.filter(isBiliSource).length;
    biliButton.textContent = `B站源（${biliCount}）`;
    biliButton.disabled = biliCount === 0;
    biliButton.classList.toggle('active', state.biliOnly);
    biliButton.setAttribute('aria-pressed', String(state.biliOnly));
    list.replaceChildren();
    const sites = state.sites.filter((s) => {
      const searchable = `${String(s.name || '')} ${String(s.key || '')} ${String(s.api || '')}`.toLowerCase();
      return (!state.biliOnly || isBiliSource(s)) && (!filter || searchable.includes(filter));
    });
    if (!sites.length) { list.append(el('div', 'hint', '没有匹配的站点')); return; }
    for (const s of sites) {
      const item = el('div', 'site-item');
      if (state.site && state.site.key === s.key) item.classList.add('active');
      const name = el('span', 'name', s.name || s.key);
      const isBili = isBiliSource(s);
      const badge = el('span', 'badge', isBili ? 'B站' : (s.engine === 'python' ? 'Python' : (s.usesCompanion ? 'Spider' : 'CMS')));
      badge.classList.add(isBili ? 'bili' : (s.engine === 'python' ? 'cms' : (s.usesCompanion ? 'spider' : 'cms')));
      item.append(name, badge);
      item.title = `${s.name}\napi: ${s.api}\ntype: ${s.type}`;
      item.addEventListener('click', () => selectSite(s));
      list.append(item);
    }
  }

  function showConfigCenterFallback(site) {
    const count = state.sites.filter(isBiliSource).length;
    const panel = el('section', 'config-center-panel');
    panel.append(el('h3', '', site.name || site.key));
    panel.append(el('p', '', `原版配置中心依赖 Android 客户端组件，网页桥接器无法直接运行；当前配置中的 ${count} 个 B站源可从这里直接打开。`));
    const button = el('button', 'primary', `查看 B站源（${count}）`);
    button.disabled = count === 0;
    button.addEventListener('click', () => {
      state.site = null;
      state.categories = [];
      state.mode = 'home';
      state.tid = '';
      state.wd = '';
      state.pg = 1;
      state.biliOnly = true;
      $('siteFilter').value = '';
      $('searchInput').value = '';
      $('siteTitle').textContent = `B站源（${count}）`;
      $('siteMeta').textContent = '来自当前配置 · csp_Bili';
      $('categoryBar').replaceChildren();
      $('pager').classList.add('hidden');
      $('grid').replaceChildren(el('div', 'empty', '请从左侧选择一个 B站源'));
      renderSiteList();
      setStatus(`已筛选出 ${count} 个 B站源`, 'ok');
    });
    panel.append(button);
    $('grid').replaceChildren(panel);
    $('siteMeta').textContent = '网页替代入口';
    $('categoryBar').replaceChildren();
    $('pager').classList.add('hidden');
    setStatus('Android 专用配置中心不可在此运行；可使用 B站源网页入口。', 'fail');
  }

  /* ---------------- 站点内容 ---------------- */
  async function selectSite(site) {
    cancelAggregateSearch();
    stopUiPolling();
    state.site = site;
    state.categories = [];

    state.mode = 'home';
    state.tid = '';
    state.wd = '';
    state.pg = 1;
    updateLoginConfig();
    $('siteFilter').value = '';
    renderSiteList();
    $('siteTitle').textContent = site.name || site.key;
    $('siteMeta').textContent = `${site.engine === 'python' ? 'Python' : site.usesCompanion ? 'Spider / JVM' : 'CMS'} · ${site.api}`;
    $('searchInput').value = '';
    $('categoryBar').replaceChildren();
    $('pager').classList.add('hidden');
    if (String(site.api || '').toLowerCase() === 'csp_configcenter') {
      showConfigCenterFallback(site);
      return;
    }
    showSkeletons();

    if (!site.usesCompanion || site.unsupported) {
      // CMS 直接拉取
      await loadHome();
      return;
    }

    setStatus(site.engine === 'python' ? '正在加载 Python 来源…' : '正在启动 companion 并加载 Spider 载荷…首次加固载荷需解密 + dex2jar，约 1-2 分钟', 'loading');
    try {
      await api('/api/site/load', { key: site.key });
      if (state.site !== site) return;
      log(`Spider 站点已加载: ${site.name}`);
      if (site.engine !== 'python') startUiPolling();
      await loadHome();
    } catch (e) {
      if (state.site !== site) return;
      setStatus('Spider 加载失败', 'fail', e.message);
      $('grid').replaceChildren(el('div', 'empty', '加载失败：' + e.message));
      toast('Spider 加载失败：' + e.message);
    }
  }

  function showSkeletons() {
    const grid = $('grid');
    grid.replaceChildren();
    for (let i = 0; i < 10; i++) grid.append(el('div', 'skeleton'));
  }

  async function loadHome() {
    cancelAggregateSearch();
    const generation = state.searchGeneration;
    const site = state.site;
    if (!site) return;
    state.mode = 'home';
    state.tid = '';
    state.pg = 1;
    setStatus('正在加载首页…', 'loading');
    showSkeletons();
    try {
      const page = await api('/api/home', { key: site.key, filter: true });
      if (generation !== state.searchGeneration) return;
      if (Array.isArray(page.categories)) state.categories = withLoginCategory(page.categories);
      renderPage(page);
      const cats = state.categories;
      const firstCategory = firstContentCategory(cats);
      if (!page.list.length && firstCategory) {
        log(`首页无内容，自动加载分类: ${firstCategory.name}`);
        await loadCategory(firstCategory.id, firstCategory.name, 1);
      } else {
        setStatus(`首页：${page.list.length} 条内容${cats.length ? ` · ${cats.length} 个分类` : ''}`, 'ok');
      }
    } catch (e) {
      if (generation !== state.searchGeneration) return;
      setStatus('首页加载失败', 'fail', e.message);
      $('grid').replaceChildren(el('div', 'empty', '首页加载失败：' + e.message));
    }
  }

  async function loadCategory(tid, name, pg = 1) {
    cancelAggregateSearch();
    const generation = state.searchGeneration;
    const site = state.site;
    if (!site) return;
    state.mode = 'category';
    state.tid = tid;
    state.pg = pg;
    updateLoginConfig();
    if (tid === loginCategoryId) {
      renderPage({ list: [], page: 1, pagecount: 1 });
      setStatus('登录配置', 'ok');
      return;
    }
    setStatus(`正在加载分类「${name}」第 ${pg} 页…`, 'loading');
    showSkeletons();
    try {
      const page = await api('/api/category', { key: site.key, tid, pg, filter: true });
      if (generation !== state.searchGeneration) return;
      renderPage(page);
      setStatus(`分类「${name}」第 ${page.page}/${page.pagecount} 页 · ${page.list.length} 条`, 'ok');
    } catch (e) {
      if (generation !== state.searchGeneration) return;
      setStatus('分类加载失败', 'fail', e.message);
      $('grid').replaceChildren(el('div', 'empty', '分类加载失败：' + e.message));
    }
  }

  async function runSpiderAction(action, name = '', site = state.site) {
    if (!site?.usesCompanion || site.unsupported) return toast('此来源不支持登录操作');
    setStatus(`正在执行来源操作「${name || '操作'}」…`, 'loading');
    try {
      await api('/api/action', { key: site.key, action });
      setStatus('操作已发送；如果来源需要扫码或输入，会显示在弹窗中。', 'ok');
      log(`已触发来源操作: ${name || '未命名操作'}`);
    } catch (e) {
      setStatus('来源操作失败', 'fail', e.message);
      toast('来源操作失败：' + e.message);
    }
  }

  function stopUiPolling() {
    state.uiPollGeneration += 1;
    state.uiCursor = -1;
    state.uiDialogs.clear();
    state.activeUiDialog = null;
    renderSpiderDialog();
  }

  function startUiPolling() {
    state.uiPollGeneration += 1;
    state.uiCursor = -1;
    state.uiDialogs.clear();
    state.activeUiDialog = null;
    renderSpiderDialog();
    pollUiEvents(state.uiPollGeneration);
  }

  async function pollUiEvents(generation) {
    while (generation === state.uiPollGeneration) {
      try {
        const data = await api('/api/ui/events', { after: state.uiCursor, wait: 20000 }, { quiet: true });
        if (generation !== state.uiPollGeneration) return;
        if (data.reset) {
          state.uiDialogs.clear();
          state.activeUiDialog = null;
        }
        if (Number.isFinite(Number(data.cursor))) state.uiCursor = Number(data.cursor);
        for (const event of data.events || []) handleUiEvent(event);
        renderSpiderDialog();
      } catch (e) {
        if (generation !== state.uiPollGeneration || e.status === 401) return;
        log(`来源弹窗轮询失败: ${e.message}`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }

  function handleUiEvent(event) {
    if (event.type === 'show' || event.type === 'update') {
      if (event.dialog) {
        state.uiDialogs.set(event.dialog.id, event.dialog);
        state.activeUiDialog = event.dialog.id;
      }
    } else if (event.type === 'dismiss') {
      state.uiDialogs.delete(event.id);
      if (state.activeUiDialog === event.id) {
        state.activeUiDialog = [...state.uiDialogs.keys()].at(-1) ?? null;
      }
    } else if (event.type === 'toast') {
      toast(event.text || '');
    } else if (event.type === 'openUri') {
      const uri = String(event.uri || '');
      if (/^https?:\/\//i.test(uri)) {
        state.uiDialogs.set('external-link', {
          id: 'external-link', title: '来源请求打开链接', message: uri, cancelable: true,
          content: { kind: 'text', text: uri }, buttons: [], link: uri,
        });
        state.activeUiDialog = 'external-link';
        renderSpiderDialog();
      } else {
        toast(`来源请求打开外部地址：${uri}`);
      }
    }
  }

  function collectUiInputs() {
    const inputs = {};
    document.querySelectorAll('#spiderUiContent [data-dialog-input]').forEach((input) => {
      inputs[input.dataset.dialogInput] = input.value;
    });
    return inputs;
  }

  async function sendUiInput(request) {
    const dialog = state.uiDialogs.get(state.activeUiDialog);
    if (!dialog || dialog.id === 'external-link') return;
    try {
      const result = await api('/api/ui/input', {
        dialog: dialog.id,
        ...request,
        inputs: collectUiInputs(),
      }, { quiet: true });
      if (!result.accepted) toast('该来源弹窗已关闭，请重新触发登录操作');
    } catch (e) {
      toast('提交来源操作失败：' + e.message);
    }
  }

  function renderUiNode(node, dialogId) {
    if (!node) return null;
    const viewId = String(node.id ?? '');
    if (node.kind === 'group' || node.kind === 'grid') {
      const group = el('div', `spider-ui-group${node.axis === 'h' ? ' horizontal' : ''}${node.kind === 'grid' ? ' grid' : ''}`);
      for (const child of node.children || []) {
        const rendered = renderUiNode(child, dialogId);
        if (rendered) group.append(rendered);
      }
      return group;
    }
    if (node.kind === 'image') {
      const image = el('img', 'spider-ui-image');
      image.src = `data:image/png;base64,${node.png || ''}`;
      image.alt = '登录二维码';
      return image;
    }
    if (node.kind === 'input') {
      const label = el('label', 'spider-ui-input');
      if (node.hint) label.append(el('span', 'muted', node.hint));
      const input = node.multiline ? el('textarea') : el('input');
      if (!node.multiline) input.type = node.password ? 'password' : 'text';
      input.value = node.text || '';
      input.disabled = node.enabled === false;
      input.dataset.dialogInput = viewId;
      if (node.multiline) input.rows = 4;
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !node.multiline) {
          event.preventDefault();
          sendUiInput({ type: 'submit', view: node.id });
        }
      });
      label.append(input);
      return label;
    }
    if (node.kind === 'button') {
      const button = el('button', 'spider-ui-button', node.text || '执行');
      button.disabled = node.enabled === false;
      button.addEventListener('click', () => sendUiInput({ type: 'click', view: node.id }));
      return button;
    }
    if (node.kind === 'switch' || node.kind === 'check' || node.kind === 'radio') {
      const label = el('label', 'spider-ui-choice');
      const input = el('input');
      input.type = node.kind === 'radio' ? 'radio' : 'checkbox';
      if (node.kind === 'radio') input.name = `spider-radio-${dialogId}`;
      input.checked = !!node.checked;
      input.disabled = node.enabled === false;
      input.addEventListener('change', () => sendUiInput({
        type: node.kind === 'radio' ? 'click' : 'check', view: node.id, checked: input.checked,
      }));
      label.append(input, document.createTextNode(node.text || ''));
      return label;
    }
    if (node.kind === 'select') {
      const select = el('select', 'spider-ui-select');
      (node.options || []).forEach((option, index) => {
        const item = el('option', '', option);
        item.value = String(index);
        item.selected = index === node.selected;
        select.append(item);
      });
      select.disabled = node.enabled === false;
      select.addEventListener('change', () => sendUiInput({ type: 'select', view: node.id, index: Number(select.value) }));
      return select;
    }
    if (node.kind === 'progress') {
      const progress = el('progress', 'spider-ui-progress');
      progress.max = Number(node.max || 100);
      if (!node.indeterminate) progress.value = Number(node.value || 0);
      return progress;
    }
    if (node.kind === 'text') {
      const text = el('div', `spider-ui-text${node.bold ? ' bold' : ''}`, node.text || '');
      return text;
    }
    return null;
  }

  function renderSpiderDialog() {
    const overlay = $('spiderUiOverlay');
    let dialog = state.uiDialogs.get(state.activeUiDialog);
    if (!dialog && state.uiDialogs.size) dialog = [...state.uiDialogs.values()].at(-1);
    if (!dialog) {
      overlay.classList.add('hidden');
      return;
    }
    overlay.classList.remove('hidden');
    $('spiderUiTitle').textContent = dialog.title || '来源登录';
    $('spiderUiMessage').textContent = dialog.message || '';
    const close = $('spiderUiClose');
    close.classList.toggle('hidden', dialog.cancelable === false);
    $('spiderUiContent').replaceChildren();
    const content = renderUiNode(dialog.content, dialog.id);
    if (content) $('spiderUiContent').append(content);
    const list = dialog.list;
    if (list?.items?.length) {
      const choices = el('div', 'spider-ui-list');
      list.items.forEach((label, index) => {
        if (list.mode === 'single' || list.mode === 'multi') {
          const row = el('label', 'spider-ui-choice');
          const input = el('input');
          input.type = list.mode === 'single' ? 'radio' : 'checkbox';
          input.name = `spider-list-${dialog.id}`;
          input.checked = list.mode === 'single' ? list.checked === index : (list.checked || []).includes(index);
          input.addEventListener('change', () => sendUiInput({ type: 'item', index }));
          row.append(input, document.createTextNode(label));
          choices.append(row);
        } else {
          const button = el('button', 'spider-ui-button', label);
          button.addEventListener('click', () => sendUiInput({ type: 'item', index }));
          choices.append(button);
        }
      });
      $('spiderUiContent').append(choices);
    }
    const buttons = $('spiderUiButtons');
    buttons.replaceChildren();
    (dialog.buttons || []).forEach((item) => {
      const button = el('button', 'spider-ui-button', item.text || '确定');
      button.disabled = item.enabled === false;
      button.addEventListener('click', () => sendUiInput({ type: 'button', which: item.which }));
      buttons.append(button);
    });
    if (dialog.link) {
      const link = el('a', 'spider-ui-link', '在新标签页打开登录链接');
      link.href = dialog.link;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      buttons.append(link);
    }
  }

  async function doSearch() {
    const wd = $('searchInput').value.trim();
    if (!wd) return;
    if ($('searchScope').value === 'all') return searchAll(wd);
    const site = state.site;
    if (!site) return toast('请先选择站点');
    cancelAggregateSearch();
    const generation = state.searchGeneration;
    state.mode = 'search';
    state.wd = wd;
    state.pg = 1;
    updateLoginConfig();
    setStatus(`正在搜索「${wd}」…`, 'loading');
    showSkeletons();
    try {
      const page = await api('/api/search', { key: site.key, wd, quick: false, pg: 1 });
      if (generation !== state.searchGeneration) return;
      renderPage(page);
      setStatus(`搜索「${wd}」：${page.list.length} 条结果`, 'ok');
    } catch (e) {
      if (generation !== state.searchGeneration) return;
      setStatus('搜索失败', 'fail', e.message);
      $('grid').replaceChildren(el('div', 'empty', '搜索失败：' + e.message));
    }
  }

  function cancelAggregateSearch() {
    state.searchGeneration++;
    state.searchController?.abort();
    state.searchController = null;
    $('searchProgress').classList.add('hidden');
  }

  async function searchAll(wd) {
    if (!state.sites.length) return toast('请先加载配置');
    cancelAggregateSearch();
    stopUiPolling();
    const generation = state.searchGeneration;
    const controller = new AbortController();
    state.searchController = controller;
    state.mode = 'aggregate';
    state.tid = '';
    state.wd = wd;
    $('searchInput').value = wd;
    $('searchScope').value = 'all';
    updateSearchPlaceholder();
    renderPage({ list: [], page: 1, pagecount: 1 });
    $('grid').replaceChildren(el('div', 'empty', '正在搜索，结果将陆续显示…'));
    $('searchProgress').classList.remove('hidden');
    $('stopSearch').classList.remove('hidden');
    $('searchProgressText').textContent = '正在连接来源…';
    setStatus(`正在聚合搜索「${wd}」…`, 'loading');
    let resultCount = 0;
    let finished = false;
    const receive = event => {
      if (generation !== state.searchGeneration) return;
      if (event.event === 'start') {
        $('searchProgressText').textContent = `同时搜索 ${event.total} 个可搜索来源 · 总超时 ${Math.round(event.timeoutMs / 1000)} 秒`;
      } else if (event.event === 'source') {
        if (event.list.length) {
          if (!resultCount) $('grid').replaceChildren();
          for (const item of event.list) $('grid').append(renderCard(item));
          resultCount += event.list.length;
        }
        $('searchProgressText').textContent = `已完成 ${event.completed}/${event.total} 个来源 · ${resultCount} 条结果${event.failed ? ` · ${event.failed} 个来源失败` : ''}`;
        if (event.error) log(`聚合搜索 · ${event.site.name || event.site.key}：${event.error}`);
      } else if (event.event === 'done') {
        finished = true;
        $('searchProgressText').textContent = `已结束 ${event.completed}/${event.total} 个来源 · 各来源第一页${event.timedOut ? ` · ${event.timedOut} 个来源超时` : ''}${event.pending ? ` · ${event.pending} 个来源未轮到` : ''}${event.failed > (event.timedOut || 0) ? ` · ${event.failed - (event.timedOut || 0)} 个来源失败` : ''}`;
        setStatus(`聚合搜索「${wd}」：${resultCount} 条结果${event.timedOut ? ' · 已到 30 秒总超时' : ''}`, resultCount || !event.failed ? 'ok' : 'fail');
        if (!resultCount) $('grid').replaceChildren(el('div', 'empty', event.failed ? '暂无结果；部分来源搜索失败，可查看日志或重试' : '没有搜索结果'));
      } else if (event.event === 'retest') {
        log(`聚合搜索 · ${event.queued} 个失败/超时来源已进入后台复测队列（连续 3 次失败才会标记停用，站点配置不会删除）`);
      }
    };
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (state.token) headers.Authorization = `Bearer ${state.token}`;
      const response = await fetch('/api/search/aggregate', {
        method: 'POST', headers, body: JSON.stringify({ wd }), signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401) toast('需要 API Token：请在右上角填写后重试');
        const error = await response.json();
        throw new Error(error.error || `HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
          if (data) receive(JSON.parse(data));
        }
        if (done) break;
      }
      if (!finished && !controller.signal.aborted) throw new Error('搜索连接中断，可重试');
    } catch (error) {
      if (generation !== state.searchGeneration) return;
      if (controller.signal.aborted) {
        setStatus(`已停止搜索「${wd}」 · 保留 ${resultCount} 条结果`, 'ok');
        $('searchProgressText').textContent = '搜索已停止';
        if (!resultCount) $('grid').replaceChildren(el('div', 'empty', '搜索已停止，暂无结果'));
      } else {
        setStatus('聚合搜索失败', 'fail', error.message);
        if (!resultCount) $('grid').replaceChildren(el('div', 'empty', '搜索失败：' + error.message));
      }
    } finally {
      if (generation === state.searchGeneration) {
        state.searchController = null;
        $('stopSearch').classList.add('hidden');
      }
    }
  }

  function updateSearchPlaceholder() {
    $('searchInput').placeholder = $('searchScope').value === 'all' ? '在全部来源搜索片名…' : '在当前来源搜索片名…';
  }

  function renderPage(page) {
    state.pagecount = Math.max(1, page.pagecount || 1);
    state.pg = page.page || 1;

    if (Array.isArray(page.categories) && page.categories.length) state.categories = withLoginCategory(page.categories);
    updateLoginConfig();
    const bar = $('categoryBar');
    bar.replaceChildren();
    if (state.categories.length) {
      const all = el('button', `chip${state.mode === 'home' ? ' active' : ''}`, '首页');
      all.addEventListener('click', () => loadHome());
      bar.append(all);
      state.categories.forEach((c) => {
        const chip = el('button', `chip${state.mode === 'category' && state.tid === c.id ? ' active' : ''}`, c.name);
        chip.addEventListener('click', () => loadCategory(c.id, c.name, 1));
        bar.append(chip);
      });
    }

    const grid = $('grid');
    grid.replaceChildren();
    if (!page.list.length && state.tid === loginCategoryId) {
      // The login controls are rendered in the category panel above the grid.
    } else if (!page.list.length) {
      grid.append(el('div', 'empty', '没有内容'));
    } else {
      for (const item of page.list) grid.append(renderCard(item));
    }

    const pager = $('pager');
    if (page.pagecount > 1) {
      pager.classList.remove('hidden');
      $('pageInfo').textContent = `第 ${page.page} / ${page.pagecount} 页`;
      $('prevPage').disabled = page.page <= 1;
      $('nextPage').disabled = page.page >= page.pagecount;
    } else {
      pager.classList.add('hidden');
    }
  }

  function imgSrc(url, headers) {
    if (!url) return '';
    const b64 = btoa(unescape(encodeURIComponent(url))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const h = headers && Object.keys(headers).length ? `&h=${btoa(unescape(encodeURIComponent(JSON.stringify(headers)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}` : '';
    return `/api/img?u=${encodeURIComponent(b64)}${h}${state.token ? `&t=${encodeURIComponent(state.token)}` : ''}`;
  }

  function renderCard(item) {
    const card = el('div', 'card');
    const isFolder = String(item.tag || '').toLowerCase() === 'folder';
    const poster = el('div', 'poster');
    if (item.pic) {
      const img = el('img');
      img.loading = 'lazy';
      img.src = imgSrc(item.pic, item.picHeaders);
      img.alt = item.name || '';
      img.onerror = () => { img.style.display = 'none'; };
      poster.append(img);
    } else {
      poster.style.display = 'grid';
      poster.style.placeItems = 'center';
      poster.style.color = 'var(--muted)';
      poster.textContent = isFolder ? '📁 打开' : '无海报';
    }
    if (item.remarks) poster.append(el('span', 'remark', item.remarks));
    const body = el('div', 'card-body');
    body.append(el('div', 'card-title', item.name || item.id || (item.action ? '来源操作' : '未命名内容')));
    body.append(el('div', 'card-sub', [item.typeName, item.year, item.score].filter(Boolean).join(' · ')));
    if (item.site) body.append(el('div', 'result-source', item.site.name || item.site.key));
    card.append(poster, body);
    if (item.searchKeyword) {
      body.append(el('div', 'search-hint', '点击搜索全部来源'));
    } else if (item.action) {
      card.classList.add('action-card');
      body.append(el('div', 'action-hint', '来源操作 · 点击执行'));
    } else if (isFolder) {
      card.classList.add('folder-card');
      body.append(el('div', 'folder-hint', '文件夹 · 点击进入'));
    }
    card.addEventListener('click', () => {
      if (item.searchKeyword) searchAll(item.searchKeyword);
      else if (item.action) runSpiderAction(item.action, item.name);
      else if (isFolder && item.id) loadCategory(item.id, item.name, 1);
      else if (isFolder) toast('该文件夹没有可打开的来源标识');
      else openDetail(item);
    });
    return card;
  }

  /* ---------------- 详情 ---------------- */
  async function openDetail(item) {
    const site = item.site ? state.sitesById.get(item.site.key) : state.site;
    if (!site) return;
    const generation = ++state.detailGeneration;
    state.detail = null;
    if (site.usesCompanion && site.engine !== 'python') startUiPolling();
    const overlay = $('detailOverlay');
    overlay.classList.remove('hidden');
    $('detailName').textContent = item.name || '';
    $('detailMeta').textContent = '加载详情…';
    $('detailPic').removeAttribute('src');
    $('detailContent').textContent = '';
    $('sourceTabs').replaceChildren();
    $('episodes').replaceChildren(el('div', 'hint', '加载中…'));
    try {
      const data = await api('/api/detail', { key: site.key, id: item.id });
      if (generation !== state.detailGeneration || overlay.classList.contains('hidden')) return;
      data.site = { key: site.key, name: site.name };
      state.detail = data;
      state.activeSource = 0;
      renderDetail(data, item);
    } catch (e) {
      if (generation !== state.detailGeneration || overlay.classList.contains('hidden')) return;
      $('detailMeta').textContent = '';
      $('episodes').replaceChildren(el('div', 'hint', '详情加载失败：' + e.message));
      toast('详情加载失败：' + e.message);
    }
  }

  function renderDetail(data, fallback) {
    const it = data.item || {};
    $('detailName').textContent = it.name || fallback.name || '';
    $('detailMeta').textContent = [data.site?.name, it.typeName, it.year, it.area, it.score ? `评分 ${it.score}` : '', it.remarks]
      .filter(Boolean).join(' · ');
    if (it.pic || fallback.pic) $('detailPic').src = imgSrc(it.pic || fallback.pic, it.picHeaders || fallback.picHeaders);
    $('detailContent').textContent = it.content || '暂无简介';

    const tabs = $('sourceTabs');
    tabs.replaceChildren();
    const sources = data.sources || [];
    if (!sources.length) {
      $('episodes').replaceChildren(el('div', 'hint', '没有可播放线路'));
      return;
    }
    sources.forEach((src, i) => {
      const tab = el('button', 'tab', `${src.name} (${src.episodes.length})`);
      if (i === state.activeSource) tab.classList.add('active');
      tab.addEventListener('click', () => { state.activeSource = i; renderDetail(data, fallback); });
      tabs.append(tab);
    });
    const src = sources[Math.min(state.activeSource, sources.length - 1)];
    const eps = $('episodes');
    eps.replaceChildren();
    src.episodes.forEach((ep) => {
      const b = el('button', 'ep', ep.name);
      b.title = ep.url;
      b.addEventListener('click', () => playEpisode(src.name, ep, data));
      eps.append(b);
    });
  }

  /* ---------------- 直播调试 ---------------- */
  const liveParser = window.LivePlaylist;
  function liveStatus(message, error = false) {
    $('liveStatus').textContent = message;
    $('liveStatus').classList.toggle('error', error);
  }

  function cancelLiveRead() {
    state.liveGeneration++;
    state.liveController?.abort();
    state.liveController = null;
    $('loadLive').disabled = state.liveIndex < 0;
    $('cancelLive').classList.add('hidden');
  }

  function resetLives() {
    cancelLiveRead();
    state.liveListGeneration++;
    state.lives = [];
    state.liveIndex = -1;
    state.liveChannels = [];
    if (state.playerKind === 'live') document.querySelector('[data-close="player"]').click();
    $('liveTitle').textContent = '请选择直播源';
    $('liveMeta').textContent = '';
    $('liveUrl').value = '';
    $('liveRaw').textContent = '尚未读取';
    $('loadLive').disabled = true;
    liveStatus('选择左侧直播源，再读取频道清单');
    renderLiveSources();
    renderLiveChannels();
  }

  async function refreshLives() {
    const generation = ++state.liveListGeneration;
    try {
      const data = await api('/api/lives', null, { method: 'GET' });
      if (generation !== state.liveListGeneration) return;
      cancelLiveRead();
      state.lives = data.lives || [];
      state.liveIndex = -1;
      state.liveChannels = [];
      state.configUrl = data.configUrl || state.configUrl;
      renderLiveSources();
      renderLiveChannels();
      if (state.lives.length) selectLiveSource(0, false);
      else {
        $('loadLive').disabled = true;
        $('liveTitle').textContent = '当前配置没有直播源';
        $('liveMeta').textContent = '';
        $('liveUrl').value = '';
        liveStatus('可以加载包含 lives 的配置后再调试');
      }
    } catch (error) {
      if (generation !== state.liveListGeneration) return;
      liveStatus('读取直播源失败：' + error.message, true);
    }
  }

  function renderLiveSources() {
    $('liveCount').textContent = `(${state.lives.length})`;
    const list = $('liveSourceList');
    list.replaceChildren();
    const filter = $('liveSourceFilter').value.trim().toLowerCase();
    state.lives.forEach((source, index) => {
      if (!String(source?.name || '').toLowerCase().includes(filter)) return;
      const item = el('button', 'site-item live-source');
      item.type = 'button';
      item.classList.toggle('active', state.liveIndex === index);
      item.append(el('span', 'name', source?.name || `直播源 ${index + 1}`),
        el('span', 'badge', source?.channels ? '内嵌' : liveParser.isProxy(source?.url) ? '代理' : '清单'));
      item.addEventListener('click', () => selectLiveSource(index, true));
      list.append(item);
    });
    if (!list.childElementCount) list.append(el('div', 'hint', state.lives.length ? '没有匹配的直播源' : '当前配置没有直播源'));
  }

  function selectLiveSource(index, load) {
    cancelLiveRead();
    if (state.playerKind === 'live') document.querySelector('[data-close="player"]').click();
    state.liveIndex = index;
    state.liveChannels = [];
    state.liveLimit = 120;
    const source = state.lives[index];
    $('liveTitle').textContent = source?.name || `直播源 ${index + 1}`;
    $('liveMeta').textContent = source?.channels ? '内嵌频道' : liveParser.isProxy(source?.url) ? '本地代理直播 · 可按来源提示登录' : '远程直播清单';
    try { $('liveUrl').value = source?.url ? new URL(source.url, state.configUrl).href : ''; }
    catch { $('liveUrl').value = source?.url || ''; }
    $('liveUrl').disabled = !!source?.channels;
    $('liveUrl').placeholder = source?.channels ? '当前来源已内嵌频道，无需填写地址' : '直播清单或本地代理地址';
    $('loadLive').disabled = false;
    $('liveRaw').textContent = '尚未读取';
    $('liveChannelFilter').value = '';
    $('liveGroup').replaceChildren(new Option('全部分组', ''));
    liveStatus(source?.channels ? '该来源已内嵌频道，点击“读取清单”即可查看' : '点击“读取清单”加载频道；也可以修改清单地址后重试');
    renderLiveSources();
    renderLiveChannels();
    if (load) readLivePlaylist();
  }

  function base64url(value) {
    return btoa(String.fromCharCode(...new TextEncoder().encode(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function liveStreamUrl(raw, headers = {}) {
    const url = new URL(raw, state.configUrl || location.href);
    if (!/^https?:$/.test(url.protocol)) throw new Error('浏览器直播播放器需要 HTTP(S) 地址');
    if (url.origin === location.origin && ['/api/stream', '/api/live/proxy'].includes(url.pathname)) {
      if (state.token) url.searchParams.set('t', state.token);
      else { url.searchParams.delete('t'); url.searchParams.delete('token'); }
      if (url.pathname === '/api/stream' && Object.keys(headers).length) {
        let original = {};
        try {
          const encoded = url.searchParams.get('h') || '';
          original = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))));
        } catch {}
        url.searchParams.set('h', base64url(JSON.stringify(liveParser.mergeHeaders(original, headers))));
      }
      return url.href;
    }
    const query = liveParser.isProxy(url.href)
      ? new URLSearchParams({ index: String(state.liveIndex), url: url.href })
      : new URLSearchParams({ u: base64url(url.href), h: base64url(JSON.stringify(headers)) });
    if (state.token) query.set('t', state.token);
    return new URL((liveParser.isProxy(url.href) ? '/api/live/proxy?' : '/api/stream?') + query, location.href).href;
  }

  async function readLivePlaylist() {
    if (state.liveIndex < 0) return;
    cancelLiveRead();
    const generation = state.liveGeneration;
    const source = state.lives[state.liveIndex];
    const headers = liveParser.mergeHeaders(source?.header, source?.ua ? { 'User-Agent': source.ua } : {});
    const controller = new AbortController();
    state.liveController = controller;
    state.liveChannels = [];
    renderLiveChannels();
    $('liveRaw').textContent = '正在读取…';
    $('loadLive').disabled = true;
    $('cancelLive').classList.remove('hidden');
    liveStatus('正在读取频道清单…代理源首次加载可能需要数分钟');
    const started = performance.now();
    try {
      let body, parsed;
      let baseUrl = $('liveUrl').value.trim();
      if (source?.channels) {
        body = JSON.stringify(source, null, 2);
        parsed = liveParser.parse(source, { baseUrl: state.configUrl, headers });
      } else {
        if (!baseUrl) throw new Error('请输入直播清单地址');
        baseUrl = new URL(baseUrl, state.configUrl).href;
        if (liveParser.isProxy(baseUrl)) startUiPolling();
        const response = await fetch(liveStreamUrl(baseUrl, headers), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(245000)]) });
        if (generation !== state.liveGeneration) { await response.body.cancel(); return; }
        const type = response.headers.get('content-type') || '';
        if (!response.ok) {
          body = await response.text();
          if (generation !== state.liveGeneration) return;
          let error = {};
          try { error = JSON.parse(body); } catch {}
          $('liveRaw').textContent = body.slice(0, 512000);
          throw new Error([`HTTP ${response.status}`, error.error, error.stage, error.detail, error.hint].filter(Boolean).join(' · '));
        }
        if (/^(?:video|audio)\//i.test(type)) {
          await response.body.cancel();
          body = `媒体地址：${baseUrl}\nContent-Type: ${type}`;
          parsed = liveParser.parse({ name: source.name, url: baseUrl, type: liveParser.mediaType(baseUrl, type) }, { baseUrl, headers });
        } else {
          body = await response.text();
          parsed = liveParser.parse(body, { baseUrl, name: source.name, headers });
        }
      }
      if (generation !== state.liveGeneration) return;
      $('liveRaw').textContent = body.slice(0, 512000) + (body.length > 512000 ? '\n…原文展示已截断' : '');
      if (!parsed.channels.length) throw new Error('清单中没有可播放频道，请查看清单原文');
      state.liveChannels = parsed.channels;
      state.liveLimit = 120;
      $('liveGroup').replaceChildren(new Option('全部分组', ''), ...[...new Set(parsed.channels.map(channel => channel.group))].map(group => new Option(group, group)));
      renderLiveChannels();
      const message = `${parsed.format} · ${parsed.channels.length} 个频道 · ${Math.round(performance.now() - started)}ms`;
      liveStatus(message);
      log(`直播清单「${source.name}」：${message}`);
    } catch (error) {
      if (generation !== state.liveGeneration) return;
      liveStatus('读取失败：' + error.message, true);
      log('直播清单读取失败：' + error.message);
    } finally {
      if (generation === state.liveGeneration) {
        state.liveController = null;
        $('loadLive').disabled = false;
        $('cancelLive').classList.add('hidden');
      }
    }
  }

  function renderLiveChannels() {
    const query = $('liveChannelFilter').value.trim().toLowerCase();
    const group = $('liveGroup').value;
    const channels = state.liveChannels.filter(channel => (!group || channel.group === group) && `${channel.name} ${channel.group}`.toLowerCase().includes(query));
    $('liveChannelCount').textContent = `${channels.length} / ${state.liveChannels.length} 个频道`;
    $('liveMore').classList.toggle('hidden', channels.length <= state.liveLimit);
    const list = $('liveChannels');
    list.replaceChildren();
    for (const channel of channels.slice(0, state.liveLimit)) {
      const card = el('article', 'live-channel');
      card.append(el('h3', '', channel.name), el('div', 'muted', `${channel.group} · ${channel.urls.length} 条线路`));
      const actions = el('div', 'live-channel-actions');
      channel.urls.forEach((line, index) => {
        const button = el('button', 'small', channel.urls.length > 1 ? `播放线路 ${index + 1}` : '播放');
        button.type = 'button';
        button.title = line.url;
        button.addEventListener('click', () => playLiveChannel(channel, line, index));
        actions.append(button);
      });
      card.append(actions);
      list.append(card);
    }
    if (!channels.length) list.append(el('div', 'empty', state.liveChannels.length ? '没有匹配的频道' : '尚未读取频道清单'));
  }

  async function playLiveChannel(channel, line, index) {
    const generation = preparePlayer(`${channel.name} · 线路 ${index + 1}`, 'live');
    const controller = new AbortController();
    state.livePlayController = controller;
    try {
      const url = liveStreamUrl(line.url, line.headers);
      if (liveParser.isProxy(line.url) || new URL(url).pathname === '/api/live/proxy') startUiPolling();
      let type = $('liveFormat').value || line.type || liveParser.mediaType(line.url);
      if (!type) {
        $('playerStatus').textContent = '正在识别直播格式…';
        const response = await fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]) });
        if (!response.ok) {
          let data = {};
          try { data = await response.json(); } catch {}
          throw new Error(`HTTP ${response.status} ${data.error || ''}`);
        }
        const reader = response.body.getReader();
        let bytes = new Uint8Array();
        try { bytes = (await reader.read()).value || bytes; } finally { await reader.cancel(); }
        type = liveParser.mediaType(line.url, response.headers.get('content-type') || '', bytes);
      }
      if (generation !== state.playGeneration) return;
      $('directLink').href = url;
      log(`直播播放「${channel.name}」· 线路 ${index + 1} · ${type || '浏览器自动识别'}`);
      startPlayback({ url: line.url, stream: url, type, isLive: true });
    } catch (error) {
      if (generation !== state.playGeneration) return;
      $('playerStatus').textContent = '直播播放失败：' + error.message;
      log('直播播放失败：' + error.message);
    } finally {
      if (generation === state.playGeneration) state.livePlayController = null;
    }
  }

  function switchView(view) {
    state.view = view;
    cancelAggregateSearch();
    if (view === 'vod') {
      const reading = !!state.liveController;
      cancelLiveRead();
      if (reading) liveStatus('已取消读取，可重新读取清单');
      stopUiPolling();
      if (state.playerKind === 'live') document.querySelector('[data-close="player"]').click();
    }
    $('vodPanel').classList.toggle('hidden', view !== 'vod');
    $('vodSidebar').classList.toggle('hidden', view !== 'vod');
    $('livePanel').classList.toggle('hidden', view !== 'live');
    $('liveSidebar').classList.toggle('hidden', view !== 'live');
    for (const type of ['vod', 'live']) {
      $(type + 'Mode').classList.toggle('active', view === type);
      $(type + 'Mode').setAttribute('aria-pressed', String(view === type));
    }
  }

  /* ---------------- 播放 ---------------- */
  function preparePlayer(title, kind) {
    state.livePlayController?.abort();
    state.livePlayController = null;
    const generation = ++state.playGeneration;
    state.playerKind = kind;
    $('playerOverlay').classList.remove('hidden');
    $('playerTitle').textContent = title;
    $('playerStatus').textContent = '正在获取播放地址…';
    $('directLink').removeAttribute('href');
    destroyHls();
    const video = $('video');
    video.pause();
    video.removeAttribute('src');
    video.load();
    return generation;
  }

  async function playEpisode(flag, ep, detail = state.detail) {
    const site = detail?.site ? state.sitesById.get(detail.site.key) : state.site;
    if (!site) return;
    const generation = preparePlayer(`${detail?.item?.name || ''} · ${ep.name}`, 'vod');

    try {
      const r = await api('/api/play', {
        key: site.key,
        flag,
        id: ep.url,
        ...(isBiliSite(site) && state.biliCookie ? { biliCookie: state.biliCookie } : {}),
      });
      if (generation !== state.playGeneration) return;
      log(`播放地址: ${r.url}${r.needsParse ? ' (已解析)' : ''}`);
      $('directLink').href = r.url;
      startPlayback(r);
    } catch (e) {
      if (generation !== state.playGeneration) return;
      const message = netdiskLoginSite(site) && /Spider 未返回播放地址/.test(String(e.message || ''))
        ? '来源未返回播放地址。请到「登录配置」选择网盘并登录后重试。'
        : '播放失败：' + e.message;
      $('playerStatus').textContent = message;
      toast(message);
    }
  }

  function startPlayback(r) {
    const video = $('video');
    const url = new URL(r.stream || r.streamUrl, window.location.href).href;
    const raw = r.url || '';
    const status = $('playerStatus');
    const isHls = r.type === 'hls' || /\.m3u8(?:$|[?#])/i.test(raw);
    const isFlv = r.type === 'flv' || /\.flv(?:$|[?#])/i.test(raw);
    const isTs = r.type === 'ts' || /\.ts(?:$|[?#])/i.test(raw);

    if (isHls && window.Hls && window.Hls.isSupported()) {
      destroyHls();
      const hls = new window.Hls({ maxBufferLength: 30, enableWorker: true });
      state.hls = hls;
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        status.textContent = '已加载 HLS，开始播放…';
        video.play().catch(() => {});
      });
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (data.fatal) {
          status.textContent = `HLS 错误: ${data.type} / ${data.details}`;
          log(`HLS fatal: ${data.type} ${data.details} ${data.url || ''}`);
        }
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      status.textContent = '正在加载 HLS…';
    } else if ((isFlv || isTs) && window.mpegts && window.mpegts.isSupported()) {
      destroyHls();
      const player = window.mpegts.createPlayer({ type: isTs ? 'mpegts' : 'flv', isLive: !!r.isLive, url }, {
        enableWorker: true, lazyLoad: !r.isLive, liveBufferLatencyChasing: !!r.isLive,
      });
      state.flv = player;
      player.on(window.mpegts.Events.ERROR, (type, detail) => {
        status.textContent = `直播播放失败：${type} / ${detail}`;
      });
      player.on(window.mpegts.Events.MEDIA_INFO, () => {
        status.textContent = '直播已加载';
        video.play().catch(() => {});
      });
      player.attachMediaElement(video);
      player.load();
      video.play().catch(() => {});
      status.textContent = '正在加载直播…';
    } else {
      video.src = url;
      video.play().catch(() => {});
      status.textContent = '已设置直链，点击播放';
    }
  }

  function destroyHls() {
    if (state.flv) {
      try { state.flv.destroy(); } catch {}
      state.flv = null;
    }
    if (state.hls) {
      try { state.hls.destroy(); } catch {}
      state.hls = null;
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  $('vodMode').addEventListener('click', () => switchView('vod'));
  $('liveMode').addEventListener('click', () => switchView('live'));
  $('refreshLives').addEventListener('click', refreshLives);
  $('liveSourceFilter').addEventListener('input', renderLiveSources);
  $('loadLive').addEventListener('click', readLivePlaylist);
  $('liveUrl').addEventListener('keydown', event => { if (event.key === 'Enter') readLivePlaylist(); });
  $('cancelLive').addEventListener('click', () => { cancelLiveRead(); liveStatus('已取消读取，可重新读取清单'); });
  $('liveGroup').addEventListener('change', () => { state.liveLimit = 120; renderLiveChannels(); });
  $('liveChannelFilter').addEventListener('input', () => { state.liveLimit = 120; renderLiveChannels(); });
  $('liveMore').addEventListener('click', () => { state.liveLimit += 120; renderLiveChannels(); });
  $('loadConfig').addEventListener('click', () => loadConfig($('configUrl').value.trim()));
  $('configUrl').addEventListener('input', () => rememberConfigUrl($('configUrl').value));
  $('configUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadConfig($('configUrl').value.trim()); });
  $('loadDepot').addEventListener('click', () => {
    const entries = state.depotEntries || [];
    const idx = Number($('depotSelect').value || 0);
    const entry = entries[idx];
    if (entry) loadDepot(entry.url);
  });
  $('depotSelect').addEventListener('change', () => {
    const entries = (state.depotEntries = state.depotEntries || []);
    if (entries.length) loadDepot(entries[Number($('depotSelect').value)].url);
  });
  $('siteFilter').addEventListener('input', renderSiteList);
  $('biliOnlyToggle').addEventListener('click', () => {
    state.biliOnly = !state.biliOnly;
    $('siteFilter').value = '';
    renderSiteList();
  });
  $('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('searchBtn').addEventListener('click', doSearch);
  $('searchScope').addEventListener('change', updateSearchPlaceholder);
  $('stopSearch').addEventListener('click', () => state.searchController?.abort());
  $('refreshSites').addEventListener('click', () => { if (state.sites.length) renderSiteList(); });
  $('prevPage').addEventListener('click', () => gotoPage(state.pg - 1));
  $('nextPage').addEventListener('click', () => gotoPage(state.pg + 1));

  function gotoPage(pg) {
    if (pg < 1 || pg > state.pagecount) return;
    if (state.mode === 'category') {
      const cat = state.categories.find((c) => c.id === state.tid);
      loadCategory(state.tid, cat ? cat.name : state.tid, pg);
    } else if (state.mode === 'search') {
      state.pg = pg;
      $('statusLine').textContent = `搜索结果第 ${pg} 页暂只支持第一页`;
    }
  }

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.close === 'detail') $('detailOverlay').classList.add('hidden');
      if (btn.dataset.close === 'bili-cookie') $('biliCookieOverlay').classList.add('hidden');

      if (btn.dataset.close === 'spider-ui') {
        const dialog = state.uiDialogs.get(state.activeUiDialog);
        if (dialog?.cancelable !== false) sendUiInput({ type: 'cancel' });
      }
      if (btn.dataset.close === 'player') {
        state.playGeneration++;
        state.livePlayController?.abort();
        state.livePlayController = null;
        state.playerKind = '';
        $('playerOverlay').classList.add('hidden');
        destroyHls();
        const v = $('video');
        v.pause();
        v.removeAttribute('src');
        v.load();
      }
    });
  });

  $('biliCookieBtn').addEventListener('click', () => {
    $('biliCookieInput').value = state.biliCookie;
    $('biliCookieInput').type = 'password';
    $('biliCookieShow').textContent = '显示';
    $('biliCookieInput').placeholder = state.biliCookieConfigured ? '服务器已保存；填写新 Cookie 可替换' : 'SESSDATA=…; bili_jct=…';
    $('biliCookieOverlay').classList.remove('hidden');
    $('biliCookieInput').focus();
  });
  $('netdiskLoginBtn').addEventListener('click', () => {
    const site = netdiskLoginSite(state.site);
    if (site) runSpiderAction('LoginShow', '选择网盘并登录', site);
  });
  $('biliCookieShow').addEventListener('click', () => {
    const input = $('biliCookieInput');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('biliCookieShow').textContent = show ? '隐藏' : '显示';
  });
  $('biliCookieSave').addEventListener('click', async () => {
    const value = $('biliCookieInput').value.trim();
    if (value.length > 8192 || /[\r\n]/.test(value)) return toast('Cookie 格式无效');
    if (!value) return toast('请输入 Cookie；删除已保存的 Cookie 请点击“清除”');
    $('biliCookieSave').disabled = $('biliCookieClear').disabled = true;
    try {
      const status = await api('/api/credentials/bili', { cookie: value });
      state.biliCookieConfigured = status.configured;
      state.biliCookie = '';
      sessionStorage.removeItem(biliCookieKey);
      $('biliCookieInput').value = '';
      $('biliCookieOverlay').classList.add('hidden');
      updateLoginConfig();
      toast('B站 Cookie 已保存到服务器');
    } catch (e) { toast('保存失败：' + e.message); }
    finally { $('biliCookieSave').disabled = $('biliCookieClear').disabled = false; }
  });
  $('biliCookieClear').addEventListener('click', async () => {
    $('biliCookieSave').disabled = $('biliCookieClear').disabled = true;
    try {
      await api('/api/credentials/bili', { cookie: '' });
      state.biliCookieConfigured = false;
      state.biliCookie = '';
      sessionStorage.removeItem(biliCookieKey);
      $('biliCookieInput').value = '';
      $('biliCookieOverlay').classList.add('hidden');
      updateLoginConfig();
      toast('服务器上的 B站 Cookie 已清除');
    } catch (e) { toast('清除失败：' + e.message); }
    finally { $('biliCookieSave').disabled = $('biliCookieClear').disabled = false; }
  });

  $('logToggle').addEventListener('click', () => $('logPanel').classList.toggle('expanded'));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('biliCookieOverlay').classList.contains('hidden')) $('biliCookieOverlay').classList.add('hidden');
    else if (!$('spiderUiOverlay').classList.contains('hidden')) document.querySelector('[data-close="spider-ui"]').click();
    else if (!$('playerOverlay').classList.contains('hidden')) document.querySelector('[data-close="player"]').click();
    else if (!$('detailOverlay').classList.contains('hidden')) $('detailOverlay').classList.add('hidden');
  });

  // 初始提示
  log('就绪。配置地址已记住；点击“加载配置”可拉取或更新配置。');
  setStatus('提示：首次加载 Spider 站点需要启动 JVM 并解密加固载荷，请耐心等待。', '');

  /* ---------------- 鉴权 Token ---------------- */
  const tokenInput = $('apiToken');
  tokenInput.value = state.token;
  tokenInput.addEventListener('change', () => {
    state.token = tokenInput.value.trim();
    localStorage.setItem('tvbox.token', state.token);
    if (pageToken || query.has('token') || query.has('t')) {
      const url = new URL(location.href);
      url.searchParams.delete('token');
      url.searchParams.delete('t');
      if (state.token) url.searchParams.set('token', state.token);
      history.replaceState(null, '', url);
    }
    log(state.token ? '已保存 API Token（仅存本机 localStorage）' : '已清除 API Token');
    if (state.token || !state.authRequired) syncBiliCookie();
  });

  (async function init() {
    try {
      const h = await api('/api/health', null, { method: 'GET', quiet: true });
      state.authRequired = !!h.auth;
      log(`服务 v${h.version || '?'} · 鉴权${h.auth ? '已开启' : '未开启'} · companion ${h.companion?.running ? '运行中' : '未启动'}`);
      if (h.auth && !state.token) {
        setStatus('服务端已开启鉴权，请在右上角填写 API Token', '');
        toast('服务端已开启鉴权，请填写 API Token');
      }
      if (h.configLoaded && !state.configUrl && !$('loadConfig').disabled) {
        const current = await api('/api/sites', null, { method: 'GET', quiet: true });
        if (!state.configUrl && !$('loadConfig').disabled) {
          state.configUrl = current.configUrl;
          if (!rememberedConfigUrl && $('configUrl').value === $('configUrl').defaultValue) {
            $('configUrl').value = current.configUrl;
            rememberConfigUrl(current.configUrl);
          }
          applySites(current.sites || []);
          await refreshLives();
          setStatus(`服务器已加载配置：${current.sites.length} 个站点`, 'ok', current.configUrl);
        }
      }
      if (!h.auth || state.token) await syncBiliCookie();
    } catch (e) {
      log('健康检查失败: ' + e.message);
    }
  })();
})();
