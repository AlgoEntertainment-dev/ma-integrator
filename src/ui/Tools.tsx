import type { Entry, Seat, ToolRecord } from '../engine'
import { t } from '../i18n'
import { decideTool, openDoc, openImage, openMemory, updateSeat, updateSettings, useApp } from '../app/client'
import { BUILTIN_TOOL_GROUPS, isMcpGroup, mcpGroup, seatToolGroups } from '../app/tools'
import type { Conversation, ToolApproval } from '../app/types'
import { fmtCost } from './format'

// AI が使う「道具」の画面の部品：発言の中の道具の記録、承認のカード、席ごとの道具の選択、設定。

/** 道具の組の、画面に出す名前（MCP のサーバーは、その名前。知らなければ、番号のまま） */
export function toolGroupLabel(group: string, mcpNames: Record<string, string> = {}): string {
  if (isMcpGroup(group)) return t.tools.mcpGroup(mcpNames[group.slice(4)] ?? group.slice(4))
  return t.tools.groups[group] ?? group
}

const STATUS_MARK: Record<ToolRecord['status'], string> = { running: '…', awaiting: '⏸', done: '✓', denied: '✕', error: '⚠' }

/** 発言の中の、道具の記録。何を、どんな引数で呼んで、どうなったか */
export function ToolRecords({ entry }: { entry: Entry }) {
  const convId = useApp((s) => s.currentId)
  if (!entry.tools?.length) return null
  // 道具が作ったもの（文書・表、記憶）を、開く
  const onOpen = (ref: NonNullable<ToolRecord['ref']>): void => {
    if (ref.kind === 'doc' && convId) openDoc(convId, ref.id)
    if (ref.kind === 'memory') openMemory(true)
    if (ref.kind === 'image' && convId) openImage(convId, ref.id)
  }
  const canOpen = (_ref: NonNullable<ToolRecord['ref']>): boolean => true
  return (
    <div className="tool-records small">
      {entry.tools.map((record) => (
        <details key={record.id} className={`tool-record ${record.status}`}>
          <summary>
            <span className="tool-mark" aria-hidden="true">
              {STATUS_MARK[record.status]}
            </span>
            <strong>{record.title}</strong>
            <span className="muted">{t.tools.status[record.status]}</span>
            {record.costUsd !== undefined && <span className="muted">{fmtCost(record.costUsd)}</span>}
            {record.ref && canOpen(record.ref) && (
              <button
                type="button"
                className="link"
                onClick={(e) => {
                  e.preventDefault()
                  onOpen(record.ref!)
                }}
              >
                {t.tools.open[record.ref.kind]}
              </button>
            )}
          </summary>
          <div className="tool-detail">
            <div className="muted">{t.tools.input}</div>
            <pre>{record.input}</pre>
            {record.summary && (
              <>
                <div className="muted">{t.tools.result}</div>
                <pre>{record.summary}</pre>
              </>
            )}
          </div>
        </details>
      ))}
    </div>
  )
}

/** 承認待ちの道具。入力欄の上に、いつも見えるように出す。中身（引数）と、あれば値段を見せて、許す・断るを選んでもらう */
export function ApprovalBar({ conv }: { conv: Conversation }) {
  if (!conv.approvals?.length) return null
  return (
    <div className="approvals" role="alert">
      {conv.approvals.map((approval) => (
        <ApprovalCard key={approval.id} convId={conv.id} approval={approval} />
      ))}
    </div>
  )
}

/** MCP のサーバーの番号 → 名前 */
const useMcpNames = (): Record<string, string> => {
  const servers = useApp((s) => s.mcp)
  return Object.fromEntries((servers ?? []).map((s) => [s.id, s.name]))
}

