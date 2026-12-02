#!/usr/bin/env node
// 手元のサーバー：中継（WebSocket）を、この PC の中だけで動かす。
//   node cloud/dev-server.mjs [--port 8788]
//
// - つなげるのは、この PC の中からだけ（127.0.0.1）。
// - 保存は、メモリの中だけ（止めると、全部消える）。
// - ライセンスは無い（アプリは、だれでも無料で使える）。前の版のアプリが license を送ってきても、見ずに捨てる。
// - 通知は、送らない（何を送るはずだったかを、画面に出すだけ）。
// - ポートの既定は 8788（サーバー版のエンジンの既定の 8787 と、ぶつからないように）。
// - npm install は要らない（Node の標準機能だけで動く）。中身は、本番と同じもの（cloud/src/）を使う。
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptWebSocket } from './dev/ws.mjs'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18)) {
  console.error('Node 22.18 以上が要ります（いまは ' + process.versions.node + '）。TypeScript のファイルを、そのまま読み込むためです。')
  process.exit(1)
}

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  console.log('使い方： node cloud/dev-server.mjs [--port 8788]')
  console.log('  --port <番号>       待ち受けるポート（既定は 8788）')
  process.exit(0)
}
const portAt = args.indexOf('--port')
const port = portAt >= 0 ? Number(args[portAt + 1]) : 8788
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('--port には、1〜65535 の番号を入れてください')
  process.exit(1)
}
const HOST = '127.0.0.1'
const baseUrl = 'http://' + HOST + ':' + port
const cloudDir = dirname(fileURLToPath(import.meta.url))

// 中身は、本番と同じもの
const { createRelay, MAX_MESSAGE } = await import('./src/relay/relay.ts')
const { createMemoryRelayStores } = await import('./src/relay/memory.ts')
const { consoleLogger, systemClock } = await import('./src/shared/util.ts')

const appConfig = JSON.parse(readFileSync(join(cloudDir, '..', 'app.config.json'), 'utf8'))

const logger = consoleLogger
const clock = systemClock

// ---- 中継 ----
/** 接続の ID → WebSocket */
const sockets = new Map()
const relay = createRelay({
  stores: createMemoryRelayStores(),
  sender: {
    async send(connectionId, message) {
      return sockets.get(connectionId)?.send(JSON.stringify(message)) ?? false
    },
    async close(connectionId) {
      sockets.get(connectionId)?.close()
    },
  },
  push: {
    async send(target, message) {
      // 手元では、送らない。何を送るはずだったかだけを出す（宛先は、出さない）
      console.log('[通知（送らない）] ' + target.provider + '：「' + message.title + '」' + message.body)
      return 'skipped'
    },
  },
  clock,
  logger,
  config: { appName: appConfig.displayName },
})

// 届いた順に、1つずつ処理する（順番が、入れ替わらないように）
let queue = Promise.resolve()
const inOrder = (work) => {
  queue = queue.then(work).catch((error) => console.error('[エラー] ' + (error instanceof Error ? error.name : 'unknown')))
}

// ---- HTTP ----
// ほかのサイトのページから、この PC のサーバーを呼ばせない（名前を偽って、つながせる手口を防ぐ）
const hostOk = (request) => [HOST + ':' + port, 'localhost:' + port].includes(String(request.headers.host))

const server = createServer((request, response) => {
  const send = (status, type, body) => {
    response.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' })
    response.end(body)
  }
  try {
    if (!hostOk(request)) return send(403, 'text/plain', 'この PC の中からだけ、つなげます')
    const path = new URL(request.url ?? '/', baseUrl).pathname
    if (path === '/') return send(200, 'application/json', JSON.stringify({ relay: 'ws://' + HOST + ':' + port + '/relay' }, null, 2))
    send(404, 'application/json', JSON.stringify({ error: 'not_found' }))
  } catch {
    send(500, 'application/json', JSON.stringify({ error: 'internal' }))
  }
})

server.on('upgrade', (request, socket, head) => {
  const path = new URL(request.url ?? '/', baseUrl).pathname
  if (!hostOk(request) || path !== '/relay') return void socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  const connectionId = randomBytes(9).toString('base64url')
  const ip = request.socket.remoteAddress ?? 'unknown'
  const ws = acceptWebSocket(request, socket, head, {
    onMessage: (text) => inOrder(() => relay.message(connectionId, ip, text.length <= MAX_MESSAGE ? text : '')),
    onClose: () =>
      inOrder(async () => {
        sockets.delete(connectionId)
        await relay.disconnect(connectionId)
      }),
  })
  if (!ws) return
  sockets.set(connectionId, ws)
  inOrder(() => relay.connect(connectionId))
})

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? 'ポート ' + port + ' は、もう使われています。--port で、ほかの番号を選んでください。' : 'サーバーを動かせませんでした：' + error.code)
  process.exit(1)
})

server.listen(port, HOST, () => {
  console.log('手元のサーバーを動かしました（この PC の中からだけ、つなげます。止めるには Ctrl+C）')
  console.log('  中継（WebSocket）     ws://' + HOST + ':' + port + '/relay')
  console.log('アプリの側の向け方は、docs/setup/cloud-local.md を見てください。ひととおり試すには、別の画面で： node cloud/dev/smoke.mjs')
})
