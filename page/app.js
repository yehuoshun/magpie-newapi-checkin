const $ = (selector) => document.querySelector(selector);
const els = {
  accounts: $('#accounts'), loading: $('#loading'), empty: $('#empty'), error: $('#error'), errorText: $('#error-text'), notice: $('#notice'),
  addAccount: $('#add-account-btn'), emptyAddAccount: $('#empty-add-account-btn'), refresh: $('#refresh-btn'), retry: $('#retry-btn'), all: $('#checkin-all-btn'), accountCount: $('#account-count'), doneCount: $('#done-count'), pendingCount: $('#pending-count'), fetchedAt: $('#fetched-at')
};
let snapshot = null;
let activeRequests = new Set();
let allRequestActive = false;
const SNAPSHOT_TIMEOUT_MS = 5000;

function bridge() {
  return window.magpie?.ready ? window.magpie : null;
}

function addAccount() {
  setNotice('请打开 Magpie → 插件 → New API 签到 → 登录，添加账号后返回本页并点击刷新。也可以运行：magpie plugin login newapi-checkin');
  const currentBridge = bridge();
  if (typeof currentBridge?.openPlugin === 'function') {
    try { currentBridge.openPlugin('magpie-newapi-checkin'); } catch {}
  }
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || body.message || `请求失败（${response.status}）`);
  return body;
}

function safeBaseUrl(value) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch { return null; }
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

function statusInfo(checkin = {}) {
  const status = checkin.status || 'idle';
  const map = { done: ['已完成', 'status-done'], claimed: ['已签到', 'status-claimed'], captcha: ['需人工验证', 'status-captcha'], failed: ['失败', 'status-failed'], in_progress: ['签到中', 'status-claimed'] };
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

function renderSummary() {
  const accounts = snapshot?.accounts || [];
  const done = accounts.filter(({ checkin }) => ['done', 'claimed'].includes(checkin?.status)).length;
  els.accountCount.textContent = String(accounts.length);
  els.doneCount.textContent = String(done);
  els.pendingCount.textContent = String(accounts.length - done);
  els.fetchedAt.textContent = formatTime(snapshot?.fetchedAt);
}

function accountCard(account) {
  const checkin = account.checkin || {};
  const [status, statusText, statusClass] = statusInfo(checkin);
  const busy = allRequestActive || activeRequests.has(account.id);
  const canOpen = account.capabilities?.openSite !== false;
  const manual = status === 'captcha' && account.capabilities?.manualCloudflare !== false;
  const balance = account.balance == null ? '不可用' : `${Number(account.balance).toFixed(2)} ${account.currency || 'USD'}`;
  const card = document.createElement('article');
  card.className = 'account-card';
  card.innerHTML = `<div class="card-head"><div class="site"><h2></h2><p></p></div><span class="status ${statusClass}">${statusText}</span></div><div class="card-body"><div class="metric"><span class="metric-label">余额</span><strong class="metric-value">${balance}</strong></div><div class="metric"><span class="metric-label">签到次数</span><strong class="metric-value">${checkin.streak == null ? '—' : checkin.streak}</strong></div></div><div class="card-message"><span class="message"></span><span class="card-time">最近尝试：${formatTime(checkin.lastAttemptAt)}</span></div><div class="card-actions"><button class="button button-primary checkin" type="button" ${busy || account.capabilities?.checkin === false ? 'disabled' : ''}>${busy ? '签到中…' : '签到'}</button><button class="button button-link open" type="button" ${!canOpen || busy ? 'disabled' : ''}>${manual ? '打开站点完成人工验证' : '打开站点'}</button></div>`;
  card.querySelector('h2').textContent = account.label || account.baseUrl || 'New API 账号';
  card.querySelector('p').textContent = account.maskedId || account.username || '账号已脱敏';
  card.querySelector('.message').textContent = checkin.message || (status === 'captcha' ? '完成验证后回到此页面重试签到。' : '暂无签到记录');
  card.querySelector('.checkin').addEventListener('click', () => checkinOne(account.id));
  card.querySelector('.open').addEventListener('click', () => openSite(account, manual));
  return card;
}

function renderAccounts() {
  const accounts = snapshot?.accounts || [];
  els.accounts.replaceChildren(...accounts.map(accountCard));
  renderSummary();
  setState(accounts.length ? 'accounts' : 'empty');
}

async function loadSnapshot() {
  snapshot = { accounts: [], fetchedAt: null };
  setNotice('');
  renderAccounts();
  els.refresh.disabled = true;
  try {
    if (window.magpie?.ready && typeof window.magpie.ready.then === 'function') await window.magpie.ready;
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('账号状态读取超时')), SNAPSHOT_TIMEOUT_MS));
    snapshot = await Promise.race([api('/api/snapshot'), timeout]);
    renderAccounts();
  }
  catch (error) {
    if (error?.message === '账号状态读取超时') {
      setNotice('当前没有账号；如果你刚添加了账号，请刷新插件后重试。');
      renderAccounts();
    } else {
      els.errorText.textContent = error.message;
      setState('error');
    }
  }
  finally { els.refresh.disabled = false; }
}

function applyResults(results = []) {
  const byId = new Map(results.map((result) => [result.accountId, result]));
  snapshot.accounts = snapshot.accounts.map((account) => byId.has(account.id) ? { ...account, checkin: { ...account.checkin, ...byId.get(account.id) } } : account);
  renderAccounts();
}

async function checkinOne(accountId) {
  if (activeRequests.has(accountId) || allRequestActive) return;
  activeRequests.add(accountId); renderAccounts();
  try { const result = await api('/api/checkin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId }) }); applyResults(result.results); }
  catch (error) { setNotice(error.message); }
  finally { activeRequests.delete(accountId); renderAccounts(); }
}

async function checkinAll() {
  if (allRequestActive) return;
  allRequestActive = true; els.all.disabled = true; renderAccounts();
  try { const result = await api('/api/checkin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true }) }); applyResults(result.results); }
  catch (error) { setNotice(error.message); }
  finally { allRequestActive = false; els.all.disabled = false; renderAccounts(); }
}

async function openSite(account, manual) {
  try {
    const result = await api('/api/open-site', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: account.id }) });
    const url = safeBaseUrl(result.baseUrl);
    if (!url) { setNotice('该站点地址不可用，请刷新后重试。'); return; }
    const opened = bridge()?.open?.(url) ?? window.open(url, '_blank', 'noopener,noreferrer');
    if (!opened) setNotice('无法打开站点，请允许弹窗后重试。');
    else if (manual) setNotice('请在站点完成 Cloudflare 人工验证，然后回到此页面重试签到。');
  } catch (error) { setNotice(error.message); }
}

els.addAccount.addEventListener('click', addAccount);
els.emptyAddAccount.addEventListener('click', addAccount);
els.refresh.addEventListener('click', loadSnapshot);
els.retry.addEventListener('click', loadSnapshot);
els.all.addEventListener('click', checkinAll);
loadSnapshot();
