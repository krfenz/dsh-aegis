// dsh-aegis web client: one AEGIS chip in the composer dock that opens an
// inline guard panel. It is the whole visual surface of the plugin — there is no
// page, no route and no iframe.
//
// Layout rules this file follows (see the host's docs/subsystems/ui-plugin.md):
//   * the factory is side-effect free — the style sheet is a React element
//     rendered inside the panel host, so unmounting the plugin removes it, and
//     every timer is cleared on unmount;
//   * the panel stays inside `conversation.composer.dock`'s own flow: it is a
//     flex sibling of the chip, never a fixed overlay, so it cannot cover host
//     controls and never depends on guessed viewport coordinates;
//   * all copy goes through the `aegis` locale namespace and falls back to a
//     literal, so a missing dictionary never renders a raw key;
//   * colours are theme tokens with a neutral fallback for each, so the panel
//     follows light and dark themes.
window.__ModuleLoader__.load({
  id: 'dsh-aegis',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** English fallbacks; `t` from the locale service overrides each when present. */
    const FALLBACK = {
      chip: 'AEGIS 守门',
      chipOpen: 'AEGIS 守门',
      chipHint: 'Aegis 守门 status',
      title: 'Aegis 守门',
      toggle: 'Toggle',
      snapshot: 'Checkpoint',
      refresh: 'Refresh',
      close: 'Close',
      empty: 'No status yet.',
      busy: 'Working…',
      unknownCommand: 'The command returned no result.',
      hint: 'Read-only report · gates live in the tool pipeline',
      flashToggle: 'toggled',
      flashSnapshot: 'checkpoint',
      flashRefresh: 'refreshed',
    }

    /**
     * Translate one key, falling back when the locale service is absent or the
     * namespace has no dictionary for it.
     * @param t - slot-provided translate function (optional).
     * @param key - key inside the `aegis` namespace.
     */
    function say(t, key) {
      const fallback = FALLBACK[key] ?? key
      if (typeof t !== 'function') return fallback
      try {
        const value = t(key)
        return typeof value === 'string' && value.length > 0 && value !== key ? value : fallback
      } catch {
        return fallback
      }
    }

    const STYLE = [
      '.aegis-dock{display:flex;flex-direction:column;align-items:flex-start;gap:6px;min-width:0;font:inherit}',
      '.aegis-chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 10px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l1,#e3e5ea);',
      'background:var(--dsw-alias-button-floating-fill,rgba(255,255,255,.86));',
      'color:var(--dsw-alias-label-tertiary,#6b7280);',
      'font:600 10.5px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;cursor:pointer;',
      'transition:color 120ms ease,background 120ms ease,border-color 120ms ease}',
      '.aegis-chip:hover{color:var(--dsw-alias-label-primary,#111827);background:var(--dsw-alias-card-fill-hover,#f3f4f6)}',
      '.aegis-chip[aria-expanded="true"]{color:var(--dsw-alias-state-business-primary,#2563eb);',
      'border-color:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.aegis-chip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:2px}',
      '.aegis-panel{order:-1;display:flex;flex-direction:column;gap:7px;box-sizing:border-box;',
      'width:min(340px,62vw);min-width:0;max-height:min(42vh,320px);padding:9px 10px 10px;',
      'border:1px solid var(--dsw-alias-border-l1,#e3e5ea);border-radius:10px;',
      'background:var(--dsw-alias-card-fill,#fff);box-shadow:0 6px 20px rgba(15,23,42,.10);',
      'color:var(--dsw-alias-label-primary,#111827);font-size:12px;line-height:1.4}',
      '@media (prefers-reduced-motion:no-preference){.aegis-panel{animation:aegis-in 120ms ease-out}}',
      '@keyframes aegis-in{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}',
      '.aegis-head{display:flex;align-items:center;gap:8px;flex:0 0 auto}',
      '.aegis-title{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase}',
      '.aegis-flash{margin-left:auto;font-size:10px;color:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.aegis-icon{flex:0 0 auto;height:20px;width:20px;padding:0;border:0;border-radius:5px;cursor:pointer;',
      'background:transparent;color:var(--dsw-alias-label-tertiary,#6b7280);font-size:14px;line-height:1}',
      '.aegis-icon:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));',
      'color:var(--dsw-alias-label-primary,#111827)}',
      '.aegis-body{flex:1 1 auto;min-height:34px;max-height:min(28vh,190px);overflow:auto;',
      'white-space:pre-wrap;overflow-wrap:anywhere;',
      'font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
      'color:var(--dsw-alias-label-tertiary,#4b5563)}',
      '.aegis-body[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.aegis-foot{display:flex;flex-wrap:wrap;gap:6px;flex:0 0 auto}',
      '.aegis-action{height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#e3e5ea);',
      'background:transparent;color:var(--dsw-alias-label-primary,#111827);font-size:11px;line-height:22px;cursor:pointer}',
      '.aegis-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06))}',
      '.aegis-action:disabled{opacity:.5;cursor:default}',
      '.aegis-hint{margin:0;flex:0 0 auto;font-size:10px;line-height:1.35;',
      'color:var(--dsw-alias-label-tertiary,#6b7280)}',
    ].join('')

    /**
     * Render one `/aegis` result into panel text, remembering whether it failed.
     * @param outcome - value resolved by `remote.commands.execute`.
     * @returns display text and tone.
     */
    function readOutcome(outcome, t) {
      if (outcome === undefined || outcome === null) return { text: say(t, 'unknownCommand'), tone: 'error' }
      if (outcome.ok === false) {
        const message = outcome.error?.message ?? outcome.error?.code ?? ''
        return { text: `${say(t, 'unknownCommand')}${message.length > 0 ? ` · ${message}` : ''}`, tone: 'error' }
      }
      const value = outcome.value
      if (value === undefined || value === null) return { text: say(t, 'unknownCommand'), tone: 'error' }
      const result = value.result ?? value
      const text = typeof result?.text === 'string' && result.text.length > 0 ? result.text : ''
      if (result?.kind === 'error') return { text: text.length > 0 ? text : say(t, 'unknownCommand'), tone: 'error' }
      return { text: text.length > 0 ? text : say(t, 'unknownCommand'), tone: text.length > 0 ? 'ok' : 'error' }
    }

    /**
     * Build the dock entry: a chip plus an inline panel that runs `/aegis`
     * through the session command service.
     * @param runCommand - (sessionId, line) → remote command envelope.
     */
    function makeControl(runCommand) {
      return function AegisDock(props) {
        const sessionId = props?.sessionId
        const t = props?.t
        const [open, setOpen] = React.useState(false)
        const [busy, setBusy] = React.useState(false)
        const [text, setText] = React.useState('')
        const [tone, setTone] = React.useState('neutral')
        const [flash, setFlash] = React.useState('')
        const alive = React.useRef(true)
        const flashTimer = React.useRef(null)
        React.useEffect(() => () => {
          alive.current = false
          if (flashTimer.current !== null) clearTimeout(flashTimer.current)
        }, [])

        const run = React.useCallback(async (line, flashKey) => {
          if (busy || sessionId === undefined || sessionId === null) return
          setBusy(true)
          try {
            const outcome = await runCommand(sessionId, line)
            if (!alive.current) return
            const next = readOutcome(outcome, t)
            setText(next.text)
            setTone(next.tone)
            setFlash(say(t, flashKey))
            if (flashTimer.current !== null) clearTimeout(flashTimer.current)
            flashTimer.current = setTimeout(() => {
              if (alive.current) setFlash('')
            }, 2000)
          } catch (error) {
            if (!alive.current) return
            setText(String(error?.message ?? error))
            setTone('error')
          } finally {
            if (alive.current) setBusy(false)
          }
        }, [busy, sessionId, t, runCommand])

        // Opening the panel loads the current status, so it is never blank.
        React.useEffect(() => {
          if (open && text === '' && !busy) void run('/aegis status', 'flashRefresh')
        }, [open, text, busy, run])

        const disabled = busy || sessionId === undefined || sessionId === null
        return h('div', { className: 'aegis-dock' }, [
          h('style', { key: 'style' }, STYLE),
          open
            ? h('section', {
              key: 'panel',
              className: 'aegis-panel',
              role: 'region',
              'aria-label': say(t, 'title'),
            }, [
              h('header', { key: 'head', className: 'aegis-head' }, [
                h('span', { key: 'title', className: 'aegis-title' }, say(t, 'title')),
                flash === '' ? null : h('span', { key: 'flash', className: 'aegis-flash' }, flash),
                h('button', {
                  key: 'close',
                  type: 'button',
                  className: 'aegis-icon',
                  'aria-label': say(t, 'close'),
                  onClick: () => setOpen(false),
                }, '×'),
              ]),
              h('div', {
                key: 'body',
                className: 'aegis-body',
                'data-tone': tone,
                role: 'status',
              }, busy && text === '' ? say(t, 'busy') : text.length > 0 ? text : say(t, 'empty')),
              h('div', { key: 'foot', className: 'aegis-foot' }, [
                h('button', {
                  key: 'toggle',
                  type: 'button',
                  className: 'aegis-action',
                  disabled,
                  onClick: () => void run('/aegis toggle', 'flashToggle'),
                }, say(t, 'toggle')),
                h('button', {
                  key: 'snapshot',
                  type: 'button',
                  className: 'aegis-action',
                  disabled,
                  onClick: () => void run('/aegis checkpoint', 'flashSnapshot'),
                }, say(t, 'snapshot')),
                h('button', {
                  key: 'refresh',
                  type: 'button',
                  className: 'aegis-action',
                  disabled,
                  onClick: () => void run('/aegis status', 'flashRefresh'),
                }, say(t, 'refresh')),
              ]),
              h('p', { key: 'hint', className: 'aegis-hint' }, say(t, 'hint')),
            ])
            : null,
          h('button', {
            key: 'chip',
            type: 'button',
            className: 'aegis-chip',
            'aria-expanded': open,
            'aria-label': say(t, 'chipHint'),
            title: say(t, 'chipHint'),
            onMouseDown: (event) => event.preventDefault(),
            onClick: () => setOpen(value => !value),
          }, open ? say(t, 'chipOpen') : say(t, 'chip')),
        ])
      }
    }

    /** Panel copy in both baseline locales; the host's locale service owns the active one. */
    const DICTIONARIES = {
      en: FALLBACK,
      zh: {
        chip: 'AEGIS',
        chipOpen: 'AEGIS',
        chipHint: 'Aegis 守门状态',
        title: 'Aegis 守门',
        toggle: '切换',
        snapshot: '检查点',
        refresh: '刷新',
        close: '关闭',
        empty: '还没有状态。',
        busy: '处理中…',
        unknownCommand: '命令没有返回结果。',
        hint: '只读报告 · 拦截发生在工具流水线内',
        flashToggle: '已切换',
        flashSnapshot: '已建检查点',
        flashRefresh: '已刷新',
      },
    }

    /**
     * Plugin body: register the chip in the composer dock and its dictionaries.
     * @param ctx - client cordis context.
     */
    function apply(ctx) {
      const runCommand = async (sessionId, line) => {
        const commands = ctx?.remote?.commands
        if (typeof commands?.execute !== 'function') {
          return { ok: false, error: { message: 'the session command service is unavailable' } }
        }
        return commands.execute(sessionId, line, [])
      }
      const Entry = makeControl(runCommand)
      const installDictionaries = () => {
        const locale = ctx?.get?.('locale')
        if (typeof locale?.register !== 'function') return false
        ctx.effect(() => locale.register('aegis', DICTIONARIES), 'aegis: dictionaries')
        return true
      }
      // The locale service may mount after this plugin; register on arrival too.
      if (!installDictionaries() && typeof ctx.inject === 'function') {
        ctx.inject(['locale'], () => { installDictionaries() })
      }
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'aegis.master',
        order: 900,
        locale: 'aegis',
        inject: () => ({}),
      }, Entry))
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply,
      /** Internals for tests: copy resolution, result parsing, and the sheet text. */
      __test: { say, readOutcome, DICTIONARIES, FALLBACK, STYLE, makeControl },
    }
  },
})