function ApprovalCard({ convId, approval }: { convId: string; approval: ToolApproval }) {
  const mcpNames = useMcpNames()
  return (
    <div className="approval">
      <div className="approval-head">
        <strong>{t.tools.approval.title(approval.seatName, approval.title)}</strong>
        <span className="tag">{toolGroupLabel(approval.group, mcpNames)}</span>
        {approval.priceUsd !== undefined && <span className="approval-price">{t.tools.approval.price(fmtCost(approval.priceUsd))}</span>}
      </div>
      <pre className="approval-input">{approval.input}</pre>
      {isMcpGroup(approval.group) && <div className="small muted">{t.tools.approval.external}</div>}
      <div className="approval-actions">
        <button type="button" className="primary" onClick={() => decideTool(convId, approval.id, true)}>
          {t.tools.approval.allow}
        </button>
        {approval.canAlways && (
          <button type="button" title={t.tools.approval.alwaysHint} onClick={() => decideTool(convId, approval.id, true, true)}>
            {t.tools.approval.always}
          </button>
        )}
        <button type="button" onClick={() => decideTool(convId, approval.id, false)}>
          {t.tools.approval.deny}
        </button>
      </div>
    </div>
  )
}

/** 席ごとの「使える道具」。組ごとに、オン・オフする */
export function SeatTools({ conv, seat }: { conv: Conversation; seat: Seat }) {
  const settings = useApp((s) => s.settings)
  const servers = useApp((s) => s.mcp)
  const mcpNames = useMcpNames()
  const enabled = seatToolGroups(seat, settings)
  // 外のサービスは、オンにしてあるサーバーだけを出す（もう無いサーバーの組が、席に残っていたら、それも出して、外せるようにする）
  const mcp = (servers ?? []).filter((s) => s.enabled).map((s) => mcpGroup(s.id))
  const all = [...new Set([...BUILTIN_TOOL_GROUPS, ...mcp, ...enabled.filter(isMcpGroup)])]
  const toggle = (group: string, on: boolean): void => {
    const next = on ? [...new Set([...enabled, group])] : enabled.filter((g) => g !== group)
    updateSeat(conv.id, seat.id, { tools: next })
  }
  return (
    <div className="seat-tools small" title={t.tools.seatHint}>
      <span className="muted">{t.tools.seatTitle}</span>
      {all.map((group) => (
        <label key={group} className="auto-latest">
          <input type="checkbox" checked={enabled.includes(group)} onChange={(e) => toggle(group, e.target.checked)} />
          {toolGroupLabel(group, mcpNames)}
        </label>
      ))}
    </div>
  )
}

/** 設定：新しい席に、最初から付ける道具。「いつも許す」にした道具の一覧（外せる） */
export function ToolSettings() {
  const settings = useApp((s) => s.settings)
  const mcpNames = useMcpNames()
  const defaults = settings.defaultTools ?? [...BUILTIN_TOOL_GROUPS]
  const always = settings.toolAlways ?? []
  return (
    <>
      <h3>{t.tools.settings.title}</h3>
      <div className="key-row">
        <span>{t.tools.settings.defaults}</span>
        <span className="tool-defaults">
          {BUILTIN_TOOL_GROUPS.map((group) => (
            <label key={group} className="auto-latest">
              <input
                type="checkbox"
                checked={defaults.includes(group)}
                onChange={(e) => updateSettings({ defaultTools: e.target.checked ? [...new Set([...defaults, group])] : defaults.filter((g) => g !== group) })}
              />
              {toolGroupLabel(group)}
            </label>
          ))}
        </span>
        <span className="small muted">{t.tools.settings.defaultsHint}</span>
      </div>
      <div className="key-row">
        <span>{t.tools.settings.always}</span>
        {always.length === 0 ? (
          <span className="small muted">{t.tools.settings.alwaysNone}</span>
        ) : (
          <span className="tool-always">
            {always.map((key) => {
              const [group, name] = key.split('/')
              return (
                <span key={key} className="attachment">
                  <span className="tag">{toolGroupLabel(group, mcpNames)}</span>
                  <span>{name}</span>
                  <button type="button" className="icon" title={t.tools.settings.alwaysRemove} aria-label={t.tools.settings.alwaysRemove} onClick={() => updateSettings({ toolAlways: always.filter((k) => k !== key) })}>
                    ×
                  </button>
                </span>
              )
            })}
          </span>
        )}
        <span className="small muted">{t.tools.settings.alwaysHint}</span>
      </div>
    </>
  )
}
