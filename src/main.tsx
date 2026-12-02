import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isTauri } from '@tauri-apps/api/core'
import { APP } from './appConfig'
import { connect, type ConnectOptions } from './app/client'
import { setupConnections } from './app/connections'
import { setupLicense } from './app/license'
import { loadLanguage } from './i18n'
import { setReportPlatform, watchGlobalErrors } from './app/report'
import './ui/styles.css'

// 0.6.1（D）：窓の役割で、要るものだけを読む。エンジンの窓は画面を、画面の窓はエンジン（コア）を、読まない。
// ブラウザでの開発用の見本（疑似のエージェント・サーバー・プラン）も、そのときだけ読む

const root = document.getElementById('root')!

async function renderApp(): Promise<void> {
  await loadLanguage()
  const [{ App }, { ErrorBoundary }] = await Promise.all([import('./ui/App'), import('./ui/ErrorBoundary')])
  // 0.6.8（A）：画面のいちばん外でも、失敗を受け止める（白い画面にしない）。受け止める所の無いエラーも、控える
  watchGlobalErrors()
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary section="app" variant="page">
        <App />
      </ErrorBoundary>
    </StrictMode>,
  )
}

/** デスクトップアプリ：窓の役割（エンジンを動かす隠れた窓か、画面か）で分かれる */
async function startDesktop(): Promise<void> {
  const [{ getCurrentWebviewWindow }, tauri] = await Promise.all([
    import('@tauri-apps/api/webviewWindow'),
    import('./platform/tauri'),
  ])
  if (getCurrentWebviewWindow().label === 'host') {
    // エンジンを動かす窓。画面は描かない。画面の窓を閉じても、こちらは動き続ける
    root.textContent = `${APP.displayName}（エンジン）`
    await loadLanguage()
    const { createCore } = await import('./app/core')
    const core = createCore(tauri.tauriCorePlatform, tauri.publishToClients)
    await tauri.serveCore(core)
    await core.init()
    return
  }
  const [{ tauriUpdater }, remote] = await Promise.all([import('./platform/tauriUpdater'), import('./platform/tauriRemote')])
  // この PC のエンジンにつなぐときの設定。つなぎ先を「自分のサーバー」に替えたあと、戻るときにも使う
  const local: ConnectOptions = { transport: tauri.tauriTransport, keyApi: tauri.tauriKeyApi, updater: tauriUpdater, files: tauri.tauriFiles, agents: tauri.tauriAgentAdmin, mcp: tauri.tauriMcpAdmin, openMemoryFolder: tauri.openMemoryFolder, saveFile: tauri.saveExport, startupReady: tauri.startupReady }
  connect(local)
  // 0.6.8（B）：報告用の情報に入れる OS の版（この PC のもの）
  setReportPlatform({ osVersion: tauri.tauriReportOs })
  setupConnections({ api: remote.tauriConnections({ host: remote.tauriHost, deviceName: `${APP.displayName}（PC）`, ssh: remote.tauriSsh }), local, openers: tauri.tauriKeyApi })
  setupLicense(tauri.tauriLicense)
  await renderApp()
}

/** ブラウザでの開発：同じページの中でコアを動かす。通信も保存もしない（モックの接続先だけが使える） */
async function startBrowser(): Promise<void> {
  await loadLanguage()
  const [{ createCore }, { createProvider }, { devAgents }, { devLicense }, { devRemote }, { browserFiles, bundledOnlyCatalog, inProcessLink, memoryAttachments, memoryStorage, noKeyApi }] = await Promise.all([
    import('./app/core'),
    import('./providers'),
    import('./platform/devAgents'),
    import('./platform/devLicense'),
    import('./platform/devRemote'),
    import('./platform/memory'),
  ])
  const link = inProcessLink()
  // 添付は、このページのメモリの中だけに置く（ブラウザのファイル選択で選ぶ）
  const attachments = memoryAttachments()
  // エージェントは、疑似エージェント（本物は呼ばない）。作業場所も、見本の場所を選んだことにする
  const agents = devAgents()
  const core = createCore(
    {
      // 各社への通信は Rust 側の中継にしか無いので、ブラウザでは使えない
      provider: (id) => createProvider(id, () => () => Promise.reject(new Error('desktop_only'))),
      storage: memoryStorage(),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
      attachments,
      agents: agents.platform,
      workspace: agents.workspace,
    },
    link.emit,
  )
  link.attach(core)
  const local: ConnectOptions = { transport: link.transport, keyApi: noKeyApi, files: { ...browserFiles(attachments), ...agents.files }, agents: agents.admin }
  connect(local)
  // つなぎ先の切り替えも、見本のサーバー（同じページの中の、もう1つのエンジン）で試せる
  setupConnections({ api: devRemote({ withHost: true }).api, local, openers: noKeyApi })
  // プランの画面も、見本で試せる（通信はしない。出し分けは「しない」設定にして、開発用の画面のほかの機能を止めない）
  setupLicense(devLicense({ enforced: false }).api)
  await renderApp()
  void core.init()
}

if (isTauri()) void startDesktop()
else void startBrowser()
