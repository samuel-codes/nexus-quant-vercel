'use strict';

if (new URLSearchParams(location.search).has('capture')) {
  document.documentElement.classList.add('capture-mode');
}

if (navigator.userAgent.includes('Electron') && !navigator.userAgent.includes('Macintosh')) {
  document.documentElement.classList.add('non-mac-shell');
}

const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

const POLL_MS = 15000;
const INTERVALS = ['5m', '15m', '30m', '1h', '4h'];
const TONE = {
  violet: '#b9a2ff',
  coral: '#ff8877',
  lime: '#c9f56b',
  blue: '#79baff',
  amber: '#f3cd7b',
  mint: '#78e3b2'
};
const STATE_LABEL = { trigger: '已确认', watch: '观察中', scan: '扫描中' };
const STATE_LABEL_SHORT = { trigger: '确认', watch: '观察', scan: '扫描' };

const state = {
  snapshot: null,
  interval: '5m',
  intervalTouched: false,
  intervalSyncTimer: null,
  filter: 'all',
  selectedId: null,
  selectedStrategy: null,
  paused: false,
  loading: false,
  pollTimer: null,
  logs: [],
  lastLoggedScan: null,
  shownWarning: false,
  lastUpdatedAt: null
};

function normalizeInterval(value) {
  const interval = String(value || '').trim().toLowerCase();
  return INTERVALS.includes(interval) ? interval : '';
}

function activateIntervalTab(interval) {
  $$('#intervalTabs button').forEach((button) => {
    button.classList.toggle('active', button.dataset.interval === interval);
  });
}

async function loadConfiguredInterval() {
  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (!response.ok) return '';
    const payload = await response.json();
    return normalizeInterval(payload?.config?.ai?.analysisInterval);
  } catch {
    return '';
  }
}

function syncConfiguredInterval(status) {
  if (state.intervalTouched) return;
  const configured = normalizeInterval(status?.deepseek?.analysisInterval);
  if (!configured || configured === state.interval) return;
  state.interval = configured;
  activateIntervalTab(configured);
  if (state.loading) {
    clearTimeout(state.intervalSyncTimer);
    state.intervalSyncTimer = setTimeout(() => syncConfiguredInterval(autoState.status), 250);
    return;
  }
  fetchSnapshot({ force: false });
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  })[char]);
}

