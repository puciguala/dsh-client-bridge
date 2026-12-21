window.__ModuleLoader__.load({
  id: '@local/dsh-client-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PREFIX = '/_dsh-bridge';

    function params() {
      const query = new URLSearchParams(window.location.search);
      return {
        clientId: query.get('dshClientId') || window.__DSH_CLIENT_ID__ || '',
        clientName: query.get('dshClientName') || window.__DSH_CLIENT_NAME__ || '',
        mode: query.get('dshClientMode') || window.__DSH_CLIENT_MODE__ || 'host',
        platform: query.get('dshClientPlatform') || 'web',
        appVersion: query.get('dshClientVersion') || 'unknown',
      };
    }

    function activeSessionId() {
      if (window.__DSH_BRIDGE_ACTIVE_SESSION__) return window.__DSH_BRIDGE_ACTIVE_SESSION__;
      const match = window.location.pathname.match(/[0-9a-f]{8}-[0-9a-f-]{27,}/i);
      return match?.[0] || null;
    }

    function installPromptClaim(api, config) {
      const original = window.fetch.bind(window);
      const claim = async (payload) => {
        if (!payload?.requestId || !payload?.sessionId || !payload?.mode || !config.clientId) return;
        try {
          await original(`${PREFIX}/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: payload.sessionId, requestId: payload.requestId, clientId: config.clientId }) });
        } catch {}
      };
      window.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input?.url || '';
        if (!url.includes(PREFIX)) {
          let text = init.body;
          if (!text && input instanceof Request) { try { text = await input.clone().text(); } catch {} }
          if (typeof text === 'string' && text.length < 64 * 1024) {
            try { await claim(JSON.parse(text)); } catch {}
          }
        }
        return original(input, init);
      };
      return () => { window.fetch = original; };
    }

    function useBridgeState(config) {
      const [state, setState] = React.useState(null);
      const [error, setError] = React.useState('');
      React.useEffect(() => {
        let cancelled = false;
        const load = async () => {
          try {
            const suffix = config.clientId ? `?clientId=${encodeURIComponent(config.clientId)}` : '';
            const response = await fetch(`${PREFIX}/state${suffix}`, { cache: 'no-store' });
            const value = await response.json();
            if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
            if (!cancelled) { setState(value); setError(''); }
          } catch (cause) { if (!cancelled) setError(cause.message || String(cause)); }
        };
        load();
        const timer = setInterval(load, 5000);
        return () => { cancelled = true; clearInterval(timer); };
      }, [config.clientId]);
      return { state, error };
    }

    function button(label, onClick) {
      return h('button', { type: 'button', onClick, style: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, padding: '4px 8px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' } }, label);
    }

    function BridgePanel({ config }) {
      const { state, error } = useBridgeState(config);
      const [hostName, setHostName] = React.useState('');
      const [clientName, setClientName] = React.useState(config.clientName || '');
      const [delivery, setDelivery] = React.useState({ mode: 'ws', provider: 'bark', endpoint: '', token: '', bodyTemplate: '' });
      const [notice, setNotice] = React.useState(null);
      const initialized = React.useRef(false);
      React.useEffect(() => {
        if (!state || initialized.current) return;
        initialized.current = true;
        if (state.host?.hostName) setHostName(state.host.hostName);
        if (state.client?.clientName && !config.clientName) setClientName(state.client.clientName);
        if (state.client?.delivery) setDelivery((current) => ({ ...current, ...state.client.delivery, token: '' }));
      }, [state, config.clientName]);
      const loadError = error && h('p', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)' } }, error);
      if (!state) return loadError || h('p', { role: 'status' }, '正在读取桥接状态…');
      const post = async (path, payload, message) => {
        try {
          const response = await fetch(`${PREFIX}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
          const value = await response.json();
          if (!response.ok || value.ok === false) throw new Error(value.error || `HTTP ${response.status}`);
          setNotice({ message, error: false });
        } catch (cause) { setNotice({ message: cause.message || String(cause), error: true }); }
      };
      const saveHost = () => post('/host/name', { hostName }, 'Host 名称已保存');
      const saveClient = () => post(`/clients/${encodeURIComponent(config.clientId)}/name`, { clientName }, 'Client 名称已保存');
      const saveDelivery = () => post('/delivery', { clientId: config.clientId, delivery }, '通知配置已保存');
      const testDelivery = () => post('/test-notification', { clientId: config.clientId }, '测试通知已发送');
      const input = (value, onChange, type = 'text') => h('input', { value, type, onChange: (event) => onChange(event.target.value), style: { width: '100%', boxSizing: 'border-box', margin: '4px 0 8px', padding: 6, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 5 } });
      const row = (label, content) => h('label', { style: { display: 'block', fontSize: 12, marginTop: 8 } }, label, content);
      const clients = state?.clients || [];
      return h(React.Fragment, null,
        loadError,
        state?.host && h('div', { style: { fontSize: 12, marginTop: 8 } }, `Host: ${state.host.hostName} · ${state.host.hostId}`),
        config.mode !== 'client' && h('section', null,
          row('Host 名称', input(hostName, setHostName)),
          button('保存 Host 名称', saveHost),
          h('h4', null, 'Client 列表'),
          clients.map((client) => h('div', { key: client.clientId, style: { padding: 8, margin: '5px 0', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: 6 } }, `${client.clientName} · ${client.clientId.slice(0, 8)}`, h('br'), `状态：${client.lastSeen || '未连接'} · ${client.delivery?.mode || 'ws'}`)),
        ),
        config.mode === 'client' && h('section', null,
          row('Client 名称', input(clientName, setClientName)), button('保存 Client 名称', saveClient),
          row('投递模式', h('select', { value: delivery.mode || 'ws', onChange: (event) => setDelivery({ ...delivery, mode: event.target.value }), style: { width: '100%', padding: 6 } }, h('option', { value: 'ws' }, 'WebSocket'), h('option', { value: 'push' }, '外部推送'), h('option', { value: 'fallback' }, 'WS / 推送回退'))),
          row('Provider', h('select', { value: delivery.provider || 'bark', onChange: (event) => setDelivery({ ...delivery, provider: event.target.value }), style: { width: '100%', padding: 6 } }, h('option', { value: 'bark' }, 'Bark'), h('option', { value: 'webhook' }, '通用 Webhook'))),
          row('Endpoint（已保存：脱敏显示）', input(delivery.endpoint || '', (value) => setDelivery({ ...delivery, endpoint: value }))),
          row('Token / Key（只写入 Host）', input(delivery.token || '', (value) => setDelivery({ ...delivery, token: value }), 'password')),
          row('Webhook body 模板（可选）', input(delivery.bodyTemplate || '', (value) => setDelivery({ ...delivery, bodyTemplate: value }))),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 } }, button('保存配置', saveDelivery), button('发送测试通知', testDelivery)),
        ),
        notice && h('p', { role: notice.error ? 'alert' : 'status', style: { fontSize: 12, color: notice.error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)' } }, notice.message),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const config = params();
        const cleanupClaim = installPromptClaim(null, config);
        const cleanupPresence = (() => {
          if (!config.clientId) return () => {};
          const heartbeat = () => fetch(`${PREFIX}/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: config.clientId, foreground: document.visibilityState === 'visible', visible: document.visibilityState === 'visible', activeSessionId: activeSessionId(), updatedAt: new Date().toISOString() }) }).catch(() => {});
          heartbeat();
          const timer = setInterval(heartbeat, 5000);
          window.addEventListener('focus', heartbeat);
          window.addEventListener('blur', heartbeat);
          document.addEventListener('visibilitychange', heartbeat);
          return () => { clearInterval(timer); window.removeEventListener('focus', heartbeat); window.removeEventListener('blur', heartbeat); document.removeEventListener('visibilitychange', heartbeat); };
        })();
        const id = 'dsh-client-bridge';
        const disposeLocale = ctx.locale.register(id, { en: { title: 'Bridge management' }, zh: { title: '桥接管理' } });
        const t = ctx.locale.bind(id);
        const disposeSettings = ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id, order: 999, label: () => t('title') }, () =>
          h('section', { style: { overflowWrap: 'anywhere' } },
            h('h2', null, t('title')),
            h(BridgePanel, { config }),
          ),
        ));
        ctx.effect(() => () => { cleanupClaim(); cleanupPresence(); disposeSettings(); disposeLocale(); });
      },
    };
  },
});
