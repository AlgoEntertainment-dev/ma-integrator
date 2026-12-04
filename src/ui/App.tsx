import { lazy, Suspense, useEffect } from 'react'
import { t } from '../i18n'
import { ConnectionBanner, EditNotice } from './Connections'
import { chooseIntegrate, openMemory, openSettings, pickFirstSeat, reportReady, useApp } from '../app/client'
import type { Conversation } from '../app/types'
import { AutoIntegrateNotice, InterruptedNotice, WatchNotice } from './Agents'
import { AwayNotice } from './Away'
import { BrowserSendBar } from './Browser'
import { Composer } from './Composer'
import { ControlPanel } from './ControlPanel'
import { ConvHeader } from './ConvHeader'
import { DocPanel, useAutoOpenDocs } from './Docs'
import { ImageViewer } from './Images'
// 0.6.1（D）：開いたときに読む画面（起動のときに読むものを減らす）
const SettingsDialog = lazy(() => import('./SettingsDialog').then((m) => ({ default: m.SettingsDialog })))
const MemoryDialog = lazy(() => import('./Memory').then((m) => ({ default: m.MemoryDialog })))
import { ViewerNote } from './Team'
import { Sidebar } from './Sidebar'
import { ApprovalBar } from './Tools'
import { NotePanel } from './Note'
import { Transcript } from './Transcript'
import { TerminalPanel } from './Terminal'
import { SeatTabsView } from './SeatTabs'
import { UpdateBanner } from './UpdateBanner'
import { PreviousDataNotice } from './About'
import { CrashClear, ErrorBoundary, SkippedNote } from './ErrorBoundary'
import { isCrashed } from '../app/crashes'
import { SIDE_SLOT_ID, useSplitView } from '../app/layout'

export function App() {
  const loaded = useApp((s) => s.loaded)
  const conv = useApp((s) => s.conversations.find((c) => c.id === s.currentId))
  const settingsOpen = useApp((s) => s.settingsOpen)
  const memoryOpen = useApp((s) => s.memoryOpen)
  // 0.6.8（A3）：前に表示できなかった会話を、自動では開かなかった（ほかに開ける会話が無い）
  const skipped = useApp((s) => s.loaded && s.currentId === null && s.conversations.some((c) => isCrashed(c.id)))
  // 0.6.0（F）：起動の速さを測る目印（会話の一覧が届いて、使えるようになった時）。外には何も送らない
  useEffect(() => {
    if (loaded && performance.getEntriesByName('maic:ready').length === 0) {
      performance.mark('maic:ready')
      // 0.6.1（D）：PC 版では、起動の速さを、この PC のアプリのデータの置き場所に控える（外には送らない）
      reportReady()
    }
    // 0.6.1（ISSUES 246）：初めて使うとき、ログインしてある契約の CLI を、最初の席にする
    if (loaded) void pickFirstSeat()
  }, [loaded])

  return (
    <div className="app">
      {/* 0.6.8（A）：区切りごとに、失敗を受け止める（失敗した区切りだけが「表示できませんでした」になる） */}
      <ErrorBoundary section="sidebar">
        <Sidebar />
      </ErrorBoundary>
      <main className="main">
        <UpdateBanner />
        {loaded && <PreviousDataNotice />}
        <ConnectionBanner />
        <EditNotice />
        <ErrorBoundary section="browser">
          <BrowserSendBar />
        </ErrorBoundary>
        {loaded && <InterruptedNotice />}
        {loaded && <AutoIntegrateNotice />}
        {loaded && <WatchNotice />}
        {loaded && <AwayNotice />}
        {!loaded ? (
          <p className="muted pad">{t.common.loading}</p>
        ) : conv ? (
          <ErrorBoundary key={conv.id} section="conversation" convId={conv.id} crashConv>
            <ConversationView conv={conv} />
          </ErrorBoundary>
        ) : skipped ? (
          <SkippedNote />
        ) : null}
      </main>
      <Suspense fallback={settingsOpen || memoryOpen ? <LoadingOverlay /> : null}>
        {settingsOpen && (
          <ErrorBoundary section="settings" variant="overlay" onClose={() => openSettings(false)}>
            <SettingsDialog />
          </ErrorBoundary>
        )}
        {memoryOpen && (
          <ErrorBoundary section="memory" variant="overlay" onClose={() => openMemory(false)}>
            <MemoryDialog />
          </ErrorBoundary>
        )}
      </Suspense>
      <ImageViewer />
    </div>
  )
}

