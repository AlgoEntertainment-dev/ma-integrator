import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { terminalApi } from '../app/client'
import { composerText, setComposerText } from '../app/composerText'
import { closeTerminalPanel, openTerminalPanel, pasteBlock, useTerminalPanel } from '../app/terminalPanel'
import type { TerminalApi, TermView } from '../app/platform'
import type { Conversation } from '../app/types'
import type { TerminalViewHandle } from './TerminalView'
import { Icon } from './icons'

// 0.6.17：作業場所の中のターミナル（人のためのもの）。0.6.18：本物の疑似端末と、xterm.js の画面にした。
// - 作業場所と、作業用のコピーごとに開ける（タブで複数）。シェルは設定で変えられる（Windows の既定は PowerShell）
// - 色・カーソルの移動・vim などの画面・対話で入力を待つもの・Ctrl+C・窓の大きさの変更が、ふつうのターミナルと同じに動く
// - 0.6.19：シェルは、ふつうのターミナルと同じに、自分用の設定（プロファイル・.bashrc など）を読む。「自分の設定を読む」を外すと読まない
// - AI には出力を見せない。「会話に貼る」を押したときだけ、選んだ部分（無ければ画面の最後の部分）を、秘密らしき文字を伏せて、入力欄に入れる（送るのは人）
// - PC の画面だけ（スマホ・サーバーには、この欄が無い）

/** xterm.js は重いので、欄を開いたときだけ読み込む */
const TerminalView = lazy(() => import('./TerminalView'))

const errorText = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err)
  const known = (t.terminal.errors as Record<string, string>)[raw]
  return known ?? t.terminal.failed(raw)
}

/** ターミナルを開くボタン（作業場所。runId と taskId があれば、その作業用のコピー） */
export function TerminalButton({ conv, runId, taskId, className = 'link small' }: { conv: Conversation; runId?: string; taskId?: string; className?: string }) {
  const [note, setNote] = useState('')
  const api = terminalApi()
  if (!api || !conv.workspace) return null
  const open = (): void => {
    setNote('')
    api.open(conv.id, runId, taskId).then(
      (v) => openTerminalPanel(conv.id, v.id),
      (err: unknown) => setNote(errorText(err)),
    )
  }
  return (
    <>
      <button type="button" className={className} title={t.terminal.buttonHint} onClick={open}>
        {className.includes('hdr-btn') && <Icon name="terminal" />}
        {t.terminal.button}
      </button>
      {note && <span className="small error-text">{note}</span>}
    </>
  )
}

/** その会話のターミナルの欄（入力欄の上） */
export function TerminalPanel({ conv }: { conv: Conversation }) {
  const panel = useTerminalPanel()
  const api = terminalApi()
  if (!api || panel?.convId !== conv.id) return null
  return <TerminalTabs key={conv.id} conv={conv} api={api} focus={panel.focus} seq={panel.seq} />
}

