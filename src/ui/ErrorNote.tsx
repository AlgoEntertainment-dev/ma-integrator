import { explainError } from '../app/errors'
import { newConversation, openExternal, openKeySettings, openSettings, retryViaOpenRouter, useApp } from '../app/client'
import { isBusy, openRouterFallback, runsInWsl } from '../app/selectors'
import { AGENT_KINDS, type AgentKind, type Entry } from '../engine'
import { t } from '../i18n'

/**
 * 失敗した発言のエラー。各社に直接つないだ呼び出しが、パラメータの不一致などで失敗していて、
 * OpenRouter のキーが登録済みなら、「OpenRouter 経由で試す」を出す（自動では切り替えない）。
 */
export function EntryErrorNote({ entry }: { entry: Entry }) {
  const conv = useApp((s) => s.conversations.find((c) => c.entries.some((e) => e.id === entry.id)))
  const catalog = useApp((s) => s.catalog)
  const models = useApp((s) => s.models)
  const keys = useApp((s) => s.keys)
  const seat = conv?.seats.find((s) => s.id === entry.seatId)
  // 失敗したときと同じ接続先・モデルのままの席で、いま実行中でないときだけ
  const same = !!conv && !!seat && seat.providerId === entry.providerId && seat.modelId === entry.modelId && !isBusy(conv)
  const modelId = same ? openRouterFallback({ providerId: entry.providerId, modelId: entry.modelId, error: entry.error }, { catalog, models, keys }) : undefined
  return (
    <ErrorNote raw={entry.error} providerId={entry.providerId} wsl={!!conv && runsInWsl(conv, entry.modelId ?? '')}>
      {conv && modelId && (
        <button className="primary" title={t.errorHelp.viaOpenRouterHint} onClick={() => retryViaOpenRouter(conv.id, entry.id)}>
          {t.errorHelp.actions.via_openrouter(modelId)}
        </button>
      )}
    </ErrorNote>
  )
}

/**
 * エラーの表示。原因と、次にすることを日本語で出し、できる操作はボタンにする
 * （設定を開く、残高を追加するページを開く、など）。元の文面は「詳細」に残す。
 */
/** 「ログインしていない」で止まったエージェントの種類（エラーの文面の先頭に、エンジンが入れている） */
function loginAgent(raw: string | undefined): AgentKind | undefined {
  const kind = /^agent_not_logged_in\[([a-z]+)\]/.exec(raw ?? '')?.[1]
  return AGENT_KINDS.find((k) => k === kind)
}

/** 契約の利用枠の上限で止まったときの、枠の種類と、戻る時刻（エンジンが「agent_usage_limit[種類] 枠 時刻:」の形で入れている） */
export function usageLimitNote(raw: string | undefined): string | undefined {
  const m = /^agent_usage_limit\[[a-z]+\] ([a-z_]+) (\d+):/.exec(raw ?? '')
  if (!m || m[2] === '0') return undefined
  const kind = t.agents.limit.kinds[m[1]] ?? t.agents.limit.unknown
  const time = new Date(Number(m[2]) * 1000).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  return t.agents.limit.resets(kind, time)
}

/** エージェントに、自分でログインする手順（このアプリは、ログインの情報に触れない） */
function LoginSteps({ kind, wsl }: { kind: AgentKind; wsl: boolean }) {
  const steps = kind === 'claude' && wsl ? t.agents.login.claudeWsl : t.agents.login[kind]
  return (
    <div className="login-steps">
      <strong className="small">{t.agents.login.title}</strong>
      <ol className="small">
        {steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
    </div>
  )
}

export function ErrorNote({ raw, providerId, wsl, children }: { raw: string | undefined; providerId?: string; wsl?: boolean; children?: React.ReactNode }) {
  const e = explainError(raw, providerId)
  const login = e.code === 'agent_login' ? loginAgent(raw) : undefined
  const help = t.errorHelp[e.code]
  const action = e.action
  return (
    <div className="error-note" role="alert">
      <div className="error-cause">⚠ {help.cause(e.provider ?? '')}</div>
      {e.code === 'agent_usage_limit' && usageLimitNote(raw) && <div className="small">{usageLimitNote(raw)}</div>}
      <div className="error-next">
        {help.next}{' '}
        {action?.kind === 'settings' && (
          <button className="primary" onClick={() => (e.code === 'output_limit' ? openSettings(true, 'limits') : openKeySettings(providerId))}>
            {t.errorHelp.actions.settings}
          </button>
        )}
        {action?.kind === 'link' && (
          <button className="primary" onClick={() => openExternal(action.url)}>
            {t.errorHelp.actions[action.target]} ↗
          </button>
        )}
        {action?.kind === 'new_conversation' && (
          <button className="primary" onClick={newConversation}>
            {t.errorHelp.actions.new_conversation}
          </button>
        )}
        {children}
      </div>
      {login && <LoginSteps kind={login} wsl={wsl === true} />}
      {e.detail && (
        <details className="small muted">
          <summary>{t.errorHelp.detail}</summary>
          <div className="pre">{e.detail}</div>
        </details>
      )}
    </div>
  )
}