function fmtPrice(value) {
  if (value === null || value === undefined || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  let digits = 2;
  if (number < 0.01) digits = 6;
  else if (number < 1) digits = 4;
  else if (number < 100) digits = 3;
  return number.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtPct(value, signed = true) {
  if (!Number.isFinite(Number(value))) return '—';
  const number = Number(value);
  return `${signed && number > 0 ? '+' : ''}${number.toFixed(2)}%`;
}

function fmtUSDT(value, digits = 2) {
  if (value === null || value === undefined || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return number.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtSigned(value, digits = 4) {
  if (value === null || value === undefined || value === '') return '—';
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return `${number > 0 ? '+' : ''}${number.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  })}`;
}

function signClass(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number === 0) return '';
  return number > 0 ? 'positive' : 'negative';
}

function marginModeLabel(value) {
  const mode = String(value || '').toUpperCase();
  if (mode === 'ISOLATED') return '逐仓';
  if (mode === 'CROSS' || mode === 'CROSSED') return '全仓';
  return '';
}

function positionDisplayMetrics(position, current) {
  const source = current || position || {};
  const entry = Number(source.entryPrice ?? position?.entryPrice);
  const mark = Number(source.markPrice ?? position?.markPrice);
  const amount = Math.abs(Number(source.amount ?? position?.quantity));
  const leverage = Number(source.leverage ?? position?.leverage);
  const notionalRaw = Number(source.notional);
  const notional = Number.isFinite(notionalRaw) && notionalRaw > 0
    ? notionalRaw
    : (Number.isFinite(amount) && Number.isFinite(mark) ? amount * mark : Number(position?.notional));
  const isolated = Number(source.isolatedWallet);
  let margin = Number.isFinite(isolated) && isolated > 0 ? isolated : NaN;
  if (!Number.isFinite(margin) && Number.isFinite(notional) && leverage > 0) margin = notional / leverage;
  if (!Number.isFinite(margin)) {
    const fallbackMargin = Number(position?.marginUsdt);
    if (Number.isFinite(fallbackMargin) && fallbackMargin > 0) margin = fallbackMargin;
  }
  const pnl = Number(source.unrealizedProfit ?? position?.unrealizedProfit);
  const roi = Number.isFinite(pnl) && Number.isFinite(margin) && margin > 0
    ? (pnl / margin) * 100
    : NaN;
  return {
    entry,
    mark,
    amount,
    leverage,
    notional,
    margin,
    pnl,
    roi,
    marginMode: marginModeLabel(source.marginType ?? position?.marginType)
  };
}

function fmtCompact(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  if (number >= 1e9) return `${(number / 1e9).toFixed(2)}B`;
  if (number >= 1e6) return `${(number / 1e6).toFixed(1)}M`;
  if (number >= 1e3) return `${(number / 1e3).toFixed(1)}K`;
  return number.toFixed(0);
}

function localClock(timestamp = Date.now()) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(timestamp);
}

function shortTime(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(timestamp);
}

function signalKey(signal) {
  return signal ? `${signal.symbol}:${signal.strategyId}` : null;
}

function selectedSignal() {
  if (!state.snapshot) return null;
  return state.snapshot.signals.find((signal) => signal.id === state.selectedId) || state.snapshot.signals[0] || null;
}

function icon(name, className = 'icon') {
  return `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function coinMark(mark, color, extra = '') {
  return `<span class="coin-mark ${extra}" style="--coin:${color}">${escapeHTML(mark)}</span>`;
}

/* ── Fetch / polling ───────────────────────────────────────────────── */
async function fetchSnapshot({ force = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  const scanButton = $('#scanButton');
  scanButton.classList.add('spinning');
  scanButton.disabled = true;

  try {
    const response = await fetch(`/api/snapshot?interval=${encodeURIComponent(state.interval)}${force ? '&force=1' : ''}`, {
      cache: 'no-store'
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.error || '行情接口返回异常');
    applySnapshot(payload);
  } catch (error) {
    const pill = $('#connectionPill');
    pill.classList.add('offline');
    $('#connectionText').textContent = '连接异常';
    $('#scanStatus').textContent = '连接异常';
    appendLog('RISK', `行情请求失败 · ${error.message}`);
    showToast(`无法连接本地行情服务：${error.message}`);
    hideBoot();
  } finally {
    state.loading = false;
    scanButton.classList.remove('spinning');
    scanButton.disabled = false;
    schedulePoll();
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  if (state.paused) return;
  state.pollTimer = setTimeout(() => {
    fetchSnapshot({ force: false });
  }, POLL_MS);
}

function applySnapshot(snapshot) {
  const previousScan = state.snapshot?.scanId;
  const previousSelection = signalKey(selectedSignal());
  const wasSelectedStrategy = state.selectedStrategy;

  state.snapshot = snapshot;
  state.lastUpdatedAt = snapshot.generatedAt;

  const matching = previousSelection
    ? snapshot.signals.find((signal) => signalKey(signal) === previousSelection)
    : null;
  const strategyMatch = wasSelectedStrategy
    ? snapshot.signals.find((signal) => signal.strategyId === wasSelectedStrategy)
    : null;
  const nextSelected = strategyMatch || matching || snapshot.signals[0] || null;
  state.selectedId = nextSelected?.id || null;
  if (wasSelectedStrategy && !snapshot.signals.some((signal) => signal.strategyId === wasSelectedStrategy)) {
    state.selectedStrategy = null;
  }
  if (!state.selectedStrategy) state.selectedStrategy = nextSelected?.strategyId || null;

  renderTicker(snapshot.markets);
  renderConnection(snapshot);
  renderHero(snapshot);
  renderStrategies(snapshot.strategies);
  renderFlow(snapshot.strategies);
  renderSignals();
  renderFactor();
  renderMarkets(snapshot.markets);
  renderInsight(snapshot.insight, snapshot.stats);
  updateStatus(snapshot);

  if (state.logs.length === 0) {
    state.logs = snapshot.logs.map((log) => ({ ...log }));
    state.lastLoggedScan = snapshot.scanId;
    renderLogs();
  } else if (snapshot.scanId !== state.lastLoggedScan) {
    state.lastLoggedScan = snapshot.scanId;
    const top = snapshot.signals[0];
    appendLog('SCAN', `#${snapshot.scanId} 快照刷新 · ${snapshot.symbolsCount} 标的 · ${snapshot.signals.length} 候选${top ? ` · ${top.base} ${top.score}` : ''}`);
    if (top && previousScan) {
      appendLog('SIG', `${top.base} · ${top.strategyName} · ${top.state === 'trigger' ? '结构确认' : '保持观察'} · ${top.score} 分`);
    }
  }

  if (snapshot.warning && !state.shownWarning) {
    state.shownWarning = true;
    showToast(snapshot.warning);
  }

  hideBoot();
}

function hideBoot() {
  const boot = $('#bootScreen');
  if (boot && !boot.classList.contains('is-hidden')) {
    setTimeout(() => boot.classList.add('is-hidden'), 240);
  }
}

/* ── Rendering ─────────────────────────────────────────────────────── */
function renderTicker(markets) {
  const items = markets.map((market) => `
    <span class="ticker-item">
      <b>${escapeHTML(market.base)}</b>
      <span class="tick-price">${fmtPrice(market.price)}</span>
      <span class="${market.change >= 0 ? 'up' : 'down'}">${fmtPct(market.change)}</span>
    </span>
  `).join('');
  $('#tickerTrack').innerHTML = `<div class="ticker-group">${items}</div><div class="ticker-group" aria-hidden="true">${items}</div><div class="ticker-group" aria-hidden="true">${items}</div><div class="ticker-group" aria-hidden="true">${items}</div>`;
}

function renderConnection(snapshot) {
  const isLive = snapshot.source === 'live';
  const pill = $('#connectionPill');
  pill.classList.toggle('offline', !isLive);
  $('#connectionText').textContent = isLive ? '行情已连接' : '演示行情';
  $('#latencyTop').textContent = snapshot.latencyMs ?? '—';
  $('#latencyBottom').textContent = snapshot.latencyMs ?? '—';
  $('#scanStatus').textContent = state.paused ? '已暂停' : isLive ? '运行中' : '演示模式';
  $('#dataSource').textContent = isLive ? (snapshot.host || 'BINANCE') : 'DEMO';
  $('#engineScan').textContent = `#${snapshot.scanId}`;
}

function renderHero(snapshot) {
  const { stats } = snapshot;
  $('#scanCount').textContent = Number(snapshot.scanCount).toLocaleString('en-US');
  $('#scanCaption').textContent = `${snapshot.symbolsCount} 标的 × 6 策略`;
  $('#scanId').textContent = `SCAN #${snapshot.scanId}`;
  $('#scanProgress').style.width = `${Math.min(96, 56 + stats.candidates * 4)}%`;
  $('#statSignals').textContent = String(stats.candidates).padStart(2, '0');
  $('#statConfirmed').textContent = String(stats.confirmed).padStart(2, '0');
  $('#statBreadth').textContent = `广度 ${stats.breadth}%`;
  $('#statAvg').textContent = stats.avgScore.toFixed(1);
  $('#signalCountLabel').textContent = `${state.filter === 'all' ? snapshot.signals.length : snapshot.signals.filter((signal) => signal.state === state.filter).length} 条结构`;
}

function renderStrategies(strategies) {
  const container = $('#strategyList');
  container.innerHTML = strategies.map((strategy) => {
    const tone = TONE[strategy.tone] || TONE.lime;
    const active = state.selectedStrategy === strategy.id;
    const lead = strategy.lead;
    const status = strategy.status;
    return `
      <button class="strategy-card ${active ? 'active' : ''}" data-strategy="${strategy.id}" style="--tone:${tone}" title="${escapeHTML(strategy.logic)}">
        <div class="strategy-top">
          <span class="strategy-icon">${escapeHTML(strategy.char)}</span>
          <span class="strategy-name-block">
            <span class="strategy-name">${escapeHTML(strategy.name)}<span class="strategy-code">${escapeHTML(strategy.code)}</span></span>
            <span class="strategy-sub">${escapeHTML(strategy.description)}</span>
          </span>
          <span class="strategy-state" data-status="${status}"><i></i>${STATE_LABEL[status === 'active' ? 'trigger' : status === 'watch' ? 'watch' : 'scan']}</span>
        </div>
        <div class="strategy-detail">
          <span class="strategy-logic">${escapeHTML(strategy.logic)}</span>
          <span class="strategy-stats"><b>${strategy.scanned}</b> 扫描 · 均分 <b>${strategy.avgScore}</b></span>
        </div>
        <div class="strategy-meta">
          <span class="strategy-lead">
            <span class="strategy-lead-top">
              <span>${lead ? `${escapeHTML(lead.base)} · ${lead.score} ${lead.side === 'SHORT' ? 'S' : 'L'}` : '等待结构'}</span>
              <b>${lead ? 'TOP' : 'STANDBY'}</b>
            </span>
            <span class="strategy-meter"><span style="width:${lead ? Math.max(8, lead.score) : 3}%"></span></span>
          </span>
          <span class="strategy-candidates"><b>${strategy.triggerCount}</b> 触发 / ${strategy.watchCount} 观察</span>
        </div>
      </button>
    `;
  }).join('');
}

function renderFlow(strategies) {
  const container = $('#strategyFlow');
  container.innerHTML = strategies.map((strategy) => {
    const tone = TONE[strategy.tone] || TONE.lime;
    const selected = state.selectedStrategy === strategy.id;
    return `
      <button class="flow-node ${selected ? 'selected' : ''} ${strategy.triggerCount ? 'has-signal' : ''}" data-strategy="${strategy.id}" style="--tone:${tone}" title="${escapeHTML(strategy.name)} · ${strategy.triggerCount} 个确认结构">
        <span class="flow-node-icon" style="--tone:${tone}">${escapeHTML(strategy.char)}</span>
        <span class="flow-node-name">${escapeHTML(strategy.name)}</span>
        <span class="flow-node-count"><b>${strategy.triggerCount || strategy.watchCount}</b> ${strategy.triggerCount ? '触发' : strategy.watchCount ? '观察' : '扫描'}</span>
      </button>
    `;
  }).join('');

  const snapshot = state.snapshot;
  if (!snapshot) return;
  $('#flowPool').textContent = String(snapshot.stats.candidates).padStart(2, '0');
  $('#flowConfirmed').textContent = String(snapshot.stats.confirmed).padStart(2, '0');
  $('#flowWatching').textContent = String(snapshot.stats.watching).padStart(2, '0');
  $('#flowTotal').textContent = String(snapshot.stats.totalConfirmed).padStart(2, '0');
  $('#flowAvg').textContent = snapshot.stats.avgScore.toFixed(1);
}

function filteredSignals() {
  if (!state.snapshot) return [];
  if (state.filter === 'all') return state.snapshot.signals;
  return state.snapshot.signals.filter((signal) => signal.state === state.filter);
}

function renderSignals() {
  const list = $('#signalList');
  const signals = filteredSignals();
  if (!state.snapshot) {
    list.innerHTML = '<div class="signal-empty">正在建立行情快照…</div>';
    return;
  }
  if (!signals.length) {
    list.innerHTML = `<div class="signal-empty">当前筛选下暂无结构，继续扫描中</div>`;
    $('#signalCountLabel').textContent = '0 条结构';
    return;
  }

  list.innerHTML = signals.map((signal) => {
    const tone = TONE[signal.tone] || TONE.lime;
    const selected = signal.id === state.selectedId;
    return `
      <button class="signal-row ${selected ? 'selected' : ''}" data-signal="${escapeHTML(signal.id)}" style="--tone:${tone}">
        <span class="signal-rank">${String(signal.rank).padStart(2, '0')}</span>
        <span class="signal-asset">
          ${coinMark(signal.mark, signal.color)}
          <span class="signal-pair">
            <b>${escapeHTML(signal.base)}/USDT</b>
            <span>${escapeHTML(signal.strategyName)} · ${state.interval.toUpperCase()}</span>
          </span>
        </span>
        <span class="signal-strategy">
          <i style="--tone:${tone}"></i>
          <div>
            <b>${escapeHTML(signal.strategyCode)} <em class="signal-side ${signal.side === 'SHORT' ? 'short' : 'long'}">${signal.side === 'SHORT' ? 'SHORT' : 'LONG'}</em></b>
            <span class="${signal.state === 'trigger' ? 'confirmed' : ''}">${STATE_LABEL[signal.state]} · ${signal.rsi ?? '—'} RSI</span>
          </div>
        </span>
        <span class="signal-score">
          <span class="signal-score-line"><b>${signal.score.toFixed(1)}</b><span class="grade" data-grade="${signal.grade}">${signal.grade}</span></span>
          <span class="signal-score-bar"><span style="width:${signal.score}%"></span></span>
        </span>
        <span class="signal-change ${signal.change >= 0 ? 'up' : 'down'}">${fmtPct(signal.change)}</span>
        <span class="signal-arrow">${icon('arrow')}</span>
      </button>
    `;
  }).join('');

  $('#signalCountLabel').textContent = `${signals.length} 条结构 · 滚动查看`;
}

function renderFactor() {
  const body = $('#factorBody');
  const signal = selectedSignal();
  if (!signal) {
    body.innerHTML = '<div class="factor-empty">选择一个信号查看因子拆解</div>';
    return;
  }

  const tone = TONE[signal.tone] || TONE.lime;
  const factors = signal.factors;
  const factorLabels = [['trend', '趋势'], ['momentum', '动量'], ['volume', '量能'], ['structure', '结构']];
  const factorRows = factorLabels.map(([key, label]) => `
    <div class="factor-row">
      <span class="factor-label">${label}</span>
      <span class="factor-track"><span style="width:${factors[key]}%;background:${tone}"></span></span>
      <span class="factor-value">${factors[key]}</span>
    </div>
  `).join('');

  body.innerHTML = `
    <div class="factor-hero">
      <div class="score-orb" style="--score:${signal.score};--tone:${tone}">
        <div class="score-orb-inner"><strong>${signal.score.toFixed(0)}</strong><span>AI SCORE</span></div>
      </div>
      <div class="factor-asset">
        <div class="factor-asset-head">
          ${coinMark(signal.mark, signal.color)}
          <b>${escapeHTML(signal.base)}/USDT</b>
          <span class="factor-state ${signal.state === 'watch' ? 'watch' : ''}"><i></i>${STATE_LABEL[signal.state]}</span>
        </div>
        <p>${escapeHTML(signal.strategyName)} · ${escapeHTML(signal.strategyCode)} · <em class="factor-side ${signal.side === 'SHORT' ? 'short' : 'long'}">${signal.side === 'SHORT' ? 'SHORT' : 'LONG'}</em> · ${state.interval.toUpperCase()}</p>
        <div class="factor-tags">
          ${signal.tags.map((tag) => `<span>${escapeHTML(tag)}</span>`).join('')}
        </div>
      </div>
    </div>
    <div class="factor-bars">${factorRows}</div>
    <div class="factor-levels">
      <div class="factor-level"><span>参考入场</span><b>${fmtPrice(signal.entry)}</b></div>
      <div class="factor-level"><span>结构止损</span><b class="risk">${fmtPrice(signal.stop)}</b></div>
      <div class="factor-level"><span>目标区间</span><b class="target">${fmtPrice(signal.target)}</b></div>
      <div class="factor-level"><span>盈亏比</span><b>1 : ${Number(signal.rr).toFixed(1)}</b></div>
    </div>
    <p class="factor-note"><b>AI THESIS</b><br>${escapeHTML(signal.reason)}</p>
    <div class="factor-checks">
      <div class="factor-checks-head"><span>CONFIRMATION CHECKLIST</span><b>${signal.confirmed ? '结构成立' : '等待确认'}</b></div>
      <div class="check-row">
        <span class="check-mark">${signal.factors.trend >= 65 ? '✓' : '·'}</span>
        <span>趋势方向</span>
        <b>${signal.factors.trend >= 65 ? 'EMA 结构同向' : '均线尚未共振'}</b>
      </div>
      <div class="check-row">
        <span class="check-mark">${signal.volRatio >= 1 ? '✓' : '·'}</span>
        <span>量能确认</span>
        <b>量比 ${Number(signal.volRatio).toFixed(2)}</b>
      </div>
      <div class="check-row">
        <span class="check-mark">${signal.atrPct <= 2.5 ? '✓' : '·'}</span>
        <span>波动约束</span>
        <b>ATR ${Number(signal.atrPct).toFixed(2)}%</b>
      </div>
      <div class="factor-stamp">信号收盘 ${shortTime(signal.time)} · 信号仅研究 · 下单需人工确认</div>
    </div>
  `;
}

function renderMarkets(markets) {
  const list = $('#marketList');
  const visible = markets;
  list.innerHTML = visible.map((market) => `
    <button class="market-row" data-market="${escapeHTML(market.symbol)}" title="${escapeHTML(market.name)} · RSI ${market.rsi ?? '—'} · ATR ${market.atrPct ?? '—'}% · 收盘 K 线主动买量占比 ${Number.isFinite(market.takerBuyShare) ? (market.takerBuyShare * 100).toFixed(1) + '%' : '—'}">
      <span class="market-asset">
        ${coinMark(market.mark, market.color)}
        <span class="market-names"><b>${escapeHTML(market.base)}</b><span>${escapeHTML(market.name)}</span></span>
      </span>
      <canvas class="spark" data-spark="${escapeHTML(market.symbol)}" width="70" height="22" aria-hidden="true"></canvas>
      <span class="market-price">${fmtPrice(market.price)}</span>
      <span class="market-change ${market.change >= 0 ? 'up' : 'down'}">${fmtPct(market.change)}</span>
    </button>
  `).join('');

  requestAnimationFrame(() => drawSparks(markets));
  $('#radarCount').textContent = `${markets.length} / ${markets.length}`;
  $('#breadthMini').textContent = `${markets.filter((market) => market.change > 0).length} / ${markets.length}`;

  const correlations = markets
    .filter((market) => market.symbol !== 'BTCUSDT' && Number.isFinite(market.correlation))
    .map((market) => market.correlation)
    .sort((a, b) => a - b);
  const middle = Math.floor(correlations.length / 2);
  const median = correlations.length
    ? (correlations[middle] + correlations[Math.floor((correlations.length - 1) / 2)]) / 2
    : null;
  $('#corrMedian').textContent = median === null ? '—' : median.toFixed(2);
}

function drawSparks(markets) {
  for (const canvas of $$('.spark')) {
    const market = markets.find((item) => item.symbol === canvas.dataset.spark);
    if (!market || !market.spark || market.spark.length < 3) continue;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 70;
    const height = canvas.clientHeight || 22;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const values = market.spark;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const pad = 2;
    const points = values.map((value, index) => ({
      x: (index / (values.length - 1)) * width,
      y: pad + (1 - (value - min) / span) * (height - pad * 2)
    }));

    const color = market.change >= 0 ? '#8fe388' : '#ff7367';
    const gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, market.change >= 0 ? 'rgba(143,227,136,.20)' : 'rgba(255,115,103,.18)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');

    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i += 1) {
      const previous = points[i - 1];
      const point = points[i];
      const midX = (previous.x + point.x) / 2;
      ctx.bezierCurveTo(midX, previous.y, midX, point.y, point.x, point.y);
    }
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.globalAlpha = 1;
    ctx.stroke();

    ctx.lineTo(points[points.length - 1].x, height);
    ctx.lineTo(points[0].x, height);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.globalAlpha = 1;
    ctx.fill();

    const last = points[points.length - 1];
    ctx.beginPath();
    ctx.arc(last.x, last.y, 1.35, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
}

function renderInsight(insight, stats) {
  if (!insight) return;
  $('#briefBadge').textContent = insight.direction;
  $('#briefBadge').className = `brief-badge ${insight.tone}`;
  $('#briefTitle').textContent = insight.title;
  $('#briefBody').textContent = insight.body;
  $('#briefChips').innerHTML = insight.chips.map((chip) => `<span>${escapeHTML(chip)}</span>`).join('');
  $('#briefBreadthMarker').style.left = `${Math.max(2, Math.min(98, stats.breadth))}%`;

  const top = state.snapshot?.signals[0];
  $('#briefNext').innerHTML = top
    ? `<span>NEXT</span><p>${escapeHTML(top.base)} 需收盘站稳 ${fmtPrice(top.entry)}，量比 > 1.0 才确认；结构失效位 ${fmtPrice(top.stop)}。</p>`
    : '<span>NEXT</span><p>等待波动收敛与量能回升。</p>';
}

function renderLogs() {
  const terminal = $('#terminal');
  terminal.innerHTML = state.logs.map((log) => `
    <div class="log-line" data-type="${escapeHTML(log.type)}">
      <span class="log-time">${escapeHTML(log.time)}</span>
      <span class="log-type">${escapeHTML(log.type)}</span>
      <span class="log-text">${escapeHTML(log.text)}</span>
    </div>
  `).join('');
  terminal.scrollTop = terminal.scrollHeight;
}

function appendLog(type, text) {
  state.logs.push({ time: localClock(), type, text });
  if (state.logs.length > 40) state.logs = state.logs.slice(-40);
  renderLogs();
}

function updateStatus(snapshot) {
  if (!snapshot) return;
  $('#lastUpdated').textContent = shortTime(snapshot.generatedAt);
  $('#signalCountLabel').textContent = `${snapshot.signals.length} 条结构`;
  $('#engineScan').textContent = `#${snapshot.scanId}`;
}

function updateClock() {
  $('#clock').textContent = localClock();
  if (state.lastUpdatedAt) {
    const seconds = Math.max(0, Math.round((Date.now() - state.lastUpdatedAt) / 1000));
    $('#lastUpdated').textContent = seconds < 3 ? '刚刚' : `${seconds}s 前`;
  }
  if (autoState.open && autoState.status?.auto?.running) {
    $('#autoNextRun').textContent = autoCountdown(autoState.status.auto.nextRunAt);
  }
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 4200);
}

/* ── Interaction ───────────────────────────────────────────────────── */
function selectSignal(id) {
  const signal = state.snapshot?.signals.find((item) => item.id === id);
  if (!signal) return;
  state.selectedId = signal.id;
  state.selectedStrategy = signal.strategyId;
  renderSignals();
  renderFactor();
  renderStrategies(state.snapshot.strategies);
  renderFlow(state.snapshot.strategies);
}

function selectStrategy(strategyId) {
  if (!state.snapshot) return;
  const strategy = state.snapshot.strategies.find((item) => item.id === strategyId);
  if (!strategy) return;

  if (state.selectedStrategy === strategyId) {
    state.selectedStrategy = null;
    renderStrategies(state.snapshot.strategies);
    renderFlow(state.snapshot.strategies);
    return;
  }

  state.selectedStrategy = strategyId;
  const candidate = state.snapshot.signals.find((signal) => signal.strategyId === strategyId);
  if (candidate) {
    state.selectedId = candidate.id;
    renderFactor();
    renderSignals();
  } else {
    showToast(`「${strategy.name}」暂无进入机会流的结构，继续扫描中`);
  }
  renderStrategies(state.snapshot.strategies);
  renderFlow(state.snapshot.strategies);
}

