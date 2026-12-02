import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isTauri } from '@tauri-apps/api/core'
import { APP } from './appConfig'
import type { ConnectOptions } from './app/client'
import { resumeLastConnection, setupConnections, type ConnectionsApi, type LinkStatus } from './app/connections'
import { createCore } from './app/core'
import { MOCK_PROVIDER_ID } from './providers'
import { createDevMockProvider } from './providers/devMock'
import { devRemote } from './platform/devRemote'
import { bundledOnlyCatalog, inProcessLink, memoryStorage, noKeyApi } from './platform/memory'
import type { KeyApi } from './app/platform'
import { loadLanguage } from './i18n'
import './ui/styles.css'

// スマホ版の入口。遠隔操作の画面だけで、エンジンも、API キーも、このスマホには無い。
// つなぐ相手（PC のアプリ、または自分のサーバー）とのやり取りは、Rust 側が、暗号化された通り道で行う。

/**
 * 「デモ」のエンジン：このページの中で動く、通信をしない見本（モックの接続先だけが使える。保存は、しない）。
 * つなぐ相手が無くても、画面を試せるようにするためのもの（ストアの審査でも使う）
 */
function demoOptions(): ConnectOptions {
  const link = inProcessLink()
  const core = createCore(
    {
      provider: (id) => (id === MOCK_PROVIDER_ID ? createDevMockProvider() : undefined),
      storage: memoryStorage(),
      keyReadiness: async () => ({ locked: false, ready: {} }),
      onKeysChanged: () => undefined,
      catalog: bundledOnlyCatalog(),
    },
    link.emit,
  )
  link.attach(core)
  void core.init()
  return { transport: link.transport, keyApi: noKeyApi }
}

/** リンクは、スマホのブラウザで開く（https の宛先だけ。宛先は、画面の側で見せて、確かめてから） */
async function mobileOpeners(): Promise<Pick<KeyApi, 'openKeyPage' | 'openUrl' | 'openLink' | 'openSuggestion'>> {
  const { openUrl } = await import('@tauri-apps/plugin-opener')
  const open = (url: string): void => {
    if (/^https:\/\//i.test(url)) void openUrl(url).catch(() => undefined)
  }
  return { openKeyPage: () => undefined, openUrl: open, openLink: open, openSuggestion: open }
}

/** つながったら、通知の宛先（APNs・FCM のトークン）を、中継に登録する。通知には、会話の中身は入らない */
function pushRegistrar(api: ConnectionsApi): (status: LinkStatus) => void {
  let registered = false
  return (status) => {
    // 中継を通しているときだけ（通知は、中継のサーバーが送る）
    if (status.state !== 'online' || status.via !== 'relay' || registered) return
    registered = true
    void (async () => {
      try {
        const { registerForPushNotifications } = await import('@choochmeque/tauri-plugin-notifications-api')
        const token = await registerForPushNotifications()
        const provider = /android/i.test(navigator.userAgent) ? 'fcm' : 'apns'
        api.send({ t: 'relay', message: { a: 'push_register', provider, token, sandbox: import.meta.env.DEV } })
      } catch {
        // 通知を許可しなかった、または、この端末では使えない：通知なしで、そのまま使える
        registered = false
      }
    })()
  }
}

async function start(): Promise<void> {
  await loadLanguage()
  let api: ConnectionsApi
  let openers: Pick<KeyApi, 'openKeyPage' | 'openUrl' | 'openLink' | 'openSuggestion'> = noKeyApi
  if (isTauri()) {
    const [{ tauriConnections }, scanner] = await Promise.all([import('./platform/tauriRemote'), import('@tauri-apps/plugin-barcode-scanner')])
    api = tauriConnections({
      deviceName: APP.mobileDisplayName,
      // QR コードを読み取る（カメラの許可は、読み取るときに求める）
      scan: async () => (await scanner.scan({ windowed: false, formats: [scanner.Format.QRCode] })).content,
    })
    openers = await mobileOpeners()
  } else {
    // ブラウザでの開発：見本のつなぎ先（同じページの中の、もう1つのエンジン）で試す
    api = devRemote().api
  }
  setupConnections({ api, openers, demo: demoOptions, onStatus: isTauri() ? pushRegistrar(api) : undefined })
  // 0.6.1（D）：英語の文言は、使うときだけ読む（start の最初）。画面の部品は、文言を読んだあとで読む
  const [{ MobileApp }, { ErrorBoundary }, { watchGlobalErrors }] = await Promise.all([import('./ui/MobileApp'), import('./ui/ErrorBoundary'), import('./app/report')])
  // 0.6.8（A）：画面のいちばん外でも、失敗を受け止める（白い画面にしない）
  watchGlobalErrors()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary section="app" variant="page">
        <MobileApp />
      </ErrorBoundary>
    </StrictMode>,
  )
  // 前につないでいた相手がいれば、つなぎ直す
  void resumeLastConnection()
}

void start()
