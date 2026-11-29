(() => {
  'use strict';

  const nativeFetch = window.fetch.bind(window);
  const API_BASE = String(window.NEXUS_API_BASE || '').replace(/\/+$/, '');
  const CROSS_ORIGIN = API_BASE !== '';
  const TOKEN_KEY = 'nexus.client.token';
  const layer = document.getElementById('authLayer');
  const form = document.getElementById('authForm');
  const input = document.getElementById('authToken');
  const submit = document.getElementById('authSubmit');
  const local = document.getElementById('authLocal');
  const error = document.getElementById('authError');
  let token = CROSS_ORIGIN ? (sessionStorage.getItem(TOKEN_KEY) || '') : '';
  let starting = false;
  let authRequired = true;

  function apiURL(path) {
    if (!CROSS_ORIGIN || !path.startsWith('/') || path.startsWith('//')) return path;
    return `${API_BASE}${path}`;
  }

  function showError(message) {
    if (!error) return;
    error.hidden = !message;
    error.textContent = message || '';
  }

  function showGate(required, message = '') {
    document.body.classList.add('auth-locked');
    if (layer) layer.hidden = false;
    if (local) local.hidden = required || CROSS_ORIGIN;
    showError(message);
    setTimeout(() => input?.focus(), 80);
  }

  function hideGate() {
    document.body.classList.remove('auth-locked');
    if (layer) layer.hidden = true;
  }

  async function readSession() {
    const response = await nativeFetch(apiURL('/api/client/session'), {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function checkBearerToken(candidate) {
    const response = await nativeFetch(apiURL('/api/ai/status'), {
      cache: 'no-store',
      headers: { Accept: 'application/json', Authorization: `Bearer ${candidate}` }
    });
    if (response.status === 401) throw new Error('管理令牌无效');
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || `HTTP ${response.status}`);
    }
  }

  async function login(tokenValue) {
    submit.disabled = true;
    showError('');
    try {
      if (CROSS_ORIGIN) {
        await checkBearerToken(tokenValue);
        token = tokenValue;
        sessionStorage.setItem(TOKEN_KEY, token);
      } else {
        const response = await nativeFetch(apiURL('/api/client/login'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ token: tokenValue })
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.ok === false) {
          throw new Error(payload.error || '管理令牌无效');
        }
      }
      authRequired = true;
      hideGate();
      startApp();
    } catch (err) {
      showError(err.message || '连接失败');
      input?.select();
    } finally {
      submit.disabled = false;
    }
  }

  function injectSessionButton() {
    if (document.getElementById('authSessionButton')) return;
    const actions = document.querySelector('.titlebar-actions');
    const avatar = actions?.querySelector('.operator-avatar');
    if (!actions) return;
    const button = document.createElement('button');
    button.className = 'icon-button';
    button.id = 'authSessionButton';
    button.type = 'button';
    button.title = '管理令牌 / 退出会话';
    button.setAttribute('aria-label', '管理令牌 / 退出会话');
    button.innerHTML = '<svg class="icon"><use href="#i-lock"></use></svg>';
    button.addEventListener('click', async () => {
      if (!window.confirm('退出当前管理会话？')) return;
      if (CROSS_ORIGIN) {
        sessionStorage.removeItem(TOKEN_KEY);
        token = '';
      } else {
        await nativeFetch(apiURL('/api/client/logout'), { method: 'POST' }).catch(() => {});
      }
      window.location.reload();
    });
    actions.insertBefore(button, avatar || actions.lastElementChild);
  }

  function installBearerFetch() {
    window.fetch = async (input, init = {}) => {
      const raw = typeof input === 'string' ? input : input.url;
      const target = apiURL(raw);
      const headers = new Headers(init.headers || (typeof input === 'string' ? undefined : input.headers));
      if (CROSS_ORIGIN && token && raw.startsWith('/api/')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      const response = await nativeFetch(target, { ...init, headers });
      if (response.status === 401 && raw.startsWith('/api/')) {
        window.location.reload();
      }
      return response;
    };
  }

  function installSameOriginFetch() {
    window.fetch = async (...args) => {
      const response = await nativeFetch(...args);
      if (response.status === 401 && !String(args[0]).includes('/api/client/')) {
        window.location.reload();
      }
      return response;
    };
  }

  // EventSource cannot set an Authorization header. For a separately hosted
  // client, use a small fetch-based SSE reader that supports Bearer auth.
  function installBearerEventSource() {
    class BearerEventSource {
      constructor(url) {
        this.url = apiURL(url);
        this.readyState = 0;
        this.closed = false;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.retryTimer = null;
        this.controller = null;
        this.connect();
      }
      addEventListener(type, handler) {
        if (type === 'open') this.onopen = handler;
        if (type === 'message') this.onmessage = handler;
        if (type === 'error') this.onerror = handler;
      }
      close() {
        this.closed = true;
        this.readyState = 2;
        if (this.controller) this.controller.abort();
        clearTimeout(this.retryTimer);
      }
      async connect() {
        if (this.closed) return;
        this.controller = new AbortController();
        this.readyState = 0;
        try {
          const response = await nativeFetch(this.url, {
            headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
            signal: this.controller.signal
          });
          if (response.status === 401) {
            window.location.reload();
            return;
          }
          if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
          this.readyState = 1;
          if (this.onopen) this.onopen(new Event('open'));
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let split;
            while ((split = buffer.indexOf('\n\n')) >= 0) {
              const chunk = buffer.slice(0, split);
              buffer = buffer.slice(split + 2);
              const data = [];
              for (const line of chunk.split('\n')) {
                if (line.startsWith('data:')) data.push(line.slice(5).trim());
              }
              if (data.length && this.onmessage) this.onmessage({ data: data.join('\n') });
            }
          }
        } catch (err) {
          if (this.closed || this.controller?.signal.aborted) return;
          this.readyState = 0;
          if (this.onerror) this.onerror(new Event('error'));
        } finally {
          if (!this.closed) {
            this.readyState = 0;
            this.retryTimer = setTimeout(() => this.connect(), 5000);
          }
        }
      }
    }
    window.EventSource = BearerEventSource;
  }

  function startApp() {
    if (starting) return;
    starting = true;
    if (authRequired || CROSS_ORIGIN) injectSessionButton();
    if (CROSS_ORIGIN) {
      installBearerFetch();
      installBearerEventSource();
    } else {
      installSameOriginFetch();
    }
    const script = document.createElement('script');
    script.src = './app.js';
    script.defer = true;
    script.onerror = () => showGate(true, '客户端脚本加载失败，请刷新页面。');
    document.body.appendChild(script);
  }

  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    login(input?.value.trim() || '');
  });
  local?.addEventListener('click', () => login(''));

  if (CROSS_ORIGIN) {
    const hint = document.querySelector('.auth-hint');
    if (hint) hint.textContent = `跨域连接 ${API_BASE}。令牌保存在当前浏览器会话（sessionStorage），不使用第三方 Cookie。`;
    if (local) local.hidden = true;
    if (token) {
      checkBearerToken(token)
        .then(() => {
          authRequired = true;
          hideGate();
          startApp();
        })
        .catch(() => {
          sessionStorage.removeItem(TOKEN_KEY);
          token = '';
          showGate(true);
        });
    } else {
      showGate(true);
    }
    return;
  }

  readSession()
    .then((session) => {
      authRequired = Boolean(session.authRequired);
      if (session.authenticated) {
        hideGate();
        startApp();
        return;
      }
      showGate(authRequired);
    })
    .catch((err) => {
      showGate(true, `无法连接 NEXUS 服务：${err.message}`);
    });
})();