async function handleCommand(raw) {
  const command = raw.trim().toLowerCase();
  if (!command) return;
  appendLog('USER', `> ${raw.trim()}`);
  const snapshot = state.snapshot;

  if (command === 'help' || command === '?') {
    appendLog('SYS', '可用：scan 立即扫描 · risk 风险摘要 · btc BTC 快照 · top 最高分 · 5m/15m/30m/1h/4h 切换周期 · pause/resume · clear · about');
    return;
  }
  if (command === 'scan') {
    appendLog('SYS', '正在请求 Binance 最新快照…');
    await fetchSnapshot({ force: true });
    return;
  }
  if (command === 'pause') {
    setPaused(true);
    appendLog('SYS', '自动扫描已暂停，当前快照保留。');
    return;
  }
  if (command === 'resume') {
    setPaused(false);
    appendLog('SYS', '自动扫描已恢复，每 15 秒同步一次。');
    return;
  }
  if (command === 'clear') {
    state.logs = [];
    renderLogs();
    return;
  }
  if (command === 'about') {
    appendLog('SYS', 'NEXUS QUANT SERVER · 六策略本地评分引擎 · Binance USDⓈ-M 公共行情 · AI 自动执行。');
    return;
  }
  if (command === 'risk') {
    if (!snapshot) return appendLog('RISK', '行情尚未就绪。');
    appendLog('RISK', `平均 ATR ${snapshot.stats.avgAtr}% · 候选 ${snapshot.stats.candidates} · 确认 ${snapshot.stats.confirmed} · 单笔风险上限 1.0% · 最大并发 3。`);
    appendLog('RISK', '以上为研究参数，不构成投资建议；极端行情下止损可能滑点。');
    return;
  }
  if (command === 'btc') {
    if (!snapshot) return appendLog('RISK', '行情尚未就绪。');
    const market = snapshot.markets.find((item) => item.symbol === 'BTCUSDT');
    const best = snapshot.signals.find((signal) => signal.symbol === 'BTCUSDT');
    if (!market) return appendLog('RISK', 'BTC 行情不可用。');
    appendLog('SYS', `BTC ${fmtPrice(market.price)} USDT · 24H ${fmtPct(market.change)} · RSI ${market.rsi ?? '—'} · ATR ${market.atrPct ?? '—'}% · 广度 ${snapshot.stats.breadth}%。`);
    if (best) {
      state.selectedId = best.id;
      state.selectedStrategy = best.strategyId;
      renderFactor();
      renderSignals();
      renderStrategies(snapshot.strategies);
      renderFlow(snapshot.strategies);
      appendLog('SIG', `已定位 BTC · ${best.strategyName} · ${best.score} 分 · ${STATE_LABEL[best.state]}。`);
    } else {
      appendLog('SIG', 'BTC 暂无进入机会流的结构。');
    }
    return;
  }
  if (command === 'top') {
    if (!snapshot?.signals.length) return appendLog('SIG', '当前没有候选结构。');
    const top = snapshot.signals[0];
    state.selectedId = top.id;
    state.selectedStrategy = top.strategyId;
    renderFactor();
    renderSignals();
    renderStrategies(snapshot.strategies);
    renderFlow(snapshot.strategies);
    appendLog('SIG', `本轮最高分：${top.base} · ${top.strategyName} · ${top.score} 分 · ${top.reason}`);
    return;
  }
  if (INTERVALS.includes(command)) {
    await setIntervalMode(command);
    appendLog('SYS', `K 线周期已切换为 ${command.toUpperCase()}。`);
    return;
  }
  appendLog('RISK', `未知指令「${raw.trim()}」。输入 help 查看可用指令。`);
}

async function setIntervalMode(interval) {
  const normalized = normalizeInterval(interval);
  if (!normalized) return;
  state.interval = normalized;
  state.intervalTouched = true;
  activateIntervalTab(normalized);
  state.logs = [];
  renderLogs();
  appendLog('SYS', `切换周期 ${normalized.toUpperCase()}，重新拉取行情与策略快照…`);
  await fetchSnapshot({ force: true });
}

function setPaused(paused) {
  state.paused = paused;
  clearTimeout(state.pollTimer);
  const pauseButton = $('#pauseButton');
  pauseButton.innerHTML = `<svg class="icon"><use href="#i-${paused ? 'play' : 'pause'}"></use></svg>`;
  pauseButton.title = paused ? '恢复自动扫描' : '暂停自动扫描';
  pauseButton.setAttribute('aria-label', pauseButton.title);
  $('#scanStatus').textContent = paused ? '已暂停' : state.snapshot?.source === 'live' ? '运行中' : '演示模式';
  const engine = $('.engine-scan span:nth-child(2)');
  if (engine) engine.textContent = paused ? '引擎已暂停' : '引擎同步中';
  const miniScanner = $('.engine-scan .mini-scanner');
  if (miniScanner) miniScanner.style.animationPlayState = paused ? 'paused' : 'running';
  if (!paused) schedulePoll();
}


/* ── Futures execution ────────────────────────────────────────────── */
const tradeState = {
  csrf: null,
  status: null,
  statusLoading: false,
  statusPromise: null,
  open: false,
  side: 'LONG',
  ticket: null,
  ticketTimer: null,
  statusTimer: null,
  previewSeq: 0,
  confirming: false,
  closing: false,
  confirmResolve: null
};

const autoState = {
  status: null,
  open: false,
  loading: false,
  loadPromise: null,
  analyzing: false,
  busy: false,
  pollTimer: null
};

function stepDecimals(step) {
  const text = String(step || '0.001');
  return text.includes('.') ? text.split('.')[1].length : 0;
}

function floorQuantity(value, step) {
  const decimals = stepDecimals(step);
  const stepNumber = Number(step);
  if (!Number.isFinite(value) || !Number.isFinite(stepNumber) || stepNumber <= 0) return '0';
  const units = Math.floor((value + 1e-12) / stepNumber);
  return (units * stepNumber).toFixed(decimals);
}

function tradeSymbolList() {
  return tradeState.status?.allowedSymbols?.length
    ? tradeState.status.allowedSymbols
    : ['BTCUSDT', 'ETHUSDT', 'SOXLUSDT', 'KORUUSDT', 'XAGUSDT', 'SPCXUSDT'];
}

function currentTradeSymbol() {
  return $('#tradeSymbol')?.value || tradeSymbolList()[0];
}

function currentTradeRules() {
  return tradeState.status?.rules?.[currentTradeSymbol()] || null;
}

function currentTradeMark() {
  const symbol = currentTradeSymbol();
  const futuresMark = Number(tradeState.status?.marks?.[symbol]);
  if (Number.isFinite(futuresMark) && futuresMark > 0) return futuresMark;
  const market = state.snapshot?.markets.find((item) => item.symbol === symbol);
  return Number(market?.price) || null;
}

function setFuturesBadge() {
  const status = tradeState.status;
  const badge = $('#futuresModeBadge');
  const pill = $('#tradeModePill');
  const text = $('#tradeModeText');
  if (!status) {
    badge.textContent = 'OFFLINE';
    badge.className = 'off';
    pill.className = 'trade-mode-pill off';
    text.textContent = 'OFFLINE';
    return;
  }
  const label = status.mode === 'live' ? 'LIVE' : status.mode === 'off' ? 'OFF' : 'TESTNET';
  badge.textContent = label;
  badge.className = `${status.configured ? '' : 'unconfigured '}${status.live ? 'live' : status.mode === 'off' ? 'off' : ''}`.trim();
  pill.className = `trade-mode-pill ${status.live ? 'live' : status.mode === 'off' ? 'off' : ''}`;
  text.textContent = `${label}${status.configured ? '' : ' · 未配置'}`;
  $('#tradeTrigger').classList.toggle('live-mode', Boolean(status.live));
}

function tradeNoticeMarkup(status) {
  if (!status) {
    return { cls: 'danger', html: '无法读取服务端合约配置，请确认本地服务正在运行。' };
  }
  if (status.mode === 'off') {
    return { cls: 'danger', html: '合约模块已关闭（FUTURES_MODE=off）。行情扫描不受影响，但不会下单。' };
  }
  if (status.live && !status.liveAck) {
    return { cls: 'danger', html: '实盘模式未解锁。服务端缺少 <code>FUTURES_LIVE_ACK=I_ACCEPT_REAL_LOSS</code>，所有实盘下单会被拒绝。' };
  }
  if (!status.configured) {
    return {
      cls: '',
      html: `${escapeHTML(status.blockedReason || '未配置 API Key')}。可生成风控预览，但不能提交订单。`
    };
  }
  if (status.live) {
    return {
      cls: 'danger',
      html: `真实资金模式已开启。账户 ${escapeHTML(status.keyMasked || '')} · 单笔名义上限 ${status.limits.maxNotional} USDT · 止损必填。`
    };
  }
  return {
    cls: 'ok',
    html: `测试网已连接 · 账户 ${escapeHTML(status.keyMasked || '')} · 单笔名义上限 ${status.limits.maxNotional} USDT · 不涉及真实资金。`
  };
}

function renderTradeStatus() {
  const status = tradeState.status;
  setFuturesBadge();
  if (!status) {
    $('#tradeNotice').className = 'trade-notice danger';
    $('#tradeNotice').innerHTML = `${icon('alert')}<span>无法读取合约配置。</span>`;
    return;
  }

  const notice = tradeNoticeMarkup(status);
  let noticeText = notice.html;
  if (status.accountError) noticeText += ` 账户读取失败：${escapeHTML(status.accountError)}`;
  if (status.publicDataError) noticeText += ` 公共合约数据异常：${escapeHTML(status.publicDataError)}`;
  if (status.account && !status.account.canTrade) noticeText += ' 当前 API Key 账户处于不可交易状态。';
  $('#tradeNotice').className = `trade-notice ${notice.cls}`;
  $('#tradeNotice').innerHTML = `${icon('alert')}<span>${noticeText}</span>`;

  const account = status.account;
  $('#accountAvailable').textContent = account ? fmtPrice(account.availableBalance) : '—';
  $('#accountWallet').textContent = account ? fmtPrice(account.totalWalletBalance) : '—';
  const pnl = account ? account.totalUnrealizedProfit : null;
  const pnlEl = $('#accountPnl');
  pnlEl.textContent = Number.isFinite(pnl) ? `${pnl > 0 ? '+' : ''}${fmtPrice(pnl)}` : '—';
  pnlEl.classList.toggle('up', Number.isFinite(pnl) && pnl > 0);
  pnlEl.classList.toggle('down', Number.isFinite(pnl) && pnl < 0);
  $('#accountPositions').textContent = status.positions?.length ?? '—';

  const limits = status.limits;
  $('#tradeMaxLeverage').textContent = `${limits.maxLeverage}x`;
  $('#tradeMaxRisk').textContent = `${limits.maxRisk} USDT`;
  const leverage = $('#tradeLeverage');
  leverage.max = String(limits.maxLeverage);
  if (Number(leverage.value) > limits.maxLeverage) leverage.value = String(limits.maxLeverage);
  $('#tradeMargin').max = String(limits.maxMargin);
  $('#tradeLeverageValue').textContent = `${leverage.value}x`;

  populateTradeSymbols();
  renderTradePositions();
  updateTradeCalc();

  $('#tradingFooter').textContent = 'AI 自动交易 · 手动下单已停用';
}

function populateTradeSymbols() {
  const select = $('#tradeSymbol');
  const symbols = tradeSymbolList();
  const signature = symbols.join(',');
  if (select.dataset.signature !== signature) {
    const previous = select.value;
    select.innerHTML = symbols.map((symbol) => {
      const base = symbol.replace(/USDT$/, '');
      return `<option value="${escapeHTML(symbol)}">${escapeHTML(base)} / USDT</option>`;
    }).join('');
    select.dataset.signature = signature;
    if (symbols.includes(previous)) select.value = previous;
  }
  if (!symbols.includes(select.value)) select.value = symbols[0];
}

async function loadSession() {
  try {
    const response = await fetch('/api/session', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!payload.csrfToken) throw new Error('missing token');
    tradeState.csrf = payload.csrfToken;
    return true;
  } catch (error) {
    tradeState.csrf = null;
    return false;
  }
}

async function apiPost(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`服务端返回异常（HTTP ${response.status}）`);
  }
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload.error || `请求失败（HTTP ${response.status}）`);
    error.code = payload.code;
    error.details = payload.details;
    throw error;
  }
  return payload;
}

