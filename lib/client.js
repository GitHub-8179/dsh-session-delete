/**
 * dsh-session-delete — client half.
 *
 * Adds a "删除会话 / Delete session" entry to the session context menu
 * (order 700, after the built-in archive item at 600, with a separator and
 * the danger styling). The confirmation modal shows the display title and
 * the raw session id; cancelling has zero side effects — the delete request
 * only fires on confirm.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: function (require) {
    var React = require('react');
    var ReactDOM = require('react-dom');
    var ui = require('@deepseek-ai/dsh-client-ui-primitives');
    var Modal = ui.Modal;
    var Button = ui.Button;

    var NS = 'session-delete';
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
              React.createElement(Button, { variant: 'outline', disabled: props.busy, onClick: props.onCancel }, t('cancel')),
              React.createElement(Button, {
                variant: 'outline', disabled: props.busy,
                className: props.dangerClassName,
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
          }, 'session-delete: dictionaries'));
        } catch (e) {
          console.warn('session-delete: locale register failed', e);
        }

        var currentLocale = 'zh';
        try {
          var snapshot = ctx.locale && ctx.locale.getSnapshot && ctx.locale.getSnapshot();
          if (snapshot && typeof snapshot.locale === 'string') currentLocale = snapshot.locale;
        } catch { /* default zh */ }
        var dict = DICTS[currentLocale] || DICTS[currentLocale.split('-')[0]] || DICTS.zh;
        function t(key, vars) { return translate(dict, key, vars); }

        // Modal state lives on a tiny immutable holder; React re-renders via forceUpdate.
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
          fetch(requestUrl('/api/session.delete'), {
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
                id: 'session-delete.confirm',
                locale: NS,
              }, DialogHost);
            });
          }, 'session-delete: overlay'));
        } catch (e) {
          console.warn('session-delete: overlay register failed', e);
        }

        try {
          disposers.push(ctx.effect(function () {
            return ctx.contextMenus.register({
              id: 'session.delete',
              target: 'session',
              order: 700,
              resolve: function (target) {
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
          }, 'session-delete: menu'));
        } catch (e) {
          console.warn('session-delete: menu register failed', e);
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
