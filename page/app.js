// Magpie 插件页面运行在 sandbox iframe 中，不能直接访问网络：
// 读取后台原子写入的 data.js 快照，通过 magpie.options.set 把请求交给宿主。
const $ = (selector) => document.querySelector(selector);
const els = {
  accounts: $('#accounts'), loading: $('#loading'), empty: $('#empty'), error: $('#error'), errorText: $('#error-text'), notice: $('#notice'),
  refresh: $('#refresh-btn'), retry: $('#retry-btn'), all: $('#checkin-all-btn'), accountCount: $('#account-count'), doneCount: $('#done-count'), pendingCount: $('#pending-count'), fetchedAt: $('#fetched-at'),
  activityEmpty: $('#activity-empty'), activityList: $('#activity-list')
};

const ACTIONS = new Set(['snapshot', 'checkin', 'openSite']);
const REQUEST_TTL_MS = 10 * 60_000;
const REQUEST_SPACING_MS = 1100;
const DATA_LOAD_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 300;
const POLL_TIMEOUT_MS = 60_000;
const OPEN_SITE_POLL_TIMEOUT_MS = 20_000;
const PERIODIC_REFRESH_MS = 15_000;
const MANUAL_PROMPT = '请在站点完成 Cloudflare 人工验证，然后回到此页面重试签到。';
const OPEN_FAILED_SUFFIX = '请稍后重试或刷新后再次点击。';

let snapshot = normalizeSnapshot(globalThis.NEWAPI_CHECKIN);
let pendingRequest = null;
let lastOptionsSetAt = 0;
let activeLoad = null;
let loadSequence = 0;
let readFailed = !isSnapshotPayload(globalThis.NEWAPI_CHECKIN);
let pendingPollTimer = null;
let pollToken = 0;
let periodicTimer = null;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isSnapshotPayload(value) {
  return !!value && typeof value === 'object' && Array.isArray(value.accounts) && Array.isArray(value.receipts);
}

function normalizeSnapshot(value) {
  const source = value && typeof value === 'object' ? value : {};
  const version = Number(source.version);
  const revision = Number(source.revision);
  return {
    version: Number.isFinite(version) ? version : 1,
    revision: Number.isFinite(revision) ? revision : 0,
    serviceId: typeof source.serviceId === 'string' ? source.serviceId : '',
    generated: typeof source.generated === 'string' ? source.generated : null,
    fetchedAt: typeof source.fetchedAt === 'string' ? source.fetchedAt : null,
    accounts: Array.isArray(source.accounts) ? source.accounts.filter((account) => account && typeof account.id === 'string') : [],
    receipts: Array.isArray(source.receipts) ? source.receipts.filter((receipt) => receipt && typeof receipt.id === 'string') : [],
    error: typeof source.error === 'string' && source.error ? source.error : undefined,
  };
}

function isPlaceholderSnapshot(value) {
  return value.revision === 0 && value.accounts.length === 0 && value.receipts.length === 0 && !value.fetchedAt;
}

function findReceipt(id) {
  return snapshot.receipts.find((receipt) => receipt && receipt.id === id) || null;
}

function requestAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function restoreCandidate(request) {
  if (!request || typeof request !== 'object') return null;
  const id = typeof request.id === 'string' ? request.id.trim() : '';
  if (!id || !ACTIONS.has(request.action)) return null;
  const at = requestAt(request.at);
  if (!Number.isFinite(at)) return null;
  const age = Date.now() - at;
  if (age > REQUEST_TTL_MS || age < -60_000) return null;
  return {
    id,
    action: request.action,
    at,
    ...(typeof request.accountId === 'string' && request.accountId ? { accountId: request.accountId } : {}),
    all: request.all === true,
    manual: false,
    preopenedUrl: null,
    preopenFailed: false,
    preopenPromise: null,
  };
}

