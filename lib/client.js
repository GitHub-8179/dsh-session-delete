/**
 * dsh-my-features — client half.
 *
 * Adds a "删除会话 / Delete session" entry to the session context menu
 * (order 700, after the built-in archive item at 600, with a separator and
 * the danger styling). The confirmation modal shows the display title and
 * the raw session id; cancelling has zero side effects — the delete request
 * only fires on confirm.
 */
window.__ModuleLoader__.load({
  id: 'dsh-my-features',
  factory: function (require) {
    var React = require('react');
    var ReactDOM = require('react-dom');

    var NS = 'my-features';
    var DICTS = {
      zh: {
        'menu.delete': '删除会话',
        'confirm.title': '删除会话',
        'confirm.desc': '将彻底删除会话「{title}」及其全部本地数据（记录、消息、缓存引用等）。此操作不可恢复。',
        'confirm.id': 'Session ID',
        'confirm.action': '永久删除',
        'cancel': '取消',
        'deleting': '正在删除…',
        'success': '会话已删除',
        'failed': '删除失败',
        'schedule.warn': '检测到定时任务仍指向该会话，请到「自动化任务」面板删除对应任务。',
      },
      en: {
        'menu.delete': 'Delete session',
        'confirm.title': 'Delete session',
        'confirm.desc': 'This permanently deletes "{title}" and all of its local data (logs, messages, cached references). This cannot be undone.',
        'confirm.id': 'Session ID',
        'confirm.action': 'Delete permanently',
        'cancel': 'Cancel',
        'deleting': 'Deleting…',
        'success': 'Session deleted',
        'failed': 'Delete failed',
        'schedule.warn': 'Scheduled tasks still reference this session; remove them in the Automation panel.',
      },
    };

    function translate(dict, key, vars) {
      var text = dict[key] || key;
      if (vars) {
        for (var k in vars) text = text.split('{' + k + '}').join(String(vars[k]));
      }
      return text;
    }

    function ConfirmDialog(props) {
      var t = props.t;
      if (!props.open) return null;
      var style = {
        position: 'fixed', inset: 0, zIndex: 10000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,0.45)',
      };
      var card = {
        background: 'var(--dsw-alias-bg-dialog, #fff)',
        color: 'var(--dsw-alias-fg-primary, inherit)',
        borderRadius: 12, padding: 24, maxWidth: 420, width: '86%',
        boxShadow: '0 8px 32px rgba(0,0,0,0.25)',
      };
      var idRow = {
        fontSize: 12, opacity: 0.75, wordBreak: 'break-all', margin: '12px 0 16px',
      };
      var footer = { display: 'flex', gap: 8, justifyContent: 'flex-end' };
      var btnBase = {
        minWidth: 76, height: 30, padding: '0 12px', borderRadius: 8,
        fontSize: 13, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.2))',
        background: 'transparent', color: 'inherit',
      };
      var dangerBtn = Object.assign({}, btnBase, {
        background: 'var(--dsw-alias-state-error-primary, #d92d20)',
        borderColor: 'transparent',
        color: 'var(--dsw-alias-label-primary-inverted, #fff)',
      });
      return ReactDOM.createPortal(
        React.createElement('div', { style: style, onClick: props.busy ? undefined : props.onCancel },
          React.createElement('div', {
            style: card,
            onClick: function (e) { e.stopPropagation(); },
            role: 'alertdialog', 'aria-label': t('confirm.title'),
          },
            React.createElement('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: 8 } }, t('confirm.title')),
            React.createElement('div', { style: { fontSize: 14, lineHeight: 1.5 } },
              t('confirm.desc', { title: props.displayTitle })),
            React.createElement('div', { style: idRow }, t('confirm.id') + ': ' + props.sessionId),
            props.error && React.createElement('div', { role: 'alert', style: { color: 'crimson', fontSize: 13, marginBottom: 8 } }, props.error),
            React.createElement('div', { style: footer },
              React.createElement('button', { style: btnBase, disabled: props.busy, onClick: props.onCancel }, t('cancel')),
              React.createElement('button', {
                style: dangerBtn, disabled: props.busy,
                onClick: props.onConfirm,
              }, props.busy ? t('deleting') : t('confirm.action')))),
        ),
        document.body,
      );
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply: function (ctx) {
        var disposers = [];
        try {
          disposers.push(ctx.effect(function () {
            return ctx.locale.register(NS, DICTS);
          }, 'my-features: dictionaries'));
        } catch (e) {
          console.warn('my-features: locale register failed', e);
        }

        // 0.3.0 LocaleSnapshot exposes `active` (not `locale`); fall back zh.
        var currentLocale = 'zh';
        try {
          var snapshot = ctx.locale && ctx.locale.getSnapshot && ctx.locale.getSnapshot();
          var lid = snapshot && (typeof snapshot.active === 'string' ? snapshot.active
            : typeof snapshot.locale === 'string' ? snapshot.locale : '');
          if (lid.toLowerCase().indexOf('en') === 0) currentLocale = 'en';
        } catch { /* default zh */ }
        var dict = DICTS[currentLocale] || DICTS[currentLocale.split('-')[0]] || DICTS.zh;
        function t(key, vars) { return translate(dict, key, vars); }

        // Modal state lives on a tiny mutable holder; React re-renders via forceUpdate.
        var dialogState = { open: false, busy: false, error: null, sessionId: null, displayTitle: '' };
        var rerender = null;

        function closeDialog() {
          dialogState.open = false; dialogState.busy = false; dialogState.error = null;
          dialogState.sessionId = null; dialogState.displayTitle = '';
          if (rerender) rerender();
        }

        function requestUrl(logical) {
          try {
            var url = new URL(logical.replace(/^\/+/u, ''), document.baseURI);
            return url.pathname + url.search;
          } catch { return logical; }
        }

        function performDelete(sessionId) {
          dialogState.busy = true; dialogState.error = null;
          if (rerender) rerender();
          fetch(requestUrl('/dsh-my-features/delete'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId }),
          }).then(function (res) {
            return res.json().then(function (body) { return { ok: res.ok, body: body }; });
          }).then(function (r) {
            if (!r.ok) throw new Error(r.body && r.body.error ? r.body.error : 'HTTP ' + r.status);
            ctx.contextMenus.notify(t('success'), true);
            if (r.body && r.body.scheduleReferences && r.body.scheduleReferences.length > 0) {
              ctx.contextMenus.notify(t('schedule.warn') + ' ' + r.body.scheduleReferences.join(', '));
            }
            closeDialog();
          }).catch(function (err) {
            dialogState.busy = false;
            dialogState.error = t('failed') + ': ' + (err && err.message ? err.message : String(err));
            if (rerender) rerender();
          });
        }

        function openConfirm(target) {
          dialogState = {
            open: true, busy: false, error: null,
            sessionId: target.sessionId, displayTitle: target.displayTitle || target.sessionId,
          };
          if (rerender) rerender();
        }

        // Persistent dialog host so the modal survives menu teardown.
        function DialogHost() {
          var self = React.useRef(null);
          React.useEffect(function () {
            rerender = function () { if (self.current) self.current(); };
            return function () { rerender = null; };
          }, []);
          var force = React.useReducer(function (x) { return x + 1; }, 0)[1];
          self.current = force;
          return React.createElement(ConfirmDialog, {
            open: dialogState.open,
            busy: dialogState.busy,
            error: dialogState.error,
            sessionId: dialogState.sessionId,
            displayTitle: dialogState.displayTitle,
            t: t,
            onCancel: closeDialog,
            onConfirm: function () { performDelete(dialogState.sessionId); },
          });
        }

        try {
          disposers.push(ctx.effect(function () {
            return ctx.slots.inject('shell.overlay', function () {
              return ctx.slots.register({
                name: 'shell.overlay',
                id: 'my-features.confirm',
                locale: NS,
              }, DialogHost);
            });
          }, 'my-features: overlay'));
        } catch (e) {
          console.warn('my-features: overlay register failed', e);
        }

        // The menu is always registered; its visibility is decided per open
        // against the host's authoritative status, so toggling the switch in
        // settings applies immediately regardless of module load timing or
        // page reloads. A short cached flag keeps repeat opens instant while
        // still refreshing from the host after any change.
        var menuGate = { enabled: true, lastFetch: 0, inflight: null };
        function menuGateFetch() {
          var now = Date.now();
          if (now - menuGate.lastFetch < 2000) return menuGate.inflight;
          menuGate.inflight = fetch(requestUrl('/dsh-my-features/status'), { method: 'GET' }).then(function (res) {
            return res.json();
          }).then(function (body) {
            if (body && body.ok === true && typeof body.deleteEnabled === 'boolean') menuGate.enabled = body.deleteEnabled;
          }).catch(function () { /* keep last known state */ }).then(function () {
            menuGate.lastFetch = Date.now();
            menuGate.inflight = null;
          });
          return menuGate.inflight;
        }
        try {
          disposers.push(ctx.effect(function () {
            return ctx.contextMenus.register({
              id: 'session.delete',
              target: 'session',
              order: 700,
              resolve: function (target) {
                // Kick a fresh check in the background; render against the last
                // known state. The first open after startup or a toggle may
                // briefly show the previous state (sub-second self-correction).
                void menuGateFetch();
                if (!menuGate.enabled) return [];
                return [{
                  id: 'delete',
                  label: t('menu.delete'),
                  icon: { key: 'workspace.delete' },
                  danger: true,
                  separatorBefore: true,
                  run: function () { openConfirm(target); },
                }];
              },
            });
          }, 'my-features: menu'));
        } catch (e) {
          console.warn('my-features: menu register failed', e);
        }

        // ── Gateway settings section ─────────────────────────────────────────
        // Registered into the `settings.section` slot so it appears in the
        // DSH Settings page sidebar, exactly like other plugin settings cards.
        var gwDicts = {
          zh: {
            'nav': '我的功能',
            'deleteTab': '删除会话',
            'gatewayTab': '模型网关',
            'deleteEnabled': '启用「删除会话」右键菜单',
            'deleteHint': '关闭后，侧栏会话右键菜单不再显示「删除会话」入口。保存后插件自动重启生效。',
            'conn': '连接信息',
            'base': '连接地址',
            'copy': '复制',
            'copyConfig': '复制配置',
            'keyLabel': 'API Key',
            'show': '显示',
            'hide': '隐藏',
            'rotate': '重新生成 Key',
            'rotating': '重新生成中…',
            'copied': '已复制到剪贴板',
            'copiedFlash': '✓ 已复制',
            'copyFailed': '复制失败',
            'selfTest': '自检',
            'testing': '自检中…',
            'testOk': '网关可达',
            'testAuth': '鉴权',
            'testModels': '模型 {n} 个',
            'testFail': '不可达',
            'title': '本机 API 网关',
            'desc': '配置本地 OpenAI/Anthropic 兼容网关的监听地址、端口和默认模型。',
            'enabled': '启用网关',
            'host': '监听地址',
            'port': '端口',
            'provider': '默认 Provider',
            'model': '默认 Model',
            'providerDefault': '（默认，跟随 DSH 选择）',
            'lanEnabled': '启用局域网中继',
            'lanHost': '局域网监听地址',
            'lanPort': '局域网端口',
            'save': '保存',
            'saving': '保存中…',
            'saved': '已保存',
            'saveFailed': '保存失败',
            'hint': '留空 Provider/Model 时使用 DSH 当前默认模型选择。网关只监听回环地址。',
            'status': '运行状态',
            'running': '正在监听',
            'stopped': '未运行',
            'portActual': '实际端口',
            'error': '错误',
          },
          en: {
            'nav': 'My Features',
            'deleteTab': 'Delete Session',
            'gatewayTab': 'Model Gateway',
            'deleteEnabled': 'Enable the "Delete session" context menu',
            'deleteHint': 'When off, the "Delete session" entry disappears from the session context menu. The plugin restarts after saving.',
            'conn': 'Connection',
            'base': 'Base URL',
            'copy': 'Copy',
            'copyConfig': 'Copy config',
            'keyLabel': 'API Key',
            'show': 'Show',
            'hide': 'Hide',
            'rotate': 'Regenerate key',
            'rotating': 'Regenerating…',
            'copied': 'Copied to clipboard',
            'copiedFlash': '✓ Copied',
            'copyFailed': 'Copy failed',
            'selfTest': 'Self-test',
            'testing': 'Testing…',
            'testOk': 'Reachable',
            'testAuth': 'Auth',
            'testModels': '{n} models',
            'testFail': 'Unreachable',
            'title': 'Local API Gateway',
            'desc': 'Configure the local OpenAI/Anthropic-compatible gateway bind address, port and default model.',
            'enabled': 'Enable gateway',
            'host': 'Bind address',
            'port': 'Port',
            'provider': 'Default provider',
            'model': 'Default model',
            'lanEnabled': 'Enable LAN relay',
            'lanHost': 'LAN bind address',
            'lanPort': 'LAN port',
            'save': 'Save',
            'saving': 'Saving…',
            'saved': 'Saved',
            'saveFailed': 'Save failed',
            'hint': 'Leave provider/model empty to use the DSH current default model selection. The gateway binds loopback only.',
            'status': 'Runtime status',
            'running': 'Listening',
            'stopped': 'Stopped',
            'portActual': 'Actual port',
            'error': 'Error',
          },
        };

        var gwState = {
          config: {
            deleteEnabled: true,
            gatewayEnabled: true,
            gatewayHost: '127.0.0.1',
            gatewayPort: 18726,
            gatewayProvider: '',
            gatewayModel: '',
            lanEnabled: false,
            lanHost: '0.0.0.0',
            lanPort: 0,
          },
          status: null,
          key: { value: '', shown: false },
          test: null,
          copiedTag: null,
          busy: false,
          message: '',
          error: '',
        };
        var gwRerender = null;

        function gwT(key) {
          var loc = typeof currentLocale === 'string' ? currentLocale : '';
          var d = gwDicts[loc] || gwDicts[loc.split('-')[0]] || gwDicts.zh;
          return d[key] || key;
        }

        function gwLoadConfigFrom(c) {
          if (!c) return;
          gwState.config = {
            deleteEnabled: c.deleteEnabled !== false,
            gatewayEnabled: c.gatewayEnabled !== false,
            gatewayHost: String(c.gatewayHost || '127.0.0.1'),
            gatewayPort: Number(c.gatewayPort) || 18726,
            gatewayProvider: String(c.gatewayProvider || ''),
            gatewayModel: String(c.gatewayModel || ''),
            lanEnabled: c.lanEnabled === true,
            lanHost: String(c.lanHost || '0.0.0.0'),
            lanPort: Number(c.lanPort) || 0,
          };
        }

        function gwLoadConfig() {
          // Prefer the host's live status: the entry-options snapshot taken at
          // module load can go stale after a save from another tab or a port
          // change, which made the form show a different port than the one
          // actually listening.
          try {
            var entry = ctx.fiber && ctx.fiber.entry;
            gwLoadConfigFrom(entry && entry.options && entry.options.config);
          } catch (e) { /* use defaults */ }
          if (gwRerender) gwRerender();
        }

        function gwLoadStatus() {
          fetch(requestUrl('/dsh-my-features/status'), { method: 'GET' }).then(function (res) {
            return res.json();
          }).then(function (body) {
            gwState.status = body && body.ok === true ? body : null;
            // Share the fresh status with the menu gate so right-click opens
            // right after a panel status refresh see the new toggle value.
            if (body && body.ok === true && typeof body.deleteEnabled === 'boolean') {
              menuGate.enabled = body.deleteEnabled;
              menuGate.lastFetch = Date.now();
            }
            // Re-sync the form with the host's live config so displayed values
            // (ports, host, model…) never drift behind what is running.
            if (body && body.ok === true) gwLoadConfigFrom(body.config);
            if (gwRerender) gwRerender();
          }).catch(function () {
            gwState.status = null;
            if (gwRerender) gwRerender();
          });
        }

        function gwLoadKey() {
          fetch(requestUrl('/dsh-my-features/key'), { method: 'GET' }).then(function (res) {
            return res.json();
          }).then(function (body) {
            if (body && body.ok === true) gwState.key.value = body.key || '';
            if (gwRerender) gwRerender();
          }).catch(function () { if (gwRerender) gwRerender(); });
        }

        function gwCopy(text, tag) {
          var flashTag = tag || 'generic';
          navigator.clipboard.writeText(String(text)).then(function () {
            gwState.message = gwT('copied');
            gwState.copiedTag = flashTag;
            if (gwRerender) gwRerender();
            setTimeout(function () {
              if (gwState.copiedTag === flashTag) {
                gwState.copiedTag = null;
                if (gwRerender) gwRerender();
              }
            }, 1600);
          }).catch(function () {
            gwState.error = gwT('copyFailed');
            if (gwRerender) gwRerender();
          });
        }

        function gwRotateKey() {
          gwState.busy = true;
          if (gwRerender) gwRerender();
          fetch(requestUrl('/dsh-my-features/rotate-key'), { method: 'POST' }).then(function (res) {
            return res.json();
          }).then(function (body) {
            gwState.busy = false;
            if (body && body.ok === true) {
              gwState.key.value = body.key || '';
              gwState.message = gwT('copied');
            } else {
              gwState.error = (body && body.error) || 'rotate failed';
            }
            if (gwRerender) gwRerender();
          }).catch(function (err) {
            gwState.busy = false;
            gwState.error = gwT('saveFailed') + ': ' + (err && err.message ? err.message : String(err));
            if (gwRerender) gwRerender();
          });
        }

        function gwSelfTest() {
          gwState.test = { pending: true };
          if (gwRerender) gwRerender();
          fetch(requestUrl('/dsh-my-features/self-test'), { method: 'GET' }).then(function (res) {
            return res.json();
          }).then(function (body) {
            gwState.test = body || null;
            if (gwRerender) gwRerender();
          }).catch(function () {
            gwState.test = { reachable: false, reason: 'request failed' };
            if (gwRerender) gwRerender();
          });
        }

        function gwSave(immediate) {
          gwState.busy = true; gwState.message = ''; gwState.error = '';
          if (gwRerender) gwRerender();
          var payload = Object.assign({}, gwState.config);
          fetch(requestUrl('/dsh-my-features/config'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }).then(function (res) { return res.json(); }).then(function (body) {
            gwState.busy = false;
            if (body && body.ok === true) {
              gwState.message = gwT('saved');
              // Keep the menu gate in sync immediately; the host restarts in
              // the background with the same values.
              if (typeof payload.deleteEnabled === 'boolean') {
                menuGate.enabled = payload.deleteEnabled;
                menuGate.lastFetch = Date.now();
              }
              // The host restarts the plugin to apply the new config; refresh
              // the snapshot (and runtime status) once it is back up.
              setTimeout(function () { gwLoadConfig(); gwLoadStatus(); }, 1500);
            } else {
              gwState.error = gwT('saveFailed') + ': ' + (body && body.error ? body.error : 'unknown error');
              // Revert the toggle so the checkbox reflects the real state.
              if (immediate) { gwLoadConfig(); gwLoadStatus(); }
            }
            if (gwRerender) gwRerender();
          }).catch(function (err) {
            gwState.busy = false;
            gwState.error = gwT('saveFailed') + ': ' + (err && err.message ? err.message : String(err));
            if (immediate) { gwLoadConfig(); gwLoadStatus(); }
            if (gwRerender) gwRerender();
          });
        }

        function GatewaySection(props) {
          var force = React.useReducer(function (x) { return x + 1; }, 0)[1];
          React.useEffect(function () {
            gwRerender = force;
            gwLoadConfig();
            gwLoadStatus();
            gwLoadKey();
            return function () { gwRerender = null; };
          }, []);

          var c = gwState.config;
          var s = gwState.status;
          var inputStyle = {
            width: '100%', padding: '6px 8px', borderRadius: 6, fontSize: 13,
            border: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.2))',
            background: 'var(--dsw-alias-bg-input, #fff)', color: 'inherit',
            boxSizing: 'border-box',
          };
          var labelStyle = { display: 'block', fontSize: 12, marginBottom: 4, opacity: 0.8 };
          var rowStyle = { marginBottom: 12 };
          var checkStyle = { marginRight: 6 };
          var btnStyle = {
            minWidth: 76, height: 30, padding: '0 12px', borderRadius: 8,
            fontSize: 13, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.2))',
            background: 'var(--dsw-alias-state-primary, #0a84ff)', color: '#fff',
            borderColor: 'transparent',
          };

          var tabState = React.useState('delete');
          var tab = tabState[0];
          var setTab = tabState[1];
          var tabBtnStyle = function (active) {
            return {
              padding: '6px 14px', fontSize: 13, cursor: 'pointer',
              background: 'transparent', color: 'inherit', border: 'none',
              borderBottom: active ? '2px solid var(--dsw-alias-brand-primary, #0a84ff)' : '2px solid transparent',
              opacity: active ? 1 : 0.65,
            };
          };
          var deleteTab = React.createElement('div', null,
            React.createElement('div', { style: rowStyle },
              React.createElement('label', null,
                React.createElement('input', {
                  type: 'checkbox', style: checkStyle, checked: c.deleteEnabled,
                  onChange: function (e) {
                    c.deleteEnabled = e.target.checked;
                    // Immediate effect: persist right away, no Save button.
                    gwSave(true);
                  },
                }),
                gwT('deleteEnabled'))),
            React.createElement('div', { style: { fontSize: 11, opacity: 0.6 } }, gwT('deleteHint')));
          var statusBlock = s && React.createElement('div', { style: { fontSize: 12, marginBottom: 12, padding: 8, borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(0,0,0,0.04))' } },
            React.createElement('div', null, gwT('status') + ': ' + (s.gateway && s.gateway.running ? gwT('running') : gwT('stopped'))),
            s.gateway && s.gateway.running && React.createElement('div', null, gwT('portActual') + ': ' + s.gateway.actualPort),
            s.lan && s.lan.running && React.createElement('div', null, 'LAN ' + gwT('portActual') + ': ' + s.lan.actualPort),
            s.lan && s.lan.error && React.createElement('div', { style: { color: 'crimson' } }, 'LAN: ' + s.lan.error),
            s.gateway && s.gateway.error && React.createElement('div', { style: { color: 'crimson' } }, gwT('error') + ': ' + s.gateway.error));
          var connBase = s && s.gateway && s.gateway.running ? 'http://127.0.0.1:' + s.gateway.actualPort + '/v1' : '';
          var miniBtn = {
            marginLeft: 8, padding: '2px 8px', fontSize: 11, cursor: 'pointer', borderRadius: 6,
            border: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.2))', background: 'transparent', color: 'inherit',
          };
          var providerList = [];
          var modelOptions = [];
          var seenIds = {};
          if (s && Array.isArray(s.models)) {
            var seen = {};
            for (var mi = 0; mi < s.models.length; mi++) {
              var owned = String(s.models[mi].owned_by ?? '');
              if (owned !== '' && !seen[owned]) { seen[owned] = true; providerList.push(owned); }
            }
            var filtered = s.models
              .filter(function (m) { return c.gatewayProvider === '' || m.owned_by === c.gatewayProvider; })
              .map(function (m) { return { id: String(m.id), owned: String(m.owned_by ?? '') }; });
            for (var oi = 0; oi < filtered.length; oi++) {
              var mid = filtered[oi].id;
              if (seenIds[mid]) continue;
              seenIds[mid] = true;
              // Catalog ids are `model@provider`; display the bare model name
              // (plus the provider in "default" mode) and keep the qualified
              // form as the value so requests stay unambiguous.
              var at = mid.lastIndexOf('@');
              var label = (at > 0 ? mid.slice(0, at) : mid) + (c.gatewayProvider === '' ? '（' + filtered[oi].owned + '）' : '');
              modelOptions.push({ value: mid, label: label });
            }
          }
          if (c.gatewayProvider !== '' && providerList.indexOf(c.gatewayProvider) === -1) providerList.push(c.gatewayProvider);
          if (c.gatewayModel !== '' && !seenIds[c.gatewayModel]) modelOptions.unshift({ value: c.gatewayModel, label: c.gatewayModel });
          var gatewayTab = React.createElement('div', null,
            React.createElement('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, gwT('title')),
            React.createElement('div', { style: { fontSize: 13, fontWeight: 600, margin: '12px 0 8px' } }, gwT('conn')),
            React.createElement('div', { style: { fontSize: 12, marginBottom: 8 } },
              gwT('base') + ': ',
              React.createElement('b', null, connBase === '' ? '—' : connBase),
              connBase === '' ? null : React.createElement('button', { type: 'button', style: miniBtn, onClick: function () { gwCopy(connBase, 'base'); } }, gwT('copy')),
              gwState.copiedTag === 'base' ? React.createElement('span', { style: { marginLeft: 6, color: 'green', fontSize: 11 } }, gwT('copiedFlash')) : null,
              connBase === '' || gwState.key.value === '' ? null : React.createElement('button', { type: 'button', style: miniBtn, onClick: function () { gwCopy('base_url: ' + connBase + '\napi_key: ' + gwState.key.value, 'config'); } }, gwT('copyConfig')),
              gwState.copiedTag === 'config' ? React.createElement('span', { style: { marginLeft: 6, color: 'green', fontSize: 11 } }, gwT('copiedFlash')) : null),
            React.createElement('div', { style: { fontSize: 12, marginBottom: 8 } },
              gwT('keyLabel') + ': ',
              React.createElement('b', null, gwState.key.value === '' ? '—' : (gwState.key.shown ? gwState.key.value : '•'.repeat(Math.min(gwState.key.value.length, 12)))),
              gwState.key.value === '' ? null : React.createElement('button', { type: 'button', style: miniBtn, onClick: function () { gwState.key.shown = !gwState.key.shown; if (gwRerender) gwRerender(); } }, gwState.key.shown ? gwT('hide') : gwT('show')),
              gwState.key.value === '' ? null : React.createElement('button', { type: 'button', style: miniBtn, onClick: function () { gwCopy(gwState.key.value, 'key'); } }, gwT('copy')),
              gwState.copiedTag === 'key' ? React.createElement('span', { style: { marginLeft: 6, color: 'green', fontSize: 11 } }, gwT('copiedFlash')) : null,
              React.createElement('button', { type: 'button', style: miniBtn, disabled: gwState.busy, onClick: function () { gwRotateKey(); } }, gwState.busy ? gwT('rotating') : gwT('rotate'))),
            React.createElement('div', { style: { fontSize: 12, marginBottom: 12 } },
              React.createElement('button', { type: 'button', style: miniBtn, disabled: gwState.test !== null && gwState.test.pending === true, onClick: function () { gwSelfTest(); } }, gwState.test !== null && gwState.test.pending === true ? gwT('testing') : gwT('selfTest')),
              gwState.test !== null && gwState.test.pending !== true ? React.createElement('span', { style: { marginLeft: 8, color: gwState.test.reachable === true ? 'green' : 'crimson' } },
                gwState.test.reachable === true
                  ? gwT('testOk') + ' · ' + gwT('testAuth') + ': ' + (gwState.test.authEnforced === true ? '✓' : '✗') + ' · ' + gwT('testModels').replace('{n}', String(gwState.test.models ?? 0))
                  : gwT('testFail') + (gwState.test.reason ? ' — ' + gwState.test.reason : '')) : null),
            React.createElement('div', { style: rowStyle },
              React.createElement('label', null,
                React.createElement('input', {
                  type: 'checkbox', style: checkStyle, checked: c.gatewayEnabled,
                  onChange: function (e) { c.gatewayEnabled = e.target.checked; if (gwRerender) gwRerender(); },
                }),
                gwT('enabled'))),

            // Host
            React.createElement('div', { style: rowStyle },
              React.createElement('label', { style: labelStyle }, gwT('host')),
              React.createElement('input', {
                style: inputStyle, value: c.gatewayHost,
                onChange: function (e) { c.gatewayHost = e.target.value; if (gwRerender) gwRerender(); },
              })),

            // Port
            React.createElement('div', { style: rowStyle },
              React.createElement('label', { style: labelStyle }, gwT('port')),
              React.createElement('input', {
                style: inputStyle, type: 'number', min: 0, max: 65535, value: c.gatewayPort,
                onChange: function (e) { c.gatewayPort = Number(e.target.value) || 0; if (gwRerender) gwRerender(); },
              })),

            // Provider
            React.createElement('div', { style: rowStyle },
              React.createElement('label', { style: labelStyle }, gwT('provider')),
              React.createElement('select', {
                style: inputStyle, value: c.gatewayProvider,
                onChange: function (e) {
                  c.gatewayProvider = e.target.value;
                  // The model list is filtered by provider, so a previously
                  // chosen model may not belong to the new one — reset it.
                  c.gatewayModel = '';
                  e.target.blur();
                  if (gwRerender) gwRerender();
                },
              },
                React.createElement('option', { value: '' }, gwT('providerDefault')),
                providerList.map(function (p) { return React.createElement('option', { value: p, key: p }, p); }))),

            // Model
            React.createElement('div', { style: rowStyle },
              React.createElement('label', { style: labelStyle }, gwT('model')),
              React.createElement('select', {
                style: inputStyle, value: c.gatewayModel,
                onChange: function (e) { c.gatewayModel = e.target.value; e.target.blur(); if (gwRerender) gwRerender(); },
              },
                React.createElement('option', { value: '' }, gwT('providerDefault')),
                modelOptions.map(function (o) { return React.createElement('option', { value: o.value, key: o.value }, o.label); }))),

            // LAN section
            React.createElement('div', { style: { borderTop: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.1))', paddingTop: 12, marginTop: 4 } },
              React.createElement('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, 'LAN'),
              React.createElement('div', { style: rowStyle },
                React.createElement('label', null,
                  React.createElement('input', {
                    type: 'checkbox', style: checkStyle, checked: c.lanEnabled,
                    onChange: function (e) {
                      c.lanEnabled = e.target.checked;
                      if (c.lanEnabled) {
                        // Convenience defaults: prefill the detected LAN IP and
                        // reuse the gateway port (allowed for a specific address).
                        const isNewHost = c.lanHost === '' || c.lanHost === '0.0.0.0' || c.lanHost === '::';
                        const addresses = s && s.lan && Array.isArray(s.lan.addresses) ? s.lan.addresses : [];
                        if (isNewHost && addresses.length > 0) c.lanHost = String(addresses[0]);
                        if (!c.lanPort) c.lanPort = c.gatewayPort;
                      }
                      if (gwRerender) gwRerender();
                    },
                  }),
                  gwT('lanEnabled'))),
              c.lanEnabled && React.createElement('div', null,
                React.createElement('div', { style: rowStyle },
                  React.createElement('label', { style: labelStyle }, gwT('lanHost')),
                  React.createElement('input', {
                    style: inputStyle, value: c.lanHost,
                    onChange: function (e) { c.lanHost = e.target.value; if (gwRerender) gwRerender(); },
                  })),
                React.createElement('div', { style: rowStyle },
                  React.createElement('label', { style: labelStyle }, gwT('lanPort')),
                  React.createElement('input', {
                    style: inputStyle, type: 'number', min: 0, max: 65535, value: c.lanPort, placeholder: '0 = 自动分配随机端口',
                    onChange: function (e) { c.lanPort = Number(e.target.value) || 0; if (gwRerender) gwRerender(); },
                  })))),

            // Hint
            React.createElement('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 12 } }, gwT('hint')), statusBlock);

          return React.createElement('div', { style: { padding: 4 } },
            React.createElement('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 12 } }, gwT('nav')),
            React.createElement('div', { style: { display: 'flex', gap: 4, marginBottom: 16, borderBottom: '1px solid var(--dsw-alias-border-l, rgba(9,9,11,0.15))' } },
              React.createElement('button', { type: 'button', style: tabBtnStyle(tab === 'delete'), onClick: function () { setTab('delete'); } }, gwT('deleteTab')),
              React.createElement('button', { type: 'button', style: tabBtnStyle(tab === 'gateway'), onClick: function () { setTab('gateway'); } }, gwT('gatewayTab'))),
            tab === 'delete' ? deleteTab : gatewayTab,

            // Message / error
            gwState.message && React.createElement('div', { style: { fontSize: 12, color: 'green', marginBottom: 8 } }, gwState.message),
            gwState.error && React.createElement('div', { style: { fontSize: 12, color: 'crimson', marginBottom: 8 } }, gwState.error),

            // Save button — gateway tab only; the delete-session toggle
            // persists immediately on change.
            tab === 'gateway' && React.createElement('button', {
              style: btnStyle, disabled: gwState.busy,
              onClick: function () { gwSave(false); },
            }, gwState.busy ? gwT('saving') : gwT('save')),
          );
        }

        // Register into `settings.section` — the slot that renders plugin
        // settings cards in the DSH Settings page sidebar. This is the same
        // pattern used by dsh-connect-workbuddy-gateway, dsh-llm-qwen-subscription,
        // dsh-codearts, and dsh-get-it-for-free.
        try {
          disposers.push(ctx.effect(function () {
            return ctx.slots.inject('settings.section', function () {
              return ctx.slots.register({
                name: 'settings.section',
                id: 'my-features',
                order: 50,
                label: function () { return gwT('nav'); },
              }, GatewaySection);
            });
          }, 'my-features: gateway settings section'));
        } catch (e) {
          console.warn('my-features: gateway settings section register failed', e);
        }

        return function dispose() {
          for (var i = disposers.length - 1; i >= 0; i--) {
            try { disposers[i](); } catch { /* ignore */ }
          }
        };
      },
    };
  },
});
