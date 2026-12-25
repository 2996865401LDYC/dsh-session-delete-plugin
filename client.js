/**
 * @local/dsh-session-delete — browser half.
 *
 * Adds a danger "Delete session" action to the Web GUI Session context menu
 * (sidebar row menu, header menu, …). The click asks for confirmation, calls
 * the host half's authenticated HTTP bridge (`POST /session-delete/api`),
 * shows the outcome through the shared menu toast, and refreshes the Session
 * list so the deleted row disappears everywhere.
 *
 * Failure feedback keeps the host error text (for example the live-session
 * refusal) instead of a generic label, mapped to a localized message for the
 * known live case.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete',
  factory() {
    const NS = 'sessionDelete'
    const dictionaries = {
      zh: {
        'menu.deleteSession': '删除会话',
        'confirm.title': '删除会话',
        'confirm.body': '将永久删除该会话及其全部历史记录，无法恢复。确定删除？',
        'delete.done': '已删除会话',
        'delete.live': '会话正在进行中且无法自动停止',
        'delete.failed': '删除失败',
      },
      en: {
        'menu.deleteSession': 'Delete session',
        'confirm.title': 'Delete session',
        'confirm.body': 'This permanently deletes the session and its entire history. It cannot be undone. Delete it?',
        'delete.done': 'Session deleted',
        'delete.live': 'Session is live and could not be stopped automatically',
        'delete.failed': 'Delete failed',
      },
    }

    /** POST one delete request to the host bridge; resolves, or throws with the host error text. */
    function deleteViaApi(sessionId) {
      return fetch('/session-delete/api', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'delete', sessionId }),
      }).then(async (response) => {
        let body = null
        try { body = await response.json() } catch { /* non-JSON failure body */ }
        if (response.ok && body && body.ok === true) return body
        const detail = typeof body?.error === 'string' && body.error.length > 0 ? body.error : `HTTP ${response.status}`
        throw new Error(detail)
      })
    }

    /**
     * Confirm, delete, refresh the Session list, and report through the menu
     * toast. Cancellation resolves normally; failures report the host's text.
     */
    function runDelete(deps, t, sessionId, displayTitle) {
      const name = typeof displayTitle === 'string' && displayTitle.length > 0 ? displayTitle : sessionId
      const confirmed = window.confirm(`${t('confirm.title')}\n${name}\n\n${sessionId}\n\n${t('confirm.body')}`)
      if (!confirmed) return undefined
      return deleteViaApi(sessionId).then(() => {
        try { deps.sessions?.refresh?.() } catch { /* list refresh is best-effort */ }
        deps.notify(t('delete.done'), true)
      }).catch((error) => {
        const raw = error instanceof Error ? error.message : String(error)
        if (raw.includes('is live in this process')) {
          deps.notify(`${t('delete.live')}: ${sessionId}`, false)
        } else {
          deps.notify(`${t('delete.failed')}: ${raw}`, false)
        }
      })
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'session-delete: locale')
      const t = ctx.locale.bind(NS)
      try {
        ctx.inject(['contextMenus', 'sessions'], (child) => {
          const { contextMenus, sessions } = child
          const notify = (text, success) => {
            try { contextMenus.notify(text, success) } catch { /* feedback is best-effort */ }
          }
          child.effect(() => contextMenus.register({
            id: 'session.delete',
            target: 'session',
            order: 700,
            resolve: (target) => [{
              id: 'delete',
              label: t('menu.deleteSession'),
              icon: { key: 'workspace.delete' },
              danger: true,
              separatorBefore: true,
              afterContent: true,
              run: () => runDelete({ sessions, notify }, t, target.sessionId, target.displayTitle),
            }],
          }), 'session-delete: menu action')
        })
      } catch { /* menu capability absent: nothing to extend */ }
    }

    return { inject: ['locale'], apply }
  },
})