/** 後から読む画面を、読んでいるあいだの印（どの画面でも同じ「読み込んでいます…」） */
function LoadingOverlay() {
  return (
    <div className="overlay">
      <div className="dialog" role="status">
        <p className="muted">{t.common.loading}</p>
      </div>
    </div>
  )
}

/** 0.6.0（ISSUES 239）：取り込んでいない前の実行があるときに、次の依頼を送ろうとした。先に取り込むかを聞く */
function IntegrateAsk({ conv }: { conv: Conversation }) {
  if (!conv.askIntegrate) return null
  return (
    <div className="approvals integrate-ask" role="alert">
      <div className="approval">
        <strong>{t.integrateAsk.title}</strong>
        <p className="small">{t.integrateAsk.body}</p>
        <p className="small muted">{t.integrateAsk.request(conv.askIntegrate.text.slice(0, 80))}</p>
        <div className="plan-actions">
          <button type="button" className="primary" onClick={() => chooseIntegrate(conv.id, 'integrate')}>
            {t.integrateAsk.integrate}
          </button>
          <button type="button" onClick={() => chooseIntegrate(conv.id, 'continue')}>
            {t.integrateAsk.continue}
          </button>
          <button type="button" className="link" onClick={() => chooseIntegrate(conv.id, 'cancel')}>
            {t.integrateAsk.cancel}
          </button>
        </div>
      </div>
    </div>
  )
}

function ConversationView({ conv }: { conv: Conversation }) {
  // AI が、新しい文書・表を作ったら、横に開く
  useAutoOpenDocs(conv)
  // 0.6.24：横に並べる（ターミナル・文書と表・差分とログを、会話の右の欄に）
  const split = useSplitView()
  return (
    <>
      {/* 0.6.2（A・B）：題名・新着の札・金額・文書と表・「…」 */}
      <ConvHeader conv={conv} />
      {/* 0.6.8（A3）：しばらく失敗しなければ、「自動では開かない」の控えを外す */}
      <CrashClear convId={conv.id} />
      {/* 会話を替えたら、開いていた設定は閉じる */}
      <ErrorBoundary section="controls" convId={conv.id} crashConv>
        <ControlPanel key={conv.id} conv={conv} />
      </ErrorBoundary>
      {/* 会話と、その横に開く、文書と表 */}
      <div className={`conv-split${split ? ' split-on' : ''}`}>
        <div className="conv-main">
          {/* 0.6.0（A）：役割ごとのタブ（全体と、作業者の席ごと）。会話を替えたら、全体に戻す */}
          {/* 作業ノート（マネージャー型の会話だけ。たたんである）は、0.6.5（D）から、タブの帯の右に置く（帯を1段減らす） */}
          <ErrorBoundary section="tabs" convId={conv.id} crashConv>
            <SeatTabsView key={conv.id} conv={conv} end={<NotePanel conv={conv} />}>
              <ErrorBoundary section="transcript" convId={conv.id} crashConv>
                <Transcript conv={conv} />
              </ErrorBoundary>
              <ViewerNote />
              {/* 承認待ちの道具は、入力欄の上に、いつも見えるように出す */}
              <ApprovalBar conv={conv} />
              <IntegrateAsk conv={conv} />
              {/* 0.6.17：作業場所の中のターミナル（人のためのもの。PC の画面だけ）。0.6.24：並べているときは、右の欄 */}
              {!split && <TerminalPanel conv={conv} />}
              <Composer conv={conv} />
            </SeatTabsView>
          </ErrorBoundary>
        </div>
        {split ? (
          <aside className="side-pane" aria-label={t.layout.side}>
            <p className="side-pane-hint small muted">{t.layout.hint}</p>
            {/* 差分とログ（差分の画面が、ここに出す） */}
            <div id={SIDE_SLOT_ID} className="side-slot" />
            <ErrorBoundary section="terminal" convId={conv.id}>
              <TerminalPanel conv={conv} />
            </ErrorBoundary>
            <ErrorBoundary section="docs" convId={conv.id}>
              <DocPanel conv={conv} />
            </ErrorBoundary>
          </aside>
        ) : (
          <ErrorBoundary section="docs" convId={conv.id}>
            <DocPanel conv={conv} />
          </ErrorBoundary>
        )}
      </div>
    </>
  )
}