function TerminalTabs({ conv, api, focus, seq }: { conv: Conversation; api: TerminalApi; focus?: string; seq: number }) {
  const [tabs, setTabs] = useState<TermView[]>([])
  const [active, setActive] = useState<string | undefined>(focus)
  const [note, setNote] = useState('')
  const [shells, setShells] = useState<{ shell: string; shells: string[]; loadProfile?: boolean } | null>(null)
  // 開き直した（「止めて開き直す」）ときに、画面を描き直すための番号
  const [epoch, setEpoch] = useState(0)
  const screen = useRef<TerminalViewHandle>(null)

  const refresh = (): Promise<void> =>
    api.list(conv.id).then(
      (list) => {
        setTabs(list)
        setActive((a) => (a && list.some((v) => v.id === a) ? a : list[list.length - 1]?.id))
      },
      () => undefined,
    )

  useEffect(() => {
    void refresh()
    void api.shell().then(setShells, () => undefined)
    const stop = api.onChanged(() => void refresh())
    return stop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conv.id])

  // 開き直した（ボタン・チャット）：そのターミナルを前に出す
  useEffect(() => {
    if (focus) setActive(focus)
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, seq])

  const view = tabs.find((v) => v.id === active)
  const run = (fn: () => Promise<unknown>): void => {
    setNote('')
    fn().catch((err: unknown) => setNote(errorText(err)))
  }
  const paste = (): void => {
    if (!active) return
    const source = screen.current?.pasteSource() ?? { text: '', selected: false }
    run(async () => {
      const pasted = await api.paste(active, source.text || undefined)
      if (!pasted.trim()) {
        setNote(t.terminal.pasteEmpty)
        return
      }
      setComposerText(conv.id, pasteBlock(composerText(conv.id), pasted))
      setNote(source.selected ? t.terminal.pastedSelection : t.terminal.pasted)
    })
  }
  const onRunning = (running: boolean): void => setTabs((list) => list.map((v) => (v.id === active && v.running !== running ? { ...v, running } : v)))
  const onError = (err: unknown): void => {
    // 消えた（作業用のコピーを消した・閉じた）：一覧を読み直す
    const text = errorText(err)
    if (text === t.terminal.errors.terminal_not_found) void refresh()
    else setNote(text)
  }

  return (
    <section className="terminal-panel" aria-label={t.terminal.title}>
      <div className="terminal-head">
        <strong className="small">{t.terminal.title}</strong>
        <div className="terminal-tabs" role="tablist">
          {tabs.map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={v.id === active} className={v.id === active ? 'terminal-tab active' : 'terminal-tab'} title={v.dir} onClick={() => setActive(v.id)}>
              {v.title}
              {v.ports ? ` :${v.ports.base}` : ''}
              {!v.running ? ` ${t.terminal.stopped}` : ''}
            </button>
          ))}
          <button type="button" className="link small" title={t.terminal.newTabHint} onClick={() => run(() => api.open(conv.id).then((v) => openTerminalPanel(conv.id, v.id)))}>
            {t.terminal.newTab}
          </button>
        </div>
        <span className="terminal-head-end">
          {shells && shells.shells.length > 1 && (
            <label className="small muted">
              {t.terminal.shell}{' '}
              <select value={shells.shell} onChange={(e) => run(() => api.setShell(e.target.value).then(() => setShells({ ...shells, shell: e.target.value })))}>
                {shells.shells.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          )}
          {shells && (
            <label className="small muted" title={t.terminal.profileHint}>
              <input
                type="checkbox"
                checked={shells.loadProfile !== false}
                onChange={(e) => {
                  const load = e.target.checked
                  run(() =>
                    api.setLoadProfile(load).then(() => {
                      setShells({ ...shells, loadProfile: load })
                      setNote(t.terminal.profileChanged(load))
                    }),
                  )
                }}
              />{' '}
              {t.terminal.profile}
            </label>
          )}
          <button type="button" className="link small" title={t.terminal.hideHint} onClick={closeTerminalPanel}>
            {t.terminal.hide}
          </button>
        </span>
      </div>
      {view ? (
        <>
          <div className="small muted terminal-where">
            {view.dir}
            {view.ports ? `${t.common.dot}${t.terminal.ports(view.ports.base, view.ports.count)}` : ''}
            {view.loadProfile === false ? `${t.common.dot}${t.terminal.noProfile}` : ''}
          </div>
          <Suspense fallback={<div className="terminal-screen small muted">{t.terminal.loading}</div>}>
            <TerminalView key={`${view.id}:${epoch}`} ref={screen} api={api} id={view.id} onRunning={onRunning} onError={onError} />
          </Suspense>
          <div className="terminal-input">
            <button type="button" title={t.terminal.interruptHint} onClick={() => run(() => api.interrupt(view.id).then(() => refresh().then(() => {
                setEpoch((n) => n + 1)
                setNote(t.terminal.restarted)
              })))}>
              {t.terminal.interrupt}
            </button>
            <button type="button" title={t.terminal.pasteHint} onClick={paste}>
              {t.terminal.paste}
            </button>
            <button type="button" title={t.terminal.closeHint} onClick={() => run(() => api.close(view.id).then(() => refresh()))}>
              {t.terminal.close}
            </button>
            <span className="small muted">{t.terminal.keys}</span>
          </div>
        </>
      ) : (
        <p className="small muted">{t.terminal.none}</p>
      )}
      <p className="small muted">{t.terminal.hint}</p>
      {note && (
        <p className="small" role="status">
          {note}
        </p>
      )}
    </section>
  )
}