function requestId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch {}
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  } catch {}
  return `page-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function safeBaseUrl(value) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch { return null; }
}

function formatTime(value) {
  if (!value) return '0';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

function statusInfo(checkin = {}) {
  const status = checkin.status || 'idle';
  const map = { done: ['已签到', 'status-done'], claimed: ['已签到', 'status-claimed'], captcha: ['需人工验证', 'status-captcha'], failed: ['失败', 'status-failed'], in_progress: ['签到中', 'status-claimed'] };
  return [status, ...(map[status] || ['待签到', 'status-idle'])];
}

function setNotice(message = '') {
  els.notice.textContent = message;
  els.notice.hidden = !message;
}

function setState(name) {
  els.loading.hidden = name !== 'loading';
  els.empty.hidden = name !== 'empty';
  els.error.hidden = name !== 'error';
  els.accounts.hidden = name !== 'accounts';
}

function syncBusy() {
  const api = window.magpie;
  if (api && typeof api.busy === 'function') {
    try { api.busy(!!pendingRequest); } catch {}
  }
}

async function waitForBridge(timeoutMs = 5000) {
  const api = window.magpie;
  if (!api || !api.ready || typeof api.ready.then !== 'function') return api || null;
  let timer;
  try {
    await Promise.race([
      api.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('页面桥接就绪超时')), timeoutMs); }),
    ]);
  } catch {}
  finally { if (timer) clearTimeout(timer); }
  return window.magpie || null;
}

function renderSummary() {
  const accounts = snapshot.accounts || [];
  const done = accounts.filter(({ checkin }) => ['done', 'claimed'].includes(checkin?.status)).length;
  els.accountCount.textContent = String(accounts.length);
  els.doneCount.textContent = String(done);
  els.pendingCount.textContent = String(accounts.length - done);
  els.fetchedAt.textContent = formatTime(snapshot.fetchedAt);
}

const RECEIPT_ACTION_LABELS = { snapshot: '刷新', checkin: '签到', openSite: '打开站点' };

function receiptLabel(receipt) {
  if (receipt.action === 'checkin' && (receipt.all === true || (Array.isArray(receipt.results) && receipt.results.length > 1))) return '全部签到';
  return RECEIPT_ACTION_LABELS[receipt.action] || receipt.action || '操作';
}

function receiptDetail(receipt) {
  const results = Array.isArray(receipt.results) ? receipt.results : [];
  if (results.length) {
    return results.map((result) => {
      const name = (snapshot.accounts || []).find((account) => account?.id === result?.accountId)?.label || '账号';
      const credit = typeof result?.credit === 'number' && Number.isFinite(result.credit) ? ` +${result.credit.toLocaleString()} 积分` : '';
      return `${name}：${result?.message || result?.status || ''}${credit}`;
    }).join('；');
  }
  if (typeof receipt.fetchedAt === 'string' && receipt.fetchedAt) return `快照时间：${formatTime(receipt.fetchedAt)}`;
  if (typeof receipt.baseUrl === 'string' && receipt.baseUrl) return receipt.baseUrl;
  return receipt.error || '';
}

function renderActivity() {
  const receipts = (snapshot.receipts || []).slice(-12).reverse();
  if (!receipts.length) {
    els.activityList.replaceChildren();
    els.activityEmpty.hidden = false;
    return;
  }
  els.activityEmpty.hidden = true;
  const items = receipts.map((receipt) => {
    const item = document.createElement('li');
    item.className = 'activity-item';
    item.innerHTML = '<span class="activity-dot"></span><div class="activity-text"><div class="activity-head"></div><div class="activity-detail"></div><span class="activity-time"></span></div>';
    item.querySelector('.activity-dot').classList.add(receipt.ok === false ? 'fail' : 'ok');
    item.querySelector('.activity-head').textContent = receiptLabel(receipt);
    item.querySelector('.activity-detail').textContent = receiptDetail(receipt);
    item.querySelector('.activity-time').textContent = formatTime(receipt.finishedAt || receipt.at);
    return item;
  });
  els.activityList.replaceChildren(...items);
}

function accountCard(account) {
  const checkin = account.checkin || {};
  const [status, statusText, statusClass] = statusInfo(checkin);
  const pending = pendingRequest;
  const busy = !!pending;
  const checkinPending = pending && pending.action === 'checkin' && (pending.all === true || pending.accountId === account.id);
  const refreshPending = pending && pending.action === 'snapshot' && pending.accountId === account.id;
  const openPending = pending && pending.action === 'openSite' && pending.accountId === account.id;
  const canCheckin = account.capabilities?.checkin !== false;
  const canOpen = account.capabilities?.openSite !== false;
  const manual = status === 'captcha' && account.capabilities?.manualCloudflare !== false;
  const balance = account.balance == null ? '不可用' : `${Number(account.balance).toFixed(2)} ${account.currency || 'USD'}`;
  const card = document.createElement('article');
  card.className = 'account-card';
  card.innerHTML = '<div class="card-head"><div class="site"><h2></h2><p></p></div><div class="card-head-meta"><span class="status"></span><button class="button button-quiet card-refresh" type="button" title="仅刷新该站点的余额与签到状态（不触发签到）"></button></div></div><div class="card-body"><div class="metric"><span class="metric-label">余额</span><strong class="metric-value balance"></strong></div><div class="metric"><span class="metric-label">连续签到（天）</span><strong class="metric-value streak"></strong></div><div class="metric metric-reward" hidden><span class="metric-label">本次奖励</span><strong class="metric-value reward"></strong></div></div><div class="card-message"><span class="message"></span><span class="card-time"></span></div><div class="card-actions"><button class="button button-primary checkin" type="button"></button><button class="button button-link open" type="button"></button></div></article>';
  card.querySelector('h2').textContent = account.label || account.baseUrl || 'New API 账号';
  card.querySelector('p').textContent = account.maskedId || account.username || '账号已脱敏';
  const statusNode = card.querySelector('.status');
  statusNode.className = `status ${statusClass}`;
  statusNode.textContent = statusText;
  card.querySelector('.balance').textContent = balance;
  card.querySelector('.streak').textContent = checkin.streak == null ? '—' : String(checkin.streak);
  const reward = card.querySelector('.metric-reward');
  if (typeof checkin.credit === 'number' && Number.isFinite(checkin.credit)) {
    reward.hidden = false;
    card.querySelector('.reward').textContent = `${checkin.credit.toLocaleString()} 积分`;
  }
  card.querySelector('.message').textContent = account.error || checkin.message || (status === 'captcha' ? '完成验证后回到此页面重试签到。' : '暂无签到记录');
  card.querySelector('.card-time').textContent = `最近尝试：${formatTime(checkin.lastAttemptAt)}`;
  const checkinButton = card.querySelector('.checkin');
  const checkedIn = ['done', 'claimed'].includes(status);
  checkinButton.textContent = checkinPending ? '签到中…' : (checkedIn ? '已签到' : '签到');
  checkinButton.disabled = busy || checkedIn || !canCheckin;
  const refreshButton = card.querySelector('.card-refresh');
  refreshButton.textContent = refreshPending ? '刷新中…' : '刷新此站';
  refreshButton.disabled = busy;
  refreshButton.addEventListener('click', () => { refresh(account.id); });
  const openButton = card.querySelector('.open');
  openButton.textContent = openPending ? '打开中…' : (manual ? '打开站点完成人工验证' : '打开站点');
  openButton.disabled = busy || !canOpen;
  checkinButton.addEventListener('click', () => { void checkinOne(account.id); });
  openButton.addEventListener('click', () => { void openSite(account, manual); });
  return card;
}

function renderAccounts() {
  const accounts = snapshot.accounts || [];
  const pending = pendingRequest;
  const refreshing = pending?.action === 'snapshot' && !pending.accountId;
  renderSummary();
  renderActivity();
  els.refresh.disabled = !!pending;
  els.retry.disabled = !!pending;
  els.all.disabled = !!pending;
  els.accounts.replaceChildren(...accounts.map(accountCard));
  if (accounts.length) {
    setState('accounts');
    els.loading.hidden = !refreshing;
  } else if (refreshing) {
    setState('loading');
  } else if (snapshot.error || readFailed) {
    els.errorText.textContent = snapshot.error || '暂时无法读取账号状态，请稍后重试。';
    setState('error');
  } else {
    setState('empty');
  }
}

async function reloadData({ silent = false, fresh = false } = {}) {
  if (activeLoad) {
    if (!fresh) return activeLoad;
    await activeLoad;
    return reloadData({ silent, fresh: false });
  }
  const before = globalThis.NEWAPI_CHECKIN;
  activeLoad = new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = `./data.js?t=${Date.now()}-${++loadSequence}`;
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      script.remove();
      activeLoad = null;
      if (!ok) {
        readFailed = true;
        if (!silent) {
          if (snapshot.accounts.length) setNotice('暂时无法读取最新账号状态，显示的是上次数据。');
          else setNotice('暂时无法读取账号状态，请稍后重试。');
        }
        renderAccounts();
        resolve(false);
        return;
      }
      readFailed = false;
      const previousError = snapshot.error;
      const next = normalizeSnapshot(globalThis.NEWAPI_CHECKIN);
      if (!(isPlaceholderSnapshot(next) && snapshot.accounts.length)) snapshot = next;
      if (snapshot.error) {
        if (!pendingRequest) setNotice(snapshot.error);
      } else if (previousError && els.notice.textContent === previousError) {
        setNotice('');
      }
      renderAccounts();
      resolve(true);
    };
    script.onload = () => {
      if (settled) return;
      const raw = globalThis.NEWAPI_CHECKIN;
      if (!isSnapshotPayload(raw) || raw === before) {
        finish(false);
        return;
      }
      finish(true);
    };
    script.onerror = () => finish(false);
    document.head.append(script);
    timer = setTimeout(() => finish(false), DATA_LOAD_TIMEOUT_MS);
  });
  return activeLoad;
}

function applyResults(results = [], receipt = {}) {
  const byId = new Map();
  for (const result of results) {
    if (result && typeof result.accountId === 'string') byId.set(result.accountId, result);
  }
  if (!byId.size) return;
  const at = Number(receipt.at);
  const attemptedAt = receipt.finishedAt || (Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString());
  const accounts = snapshot.accounts.map((account) => {
    const result = byId.get(account.id);
    if (!result) return account;
    const checkin = { ...(account.checkin || {}) };
    if (typeof result.status === 'string' && result.status) checkin.status = result.status;
    if ('message' in result) checkin.message = typeof result.message === 'string' ? result.message : '';
    if (typeof result.streak === 'number' && Number.isFinite(result.streak)) checkin.streak = result.streak;
    if (typeof result.credit === 'number' && Number.isFinite(result.credit)) checkin.credit = result.credit;
    checkin.lastAttemptAt = typeof result.lastAttemptAt === 'string' && result.lastAttemptAt ? result.lastAttemptAt : attemptedAt;
    return { ...account, checkin };
  });
  snapshot = { ...snapshot, accounts };
  renderAccounts();
}

function callOpenSite(url) {
  const api = window.magpie;
  if (!api || typeof api.open !== 'function') return { ok: false, error: `页面桥接不支持打开站点，${OPEN_FAILED_SUFFIX}` };
  let result;
  try {
    result = api.open(url);
  } catch (error) {
    return { ok: false, error: `无法打开站点：${error?.message || error}。${OPEN_FAILED_SUFFIX}` };
  }
  if (result && typeof result.then === 'function') {
    return { ok: true, promise: result.then((value) => value !== false) };
  }
  if (result === false) return { ok: false, error: `无法打开站点，${OPEN_FAILED_SUFFIX}` };
  return { ok: true };
}

async function applyOpenSiteReceipt(receipt, pending) {
  if (pending.preopenPromise) {
    const opened = await pending.preopenPromise;
    pending.preopenPromise = null;
    if (!opened) {
      pending.preopenedUrl = null;
      pending.preopenFailed = true;
    }
  }
  const account = pending.accountId ? snapshot.accounts.find((item) => item.id === pending.accountId) : null;
  const url = safeBaseUrl(receipt.baseUrl || account?.baseUrl);
  const manual = pending.manual || (account?.checkin?.status === 'captcha' && account?.capabilities?.manualCloudflare !== false);
  if (!url) {
    setNotice('回执没有可用的站点地址，请刷新后重试。');
    return;
  }
  const alreadyOpened = pending.preopenedUrl && !pending.preopenFailed && pending.preopenedUrl === url;
  if (alreadyOpened) {
    setNotice(manual ? MANUAL_PROMPT : '');
    return;
  }
  const opened = callOpenSite(url);
  if (!opened.ok) {
    setNotice(opened.error);
    return;
  }
  if (opened.promise) {
    try {
      const ok = await opened.promise;
      if (ok === false) {
        setNotice(`无法打开站点，${OPEN_FAILED_SUFFIX}`);
        return;
      }
    } catch (error) {
      setNotice(`无法打开站点：${error?.message || error}。${OPEN_FAILED_SUFFIX}`);
      return;
    }
  }
  setNotice(manual ? MANUAL_PROMPT : '');
}

async function applyReceipt(receipt, pending) {
  if (!receipt || receipt.id !== pending.id) return;
  const action = receipt.action || pending.action;
  if (receipt.ok === false) {
    if (action === 'checkin' && Array.isArray(receipt.results) && receipt.results.length) {
      applyResults(receipt.results, receipt);
    }
    setNotice(receipt.error || '操作失败');
    return;
  }
  if (action === 'snapshot') {
    const loaded = await reloadData({ silent: true, fresh: true });
    if (!loaded) setNotice('回执已收到，但暂时无法读取最新账号状态，请稍后刷新。');
    else setNotice(snapshot.error || '');
    return;
  }
  if (action === 'checkin') {
    const results = Array.isArray(receipt.results) ? receipt.results : [];
    if (results.length) applyResults(results, receipt);
    const loaded = await reloadData({ silent: true, fresh: true });
    if (results.length) applyResults(results, receipt);
    if (!loaded) {
      setNotice('已收到签到结果，但暂时无法读取最新账号状态，请稍后刷新。');
      return;
    }
    const captcha = results.some((result) => result?.status === 'captcha');
    setNotice(captcha ? '部分账号需要人工验证，请打开站点完成 Cloudflare 验证后回到此页面重试签到。' : (snapshot.error || ''));
    return;
  }
  if (action === 'openSite') {
    await applyOpenSiteReceipt(receipt, pending);
  }
}

function stopPendingPoll() {
  pollToken += 1;
  if (pendingPollTimer !== null) {
    clearTimeout(pendingPollTimer);
    pendingPollTimer = null;
  }
}

function clearPending(pending) {
  if (pending && pendingRequest !== pending) return;
  pendingRequest = null;
  stopPendingPoll();
  syncBusy();
  renderAccounts();
}

async function completePending(pending, receipt) {
  try {
    await applyReceipt(receipt, pending);
  } catch (error) {
    setNotice(error?.message || '处理回执失败');
  } finally {
    if (pendingRequest === pending) {
      pendingRequest = null;
      stopPendingPoll();
      syncBusy();
      renderAccounts();
    }
  }
}

function pollPending(pending) {
  stopPendingPoll();
  if (pendingRequest !== pending) return;
  const token = pollToken;
  const limit = pending.action === 'openSite' ? OPEN_SITE_POLL_TIMEOUT_MS : POLL_TIMEOUT_MS;
  const deadline = Date.now() + limit;
  const tick = async () => {
    if (token !== pollToken || pendingRequest !== pending) return;
    pendingPollTimer = null;
    let receipt = findReceipt(pending.id);
    if (!receipt) {
      try { await reloadData({ silent: true }); } catch {}
      if (token !== pollToken || pendingRequest !== pending) return;
      receipt = findReceipt(pending.id);
    }
    if (receipt) {
      stopPendingPoll();
      await completePending(pending, receipt);
      return;
    }
    if (Date.now() >= deadline) {
      clearPending(pending);
      setNotice('尚未收到回执，可稍后刷新查看结果');
      return;
    }
    pendingPollTimer = setTimeout(tick, POLL_INTERVAL_MS);
  };
  void tick();
}

async function sendRequest(action, fields = {}, context = {}) {
  if (pendingRequest) {
    setNotice('已有请求正在进行，请稍候');
    return;
  }
  const id = requestId();
  const at = Date.now();
  const pending = {
    id,
    action,
    at,
    ...(typeof fields.accountId === 'string' && fields.accountId ? { accountId: fields.accountId } : {}),
    all: fields.all === true,
    manual: context.manual === true,
    preopenedUrl: typeof context.preopenedUrl === 'string' ? context.preopenedUrl : null,
    preopenFailed: context.preopenFailed === true,
    preopenPromise: context.preopenPromise || null,
  };
  pendingRequest = pending;
  syncBusy();
  renderAccounts();
  try {
    const api = await waitForBridge();
    if (!api || !api.options || typeof api.options.set !== 'function') {
      throw new Error('页面桥接尚未就绪，请刷新后重试');
    }
    const wait = Math.max(0, lastOptionsSetAt + REQUEST_SPACING_MS - Date.now());
    if (wait > 0) await delay(wait);
    if (pendingRequest !== pending) return;
    lastOptionsSetAt = Date.now();
    const request = { id, action, at };
    if (pending.accountId !== undefined) request.accountId = pending.accountId;
    if (typeof fields.all === 'boolean') request.all = fields.all;
    // 返回值只是保存后的 options，实际结果以 data.js 里的 receipt 为准。
    await api.options.set({ request });
    if (pendingRequest !== pending) return;
    pollPending(pending);
  } catch (error) {
    const message = error?.message || String(error || '请求失败');
    if (pendingRequest === pending) clearPending(pending);
    setNotice(`提交失败：${message}`);
  }
}

function refresh(accountId) {
  if (pendingRequest) return;
  if (typeof accountId === 'string' && accountId) {
    setNotice('正在刷新该站点状态，等待后台回执…');
    void sendRequest('snapshot', { accountId });
    return;
  }
  setNotice('正在刷新全部站点状态，等待后台回执…');
  void sendRequest('snapshot', {});
}

function checkinOne(accountId) {
  if (pendingRequest) return;
  setNotice('正在签到，请稍候…');
  void sendRequest('checkin', { accountId, all: false });
}

function checkinAll() {
  if (pendingRequest) return;
  setNotice('正在为全部账号签到，请稍候…');
  void sendRequest('checkin', { all: true });
}

function openSite(account, manual) {
  if (pendingRequest) return;
  const localUrl = safeBaseUrl(account.baseUrl);
  let preopenedUrl = null;
  let preopenFailed = false;
  let preopenPromise = null;
  if (localUrl) {
    // 先在点击的用户激活期内同步调用 magpie.open；随后仍发送 openSite RPC 校验并记录。
    const opened = callOpenSite(localUrl);
    if (opened.ok) {
      preopenedUrl = localUrl;
      if (opened.promise) {
        preopenPromise = opened.promise.then((ok) => ok !== false).catch(() => false);
      }
      setNotice(manual ? MANUAL_PROMPT : '');
    } else {
      preopenFailed = true;
      setNotice(opened.error);
    }
  } else {
    setNotice('正在请求后台确认站点地址…');
  }
  void sendRequest('openSite', { accountId: account.id }, { manual, preopenedUrl, preopenFailed, preopenPromise });
  const pending = pendingRequest;
  if (preopenPromise && pending) {
    preopenPromise.then((ok) => {
      if (ok) return;
      pending.preopenedUrl = null;
      pending.preopenFailed = true;
      if (pendingRequest === pending) setNotice(`无法打开站点，${OPEN_FAILED_SUFFIX}`);
    });
  }
}

function stopPeriodic() {
  if (periodicTimer !== null) {
    clearTimeout(periodicTimer);
    periodicTimer = null;
  }
}

function startPeriodic() {
  if (periodicTimer !== null) return;
  periodicTimer = setTimeout(periodicTick, PERIODIC_REFRESH_MS);
}

async function periodicTick() {
  periodicTimer = null;
  if (document.hidden) {
    startPeriodic();
    return;
  }
  if (!pendingRequest) await reloadData({ silent: true });
  startPeriodic();
}

async function init() {
  if (snapshot.error) setNotice(snapshot.error);
  renderAccounts();
  startPeriodic();
  const initialLoad = reloadData({ silent: true });
  let saved = null;
  try {
    const api = await waitForBridge();
    if (api?.options && typeof api.options.get === 'function') saved = await api.options.get();
  } catch (error) {
    console.warn('[newapi-checkin] 启动时读取宿主设置失败', error);
  }
  await initialLoad;
  if (!pendingRequest) {
    const candidate = restoreCandidate(saved?.request);
    // 已有回执说明请求已完成，尤其不要在启动时自动打开站点（没有用户激活）。
    const pending = candidate && !findReceipt(candidate.id) ? candidate : null;
    if (pending) {
      pendingRequest = pending;
      setNotice('正在等待上一次请求的回执…');
      syncBusy();
      renderAccounts();
      pollPending(pending);
    } else {
      syncBusy();
    }
  } else {
    syncBusy();
  }
}

els.refresh.addEventListener('click', () => refresh());
els.retry.addEventListener('click', () => refresh());
els.all.addEventListener('click', checkinAll);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPeriodic();
  } else {
    if (!pendingRequest) void reloadData({ silent: true });
    startPeriodic();
  }
});

window.addEventListener('pagehide', () => {
  stopPeriodic();
  stopPendingPoll();
});

window.addEventListener('pageshow', () => {
  startPeriodic();
  if (pendingRequest) pollPending(pendingRequest);
});

void init();
