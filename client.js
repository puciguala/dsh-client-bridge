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

    function useBridgeState(config, open) {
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
            if (!cancelled) setState(value);
          } catch (cause) { if (!cancelled) setError(cause.message || String(cause)); }
        };
        load();
        if (!open) return () => { cancelled = true; };
        const timer = setInterval(load, 5000);
        return () => { cancelled = true; clearInterval(timer); };
      }, [config.clientId, open]);
      return { state, error, setState };
    }

    function button(label, onClick, disabled = false) {
      return h('button', { type: 'button', onClick, disabled, style: { border: '1px solid var(--dsw-alias-border, #cbd5e1)', borderRadius: 6, padding: '5px 9px', background: 'var(--dsw-alias-bg-elevated, #fff)', cursor: disabled ? 'default' : 'pointer' } }, label);
    }

    function BridgePanel({ config, open, onClose }) {
      const { state, error, setState } = useBridgeState(config, open);
      const [hostName, setHostName] = React.useState('');
      const [clientName, setClientName] = React.useState(config.clientName || '');
      const [delivery, setDelivery] = React.useState({ mode: 'ws', provider: 'bark', endpoint: '', token: '', bodyTemplate: '' });
      const [notice, setNotice] = React.useState('');
      React.useEffect(() => {
        if (state?.host?.hostName) setHostName(state.host.hostName);
        if (state?.client?.clientName && !clientName) setClientName(state.client.clientName);
        if (state?.client?.delivery) setDelivery((current) => ({ ...current, ...state.client.delivery, token: '' }));
      }, [state?.host?.hostName, state?.client?.clientName, state?.client?.delivery]);
      if (!open) return null;
      const post = async (path, payload) => {
        const response = await fetch(`${PREFIX}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        const value = await response.json();
        if (!response.ok || value.ok === false) throw new Error(value.error || `HTTP ${response.status}`);
        return value;
      };
      const saveHost = async () => { try { await post('/host/name', { hostName }); setNotice('Host 名称已保存'); } catch (cause) { setNotice(cause.message); } };
      const saveClient = async () => { try { await post(`/clients/${encodeURIComponent(config.clientId)}/name`, { clientName }); setNotice('Client 名称已保存'); } catch (cause) { setNotice(cause.message); } };
      const saveDelivery = async () => { try { await post('/delivery', { clientId: config.clientId, delivery }); setNotice('通知配置已保存'); } catch (cause) { setNotice(cause.message); } };
      const testDelivery = async () => { try { await post('/test-notification', { clientId: config.clientId }); setNotice('测试通知已发送'); } catch (cause) { setNotice(cause.message); } };
      const input = (value, onChange, type = 'text') => h('input', { value, type, onChange: (event) => onChange(event.target.value), style: { width: '100%', boxSizing: 'border-box', margin: '4px 0 8px', padding: 6, border: '1px solid var(--dsw-alias-border, #cbd5e1)', borderRadius: 5 } });
      const row = (label, content) => h('label', { style: { display: 'block', fontSize: 12, marginTop: 8 } }, label, content);
      const clients = state?.clients || [];
      return h('div', { role: 'dialog', 'aria-label': 'DSH client bridge', style: { position: 'fixed', zIndex: 10000, right: 16, bottom: 16, width: 360, maxHeight: '80vh', overflow: 'auto', padding: 16, color: 'var(--dsw-alias-text, #0f172a)', background: 'var(--dsw-alias-bg-elevated, #fff)', border: '1px solid var(--dsw-alias-border, #cbd5e1)', borderRadius: 10, boxShadow: '0 12px 40px rgb(15 23 42 / 20%)' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } }, h('strong', null, config.mode === 'client' ? 'DSH Client 面板' : 'DSH Host 面板'), button('关闭', onClose)),
        error && h('p', { style: { color: '#b91c1c' } }, error),
        state?.host && h('div', { style: { fontSize: 12, marginTop: 8 } }, `Host: ${state.host.hostName} · ${state.host.hostId}`),
        config.mode !== 'client' && h('section', null,
          row('Host 名称', input(hostName, setHostName)),
          button('保存 Host 名称', saveHost),
          h('h4', null, 'Client 列表'),
          clients.map((client) => h('div', { key: client.clientId, style: { padding: 8, margin: '5px 0', background: 'var(--dsw-alias-bg-subtle, #f8fafc)', borderRadius: 6 } }, `${client.clientName} · ${client.clientId.slice(0, 8)}`, h('br'), `状态：${client.lastSeen || '未连接'} · ${client.delivery?.mode || 'ws'}`)),
        ),
        config.mode === 'client' && h('section', null,
          row('Client 名称', input(clientName, setClientName)), button('保存 Client 名称', saveClient),
          row('投递模式', h('select', { value: delivery.mode || 'ws', onChange: (event) => setDelivery({ ...delivery, mode: event.target.value }), style: { width: '100%', padding: 6 } }, h('option', { value: 'ws' }, 'WebSocket'), h('option', { value: 'push' }, '外部推送'), h('option', { value: 'fallback' }, 'WS / 推送回退'))),
          row('Provider', h('select', { value: delivery.provider || 'bark', onChange: (event) => setDelivery({ ...delivery, provider: event.target.value }), style: { width: '100%', padding: 6 } }, h('option', { value: 'bark' }, 'Bark'), h('option', { value: 'webhook' }, '通用 Webhook'))),
          row('Endpoint（已保存：脱敏显示）', input(delivery.endpoint || '', (value) => setDelivery({ ...delivery, endpoint: value }))),
          row('Token / Key（只写入 Host）', input('', (value) => setDelivery({ ...delivery, token: value }), 'password')),
          row('Webhook body 模板（可选）', input(delivery.bodyTemplate || '', (value) => setDelivery({ ...delivery, bodyTemplate: value }))),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } }, button('保存配置', saveDelivery), button('发送测试通知', testDelivery)),
        ),
        notice && h('p', { style: { fontSize: 12, color: '#15803d' } }, notice),
      );
    }

    function Entry({ config }) {
      const [open, setOpen] = React.useState(false);
      const [online, setOnline] = React.useState(false);
      React.useEffect(() => {
        const heartbeat = async () => {
          if (!config.clientId) return;
          try {
            await fetch(`${PREFIX}/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: config.clientId, foreground: document.visibilityState === 'visible', visible: document.visibilityState === 'visible', activeSessionId: activeSessionId(), updatedAt: new Date().toISOString() }) });
            setOnline(true);
          } catch { setOnline(false); }
        };
        heartbeat();
        const timer = setInterval(heartbeat, 5000);
        window.addEventListener('focus', heartbeat);
        window.addEventListener('blur', heartbeat);
        document.addEventListener('visibilitychange', heartbeat);
        return () => { clearInterval(timer); window.removeEventListener('focus', heartbeat); window.removeEventListener('blur', heartbeat); document.removeEventListener('visibilitychange', heartbeat); };
      }, [config.clientId]);
      return h(React.Fragment, null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', border: '1px solid var(--dsw-alias-border, #cbd5e1)', borderRadius: 8, fontSize: 12 } },
          h('span', { style: { width: 8, height: 8, borderRadius: '50%', background: online ? '#22c55e' : '#f59e0b' } }), config.mode === 'client' ? `Client ${config.clientId ? config.clientId.slice(0, 8) : '未注入'}` : 'Host bridge', button('管理', () => setOpen(true))),
        h(BridgePanel, { config, open, onClose: () => setOpen(false) }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const config = params();
        const cleanupClaim = installPromptClaim(null, config);
        const cleanupPresence = (() => {
          if (!config.clientId) return () => {};
          const heartbeat = () => fetch(`${PREFIX}/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: config.clientId, foreground: document.visibilityState === 'visible', visible: document.visibilityState === 'visible', activeSessionId: activeSessionId(), updatedAt: new Date().toISOString() }) }).catch(() => {});
          const timer = setInterval(heartbeat, 5000);
          return () => clearInterval(timer);
        })();
        const disposeDock = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name: 'conversation.composer.dock', id: 'dsh-client-bridge', order: 999, label: 'DSH client bridge' }, () => h(Entry, { config })));
        const disposeOverlay = ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'dsh-client-bridge-overlay', order: 999, label: 'DSH client bridge' }, () => h(Entry, { config })));
        ctx.effect(() => () => { cleanupClaim(); cleanupPresence(); disposeDock?.(); disposeOverlay?.(); });
      },
    };
  },
});