async function loadFuturesStatus({ force = false, quiet = true } = {}) {
  if (tradeState.statusLoading) return tradeState.statusPromise;
  tradeState.statusLoading = true;
  tradeState.statusPromise = (async () => {
    try {
      const response = await fetch(`/api/futures/status${force ? '?force=1' : ''}`, { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`);
      tradeState.status = payload;
      renderTradeStatus();
      return payload;
    } catch (error) {
      setFuturesBadge();
      if (!quiet) {
        showToast(`合约配置读取失败：${error.message}`);
        $('#tradeNotice').className = 'trade-notice danger';
        $('#tradeNotice').innerHTML = `${icon('alert')}<span>${escapeHTML(error.message)}</span>`;
      }
      return tradeState.status;
    } finally {
      tradeState.statusLoading = false;
      tradeState.statusPromise = null;
    }
  })();
  return tradeState.statusPromise;
}

function updateTradeCalc() {
  const symbol = currentTradeSymbol();
  const mark = currentTradeMark();
  const rules = currentTradeRules();
  const margin = Number($('#tradeMargin').value);
  const leverage = Number($('#tradeLeverage').value);
  const side = tradeState.side;
  const step = rules?.stepSize || '0.001';
  const leverageLabel = $('#tradeLeverageValue');

  leverageLabel.textContent = `${leverage}x`;
  $('#tradeMarkPrice').textContent = mark ? fmtPrice(mark) : '—';

  let quantity = '0';
  let notional = 0;
  if (mark && margin > 0 && leverage > 0) {
    quantity = floorQuantity((margin * leverage) / mark, step);
    notional = Number(quantity) * mark;
  }

  const base = rules?.baseAsset || symbol.replace(/USDT$/, '');
  $('#tradeNotional').textContent = notional > 0 ? `${fmtPrice(notional)} USDT` : '—';
  $('#tradeQty').textContent = Number(quantity) > 0 ? `${quantity} ${base}` : '—';
  $('#tradeHint').textContent = rules
    ? `最小名义价值 ${rules.minNotional} USDT · 逐仓 · 止损必填 · 服务端票据 45 秒内有效。`
    : '服务端会重新计算数量、白名单、名义价值和风险上限；票据 45 秒内有效。';

  const stop = Number($('#tradeStop').value);
  const riskEl = $('#tradeRisk');
  const riskPctEl = $('#tradeRiskPct');
  const feeEl = $('#tradeFee');
  const isLong = side === 'LONG';
  const tick = Number(rules?.tickSize);
  let stopTrigger = stop;
  if (tick > 0) {
    const ticks = isLong ? Math.floor(stop / tick + 1e-10) : Math.ceil(stop / tick - 1e-10);
    stopTrigger = ticks * tick;
  }
  const feeRate = tradeState.status?.takerFeeRate ?? 0.0005;
  const slip = tradeState.status?.slippageRate ?? 0.0002;
  const hasRisk = Number(quantity) > 0 && stopTrigger > 0 && (isLong ? stop < mark : stop > mark)
    && Number.isFinite(feeRate) && Number.isFinite(slip);
  if (hasRisk) {
    const entryFill = mark * (isLong ? 1 + slip : 1 - slip);
    const stopFill = stopTrigger * (isLong ? 1 - slip : 1 + slip);
    const fee = (entryFill + stopFill) * Number(quantity) * feeRate;
    const risk = Math.abs(entryFill - stopFill) * Number(quantity) + fee;
    riskEl.textContent = `${fmtPrice(risk)} USDT`;
    riskPctEl.textContent = `${((risk / margin) * 100).toFixed(2)}%`;
    feeEl.textContent = `${fmtPrice(fee)} USDT`;
  } else {
    riskEl.textContent = riskPctEl.textContent = feeEl.textContent = '—';
  }

  const ticketAck = $('#ticketAck');
  if (ticketAck) syncTicketConfirm();
}

function invalidateTradeTicket({ clearResult = true } = {}) {
  if (tradeState.ticket) {
    tradeState.ticket = null;
    clearInterval(tradeState.ticketTimer);
    $('#tradeTicket').hidden = true;
    $('#ticketAck').checked = false;
    $('#ticketConfirm').disabled = true;
  }
  if (clearResult) $('#tradeResult').hidden = true;
}

function renderTradePositions() {
  const status = tradeState.status;
  const positions = status?.positions || [];
  $('#tradePositionCount').textContent = String(positions.length);
  const list = $('#tradePositionList');
  if (!positions.length) {
    list.innerHTML = `
      <div class="trade-empty">
        <span>${status?.configured ? 'NO POSITION' : 'ACCOUNT NOT CONNECTED'}</span>
        <p>${status?.configured ? '执行台当前没有检测到合约持仓。' : '配置测试网 API Key 后可读取持仓并执行平仓。'}</p>
      </div>
    `;
    return;
  }
  list.innerHTML = positions.map((position) => {
    const metrics = positionDisplayMetrics(position);
    const pnlClass = signClass(metrics.pnl);
    const roiClass = signClass(metrics.roi);
    const headerTags = [
      Number.isFinite(metrics.leverage) && metrics.leverage > 0 ? `${metrics.leverage}x` : '',
      metrics.marginMode
    ].filter(Boolean).join(' · ');
    return `
      <div class="trade-position-card">
        <div class="trade-position-top">
          <span class="ticket-side ${position.side === 'SHORT' ? 'short' : ''}">${position.side}</span>
          <strong>${escapeHTML(position.symbol)}</strong>
          <span class="trade-type-label">${escapeHTML(headerTags)}</span>
          <button class="position-close" type="button" data-close-symbol="${escapeHTML(position.symbol)}" data-close-side="${escapeHTML(position.positionSide || (position.side === 'SHORT' ? 'SHORT' : 'LONG'))}">市价平仓</button>
        </div>
        <div class="trade-position-summary">
          <div><span>未实现盈亏 (USDT)</span><b class="${pnlClass}">${fmtSigned(metrics.pnl)}</b></div>
          <div><span>投资回报率</span><b class="${roiClass}">${fmtPct(metrics.roi)}</b></div>
        </div>
        <div class="trade-position-stats">
          <div><span>持仓数量 (USDT)</span><b>${fmtUSDT(metrics.notional)}</b></div>
          <div><span>保证金 (USDT)</span><b>${fmtUSDT(metrics.margin)}</b></div>
          <div><span>开仓价格</span><b>${fmtPrice(metrics.entry)}</b></div>
          <div><span>标记价格</span><b>${fmtPrice(metrics.mark)}</b></div>
          <div><span>强平价格</span><b>${fmtPrice(position.liquidationPrice)}</b></div>
        </div>
      </div>
    `;
  }).join('');
}

function setTradeSide(side) {
  tradeState.side = side === 'SHORT' ? 'SHORT' : 'LONG';
  tradeState.previewSeq += 1;
  $$('#tradeSide button').forEach((button) => {
    button.classList.toggle('active', button.dataset.side === tradeState.side);
  });
  invalidateTradeTicket();
  updateTradeCalc();
}

function applyTradePreset(signal) {
  if (!signal) return;
  const symbols = tradeSymbolList();
  if (!symbols.includes(signal.symbol)) {
    showToast(`${signal.symbol} 不在合约白名单，已保留当前合约`);
    $('#tradeStop').value = '';
    $('#tradeTp').value = '';
    return;
  }
  $('#tradeSymbol').value = signal.symbol;
  setTradeSide('LONG');
  $('#tradeMargin').value = '20';
  $('#tradeStop').value = String(signal.stop);
  $('#tradeTp').value = String(signal.target);
  updateTradeCalc();
  appendLog('SYS', `已带入 ${signal.base} 的「${signal.strategyName}」结构，请人工核对合约下单参数。`);
}

function showTradeResult(ok, title, text) {
  const el = $('#tradeResult');
  el.hidden = false;
  el.className = `trade-result ${ok ? '' : 'danger'}`;
  el.innerHTML = `<strong>${escapeHTML(title)}</strong>${escapeHTML(text)}`;
}

function syncTicketConfirm() {
  const ticket = tradeState.ticket;
  const ack = $('#ticketAck').checked;
  const expired = !ticket || Date.now() >= ticket.expiresAt;
  const canPlace = Boolean(ticket?.canPlace) && !expired && !tradeState.confirming;
  $('#ticketConfirm').disabled = !(ack && canPlace);
}

function startTicketCountdown(expiresAt) {
  clearInterval(tradeState.ticketTimer);
  const update = () => {
    const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    $('#ticketExpiry').textContent = remaining > 0 ? `${remaining}s` : 'EXPIRED';
    if (remaining <= 0) {
      $('#ticketConfirm').disabled = true;
      $('#ticketBlocked').hidden = false;
      $('#ticketBlocked').textContent = '票据已过期，请关闭后重新生成预览。';
    }
    syncTicketConfirm();
  };
  update();
  tradeState.ticketTimer = setInterval(update, 1000);
}

function renderTradeTicket(ticket) {
  const preview = ticket.preview;
  $('#ticketId').textContent = ticket.ticketId.slice(0, 8).toUpperCase();
  $('#ticketSide').textContent = preview.side;
  $('#ticketSide').className = `ticket-side ${preview.side === 'SHORT' ? 'short' : ''}`;
  $('#ticketSymbol').textContent = preview.symbol;
  $('#ticketQty').textContent = `${preview.quantity} ${preview.baseAsset} · ${preview.leverage}x`;
  $('#ticketEntry').textContent = fmtPrice(preview.markPrice);
  $('#ticketStop').textContent = fmtPrice(preview.stopLoss);
  $('#ticketTakeProfit').textContent = preview.takeProfit ? fmtPrice(preview.takeProfit) : '未设置';
  $('#ticketRisk').textContent = `${fmtPrice(preview.maxLoss)} USDT`;
  $('#ticketMargin').textContent = `${fmtPrice(preview.marginUsdt)} USDT · ${preview.leverage}x`;
  $('#ticketWarnings').innerHTML = preview.warnings.map((warning) => `<span>${escapeHTML(warning)}</span>`).join('');
  $('#ticketAck').checked = false;
  $('#ticketConfirm').textContent = ticket.live ? '确认实盘下单' : '确认测试网下单';
  $('#ticketConfirm').classList.toggle('live', Boolean(ticket.live));
  const blocked = $('#ticketBlocked');
  if (!ticket.canPlace) {
    blocked.hidden = false;
    blocked.textContent = `当前不可提交：${ticket.blockedReason || '服务端未配置 API Key'}`;
  } else {
    blocked.hidden = true;
    blocked.textContent = '';
  }
  $('#tradeTicket').hidden = false;
  startTicketCountdown(ticket.expiresAt);
  syncTicketConfirm();
  $('#tradeTicket').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function previewTradeOrder() {
  const button = $('#tradePreviewBtn');
  const errorEl = $('#tradeError');
  errorEl.hidden = true;
  invalidateTradeTicket();
  const sequence = ++tradeState.previewSeq;
  const payload = {
    symbol: currentTradeSymbol(),
    side: tradeState.side,
    marginUsdt: Number($('#tradeMargin').value),
    leverage: Number($('#tradeLeverage').value),
    stopLoss: Number($('#tradeStop').value),
    takeProfit: $('#tradeTp').value === '' ? undefined : Number($('#tradeTp').value),
    orderType: 'MARKET'
  };
  if (!Number.isFinite(payload.stopLoss) || payload.stopLoss <= 0) {
    errorEl.hidden = false;
    errorEl.textContent = '请先填写止损价，执行台不接受无止损开仓。';
    return;
  }
  button.disabled = true;
  button.textContent = '服务端校验中…';
  try {
    const result = await apiPost('/api/futures/order/preview', payload);
    if (sequence !== tradeState.previewSeq) return;
    tradeState.ticket = result;
    renderTradeTicket(result);
    $('#tradeError').hidden = true;
    showToast(`已生成 ${result.preview.symbol} 订单票据`);
  } catch (error) {
    errorEl.hidden = false;
    errorEl.textContent = error.message;
    showToast(`预览失败：${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = '生成订单票据';
  }
}

function askConfirm({ title, body, accept = '确认', safe = false }) {
  if (tradeState.confirmResolve) return Promise.resolve(false);
  $('#confirmTitle').textContent = title;
  $('#confirmBody').textContent = body;
  const acceptButton = $('#confirmAccept');
  acceptButton.textContent = accept;
  acceptButton.classList.toggle('safe', Boolean(safe));
  const layer = $('#confirmLayer');
  layer.hidden = false;
  requestAnimationFrame(() => layer.classList.add('open'));
  return new Promise((resolve) => {
    tradeState.confirmResolve = resolve;
  });
}

function settleConfirm(value) {
  if (!tradeState.confirmResolve) return;
  const resolve = tradeState.confirmResolve;
  tradeState.confirmResolve = null;
  $('#confirmLayer').classList.remove('open');
  setTimeout(() => { $('#confirmLayer').hidden = true; }, 180);
  resolve(value);
}

async function confirmTradeOrder() {
  const ticket = tradeState.ticket;
  if (!ticket || !$('#ticketAck').checked) return;
  if (!ticket.canPlace) {
    showToast(ticket.blockedReason || '当前不可提交订单');
    return;
  }
  if (ticket.live) {
    const accepted = await askConfirm({
      title: '确认提交实盘合约订单',
      body: `将使用真实资金在 ${ticket.preview.symbol} 开 ${ticket.preview.side}，名义价值约 ${fmtPrice(ticket.preview.notional)} USDT。服务端随后提交止损保护单；极端行情下仍可能超出预算。`,
      accept: '确认实盘下单'
    });
    if (!accepted) return;
  }

  tradeState.confirming = true;
  syncTicketConfirm();
  const button = $('#ticketConfirm');
  const label = button.textContent;
  button.textContent = '提交订单中…';
  const errorEl = $('#tradeError');
  errorEl.hidden = true;

  try {
    const result = await apiPost('/api/futures/order', {
      ticketId: ticket.ticketId,
      confirmation: 'PLACE_FUTURES_ORDER'
    });
    const cleaned = Array.isArray(result.cancelledProtection) && result.cancelledProtection.length
      ? ` · 已撤销旧止盈/止损 ${result.cancelledProtection.length} 张`
      : '';
    showTradeResult(
      true,
      `开仓已提交 · ${result.testnet ? '测试网' : '实盘'}`,
      `${result.symbol} ${result.side} ${result.quantity} @ ${fmtPrice(result.entryPrice)} · 止损 ${fmtPrice(result.stopLoss)} · 订单 ${result.entryOrderId}${cleaned}`
    );
    appendLog('ORDER', `${result.symbol} ${result.side} 开仓 ${result.quantity} · 止损 ${fmtPrice(result.stopLoss)} · ${result.testnet ? 'TESTNET' : 'LIVE'}`);
    showToast(`开仓已提交：${result.symbol} ${result.side}`);
    invalidateTradeTicket({ clearResult: false });
    await loadFuturesStatus({ force: true, quiet: true });
  } catch (error) {
    showTradeResult(false, '下单失败', error.message);
    appendLog('RISK', `合约下单失败 · ${error.message}`);
    showToast(`下单失败：${error.message}`);
    invalidateTradeTicket({ clearResult: false });
    await loadFuturesStatus({ force: true, quiet: true });
  } finally {
    tradeState.confirming = false;
    button.textContent = label;
    syncTicketConfirm();
  }
}

async function closeTradePosition(symbol, positionSide) {
  if (tradeState.closing) return;
  const status = tradeState.status;
  const accepted = await askConfirm({
    title: `确认平仓 ${symbol}`,
    body: `将以市价平掉 ${symbol} ${positionSide === 'BOTH' ? '' : positionSide || ''} 持仓。完全平仓后清理对应方向的保护单。${status?.live ? '这是实盘操作，将使用真实资金。' : '测试网操作，不涉及真实资金。'}`,
    accept: '确认市价平仓'
  });
  if (!accepted) return;

  tradeState.closing = true;
  try {
    const result = await apiPost('/api/futures/position/close', {
      symbol,
      positionSide,
      confirmation: 'CLOSE_POSITION'
    });
    showTradeResult(
      true,
      result.closed ? '平仓订单已提交' : '没有可平仓持仓',
      result.closed
        ? `${result.symbol} ${result.side} ${result.quantity} · 订单 ${result.orderId}`
        : `${result.symbol} 当前未检测到持仓。`
    );
    appendLog('ORDER', `${result.symbol} 市价平仓${result.closed ? ` ${result.quantity}` : '：无持仓'} · ${result.testnet ? 'TESTNET' : 'LIVE'}`);
    showToast(result.closed ? `已提交 ${symbol} 平仓` : `${symbol} 无持仓`);
    await loadFuturesStatus({ force: true, quiet: true });
  } catch (error) {
    const title = error.code === 'CLOSE_INCOMPLETE' ? '平仓尚未完成，保护单已保留' : '平仓失败';
    showTradeResult(false, title, error.message);
    appendLog('RISK', `${symbol} ${title} · ${error.message}`);
    showToast(`${title}：${error.message}`);
    await loadFuturesStatus({ force: true, quiet: true });
  } finally {
    tradeState.closing = false;
  }
}

function scheduleTradePoll() {
  clearTimeout(tradeState.statusTimer);
  if (!tradeState.open) return;
  tradeState.statusTimer = setTimeout(async () => {
    if (!tradeState.open) return;
    await loadFuturesStatus({ quiet: true });
    scheduleTradePoll();
  }, 12000);
}

async function openTradeSheet(preset = null) {
  const sheet = $('#tradeSheet');
  const backdrop = $('#tradeBackdrop');
  if (autoState.open) closeAutoSheet();
  if (!tradeState.open) {
    tradeState.open = true;
    sheet.hidden = false;
    backdrop.hidden = false;
    requestAnimationFrame(() => {
      sheet.classList.add('open');
      backdrop.classList.add('open');
    });
    sheet.setAttribute('aria-hidden', 'false');
    document.body.classList.add('trade-open');
  }

  if (!tradeState.status) await loadFuturesStatus({ quiet: false });
  if (preset) applyTradePreset(preset);
  updateTradeCalc();
  scheduleTradePoll();
}

function closeTradeSheet() {
  const sheet = $('#tradeSheet');
  const backdrop = $('#tradeBackdrop');
  tradeState.open = false;
  tradeState.previewSeq += 1;
  invalidateTradeTicket({ clearResult: false });
  clearTimeout(tradeState.statusTimer);
  tradeState.statusTimer = null;
  sheet.classList.remove('open');
  backdrop.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('trade-open');
  setTimeout(() => {
    if (!tradeState.open) {
      sheet.hidden = true;
      backdrop.hidden = true;
    }
  }, 340);
  $('#tradeTrigger').focus();
}


/* ── DeepSeek autonomous desk ─────────────────────────────────────── */
function autoTimeLabel(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date);
}

function autoCountdown(timestamp) {
  if (!timestamp) return '—';
  const remaining = Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
  if (remaining <= 0) return '即将开始';
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function setAutoHeader(status) {
  const badge = $('#autoModeBadge');
  const providerPill = $('#autoProviderPill');
  const providerText = $('#autoProviderText');
  if (!status) {
    badge.textContent = 'OFF';
    badge.className = '';
    providerPill.className = 'auto-provider-pill off';
    providerText.textContent = 'DEEPSEEK · OFFLINE';
    return;
  }
  const running = Boolean(status.auto?.running);
  const live = Boolean(status.auto?.live);
  badge.textContent = running ? (live ? 'LIVE' : 'AUTO') : 'OFF';
  badge.className = `${running ? 'running ' : ''}${live ? 'live' : ''}`.trim();
  const configured = Boolean(status.deepseek?.configured);
  providerPill.className = `auto-provider-pill ${configured ? 'ready' : 'off'}`;
  providerText.textContent = configured ? 'DEEPSEEK · READY' : 'DEEPSEEK · OFF';
}

function autoNoticeMarkup(status) {
  if (!status) {
    return { cls: 'danger', text: '无法读取 AI 状态，请确认本地服务正常。' };
  }
  const deepseek = status.deepseek || {};
  const auto = status.auto || {};
  if (!deepseek.configured) {
    return {
      cls: 'danger',
      text: `DeepSeek 未配置：${deepseek.blockedReason || '缺少 DEEPSEEK_API_KEY'}。当前只能查看界面，不能分析或自动交易。`
    };
  }
  if (auto.running) {
    return {
      cls: auto.live ? 'danger' : 'ok',
      text: auto.live
        ? `AUTOPILOT 实盘运行中：${deepseek.model} 每 ${auto.intervalSec} 秒分析一次，使用真实资金。可随时停止，停止后不再开新仓，但不会自动平仓，已有自动仓位仍由保护引擎管理。`
        : `AUTOPILOT 测试网运行中：${deepseek.model} 每 ${auto.intervalSec} 秒分析一次，不涉及真实资金。`
    };
  }
  if (!auto.enabled) {
    return {
      cls: '',
      text: `DeepSeek 分析可用（${deepseek.model}），但自动交易未解锁：${auto.blockedReason || '需在服务端开启 AUTO_TRADE_ENABLED 与 ACK'}。手动分析不会下单。`
    };
  }
  return {
    cls: 'ok',
    text: `自动交易已解锁 · ${deepseek.model} · ${auto.live ? '实盘资金' : '测试网'}。启动前请确认风控参数与仓位上限。`
  };
}

function renderAIDecision(decision) {
  const body = $('#autoDecision');
  if (!decision) {
    body.innerHTML = `
      <div class="auto-empty">
        <span>NO ANALYSIS YET</span>
        <p>点击“立即分析”，让 DeepSeek 读取持仓、余额、合约信号与合约规则。</p>
      </div>
    `;
    return;
  }
  const riskClass = ['low', 'medium', 'high'].includes(decision.risk_level) ? decision.risk_level : 'unassessed';
  const riskLabel = { low: 'LOW RISK', medium: 'MEDIUM RISK', high: 'HIGH RISK', unassessed: '未评级' }[riskClass];
  const time = decision.at ? autoTimeLabel(new Date(decision.at).toISOString()) : '—';
  const actions = Array.isArray(decision.actions) && decision.actions.length
    ? decision.actions
    : [];
  const actionCards = actions.map((action) => {
    const type = action.action || 'hold';
    const side = action.position_side || action.side || 'NONE';
    const typeClass = ['open', 'close', 'add', 'reduce'].includes(type) ? type : '';
    const meta = [];
    if (action.margin_usdt != null) meta.push(`保证金 <b>${action.margin_usdt} USDT</b>`);
    if (action.leverage != null) meta.push(`杠杆 <b>${action.leverage}x</b>`);
    if (action.stop_loss != null) meta.push(`止损 <b>${fmtPrice(action.stop_loss)}</b>`);
    if (action.take_profit != null) meta.push(`止盈 <b>${fmtPrice(action.take_profit)}</b>`);
    if (action.position_side) meta.push(`持仓方向 <b>${escapeHTML(action.position_side)}</b>`);
    if ((type === 'add' || type === 'reduce') && action.quantity_pct != null) {
      const pct = Number(action.quantity_pct);
      if (Number.isFinite(pct) && pct > 0) {
        meta.push(`${type === 'add' ? '加仓比例' : '减仓比例'} <b>${(pct * 100).toFixed(0)}%</b>`);
      }
    }
    return `
      <div class="ai-action-card ${typeClass}">
        <div class="ai-action-head">
          <span class="ai-action-type">${escapeHTML(type.toUpperCase())}</span>
          <strong>${escapeHTML(action.symbol || '—')}</strong>
          <span class="ai-action-side">${escapeHTML(side)}</span>
          <em>${Number(action.confidence || 0)}%</em>
        </div>
        <p class="ai-action-rationale">${escapeHTML(action.rationale || '无说明')}</p>
        ${meta.length ? `<div class="ai-action-meta">${meta.join('<span>·</span>')}</div>` : ''}
      </div>
    `;
  }).join('');

  const reviews = Array.isArray(decision.position_reviews) && decision.position_reviews.length
    ? `<div class="ai-reviews">
        <div class="ai-reviews-head">POSITION REVIEWS</div>
        ${decision.position_reviews.map((review) => `
          <div class="ai-review">
            <strong>${escapeHTML(review.symbol || '—')}</strong>
            <span>${escapeHTML(review.action || 'hold')}</span>
            <em>${Number(review.confidence || 0)}%</em>
            <p>${escapeHTML(review.comment || '')}</p>
          </div>
        `).join('')}
      </div>`
    : '';

  const notes = Array.isArray(decision.risk_notes) && decision.risk_notes.length
    ? `<div class="ai-risk-notes"><b>RISK NOTES · </b>${decision.risk_notes.map(escapeHTML).join(' · ')}</div>`
    : '';

  const executed = Array.isArray(decision.executed) && decision.executed.length
    ? `<div class="ai-executed">${decision.executed.map((item) => {
        let detail = '';
        if (item.type === 'add' && item.quantity) detail = ` +${item.quantity}`;
        if (item.type === 'reduce' && item.quantity) detail = ` -${item.quantity}`;
        return `<span>${escapeHTML(item.type.toUpperCase())} ${escapeHTML(item.symbol)}${escapeHTML(detail)}</span>`;
      }).join('')}</div>`
    : '';
  let news = '';
  if (decision.news) {
    const items = decision.news.items || [];
    const feedStates = { recent_items: '有近期标题', no_recent_items: '近 24 小时无标题', unavailable: '暂不可用', unusable_entries: '缺少有效来源或时间' };
    const sources = (decision.news.feeds || []).map((feed) =>
      `${escapeHTML(feed.source)} · ${feedStates[feed.status] || '状态未知'}`
    ).join('<br>');
    const previous = body.querySelector('.ai-news');
    const open = previous?.open && previous.dataset.decision === String(decision.at);
    news = `<details class="ai-news" data-decision="${Number(decision.at)}" ${open ? 'open' : ''}>
      <summary>新闻依据（${items.length} 条）</summary>
      <p>${sources}</p>
      <ol>${items.map((item) => {
        const title = escapeHTML(item.title);
        const link = /^https:\/\//i.test(item.link)
          ? `<a href="${escapeHTML(item.link)}" target="_blank" rel="noopener noreferrer">${title}</a>`
          : title;
        const published = new Date(item.published_at_ms).toLocaleString('zh-CN', { hour12: false });
        return `<li>${link}<br>${escapeHTML(item.source)} · ${escapeHTML(published)}</li>`;
      }).join('')}</ol>
    </details>`;
  }

  body.innerHTML = `
    <div class="ai-decision-top">
      <span class="ai-risk ${riskClass}">${riskLabel}</span>
      <span>${time} · ${escapeHTML(decision.model || 'deepseek')} · ${decision.usage?.total_tokens ? `${decision.usage.total_tokens} TOK` : ''}</span>
    </div>
    <p class="ai-market-view">${escapeHTML(decision.market_view || '模型未提供市场判断。')}</p>
    <div class="ai-actions">
      ${actionCards || '<div class="auto-empty small"><span>NO ACTION</span><p>本轮没有开平仓建议。</p></div>'}
    </div>
    ${executed}
    ${reviews}
    ${notes}
    ${news}
  `;
}

function renderAIPositions(status) {
  const records = status?.auto?.positions || [];
  const positions = records.filter((position) => position.status === 'open');
  const pending = records.filter((position) => position.status === 'closed' && position.pendingProtectionCleanup?.length);
  const cleanupNote = pending.length ? `<div class="auto-empty small auto-exchange-note">
    <span>保护单撤销待确认</span>
    <p>${pending.map((position) => escapeHTML(position.symbol + ' ' + position.side)).join('、')} 已平仓，服务端正在核对剩余保护单。</p>
  </div>` : '';
  $('#autoPositionCount').textContent = String(positions.length);
  const list = $('#autoPositionList');

  const exchange = status?.futures || {};
  const exchangePositions = exchange.positions || [];
  const protectiveOrders = exchange.protectiveOrders || [];
  const openOrders = exchange.openOrdersCount ?? protectiveOrders.length;
  const tracked = new Set();
  positions.forEach((position) => {
    tracked.add(`${position.symbol}:${position.positionSide || position.side}`);
    tracked.add(`${position.symbol}:${position.side}`);
  });
  const untracked = exchangePositions.filter((position) => (
    !tracked.has(`${position.symbol}:${position.positionSide || position.side}`)
    && !tracked.has(`${position.symbol}:${position.side}`)
  ));
  const untrackedLabels = untracked.slice(0, 3).map((position) => `${position.symbol} ${position.side}`).join('、');
  const exchangeNote = (exchangePositions.length || openOrders)
    ? `<div class="auto-empty small auto-exchange-note">
        <span>EXCHANGE · ${exchangePositions.length} POS · ${openOrders} ORDERS</span>
        <p>交易所有 ${exchangePositions.length} 个持仓、${openOrders} 张挂单（含 ${protectiveOrders.length} 张止盈/止损）${untracked.length ? `；${escapeHTML(untrackedLabels)}${untracked.length > 3 ? ' 等' : ''} 未被 AUTOPILOT 跟踪，只读` : ''}。</p>
      </div>`
    : '';

  if (!positions.length) {
    list.innerHTML = `
      <div class="auto-empty small">
        <span>NO AUTO POSITION</span>
        <p>当前没有自动管理的持仓。</p>
      </div>${cleanupNote}${exchangeNote}`;
    return;
  }
  list.innerHTML = cleanupNote + exchangeNote + positions.map((position) => {
    const current = position.current;
    const metrics = positionDisplayMetrics(position, current);
    const pnlClass = signClass(metrics.pnl);
    const roiClass = signClass(metrics.roi);
    const confidence = position.confidence;
    const hasConfidence = confidence !== null && confidence !== undefined && confidence !== '';
    const confidenceText = hasConfidence
      ? `${Number(confidence)}%`
      : (position.syncedFromAccount ? '手动同步' : '—');
    const sourceBadge = position.syncedFromAccount
      ? ' · SYNCED'
      : (position.recoveredFromAudit ? ' · RECOVERED' : '');
    const leverageText = Number.isFinite(metrics.leverage) && metrics.leverage > 0
      ? `${metrics.leverage}x`
      : '';
    const headerTags = [
      leverageText,
      metrics.marginMode,
      current ? '持仓中' : '等待交易所核对'
    ].filter(Boolean).join(' · ');
    const hasTakeProfit = position.takeProfit !== null && position.takeProfit !== undefined && position.takeProfit !== '';
    const hasStopLoss = position.stopLoss !== null && position.stopLoss !== undefined && position.stopLoss !== '';
    const protectionText = (hasTakeProfit || hasStopLoss)
      ? `${hasTakeProfit ? fmtPrice(position.takeProfit) : '—'} / ${hasStopLoss ? fmtPrice(position.stopLoss) : '—'}`
      : '—';
    const realizedRaw = position.realizedPnl;
    const hasRealized = realizedRaw !== null && realizedRaw !== undefined && realizedRaw !== '' && Number.isFinite(Number(realizedRaw));
    const realized = hasRealized ? Number(realizedRaw) : NaN;
    return `
      <div class="auto-pos-card">
        <div class="auto-pos-top">
          <span class="ticket-side ${position.side === 'SHORT' ? 'short' : ''}">${escapeHTML(position.side || '—')}</span>
          <strong>${escapeHTML(position.symbol)}</strong>
          <span>${escapeHTML(headerTags)}${sourceBadge}</span>
        </div>
        <div class="auto-pos-summary">
          <div><span>未实现盈亏 (USDT)</span><b class="${pnlClass}">${fmtSigned(metrics.pnl)}</b></div>
          <div><span>投资回报率</span><b class="${roiClass}">${fmtPct(metrics.roi)}</b></div>
        </div>
        <div class="auto-pos-stats">
          <div><span>持仓数量 (USDT)</span><b>${fmtUSDT(metrics.notional)}</b></div>
          <div><span>保证金 (USDT)</span><b>${fmtUSDT(metrics.margin)}</b></div>
          <div><span>开仓价格</span><b>${fmtPrice(metrics.entry)}</b></div>
          <div><span>标记价格</span><b>${fmtPrice(metrics.mark)}</b></div>
          <div><span>强平价格</span><b>${fmtPrice(current?.liquidationPrice)}</b></div>
          <div><span>仓位止盈/止损</span><b>${protectionText}</b></div>
          <div><span>已实现盈亏 (USDT)</span><b class="${signClass(realized)}">${hasRealized ? fmtSigned(realized) : '—'}</b></div>
          <div><span>置信度 / 加仓</span><b>${escapeHTML(confidenceText)} · ${Number(position.addCount || 0)}次</b></div>
        </div>
      </div>
    `;
  }).join('');
}

function renderAILogs(logs) {
  const el = $('#autoLogs');
  if (!logs?.length) {
    el.innerHTML = '<div class="auto-empty small"><span>NO LOG</span><p>启动自动交易或手动分析后，事件会出现在这里。</p></div>';
    return;
  }
  el.innerHTML = logs.slice().reverse().map((log) => `
    <div class="auto-log-line" data-type="${escapeHTML(log.type)}">
      <span>${autoTimeLabel(log.time)}</span>
      <b>${escapeHTML(log.type)}</b>
      <span>${escapeHTML(log.text)}</span>
    </div>
  `).join('');
}

function renderAIStatus() {
  const status = autoState.status;
  setAutoHeader(status);
  if (!status) {
    $('#autoNotice').className = 'auto-notice danger';
    $('#autoNotice').innerHTML = `${icon('alert')}<span>无法读取 AI 状态。</span>`;
    return;
  }
  const deepseek = status.deepseek || {};
  const auto = status.auto || {};

  const notice = autoNoticeMarkup(status);
  $('#autoNotice').className = `auto-notice ${notice.cls}`;
  $('#autoNotice').innerHTML = `${icon('alert')}<span>${escapeHTML(notice.text)}</span>`;

  $('#autoRunState').textContent = auto.running ? 'RUNNING' : 'STOPPED';
  $('#autoRunState').classList.toggle('on', Boolean(auto.running));
  $('#autoModeLabel').textContent = `${String(auto.mode || 'testnet').toUpperCase()} · ${auto.live ? 'REAL MONEY' : 'TESTNET'}`;
  $('#autoModel').textContent = deepseek.model || '—';
  $('#autoKeyLabel').textContent = deepseek.configured ? `KEY ${deepseek.keyMasked || ''}` : 'NO API KEY';
  $('#autoTrades').textContent = `${auto.tradesToday ?? 0} / ${auto.maxTradesPerDay ?? '—'}`;
  $('#autoNextRun').textContent = auto.running ? autoCountdown(auto.nextRunAt) : '—';
  $('#autoIntervalLabel').textContent = `EVERY ${auto.intervalSec || '—'}s · ${deepseek.analysisInterval || '5m'} DATA`;
  const limits = auto.limits || {};
  $('#autoMaxMargin').textContent = `${limits.maxMargin ?? '—'} USDT`;
  $('#autoMaxLeverage').textContent = `${limits.maxLeverage ?? '—'}x`;
  $('#autoHighRiskMargin').textContent = `${limits.highRiskMaxMargin ?? '—'} USDT`;
  $('#autoHighRiskLeverage').textContent = `${limits.highRiskMaxLeverage ?? '—'}x`;
  $('#autoMinConfidence').textContent = `${limits.minConfidence ?? '—'}%`;
  $('#autoMaxActions').textContent = `${limits.maxActionsPerCycle ?? '—'}`;
  const addOn = deepseek.addEnabled === true;
  const reduceOn = deepseek.reduceEnabled === true;
  $('#autoPositionMgmt').textContent = `${addOn ? '加仓 ON' : '加仓 OFF'} · ${reduceOn ? '减仓 ON' : '减仓 OFF'}`;
  const addPct = Number(deepseek.maxAddSizePct);
  const reducePct = Number(deepseek.maxReduceSizePct);
  $('#autoAdjustLimits').textContent = `${Number.isFinite(addPct) ? `${(addPct * 100).toFixed(0)}%` : '—'} / ${Number.isFinite(reducePct) ? `${(reducePct * 100).toFixed(0)}%` : '—'}`;

  const controlState = $('#autoControlState');
  controlState.textContent = auto.running ? 'RUNNING' : auto.enabled ? 'ARMED' : 'OFF';
  controlState.classList.toggle('on', Boolean(auto.running));
  $('#autoControlCopy').textContent = auto.running
    ? `DeepSeek 每 ${auto.intervalSec} 秒读取一次 ${deepseek.analysisInterval || '5m'} 扫描快照；Top 8 机会流是输入之一，不是逐条跟单。停止只停新订单，不会自动平仓。`
    : auto.enabled
      ? `自动交易已解锁。每轮把 Top 8 机会流 + 全部标的 + 持仓/账户交给 DeepSeek，再由风控执行；分析快照 ${deepseek.analysisInterval || '5m'}。`
      : (auto.blockedReason || '自动交易未解锁。手动分析仍可查看 AI 判断。');

  const toggle = $('#autoToggle');
  toggle.disabled = !auto.running && !auto.enabled;
  toggle.classList.toggle('running', Boolean(auto.running));
  toggle.classList.toggle('live', Boolean(auto.live));
  toggle.textContent = auto.running ? '停止自动交易' : '启动自动交易';
  $('#autoRunOnce').disabled = !auto.running || autoState.busy;
  $('#autoSync').disabled = autoState.busy || !autoState.status?.futures?.configured;
  $('#autoRefresh').disabled = autoState.busy || !autoState.status?.futures?.configured;
  const openAutoPositions = (auto.positions || []).filter((position) => position.status === 'open').length;
  $('#autoPanic').disabled = !autoState.status?.futures?.configured || (!auto.running && openAutoPositions === 0);
  $('#autoAnalyze').disabled = !deepseek.configured || autoState.analyzing;
  $('#autoAnalyze').querySelector('span').textContent = autoState.analyzing ? '分析中…' : '立即分析';

  renderAIDecision(deepseek.configured ? (auto.latestDecision || null) : null);
  renderAIPositions(status);
  renderAILogs(auto.logs || []);
}

async function loadAIStatus({ force = false, quiet = true } = {}) {
  if (autoState.loading) return autoState.loadPromise;
  autoState.loading = true;
  autoState.loadPromise = (async () => {
    try {
      const response = await fetch(`/api/ai/status${force ? '?force=1' : ''}`, { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`);
      autoState.status = payload;
      renderAIStatus();
      syncConfiguredInterval(payload);
      return payload;
    } catch (error) {
      setAutoHeader(autoState.status);
      if (!quiet) {
        showToast(`AI 状态读取失败：${error.message}`);
        $('#autoNotice').className = 'auto-notice danger';
        $('#autoNotice').innerHTML = `${icon('alert')}<span>${escapeHTML(error.message)}</span>`;
      }
      return autoState.status;
    } finally {
      autoState.loading = false;
      autoState.loadPromise = null;
    }
  })();
  return autoState.loadPromise;
}

async function analyzeAI() {
  if (autoState.analyzing) return;
  const button = $('#autoAnalyze');
  autoState.analyzing = true;
  button.disabled = true;
  button.querySelector('span').textContent = '分析中…';
  try {
    const result = await apiPost('/api/ai/analyze', {});
    if (autoState.status?.auto) autoState.status.auto.latestDecision = result.decision;
    renderAIDecision(result.decision);
    appendLog('SYS', `DeepSeek 完成分析 · ${result.decision.risk_level?.toUpperCase() || '—'} · ${result.decision.actions?.length || 0} 个建议。`);
    showToast('DeepSeek 分析完成；手动分析不会下单');
    await loadAIStatus({ force: true, quiet: true });
  } catch (error) {
    showToast(`DeepSeek 分析失败：${error.message}`);
    appendLog('RISK', `DeepSeek 分析失败 · ${error.message}`);
    $('#autoNotice').className = 'auto-notice danger';
    $('#autoNotice').innerHTML = `${icon('alert')}<span>${escapeHTML(error.message)}</span>`;
  } finally {
    autoState.analyzing = false;
    button.disabled = !autoState.status?.deepseek?.configured;
    button.querySelector('span').textContent = '立即分析';
    renderAIStatus();
  }
}

async function toggleAutopilot() {
  if (autoState.busy) return;
  const auto = autoState.status?.auto;
  if (!auto) return;
  if (!auto.running) {
    if (!auto.enabled) {
      showToast(auto.blockedReason || '自动交易未解锁');
      return;
    }
    const deepseek = autoState.status.deepseek || {};
    const accepted = await askConfirm({
      title: '启动 DeepSeek 自动交易',
      body: `将每 ${auto.intervalSec} 秒调用 DeepSeek，并在通过服务端风控后自动开/平仓。单笔保证金上限 ${auto.limits.maxMargin} USDT、杠杆 ${auto.limits.maxLeverage}x、每轮最多执行 2 个动作、每日最多 ${auto.maxTradesPerDay} 仓。${auto.live ? '当前为实盘，所有订单使用真实资金。' : '当前为测试网，不涉及真实资金。'}`,
      accept: auto.live ? '确认启动实盘 AUTOPILOT' : '确认启动测试网 AUTOPILOT'
    });
    if (!accepted) return;
    autoState.busy = true;
    try {
      const result = await apiPost('/api/auto/start', { confirmation: 'START_AUTOPILOT' });
      autoState.status = result;
      renderAIStatus();
      appendLog('SYS', `AUTOPILOT 已启动 · ${deepseek.model} · 每 ${auto.intervalSec}s 分析 · ${auto.live ? 'LIVE' : 'TESTNET'}`);
      showToast('AUTOPILOT 已启动');
      await loadAIStatus({ force: true, quiet: true });
    } catch (error) {
      showToast(`启动失败：${error.message}`);
      appendLog('RISK', `AUTOPILOT 启动失败 · ${error.message}`);
    } finally {
      autoState.busy = false;
      renderAIStatus();
    }
    return;
  }

  const accepted = await askConfirm({
    title: '停止 AUTOPILOT',
    body: '停止后不会再有新的自动开仓；已有自动仓位会继续由保护引擎管理移动止损与分批止盈，并且不会被自动平仓。请自行核对并在需要时手动平仓。',
    accept: '停止自动交易'
  });
  if (!accepted) return;
  autoState.busy = true;
  try {
    const result = await apiPost('/api/auto/stop', { confirmation: 'STOP_AUTOPILOT' });
    autoState.status = result;
    renderAIStatus();
    appendLog('SYS', 'AUTOPILOT 已停止；已有自动仓位继续保护。');
    showToast('AUTOPILOT 已停止，已有自动仓位继续保护');
    await loadAIStatus({ force: true, quiet: true });
  } catch (error) {
    showToast(`停止失败：${error.message}`);
  } finally {
    autoState.busy = false;
    renderAIStatus();
  }
}

async function runAutopilotOnce() {
  if (autoState.busy) return;
  const auto = autoState.status?.auto;
  if (!auto?.running) return showToast('请先启动 AUTOPILOT');
  const accepted = await askConfirm({
    title: '立即执行一轮自动交易',
    body: `立即调用 ${autoState.status.deepseek.model} 重新分析，并允许服务端在本轮自动开/平仓。可能产生 DeepSeek API 费用。`,
    accept: '执行一轮'
  });
  if (!accepted) return;
  autoState.busy = true;
  try {
    const result = await apiPost('/api/auto/run', { confirmation: 'RUN_AUTOPILOT_CYCLE' });
    showToast(`本轮完成：执行 ${result.executed?.length || 0} 个动作`);
    appendLog('SYS', `AUTOPILOT 手动执行一轮 · 执行 ${result.executed?.length || 0} 个动作`);
    await loadAIStatus({ force: true, quiet: true });
  } catch (error) {
    showToast(`执行失败：${error.message}`);
    appendLog('RISK', `AUTOPILOT 单轮执行失败 · ${error.message}`);
  } finally {
    autoState.busy = false;
    renderAIStatus();
  }
}

async function refreshExchangeState() {
  if (autoState.busy) {
    showToast('正在执行其他操作，请稍后再试');
    return;
  }
  autoState.busy = true;
  renderAIStatus();
  try {
    const status = await apiPost('/api/auto/refresh', { confirmation: 'REFRESH_EXCHANGE_STATE' });
    autoState.status = status;
    renderAIStatus();
    showToast('交易所持仓与挂单已刷新');
  } catch (error) {
    showToast(`刷新失败：${error.message}`);
  } finally {
    autoState.busy = false;
    renderAIStatus();
  }
}

async function syncAutoPositions() {
  if (autoState.busy) {
    showToast('正在执行其他操作，请稍后再试');
    return;
  }
  const accepted = await askConfirm({
    title: '同步账户持仓到自动仓位',
    body: '将把当前账户中尚未被跟踪的持仓标记为 NEXUS 自动管理。同步后 AUTOPILOT 可能在后续轮次自动平仓这些仓位。只应在确认这些仓位由你本人开立、并希望交给自动系统管理时执行。'
  });
  if (!accepted) return;
  autoState.busy = true;
  renderAIStatus();
  try {
    const result = await apiPost('/api/auto/sync', { confirmation: 'SYNC_AUTO_POSITIONS' });
    showToast(result.count ? `已同步 ${result.count} 个账户持仓` : '没有需要同步的持仓');
    await loadAIStatus({ force: true, quiet: true });
  } catch (error) {
    showToast(`同步失败：${error.message}`);
  } finally {
    autoState.busy = false;
    renderAIStatus();
  }
}

async function panicAutopilot() {
  const auto = autoState.status?.auto;
  if (!auto) return;
  const accepted = await askConfirm({
    title: '紧急停止并平仓',
    body: '将立即停止 AUTOPILOT，并仅对 NEXUS 自动开立的仓位发送 reduceOnly 市价平仓；手动仓位不会被触碰。该操作不可撤销，可能产生滑点。',
    accept: '紧急停止并平仓'
  });
  if (!accepted) return;
  autoState.busy = true;
  try {
    const result = await apiPost('/api/auto/panic', { confirmation: 'STOP_AND_CLOSE_AUTOPILOT' });
    const closedCount = result.closed?.length || 0;
    const errorCount = result.errors?.length || 0;
    showToast(`已停止 AUTOPILOT · 平仓 ${closedCount} 个${errorCount ? ` · ${errorCount} 个失败` : ''}`);
    appendLog('RISK', `紧急停止并平仓 · 成功 ${closedCount} · 失败 ${errorCount} · 剩余自动仓位 ${result.remainingOpen}`);
    if (errorCount) {
      $('#autoNotice').className = 'auto-notice danger';
      $('#autoNotice').innerHTML = `${icon('alert')}<span>紧急平仓有 ${errorCount} 个失败，请立即到交易所手动核对。</span>`;
    }
    await loadAIStatus({ force: true, quiet: true });
  } catch (error) {
    showToast(`紧急停止失败：${error.message}`);
    appendLog('RISK', `紧急停止失败 · ${error.message}`);
  } finally {
    autoState.busy = false;
    renderAIStatus();
  }
}

function scheduleAIPoll() {
  clearTimeout(autoState.pollTimer);
  if (!autoState.open) return;
  autoState.pollTimer = setTimeout(async () => {
    if (!autoState.open) return;
    await loadAIStatus({ force: true, quiet: true });
    scheduleAIPoll();
  }, 5000);
}

async function openAutoSheet() {
  const sheet = $('#autoSheet');
  const backdrop = $('#autoBackdrop');
  if (tradeState.open) closeTradeSheet();
  if (!autoState.open) {
    autoState.open = true;
    sheet.hidden = false;
    backdrop.hidden = false;
    requestAnimationFrame(() => {
      sheet.classList.add('open');
      backdrop.classList.add('open');
    });
    sheet.setAttribute('aria-hidden', 'false');
    document.body.classList.add('auto-open');
  }
  await loadAIStatus({ force: true, quiet: false });
  scheduleAIPoll();
}

function closeAutoSheet() {
  const sheet = $('#autoSheet');
  const backdrop = $('#autoBackdrop');
  autoState.open = false;
  clearTimeout(autoState.pollTimer);
  autoState.pollTimer = null;
  sheet.classList.remove('open');
  backdrop.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('auto-open');
  setTimeout(() => {
    if (!autoState.open) {
      sheet.hidden = true;
      backdrop.hidden = true;
    }
  }, 340);
  $('#autoTrigger').focus();
}

function bindAIEvents() {
  $('#autoTrigger').addEventListener('click', openAutoSheet);
  $('#autoClose').addEventListener('click', closeAutoSheet);
  $('#autoBackdrop').addEventListener('click', closeAutoSheet);
  $('#autoAnalyze').addEventListener('click', analyzeAI);
  $('#autoToggle').addEventListener('click', toggleAutopilot);
  $('#autoRunOnce').addEventListener('click', runAutopilotOnce);
  $('#autoSync').addEventListener('click', syncAutoPositions);
  $('#autoRefresh').addEventListener('click', refreshExchangeState);
  $('#autoPanic').addEventListener('click', panicAutopilot);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && autoState.open) loadAIStatus({ force: true, quiet: true });
  });
}

async function initAI() {
  await loadAIStatus({ quiet: true });
}

function bindTradeEvents() {
  $('#tradeTrigger').addEventListener('click', () => openTradeSheet());
  $('#factorTradeButton').addEventListener('click', () => {
    const signal = selectedSignal();
    if (!signal) return showToast('当前没有可带入的信号');
    openTradeSheet(signal);
  });
  $('#tradeClose').addEventListener('click', closeTradeSheet);
  $('#tradeBackdrop').addEventListener('click', closeTradeSheet);

  $('#tradeSide').addEventListener('click', (event) => {
    const button = event.target.closest('[data-side]');
    if (button) setTradeSide(button.dataset.side);
  });

  $('#tradeSymbol').addEventListener('change', () => {
    tradeState.previewSeq += 1;
    invalidateTradeTicket();
    updateTradeCalc();
  });
  for (const selector of ['#tradeMargin', '#tradeLeverage', '#tradeStop', '#tradeTp']) {
    $(selector).addEventListener('input', () => {
      tradeState.previewSeq += 1;
      invalidateTradeTicket();
      updateTradeCalc();
    });
  }
  $('#tradePreviewBtn').addEventListener('click', previewTradeOrder);
  $('#ticketAck').addEventListener('change', syncTicketConfirm);
  $('#ticketConfirm').addEventListener('click', confirmTradeOrder);

  $('#tradePositionList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-close-symbol]');
    if (button) closeTradePosition(button.dataset.closeSymbol, button.dataset.closeSide);
  });

  $('#confirmCancel').addEventListener('click', () => settleConfirm(false));
  $('#confirmAccept').addEventListener('click', () => settleConfirm(true));
  $('#confirmLayer').addEventListener('click', (event) => {
    if (event.target === $('#confirmLayer')) settleConfirm(false);
  });
}

async function initTrade() {
  await loadFuturesStatus({ quiet: true });
}

function bindEvents() {
  $('#intervalTabs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-interval]');
    if (button) setIntervalMode(button.dataset.interval);
  });

  $('#strategyList').addEventListener('click', (event) => {
    const card = event.target.closest('[data-strategy]');
    if (card) selectStrategy(card.dataset.strategy);
  });

  $('#strategyFlow').addEventListener('click', (event) => {
    const node = event.target.closest('[data-strategy]');
    if (node) selectStrategy(node.dataset.strategy);
  });

  $('#signalList').addEventListener('click', (event) => {
    const row = event.target.closest('[data-signal]');
    if (row) selectSignal(row.dataset.signal);
  });

  $('#signalTabs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter]');
    if (!button) return;
    state.filter = button.dataset.filter;
    $$('#signalTabs button').forEach((item) => item.classList.toggle('active', item === button));
    renderSignals();
  });

  $('#marketList').addEventListener('click', (event) => {
    const row = event.target.closest('[data-market]');
    if (!row || !state.snapshot) return;
    const symbol = row.dataset.market;
    const best = state.snapshot.signals.find((signal) => signal.symbol === symbol);
    if (best) {
      selectSignal(best.id);
      appendLog('SYS', `已定位 ${best.base} · ${best.strategyName} · ${best.score} 分。`);
      showToast(`已定位 ${best.base} / ${best.strategyName}`);
    } else {
      showToast(`${symbol.replace('USDT', '')} 暂无进入机会流的结构`);
    }
  });

  $('#scanButton').addEventListener('click', () => fetchSnapshot({ force: true }));
  $('#pauseButton').addEventListener('click', () => {
    setPaused(!state.paused);
    appendLog('SYS', state.paused ? '自动扫描已暂停。' : '自动扫描已恢复。');
  });

  $('#commandTrigger').addEventListener('click', () => {
    $('#commandInput').focus();
  });

  $('#commandForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('#commandInput');
    const value = input.value;
    input.value = '';
    await handleCommand(value);
  });

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      $('#commandInput').focus();
      $('#commandInput').select();
    }
    if (event.key === 'Escape') {
      if (tradeState.confirmResolve) {
        settleConfirm(false);
        return;
      }
      if (tradeState.open) {
        closeTradeSheet();
        return;
      }
      if (autoState.open) {
        closeAutoSheet();
        return;
      }
      if (document.activeElement === $('#commandInput')) $('#commandInput').blur();
    }
  });

  window.addEventListener('resize', () => {
    clearTimeout(bindEvents.resizeTimer);
    bindEvents.resizeTimer = setTimeout(() => {
      if (state.snapshot) drawSparks(state.snapshot.markets);
    }, 140);
  });
}

async function init() {
  bindEvents();
  bindTradeEvents();
  bindAIEvents();
  updateClock();
  setInterval(updateClock, 1000);
  const configuredInterval = await loadConfiguredInterval();
  if (configuredInterval && !state.intervalTouched) {
    state.interval = configuredInterval;
    activateIntervalTab(configuredInterval);
  }
  fetchSnapshot({ force: false });
  initTrade();
  initTradeSoundEvents();
  bindSettingsEvents();
  initAI();
}

// ---------------------------------------------------------------------------
// Trade sound notifications
// ---------------------------------------------------------------------------

const soundState = {
  muted: false,
  context: null,
  pending: null,
  source: null
};

try {
  soundState.muted = localStorage.getItem('nexus.soundMuted') === '1';
} catch {
  soundState.muted = false;
}

function updateSoundButton() {
  const button = $('#soundToggle');
  if (!button) return;
  button.classList.toggle('muted', soundState.muted);
  button.setAttribute('aria-pressed', soundState.muted ? 'false' : 'true');
  const label = soundState.muted ? '开平仓声音提示已关闭' : '开平仓声音提示已开启';
  button.title = label;
  button.setAttribute('aria-label', label);
  const checkbox = $('#settingsSound');
  if (checkbox) checkbox.checked = !soundState.muted;
}

function setSoundMuted(muted, { announce = true } = {}) {
  soundState.muted = Boolean(muted);
  try { localStorage.setItem('nexus.soundMuted', soundState.muted ? '1' : '0'); } catch {}
  updateSoundButton();
  if (!soundState.muted) {
    unlockAudio();
    playTradeSound('open');
  }
  if (announce) showToast(soundState.muted ? '开平仓声音提示已关闭' : '开平仓声音提示已开启');
}

function unlockAudio() {
  const context = ensureAudioContext();
  if (!context) return;
  if (context.state === 'suspended') {
    context.resume().then(() => {
      if (soundState.pending) {
        const pending = soundState.pending;
        soundState.pending = null;
        playTradeSound(pending);
      }
    }).catch(() => {});
  } else if (soundState.pending) {
    const pending = soundState.pending;
    soundState.pending = null;
    playTradeSound(pending);
  }
}

function ensureAudioContext() {
  if (soundState.context) return soundState.context;
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return null;
  try {
    soundState.context = new Context();
  } catch {
    return null;
  }
  return soundState.context;
}

function scheduleTone(context, frequency, at, duration, volume = 0.055) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, at);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(volume, at + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(at);
  oscillator.stop(at + duration + 0.03);
}

function playTradeSound(kind) {
  if (soundState.muted) return;
  const context = ensureAudioContext();
  if (!context) return;
  if (context.state === 'suspended') {
    soundState.pending = kind;
    context.resume().then(() => {
      if (!soundState.pending) return;
      const pending = soundState.pending;
      soundState.pending = null;
      playTradeSound(pending);
    }).catch(() => {});
    return;
  }
  const now = context.currentTime + 0.02;
  if (kind === 'open') {
    scheduleTone(context, 660, now, 0.16);
    scheduleTone(context, 990, now + 0.12, 0.22);
  } else {
    scheduleTone(context, 880, now, 0.16);
    scheduleTone(context, 587, now + 0.12, 0.22);
  }
}

function handleTradeSoundEvent(event) {
  if (!event || !['open', 'close'].includes(event.type)) return;
  playTradeSound(event.type);
  if (event.source === 'auto') {
    const label = event.type === 'open' ? '自动开仓' : '自动平仓';
    showToast(`${label}声音提示 · ${event.symbol} ${event.side || ''}`.trim());
  }
}

function initTradeSoundEvents() {
  updateSoundButton();
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio, { passive: true });

  const button = $('#soundToggle');
  if (button) {
    button.addEventListener('click', () => setSoundMuted(!soundState.muted));
  }

  if (!window.EventSource) return;
  try {
    soundState.source = new EventSource('/api/events');
    soundState.source.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data);
        handleTradeSoundEvent(payload);
        if (payload.type === 'auto_position_closed') {
          const reason = { stop_loss: '止损', take_profit: '止盈' }[payload.reason] || '交易所平仓';
          showToast(`自动仓位已关闭 · ${payload.symbol || ''} · ${reason}`);
        }
        if (payload.type === 'auto_partial_take_profit') {
          showToast(`交易所分批止盈已成交 · ${payload.symbol || ''}`);
        }
        if (['open', 'close', 'auto_position_closed', 'auto_partial_take_profit', 'auto_protection_cleaned'].includes(payload.type)) {
          refreshPositionPanels();
        }
      } catch {}
    };
    soundState.source.onerror = () => {
      // EventSource reconnects automatically; no user-facing error needed.
    };
  } catch {
    soundState.source = null;
  }
}

// An event can arrive while an older status request is in flight. Wait for
// that response before fetching so it cannot overwrite the post-fill state.
async function refreshPositionPanels() {
  if (autoState.open) {
    if (autoState.loading) await autoState.loadPromise;
    if (autoState.open) await loadAIStatus({ force: true });
  } else if (tradeState.open) {
    if (tradeState.statusLoading) await tradeState.statusPromise;
    if (tradeState.open) await loadFuturesStatus({ force: true });
  }
}



// ---------------------------------------------------------------------------
// Settings (.env)
// ---------------------------------------------------------------------------

const settingsState = {
  data: null,
  loading: false,
  saving: false,
  open: false
};

function setSettingsNotice(message, type = 'info') {
  const notice = $('#settingsNotice');
  if (!notice) return;
  notice.className = `settings-notice ${type}`;
  notice.innerHTML = `${icon(type === 'danger' ? 'alert' : 'shield')}<span>${escapeHTML(message)}</span>`;
}

function settingsSecretPlaceholder(configured, masked) {
  return configured ? `已配置 ${masked || ''} · 留空不修改` : '未配置，填入 Key';
}

function populateSettings(data) {
  settingsState.data = data;
  const futures = data.futures || {};
  const limits = futures.limits || {};
  const deepseek = data.deepseek || {};
  const auto = data.auto || {};
  const notify = data.notifications || {};
  const defaults = data.defaults || {};

  $('#settingsEnvPath').textContent = data.envFile || '.env';
  $('#settingsMode').value = futures.mode || 'testnet';
  $('#settingsAllowedSymbols').value = futures.allowedSymbols || defaults.allowedSymbols || '';
  $('#settingsTestnetKey').value = '';
  $('#settingsTestnetSecret').value = '';
  $('#settingsLiveKey').value = '';
  $('#settingsLiveSecret').value = '';
  $('#settingsTestnetKey').placeholder = settingsSecretPlaceholder(futures.testnetKeyConfigured, futures.testnetKeyMasked);
  $('#settingsTestnetSecret').placeholder = settingsSecretPlaceholder(futures.testnetSecretConfigured, '');
  $('#settingsLiveKey').placeholder = settingsSecretPlaceholder(futures.liveKeyConfigured, futures.liveKeyMasked);
  $('#settingsLiveSecret').placeholder = settingsSecretPlaceholder(futures.liveSecretConfigured, '');
  $('#settingsLiveAck').checked = Boolean(futures.liveAck);
  $('#settingsMaxNotional').value = limits.maxNotional ?? defaults.maxNotional;
  $('#settingsMaxLeverage').value = limits.maxLeverage ?? defaults.maxLeverage;
  $('#settingsMaxMargin').value = limits.maxMargin ?? defaults.maxMargin;
  $('#settingsMaxRisk').value = limits.maxRisk ?? defaults.maxRisk;
  $('#settingsMaxDailyLoss').value = limits.maxDailyLoss ?? defaults.maxDailyLoss;
  $('#settingsMaxOpenPositions').value = limits.maxOpenPositions ?? defaults.maxOpenPositions;
  $('#settingsMaxStopDistancePct').value = limits.maxStopDistancePct ?? defaults.maxStopDistancePct;
  $('#settingsDeepseekKey').value = '';
  $('#settingsDeepseekKey').placeholder = settingsSecretPlaceholder(deepseek.configured, deepseek.keyMasked);
  $('#settingsDeepseekModel').value = deepseek.model || defaults.deepseekModel;
  $('#settingsAutoEnabled').checked = Boolean(auto.enabled);
  $('#settingsAutoAck').checked = Boolean(auto.ack);
  $('#settingsAutoInterval').value = auto.intervalSec ?? defaults.autoIntervalSec;
  $('#settingsAnalysisInterval').value = auto.analysisInterval || defaults.analysisInterval;
  $('#settingsAutoMaxMargin').value = auto.maxMargin ?? defaults.autoMaxMargin;
  $('#settingsAutoMaxLeverage').value = auto.maxLeverage ?? defaults.autoMaxLeverage;
  $('#settingsAutoMinConfidence').value = auto.minConfidence ?? defaults.autoMinConfidence;
  $('#settingsAutoMaxTrades').value = auto.maxTradesPerDay ?? defaults.autoMaxTradesPerDay;
  $('#settingsAdjustProtection').checked = auto.adjustProtection !== false;
  $('#settingsAdjustManualProtection').checked = auto.adjustManualProtection === true;
  $('#settingsAutoStartOnBoot').checked = auto.autoStartOnBoot === true;
  $('#settingsHeartbeatUrl').value = '';
  $('#settingsHeartbeatUrl').placeholder = notify.heartbeatConfigured ? '已配置 · 留空保持不变' : '未配置';
  $('#settingsHeartbeatMethod').value = notify.heartbeatMethod || defaults.heartbeatMethod;
  $('#settingsHeartbeatInterval').value = notify.heartbeatIntervalSec ?? defaults.heartbeatIntervalSec;
  $('#settingsWebhookUrl').value = '';
  $('#settingsWebhookUrl').placeholder = notify.webhookConfigured ? '已配置 · 留空保持不变' : '未配置';
  $('#settingsWebhookFormat').value = notify.webhookFormat || defaults.webhookFormat;
  $('#settingsRemoteToken').value = '';
  $('#settingsRemoteToken').placeholder = notify.remoteTokenConfigured ? '已配置 · 留空保持不变' : '至少 16 位';

  $('#settingsFuturesStatus').textContent = `${String(futures.mode || 'testnet').toUpperCase()} · ${futures.configured ? 'READY' : 'BLOCKED'}`;
  $('#settingsDeepseekStatus').textContent = deepseek.configured ? 'KEY READY' : 'NO KEY';
  $('#settingsKeyStatus').textContent = `TESTNET ${futures.testnetKeyConfigured ? 'KEY ✓' : 'NO KEY'} · LIVE ${futures.liveKeyConfigured ? 'KEY ✓' : 'NO KEY'}`;
  setSettingsNotice('修改会写入服务端 .env，重启 NEXUS 后生效。API Key / Secret 不会读回浏览器。');
  $('#settingsError').hidden = true;
  $('#settingsSound').checked = !soundState.muted;
}

function fillSettingsDefaults() {
  const defaults = settingsState.data?.defaults || {};
  $('#settingsMode').value = 'testnet';
  $('#settingsAllowedSymbols').value = defaults.allowedSymbols || '';
  $('#settingsTestnetKey').value = '';
  $('#settingsTestnetSecret').value = '';
  $('#settingsLiveKey').value = '';
  $('#settingsLiveSecret').value = '';
  $('#settingsLiveAck').checked = false;
  $('#settingsMaxNotional').value = defaults.maxNotional ?? 100;
  $('#settingsMaxLeverage').value = defaults.maxLeverage ?? 5;
  $('#settingsMaxMargin').value = defaults.maxMargin ?? 50;
  $('#settingsMaxRisk').value = defaults.maxRisk ?? 10;
  $('#settingsMaxDailyLoss').value = defaults.maxDailyLoss ?? 20;
  $('#settingsMaxOpenPositions').value = defaults.maxOpenPositions ?? 2;
  $('#settingsMaxStopDistancePct').value = defaults.maxStopDistancePct ?? 8;
  $('#settingsDeepseekKey').value = '';
  $('#settingsDeepseekModel').value = defaults.deepseekModel || 'deepseek-chat';
  $('#settingsAutoEnabled').checked = false;
  $('#settingsAutoAck').checked = false;
  $('#settingsAutoInterval').value = defaults.autoIntervalSec ?? 300;
  $('#settingsAnalysisInterval').value = defaults.analysisInterval || '5m';
  $('#settingsAutoMaxMargin').value = defaults.autoMaxMargin ?? 20;
  $('#settingsAutoMaxLeverage').value = defaults.autoMaxLeverage ?? 3;
  $('#settingsAutoMinConfidence').value = defaults.autoMinConfidence ?? 75;
  $('#settingsAutoMaxTrades').value = defaults.autoMaxTradesPerDay ?? 4;
  $('#settingsAdjustProtection').checked = defaults.adjustProtection !== false;
  $('#settingsAdjustManualProtection').checked = defaults.adjustManualProtection === true;
  $('#settingsAutoStartOnBoot').checked = defaults.autoStartOnBoot === true;
  $('#settingsHeartbeatUrl').value = '';
  $('#settingsHeartbeatMethod').value = defaults.heartbeatMethod || 'POST';
  $('#settingsHeartbeatInterval').value = defaults.heartbeatIntervalSec ?? 60;
  $('#settingsWebhookUrl').value = '';
  $('#settingsWebhookFormat').value = defaults.webhookFormat || 'generic';
  $('#settingsRemoteToken').value = '';
  $('#settingsSound').checked = !soundState.muted;
  setSettingsNotice('已填入默认值，尚未保存。API Key / Secret 不会被默认值覆盖。');
}

function numberValue(id) {
  const value = Number($(id).value);
  return Number.isFinite(value) ? value : 0;
}

function collectSettings() {
  return {
    mode: $('#settingsMode').value,
    allowedSymbols: $('#settingsAllowedSymbols').value,
    maxNotional: numberValue('#settingsMaxNotional'),
    maxLeverage: numberValue('#settingsMaxLeverage'),
    maxMargin: numberValue('#settingsMaxMargin'),
    maxRisk: numberValue('#settingsMaxRisk'),
    maxDailyLoss: numberValue('#settingsMaxDailyLoss'),
    maxOpenPositions: numberValue('#settingsMaxOpenPositions'),
    maxStopDistancePct: numberValue('#settingsMaxStopDistancePct'),
    testnetKey: $('#settingsTestnetKey').value.trim(),
    testnetSecret: $('#settingsTestnetSecret').value.trim(),
    liveKey: $('#settingsLiveKey').value.trim(),
    liveSecret: $('#settingsLiveSecret').value.trim(),
    liveAck: $('#settingsLiveAck').checked,
    deepseekKey: $('#settingsDeepseekKey').value.trim(),
    deepseekModel: $('#settingsDeepseekModel').value.trim(),
    autoEnabled: $('#settingsAutoEnabled').checked,
    autoAck: $('#settingsAutoAck').checked,
    autoIntervalSec: numberValue('#settingsAutoInterval'),
    analysisInterval: $('#settingsAnalysisInterval').value,
    autoMaxMargin: numberValue('#settingsAutoMaxMargin'),
    autoMaxLeverage: numberValue('#settingsAutoMaxLeverage'),
    autoMinConfidence: numberValue('#settingsAutoMinConfidence'),
    autoMaxTradesPerDay: numberValue('#settingsAutoMaxTrades'),
    adjustProtection: $('#settingsAdjustProtection').checked,
    adjustManualProtection: $('#settingsAdjustManualProtection').checked,
    autoStartOnBoot: $('#settingsAutoStartOnBoot').checked,
    heartbeatUrl: $('#settingsHeartbeatUrl').value.trim(),
    heartbeatMethod: $('#settingsHeartbeatMethod').value,
    heartbeatIntervalSec: numberValue('#settingsHeartbeatInterval'),
    webhookUrl: $('#settingsWebhookUrl').value.trim(),
    webhookFormat: $('#settingsWebhookFormat').value,
    remoteToken: $('#settingsRemoteToken').value.trim()
  };
}

async function openSettings() {
  const sheet = $('#settingsSheet');
  const backdrop = $('#settingsBackdrop');
  if (!sheet || settingsState.loading) return;
  settingsState.open = true;
  sheet.hidden = false;
  backdrop.hidden = false;
  requestAnimationFrame(() => {
    sheet.classList.add('open');
    backdrop.classList.add('open');
  });
  sheet.setAttribute('aria-hidden', 'false');
  document.body.classList.add('settings-open');
  settingsState.loading = true;
  setSettingsNotice('正在读取 .env 配置…');
  $('#settingsError').hidden = true;
  try {
    const response = await fetch('/api/settings', { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${response.status}`);
    populateSettings(payload);
  } catch (error) {
    setSettingsNotice(`读取设置失败：${error.message}`, 'danger');
    $('#settingsError').textContent = error.message;
    $('#settingsError').hidden = false;
  } finally {
    settingsState.loading = false;
  }
}

function closeSettings() {
  const sheet = $('#settingsSheet');
  const backdrop = $('#settingsBackdrop');
  if (!sheet) return;
  settingsState.open = false;
  sheet.classList.remove('open');
  backdrop.classList.remove('open');
  sheet.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('settings-open');
  setTimeout(() => {
    if (!settingsState.open) {
      sheet.hidden = true;
      backdrop.hidden = true;
    }
  }, 200);
  for (const id of ['#settingsTestnetKey', '#settingsTestnetSecret', '#settingsLiveKey', '#settingsLiveSecret', '#settingsDeepseekKey', '#settingsRemoteToken']) {
    const input = $(id);
    if (input) input.value = '';
  }
}

async function saveSettingsForm() {
  if (settingsState.saving) return;
  const button = $('#settingsSave');
  const errorEl = $('#settingsError');
  settingsState.saving = true;
  button.disabled = true;
  button.textContent = '保存中…';
  errorEl.hidden = true;
  try {
    const result = await apiPost('/api/settings', collectSettings());
    setSettingsNotice(result.message || '设置已保存。重启 NEXUS 后生效。');
    showToast('设置已保存，重启后生效');
    // Re-read masked status, but keep the user's current form values.
    const response = await fetch('/api/settings', { cache: 'no-store' });
    if (response.ok) {
      const payload = await response.json();
      if (payload.ok !== false) {
        settingsState.data = payload;
        $('#settingsKeyStatus').textContent = `TESTNET ${payload.futures.testnetKeyConfigured ? 'KEY ✓' : 'NO KEY'} · LIVE ${payload.futures.liveKeyConfigured ? 'KEY ✓' : 'NO KEY'}`;
      }
    }
  } catch (error) {
    errorEl.textContent = error.message;
    errorEl.hidden = false;
    setSettingsNotice(`保存失败：${error.message}`, 'danger');
  } finally {
    settingsState.saving = false;
    button.disabled = false;
    button.textContent = '保存设置';
  }
}

function bindSettingsEvents() {
  const trigger = $('#settingsTrigger');
  if (trigger) trigger.addEventListener('click', openSettings);
  const close = $('#settingsClose');
  if (close) close.addEventListener('click', closeSettings);
  const backdrop = $('#settingsBackdrop');
  if (backdrop) backdrop.addEventListener('click', closeSettings);
  const save = $('#settingsSave');
  if (save) save.addEventListener('click', saveSettingsForm);
  const reset = $('#settingsReset');
  if (reset) reset.addEventListener('click', fillSettingsDefaults);
  const sound = $('#settingsSound');
  if (sound) sound.addEventListener('change', () => setSoundMuted(!sound.checked, { announce: false }));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && settingsState.open) closeSettings();
  });
}


init();
