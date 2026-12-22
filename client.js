window.__ModuleLoader__.load({
  id: '@local/dsh-client-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PREFIX = '/_dsh-bridge';
    const SOUND_DEFAULTS = { completed: false, attention: true, error: true };
    const WEBHOOK_EXAMPLE = '{"title":"{{title}}","message":"{{message}}"}';

    function params() {
      const query = new URLSearchParams(window.location.search);
      const mode = window.__DSH_CLIENT_MODE__ || query.get('dshClientMode');
      const injectedId = window.__DSH_CLIENT_ID__ || query.get('dshClientId') || '';
      const nativeSessionId = mode === 'client' && injectedId && query.get('dshOpenSession') || '';
      const { hostname, protocol } = window.location;
      const loopback = /^(?:localhost\.?|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i.test(hostname);
      const browser = !injectedId && mode !== 'host' && /^https?:$/.test(protocol) && !loopback;
      let clientId = injectedId;
      if (browser) {
        try {
          // ponytail: identity is scoped to one origin and browser profile; use explicit pairing if it must follow a device across addresses.
          const key = 'dsh-client-bridge.browser-id';
          clientId = window.localStorage.getItem(key) || '';
          if (!/^browser-[a-f0-9]{32}$/.test(clientId)) {
            const bytes = window.crypto.getRandomValues(new Uint8Array(16));
            const id = `browser-${Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')}`;
            window.localStorage.setItem(key, id);
            clientId = id;
          }
        } catch { clientId = ''; }
      }
      return {
        clientId,
        mode: browser ? 'client' : mode || (clientId ? 'client' : 'host'),
        browser,
        insecure: browser && protocol === 'http:',
        nativeSessionId,
      };
    }

    function installNativeSession(config, ctx, watchPresence) {
      if (config.mode !== 'client' || config.browser || !config.clientId || typeof ctx.inject !== 'function') return () => {};
      let disposed = false;
      let stopWatching = () => {};
      let stopInjection = () => {};
      let stopPresence = () => {};
      let workspace;
      let pending;
      const openHere = (sessionId) => {
        if (disposed || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return false;
        stopWatching();
        if (!workspace) { pending = sessionId; return true; }
        try { workspace.openSession(sessionId); return true; } catch { return false; }
      };
      if (window.__DSH_SHELL__) window.__DSH_BRIDGE_OPEN_SESSION__ = openHere;
      const stop = () => {
        disposed = true;
        stopWatching();
        stopPresence();
        stopInjection();
        if (window.__DSH_BRIDGE_OPEN_SESSION__ === openHere) delete window.__DSH_BRIDGE_OPEN_SESSION__;
      };
      try {
        const injection = ctx.inject(['uiWorkspace'], (scope) => {
          if (disposed) return;
          const service = scope?.uiWorkspace || scope?.get?.('uiWorkspace');
          if (typeof service?.openSession !== 'function') return;
          workspace = service;
          stopPresence();
          stopPresence = watchPresence(workspace.selection);
          const next = pending;
          pending = undefined;
          if (next) { openHere(next); return; }
          const expected = config.nativeSessionId;
          if (!expected || expected.length > 128) return;
          const current = () => {
            try {
              const snapshot = workspace.selection?.getSnapshot?.();
              if (snapshot && typeof snapshot === 'object' && snapshot.sessionId != null) return String(snapshot.sessionId);
              if (snapshot != null && typeof snapshot !== 'object') return String(snapshot);
            } catch {}
            return null;
          };
          const open = () => { try { workspace.openSession(expected); } catch {} };
          const check = () => current() === expected;
          open();
          const selection = workspace.selection;
          if (check()) return;
          if (typeof selection?.subscribe === 'function') {
            const unsubscribe = selection.subscribe(() => { if (check()) stopWatching(); else open(); });
            stopWatching = () => { try { unsubscribe?.(); } catch {} };
          } else if (typeof setInterval === 'function') {
            let attempts = 0;
            const timer = setInterval(() => {
              if (disposed || check() || ++attempts >= 40) { clearInterval(timer); stopWatching = () => {}; return; }
              open();
            }, 100);
            stopWatching = () => clearInterval(timer);
          }
        });
        if (typeof injection === 'function') stopInjection = injection;
      } catch {}
      return stop;
    }

    function activeSessionId() {
      if (window.__DSH_BRIDGE_ACTIVE_SESSION__) return window.__DSH_BRIDGE_ACTIVE_SESSION__;
      const match = window.location.pathname.match(/[0-9a-f]{8}-[0-9a-f-]{27,}/i);
      return match?.[0] || null;
    }

    function installPromptClaim(config) {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init = {}) => {
        try {
          const url = new URL(input?.url ?? input, document.baseURI ?? window.location.href);
          if (url.origin === window.location.origin && url.pathname === '/api/session/prompt' && (init.method ?? input?.method) === 'POST') {
            // DSH Gateway encodes named arguments; rpcId belongs to the transport.
            const frame = JSON.parse(init.body ?? await input.clone().text());
            const prompt = frame.payload?.args?.request;
            if (frame.type === 'client-request' && frame.method === 'session/prompt' && prompt?.requestId && prompt?.sessionId && prompt.content?.length) {
              await original(`${PREFIX}/claim`, { method: 'POST', signal: AbortSignal.timeout(1500), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: prompt.sessionId, requestId: prompt.requestId, clientId: config.clientId }) });
            }
          }
        } catch {}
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
      return { state, error, setState };
    }

    const styles = `
      .dsh-bridge { --dsh-bridge-control-height:36px; --dsh-bridge-control-font:14px; display:grid; gap:16px; overflow-wrap:anywhere; color:var(--dsw-alias-label-primary); }
      @media (pointer:coarse) {
        .dsh-bridge { --dsh-bridge-control-height:44px; --dsh-bridge-control-font:16px; }
      }
      .dsh-bridge h2, .dsh-bridge h3, .dsh-bridge p { margin:0; }
      .dsh-bridge h2 { font-size:22px; font-weight:650; }
      .dsh-bridge h3 { font-size:14px; font-weight:650; }
      .dsh-bridge-card { display:grid; gap:16px; min-width:0; padding:16px; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
      .dsh-bridge-line { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; }
      .dsh-bridge-title { justify-content:space-between; }
      .dsh-bridge-badge, .dsh-bridge-id { padding:3px 8px; border-radius:7px; background:var(--dsw-alias-bg-layer-2); font-size:12px; }
      .dsh-bridge-muted { color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5; }
      .dsh-bridge-group { display:grid; gap:12px; min-inline-size:0; margin:0; padding:0; border:0; }
      .dsh-bridge-group legend { margin-block-end:8px; padding:0; font-size:14px; font-weight:650; }
      .dsh-bridge-field { display:grid; flex:1 1 200px; min-width:0; gap:6px; font-size:13px; }
      .dsh-bridge-field :is(input, select, textarea), .dsh-bridge button { box-sizing:border-box; min-height:var(--dsh-bridge-control-height); margin:0; padding:6px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; font:inherit; font-size:var(--dsh-bridge-control-font); line-height:22px; color:inherit; background:var(--dsw-alias-bg-base); }
      .dsh-bridge-field :is(input, select, textarea) { width:100%; min-width:0; }
      .dsh-bridge-field :is(input, select) { height:var(--dsh-bridge-control-height); }
      .dsh-bridge-field textarea { resize:vertical; }
      .dsh-bridge-check { display:flex; align-items:center; gap:8px; min-height:var(--dsh-bridge-control-height); font-size:13px; }
      .dsh-bridge-check input { flex:none; width:16px; height:16px; margin:0; accent-color:var(--dsw-alias-brand-primary); }
      .dsh-bridge :is(input, select, textarea, button):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .dsh-bridge button { max-width:100%; cursor:pointer; }
      .dsh-bridge-group button { justify-self:start; }
      .dsh-bridge button:disabled { cursor:default; opacity:.6; }
      .dsh-bridge button[data-primary] { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
      .dsh-bridge-actions { align-items:end; }
      .dsh-bridge-status { padding:8px 10px; border-radius:7px; background:var(--dsw-alias-bg-layer-2); }
      .dsh-bridge-error, .dsh-bridge button.dsh-bridge-error { color:var(--dsw-alias-state-error-primary); }
      .dsh-bridge-ok { color:var(--dsw-alias-state-success-primary); }
      .dsh-bridge-list { display:grid; gap:8px; margin:0; padding:0; list-style:none; }
      .dsh-bridge-list li { padding-top:8px; border-top:1px solid var(--dsw-alias-border-l1); }
      .dsh-bridge-client-row { align-items:center; gap:8px 16px; }
      .dsh-bridge-client-info { display:grid; gap:3px; flex:1 1 10rem; min-width:0; }
      .dsh-bridge-client-actions { align-items:center; margin-inline-start:auto; }
      .dsh-bridge button.dsh-bridge-remove { background:transparent; color:var(--dsw-alias-label-secondary); }
      .dsh-bridge button.dsh-bridge-remove:is(:hover:not(:disabled), [aria-expanded="true"]) { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-state-error-primary); }
      .dsh-bridge-confirm { display:grid; gap:8px; margin-block:10px 2px; padding:12px; border:1px solid var(--dsw-alias-border-l1); border-inline-start:3px solid var(--dsw-alias-state-error-primary); border-radius:8px; background:var(--dsw-alias-bg-layer-2); }
      .dsh-bridge-confirm h4 { margin:0; font-size:14px; font-weight:650; }
      .dsh-bridge-confirm-actions { justify-content:flex-end; }
      .dsh-bridge-confirm-actions [role="status"] { margin-inline-end:auto; }
      .dsh-bridge button.dsh-bridge-destructive { color:var(--dsw-alias-state-error-primary); border-color:currentColor; }
      .dsh-bridge button.dsh-bridge-destructive:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--dsw-alias-bg-base)); }
    `;
    const line = (children, extra = '') => h('div', { className: `dsh-bridge-line ${extra}` }, ...children);
    const muted = (message) => h('p', { className: 'dsh-bridge-muted' }, message);
    const card = (title, ...children) => h('section', { className: 'dsh-bridge-card' }, h('h3', null, title), ...children);
    const identifier = (id, full = false) => h('code', { title: id, className: 'dsh-bridge-id' }, (full ? id : id?.slice(-8)) || '—');
    const status = (message, error = false) => h('p', { role: error ? 'alert' : 'status', className: `dsh-bridge-status ${error ? 'dsh-bridge-error' : ''}` }, message);
    const field = (label, control) => h('label', { className: 'dsh-bridge-field' }, label, control);
    const button = (label, onClick, disabled, primary, props) => h('button', { type: 'button', onClick, disabled, 'data-primary': primary || undefined, ...props }, label);
    const input = (value, onChange, props = {}) => h('input', { value, onChange: (event) => onChange(event.target.value), ...props });
    const select = (value, onChange, options) => h('select', { value, onChange: (event) => onChange(event.target.value) }, options.map(([key, label]) => h('option', { key, value: key }, label)));
    const focus = (element) => element?.focus();
    const focusIfLost = (element) => { if (element && element.ownerDocument.activeElement === element.ownerDocument.body) element.focus(); };

    function BridgePanel({ config, t }) {
      const { state, error, setState } = useBridgeState(config);
      const [nameDraft, setName] = React.useState(null);
      const [draft, setDraft] = React.useState({});
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState(null);
      const [testScene, setTestScene] = React.useState('attention');
      const [removeId, setRemoveId] = React.useState('');
      const removeDescription = React.useId();
      const removeTitle = `${removeDescription}-title`;
      const removeRegion = `${removeDescription}-confirm`;
      const messageDescription = React.useId();
      const clientView = config.mode === 'client';
      const removeTarget = !clientView && state?.canManageClients && state.clients?.find((client) => client.clientId === removeId);
      // A device removed elsewhere may register again using the same ID.
      if (removeId && !removeTarget) setRemoveId('');
      const own = state?.client;
      const saved = own?.delivery || {};
      const name = nameDraft ?? (clientView ? own?.clientName : state?.host?.hostName) ?? '';
      const mode = draft.mode ?? (config.browser && saved.mode === 'fallback' ? 'push' : saved.mode) ?? 'ws';
      const provider = draft.provider ?? saved.provider ?? 'bark';
      const external = mode !== 'ws';
      const defaultMessage = provider === 'bark' ? '{{summary}}' : 'DSH {{title}}\n{{summary}}';
      const messageTemplate = draft.messageTemplate ?? (provider === saved.provider ? saved.messageTemplate : '') ?? '';
      const bodyTemplate = draft.bodyTemplate ?? (provider === saved.provider ? saved.bodyTemplate : '') ?? '';
      const change = (key) => (value) => { setDraft((current) => ({ ...current, [key]: value })); setNotice(null); };
      const modes = [['ws', t(config.browser ? 'off' : 'realtime')], ['push', t('push')], ...(config.browser ? [] : [['fallback', t('fallback')]])];
      const modeLabel = (delivery, browser) => delivery === 'push' ? t('push') : delivery === 'fallback' ? t('fallback') : t(browser ? 'off' : 'realtime');
      const action = async (key, path, payload, success, after) => {
        setBusy(key);
        setNotice(null);
        try {
          const headers = { 'content-type': 'application/json', ...(key === 'remove' && { 'x-dsh-bridge-action': 'remove-client' }) };
          const response = await fetch(`${PREFIX}${path}`, { method: 'POST', mode: 'same-origin', headers, body: JSON.stringify(payload) });
          const value = await response.json();
          if (!response.ok || value.ok === false) throw new Error(value.error || `HTTP ${response.status}`);
          after?.(value);
          setNotice({ key, message: success });
        } catch (cause) { setNotice({ key, message: cause.message || String(cause), error: true }); }
        finally { setBusy(''); }
      };
      const saveName = () => action('name', clientView ? `/clients/${encodeURIComponent(config.clientId)}/name` : '/host/name', clientView ? { clientName: name.trim() } : { hostName: name.trim() }, t('nameSaved'), (value) => {
        setState((current) => clientView ? { ...current, client: value.client } : { ...current, host: { ...current.host, hostName: value.hostName } });
        setName(null);
      });
      const saveDelivery = () => {
        const endpoint = draft.endpoint?.trim();
        const token = draft.token?.trim();
        const sameProvider = !saved.provider || provider === saved.provider;
        let validEndpoint = false;
        if (endpoint) {
          try { const url = new URL(endpoint); validEndpoint = /^https?:$/.test(url.protocol) && !url.username && !url.password; } catch {}
        }
        if (external && (endpoint && !validEndpoint || provider !== 'bark' && !endpoint && !(sameProvider && saved.endpointLabel) || provider === 'bark' && !token && !(sameProvider && saved.hasToken))) {
          setNotice({ key: 'delivery', message: t('invalidDelivery'), error: true });
          return;
        }
        const delivery = { mode, provider: external ? provider : saved.provider || provider, sounds: draft.sounds };
        if (external && endpoint) delivery.endpoint = endpoint;
        if (external && token && provider !== 'webhook') delivery.token = token;
        if (external && provider === 'dingtalk' && draft.clearSecret) delivery.token = '';
        if (external && draft.messageTemplate !== undefined) delivery.messageTemplate = draft.messageTemplate;
        if (external && provider === 'webhook' && draft.bodyTemplate !== undefined) delivery.bodyTemplate = draft.bodyTemplate;
        return action('delivery', '/delivery', { clientId: config.clientId, delivery }, t('deliverySaved'), (value) => {
          setState((current) => ({ ...current, client: { ...current.client, delivery: value.delivery } }));
          setDraft({});
        });
      };
      const removeClient = (clientId) => action('remove', `/clients/${encodeURIComponent(clientId)}/remove`, {}, t('removeDone'), () => {
        setState((current) => ({ ...current, clients: current.clients.filter((item) => item.clientId !== clientId) }));
        setRemoveId('');
      });
      const cancelRemoval = (event) => {
        if (busy) return;
        event.currentTarget.closest('li')?.querySelector('button[aria-expanded]')?.focus();
        setRemoveId('');
        setNotice(null);
      };
      const feedback = (key) => notice && (key === 'delivery' ? notice.key !== 'name' : notice.key === key) && h('p', { role: notice.error ? 'alert' : 'status', className: notice.error ? 'dsh-bridge-error' : 'dsh-bridge-ok', ...(key === 'remove' && { tabIndex: -1, ref: focusIfLost }) }, notice.message);
      const nameCard = card(t(clientView ? 'currentClient' : 'hostInfo'),
        line([muted(clientView ? t('clientId') : t('hostId')), identifier(clientView ? config.clientId : state?.host?.hostId)]),
        line([field(t(clientView ? 'clientName' : 'hostName'), input(name, (value) => { setName(value); setNotice(null); }, { maxLength: 128, disabled: !!busy })), button(busy === 'name' ? t('saving') : t('saveName'), saveName, !!busy || !name.trim() || name.trim() === (clientView ? own?.clientName : state?.host?.hostName), true)], 'dsh-bridge-actions'),
        feedback('name'),
      );
      return h('section', { className: 'dsh-bridge' }, h('style', null, styles),
        h('header', null, line([h('h2', null, t('title')), h('span', { className: 'dsh-bridge-badge' }, t(config.browser ? 'browser' : clientView ? 'tauri' : 'host'))], 'dsh-bridge-title'),
          muted(t(config.browser ? 'browserHelp' : clientView ? 'clientHelp' : 'hostHelp'))),
        error && status(error, true),
        !state && !error && status(t('loading')),
        state && (clientView ? !config.clientId ? status(t('noIdentity'), true) : !own ? status(t('joining')) : h(React.Fragment, null,
          muted(`${t('connectedTo')} ${state.host.hostName}`), nameCard,
          card(t('notifications'),
            config.insecure && muted(t('httpWarning')),
            h('fieldset', { disabled: !!busy, className: 'dsh-bridge-group', 'aria-label': t('notifications') },
            field(t('deliveryMode'), select(mode, change('mode'), modes)),
            external && h(React.Fragment, null,
              field(t('provider'), select(provider, (value) => { setDraft(({ sounds, mode }) => ({ mode, sounds, provider: value })); setNotice(null); }, [['bark', 'Bark'], ['dingtalk', t('dingtalk')], ['webhook', 'Webhook']])),
              field(t('endpoint'), input(draft.endpoint || '', change('endpoint'), { type: 'url', maxLength: 2048, placeholder: provider === saved.provider && saved.endpointLabel || 'https://…', autoComplete: 'off' })),
              provider !== 'webhook' && field(t(provider === 'bark' ? 'token' : 'dingtalkSecret'), input(draft.token || '', change('token'), { type: 'password', maxLength: 4096, disabled: !!draft.clearSecret, placeholder: provider === saved.provider && saved.hasToken ? t('configured') : undefined, autoComplete: 'new-password' })),
              provider === 'dingtalk' && muted(t('dingtalkHelp')),
              provider === 'dingtalk' && provider === saved.provider && saved.hasToken && h('label', { className: 'dsh-bridge-check' }, h('input', { type: 'checkbox', checked: !!draft.clearSecret, onChange: (event) => change('clearSecret')(event.target.checked) }), t('clearSecret')),
              field(t('messageTemplate'), h('textarea', {
                rows: 3, maxLength: 4096, placeholder: defaultMessage, value: messageTemplate,
                onChange: (event) => change('messageTemplate')(event.target.value), 'aria-describedby': messageDescription,
              })),
              button(t('fillDefaultMessage'), () => change('messageTemplate')(defaultMessage), !!busy),
              h('p', { className: 'dsh-bridge-muted', id: messageDescription }, t('messageTemplateHelp')),
              provider === 'webhook' && h(React.Fragment, null,
                field(t('template'), h('textarea', { rows: 3, maxLength: 16384, placeholder: WEBHOOK_EXAMPLE, value: bodyTemplate, onChange: (event) => change('bodyTemplate')(event.target.value) })),
                messageTemplate.trim() && bodyTemplate.trim() && !bodyTemplate.includes('{{message}}') && status(t('messageNotUsed')),
                muted(t('templateHelp')), h('code', null, WEBHOOK_EXAMPLE),
                button(t('templateExample'), () => change('bodyTemplate')(WEBHOOK_EXAMPLE), !!busy)),
              muted(t('keepCredentials')))),
            mode === 'push' && muted(t('pushHelp')),
            !config.browser && mode !== 'push' && h('fieldset', { disabled: !!busy, className: 'dsh-bridge-group' },
              h('legend', null, t('systemSound')), muted(t('soundHelp')),
              ...Object.entries(SOUND_DEFAULTS).map(([scene, defaultSound]) => field(t(scene), select((draft.sounds?.[scene] ?? saved.sounds?.[scene] ?? defaultSound) ? 'on' : 'off', (value) => {
                setDraft((current) => ({ ...current, sounds: { ...current.sounds, [scene]: value === 'on' } }));
                setNotice(null);
              }, [['off', t('silent')], ['on', t('systemDefault')]]))),
              field(t('testScene'), select(testScene, setTestScene, Object.keys(SOUND_DEFAULTS).map((scene) => [scene, t(scene)])))),
            line([
              button(busy === 'delivery' ? t('saving') : t('saveDelivery'), saveDelivery, !!busy || !Object.keys(draft).length, true),
               !config.browser && mode !== 'push' && button(busy === 'test-ws' ? t('sending') : t('testWs'), () => action('test-ws', '/test-notification', { clientId: config.clientId, channel: 'ws', scene: testScene }, t('sentWs')), !!busy || !!draft.sounds),
              external && button(busy === 'test' ? t('sending') : t('test'), () => action('test', '/test-notification', { clientId: config.clientId }, t('sent')), !!busy || Object.keys(draft).length > 0 || (saved.provider === 'bark' ? !saved.hasToken : !saved.endpointLabel)),
            ]),
            external && muted(t('testHelp')),
            feedback('delivery'),
          ),
         ) : h(React.Fragment, null, nameCard, card(t('clients'),
            !(removeTarget && notice?.error) && feedback('remove'),
            state.clients?.length ? h('ul', { className: 'dsh-bridge-list' }, state.clients.map((client) => {
              const confirming = removeTarget === client;
              return h('li', { key: client.clientId },
                line([
                  h('div', { className: 'dsh-bridge-client-info' }, h('strong', null, client.clientName),
                    muted([client.platform === 'browser' ? t('browser') : client.platform, modeLabel(client.delivery?.mode, client.platform === 'browser'), client.lastSeen ? new Date(client.lastSeen).toLocaleString() : t('neverSeen')].join(' · '))),
                  line([identifier(client.clientId),
                    state.canManageClients && button(t('removeClient'), () => { setRemoveId(confirming ? '' : client.clientId); setNotice(null); }, !!busy, false, {
                      className: 'dsh-bridge-remove', 'aria-expanded': confirming, 'aria-controls': confirming ? removeRegion : undefined,
                      'aria-label': `${t('removeClient')} · ${client.clientName}`,
                    }),
                  ], 'dsh-bridge-client-actions'),
                ], 'dsh-bridge-client-row'),
                confirming && h('section', {
                  id: removeRegion, className: 'dsh-bridge-confirm', 'aria-labelledby': removeTitle, 'aria-describedby': removeDescription,
                  onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); cancelRemoval(event); } },
                },
                  h('h4', { id: removeTitle }, t('removeQuestion')),
                  line([h('strong', null, client.clientName), identifier(client.clientId, true)]),
                  h('p', { className: 'dsh-bridge-muted', id: removeDescription }, t('removeConfirm')),
                  notice?.error && feedback('remove'),
                  line([
                    h('span', { role: 'status', className: 'dsh-bridge-muted' }, busy === 'remove' ? t('removing') : ''),
                    button(t('cancel'), cancelRemoval, !!busy, false, { ref: focus }),
                    button(t('confirmRemove'), () => removeClient(client.clientId), !!busy, false, { className: 'dsh-bridge-destructive', 'aria-describedby': removeDescription }),
                  ], 'dsh-bridge-confirm-actions'),
                ),
              );
            })) : muted(t('emptyClients')),
            !state.canManageClients && muted(t('localAdminOnly')),
        ))),
      );
    }

    const translations = {
      en: {
        systemSound: 'System notification sounds', silent: 'Silent', systemDefault: 'System default sound', completed: 'Completed', attention: 'Awaiting your input', error: 'Error or interruption', testScene: 'Test scenario', soundHelp: 'Settings apply to this device on this Host. To test changes, save first. Your OS notification settings still apply.',
        dingtalk: 'DingTalk robot', dingtalkSecret: 'Signing secret (optional)', clearSecret: 'Remove saved signing secret', dingtalkHelp: 'Paste the full robot Webhook URL. Fill in the signing secret only if the robot requires signing. The default message includes DSH. If the robot requires another keyword, such as 通知, type that word directly into the message template.',
        messageTemplate: 'Message template (plain text, optional)', fillDefaultMessage: 'Insert default message', messageTemplateHelp: 'For DingTalk and Bark, leave blank to use the default shown above. {{type}} is the notification status, and {{title}} includes the status and session title. Other placeholders: {{sessionTitle}}, {{summary}}, {{hostName}}, {{time}}, {{eventType}}, {{result}}, {{sessionId}}. Fields not present in an event may be empty.',
        templateHelp: 'Without a JSON template, generic Webhooks send the unchanged event, plus a message field only when the text template is set. A custom JSON object or array replaces the entire request body; it can use all text placeholders, {{message}} for the rendered text, or unquoted {{event}} for the original event.', templateExample: 'Use this example',
        messageNotUsed: 'The JSON template does not use the message text. Add {{message}} to the JSON template, or clear the JSON template to use the default request body.',
        removeClient: 'Remove', removeQuestion: 'Remove this client?', removeConfirm: 'This clears the client’s registration, notification settings, and pending notifications on this Host. Access is not revoked; an active client may register again with default settings.', confirmRemove: 'Remove client', removing: 'Removing…', cancel: 'Cancel', removeDone: 'Client registration removed. Active clients may register again automatically.', localAdminOnly: 'Removing clients requires local operator access from the Host’s DSH page.',
        title: 'Bridge management', host: 'Host', browser: 'Browser client', tauri: 'Tauri client',
        hostHelp: 'Manage this host and review clients that have connected.',
        browserHelp: 'This browser supports external push only. Its identity is saved for this address and browser profile.',
        clientHelp: 'Manage this device and how it receives notifications.',
        connectedTo: 'Connected to', hostInfo: 'Host details', currentClient: 'This device', clients: 'Registered clients',
        hostId: 'Host ID', clientId: 'Client ID', hostName: 'Host name', clientName: 'Device name',
        neverSeen: 'No recent activity', emptyClients: 'No clients yet. Open this host from a remote browser or the Tauri app to register a device.',
        loading: 'Loading bridge status…', joining: 'Waiting for the host to register this client…',
        noIdentity: 'Device identity is unavailable. Allow site storage for this address and reload, or reopen the host in the Tauri app.',
        notifications: 'Notifications', deliveryMode: 'Delivery', provider: 'Provider', endpoint: 'Endpoint URL',
        token: 'Bark key', template: 'Advanced: Webhook body template (JSON, optional)', configured: 'Saved on the host',
        keepCredentials: 'Leave the address or key blank to keep the saved value when using the same provider.',
        httpWarning: 'This page uses unencrypted HTTP. Prefer HTTPS before entering an endpoint or key.',
        off: 'Off', realtime: 'In-app via WebSocket', push: 'External push', pushHelp: 'Sends to the selected service even while you are viewing the conversation.', fallback: 'External push when disconnected',
        saveName: 'Save name', saving: 'Saving…', nameSaved: 'Name saved.', saveDelivery: 'Save notifications', deliverySaved: 'Notification settings saved.',
        invalidDelivery: 'Enter a valid HTTP(S) endpoint for Webhook or a key for Bark.', test: 'Test external push', testWs: 'Test in-app notification', sending: 'Sending…', sent: 'Test push sent.', sentWs: 'Sent to the connected app. Check your system notifications.', testHelp: 'Save your changes before testing external push.',
      },
      zh: {
        systemSound: '系统通知声音', silent: '静音', systemDefault: '系统默认提示音', completed: '本轮完成', attention: '等待你处理', error: '出错或中断', testScene: '测试场景', soundHelp: '只影响本设备在此主机上的系统通知。修改后请先保存再测试；是否播放仍受系统设置控制。',
        dingtalk: '钉钉群机器人', dingtalkSecret: '加签密钥（可选）', clearSecret: '移除已保存的加签密钥', dingtalkHelp: '粘贴机器人的完整 Webhook 地址；仅在机器人开启「加签」时填写密钥。默认正文包含 DSH；如果机器人要求其他关键词（如「通知」），请直接把那个词写进正文模板。',
        messageTemplate: '消息正文模板（纯文本，可选）', fillDefaultMessage: '填入默认正文', messageTemplateHelp: '钉钉和 Bark 在正文模板留空时使用上面显示的默认格式。{{type}} 为通知类型（轮次完成／需要处理／轮次未完成），{{title}} 包含类型和会话标题。还可用 {{sessionTitle}}、{{summary}}、{{hostName}}、{{time}}、{{eventType}}、{{result}}、{{sessionId}}；事件中没有的字段可能为空。',
        templateHelp: '不填写 JSON 模板时，通用 Webhook 发送原始事件；填写正文模板才额外添加 message 字段。自定义 JSON 对象或数组会替换整个请求体，可以用正文占位符、用 {{message}} 引入展开后的正文，或用不加引号的 {{event}} 引入原始事件。', templateExample: '使用此示例',
        messageNotUsed: '当前 JSON 模板不会发送上面的正文。请在 JSON 模板中加入 {{message}}，或清空 JSON 模板以使用默认请求体。',
        removeClient: '移除', removeQuestion: '移除此客户端？', removeConfirm: '将清除此客户端在此主机上的登记、通知设置和待投递通知。不会撤销访问授权；仍在线的客户端可能用默认设置重新登记。', confirmRemove: '确认移除', removing: '正在移除…', cancel: '取消', removeDone: '已移除客户端记录；仍在线时可能会自动重新登记。', localAdminOnly: '只有在主机本机打开 DSH 的操作者才能移除客户端。',
        title: '桥接管理', host: '主机', browser: '浏览器客户端', tauri: 'Tauri 客户端',
        hostHelp: '管理当前主机，并查看已连接过的客户端。',
        browserHelp: '浏览器仅支持外部推送。设备身份保存在此访问地址和浏览器配置中。',
        clientHelp: '管理当前设备及其通知投递方式。',
        connectedTo: '已连接主机：', hostInfo: '主机信息', currentClient: '当前设备', clients: '已登记的客户端',
        hostId: '主机 ID', clientId: '客户端 ID', hostName: '主机名称', clientName: '设备名称',
        neverSeen: '暂无活动记录', emptyClients: '还没有客户端。用远程浏览器或 Tauri 外壳打开此主机后，设备会出现在这里。',
        loading: '正在读取桥接状态…', joining: '正在等待主机登记此客户端…',
        noIdentity: '无法读取设备身份。请允许此地址保存站点数据并刷新，或从 Tauri 外壳重新打开主机。',
        notifications: '通知设置', deliveryMode: '投递方式', provider: '推送服务', endpoint: '服务地址',
        token: 'Bark 密钥', template: '高级：Webhook 请求体模板（JSON，可选）', configured: '已保存在主机',
        keepCredentials: '使用同一推送服务时，地址和密钥留空会保留已保存的值。',
        httpWarning: '当前使用未加密的 HTTP。建议改用 HTTPS 后再填写服务地址或密钥。',
        off: '关闭桥接通知', realtime: '应用内通知（WebSocket）', push: '外部推送', pushHelp: '即使当前正在查看该会话，也会推送到所选服务。', fallback: '应用断开时使用外部推送',
        saveName: '保存名称', saving: '保存中…', nameSaved: '名称已保存。', saveDelivery: '保存通知设置', deliverySaved: '通知设置已保存。',
        invalidDelivery: '请填写有效的 HTTP(S) 服务地址（Webhook）或密钥（Bark）。', test: '测试外部推送', testWs: '测试应用内通知', sending: '发送中…', sent: '已发送测试推送。', sentWs: '已发送至已连接的客户端，请查看系统通知。', testHelp: '测试外部推送使用已保存的配置，请先保存更改。',
      },
    };

    function mount(ctx) {
      const config = params();
      const cleanupClaim = config.clientId ? installPromptClaim(config) : () => {};
      let currentSession = activeSessionId;
      const heartbeat = () => fetch(`${PREFIX}/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: config.clientId, foreground: document.visibilityState === 'visible' && document.hasFocus(), visible: document.visibilityState === 'visible', activeSessionId: currentSession() }) }).catch(() => {});
      const cleanupNativeSession = installNativeSession(config, ctx, (selection) => {
        if (typeof selection?.getSnapshot !== 'function') return () => {};
        currentSession = () => selection.getSnapshot()?.sessionId ?? null;
        return selection.subscribe?.(heartbeat) ?? (() => {});
      });
      const cleanupPresence = (() => {
        if (!config.clientId) return () => {};
        heartbeat();
        const timer = setInterval(heartbeat, 5000);
        window.addEventListener('focus', heartbeat);
        window.addEventListener('blur', heartbeat);
        document.addEventListener('visibilitychange', heartbeat);
        return () => { clearInterval(timer); window.removeEventListener('focus', heartbeat); window.removeEventListener('blur', heartbeat); document.removeEventListener('visibilitychange', heartbeat); };
      })();
      const id = 'dsh-client-bridge';
      const disposeLocale = ctx.locale.register(id, translations);
      const t = ctx.locale.bind(id);
      const disposeSettings = ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id, order: 999, label: () => t('title') }, () =>
        h(BridgePanel, { config, t }),
      ));
      return () => { cleanupClaim(); cleanupPresence(); cleanupNativeSession(); disposeSettings(); disposeLocale(); };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          if (!window.__DSH_SHELL__ || window.__DSH_CLIENT_ID__) return mount(ctx);
          // A pairing redirect may remove the URL parameters before the native page-load hook runs.
          let stop;
          const ready = () => {
            if (window.__DSH_CLIENT_ID__ && !stop) stop = mount(ctx);
          };
          window.addEventListener('dsh-shell-identity', ready);
          return () => { window.removeEventListener('dsh-shell-identity', ready); stop?.(); };
        });
      },
    };
  },
});
