#!/usr/bin/env node
// 手元のサーバー：中継（WebSocket）と、ライセンス（HTTP）を、この PC の中だけで動かす。
//   node cloud/dev-server.mjs [--port 8788] [--require-license] [--keep-key]
//
// - つなげるのは、この PC の中からだけ（127.0.0.1）。
// - 保存は、メモリの中だけ（止めると、全部消える）。
// - 署名の鍵は、その場で作る（--keep-key を付けると、cloud/.dev/ に置いて、次も同じ鍵を使う。試験用の鍵。本番には使わない）。
// - 支払いは、疑似のもの（お金は動かない）。支払いのページで「支払う」を押すと、署名つきの知らせが、ライセンスの窓口に届く。
// - 通知は、送らない（何を送るはずだったかを、画面に出すだけ）。
// - ポートの既定は 8788（サーバー版のエンジンの既定の 8787 と、ぶつからないように）。
// - npm install は要らない（Node の標準機能だけで動く）。中身は、本番と同じもの（cloud/src/）を使う。
import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
  console.log('使い方： node cloud/dev-server.mjs [--port 8788] [--require-license] [--keep-key]')
  console.log('  --port <番号>       待ち受けるポート（既定は 8788）')
  console.log('  --require-license   中継が、ライセンスの札の無いエンジンを断る')
  console.log('  --keep-key          署名の鍵を cloud/.dev/ に置いて、次も同じ鍵を使う（試験用の鍵）')
  process.exit(0)
}
const portAt = args.indexOf('--port')
const port = portAt >= 0 ? Number(args[portAt + 1]) : 8788
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('--port には、1〜65535 の番号を入れてください')
  process.exit(1)
}
const requireLicense = args.includes('--require-license')
const HOST = '127.0.0.1'
const baseUrl = 'http://' + HOST + ':' + port
const cloudDir = dirname(fileURLToPath(import.meta.url))

// 中身は、本番と同じもの
const { createRelay, MAX_MESSAGE } = await import('./src/relay/relay.ts')
const { createMemoryRelayStores } = await import('./src/relay/memory.ts')
const { createLicenseService } = await import('./src/license/service.ts')
const { handleLicenseHttp } = await import('./src/license/http.ts')
const { MemoryLicenseStore } = await import('./src/license/memory.ts')
const { createLocalSigner } = await import('./src/license/token.ts')
const { createFakePayments } = await import('./src/payments/fake.ts')
const { consoleLogger, MemoryCounters, systemClock } = await import('./src/shared/util.ts')

const appConfig = JSON.parse(readFileSync(join(cloudDir, '..', 'app.config.json'), 'utf8'))

// 署名の鍵（Ed25519）。その場で作る
function signingKey() {
  if (!args.includes('--keep-key')) return generateKeyPairSync('ed25519').privateKey
  const file = join(cloudDir, '.dev', 'license-signing-key.pem')
  if (existsSync(file)) return createPrivateKey(readFileSync(file, 'utf8'))
  const key = generateKeyPairSync('ed25519').privateKey
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  return key
}
const local = createLocalSigner(signingKey())

const logger = consoleLogger
const clock = systemClock
const fake = createFakePayments({ baseUrl, secret: randomBytes(32).toString('hex'), clock })
const service = createLicenseService({
  store: new MemoryLicenseStore(),
  signer: local.signer,
  payments: { fake },
  checkoutWith: 'fake',
  // 画面で試すための、仮の値段（本物の値段ではない）
  prices: { dev: { amount: 1200, currency: 'JPY', interval: 'month' }, team: { amount: 1000, currency: 'JPY', interval: 'month' } },
  clock,
  logger,
})
const httpDeps = { service, counters: new MemoryCounters(), clock, logger }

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
  config: { appName: appConfig.displayName, requireLicense, licenseKeys: { [local.kid]: local.publicKey } },
})

// 届いた順に、1つずつ処理する（順番が、入れ替わらないように）
let queue = Promise.resolve()
const inOrder = (work) => {
  queue = queue.then(work).catch((error) => console.error('[エラー] ' + (error instanceof Error ? error.name : 'unknown')))
}

// ---- ページ（疑似の支払い） ----
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';')
const page = (title, body) =>
  '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
  escapeHtml(title) +
  '</title><body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.7"><h1 style="font-size:1.2rem">' +
  escapeHtml(title) +
  '</h1>' +
  body +
  '<p style="color:#666;font-size:.85rem">これは、手元のサーバーの、疑似の支払いです。お金は動きません。</p></body></html>'
const button = (action, label) => '<form method="post" action="' + escapeHtml(action) + '" style="display:inline-block;margin:0 .5rem .5rem 0"><button style="font-size:1rem;padding:.4rem 1rem">' + escapeHtml(label) + '</button></form>'

/** 署名つきの知らせを、ライセンスの窓口に届ける（本物と同じ道を通る） */
const deliver = (webhook) => handleLicenseHttp(httpDeps, { method: 'POST', path: '/v1/webhook/fake', headers: webhook.headers, body: webhook.body, ip: HOST })

async function fakePages(method, path) {
  const pay = /^\/fake\/pay\/(fchk_[0-9a-f]+)$/.exec(path)
  if (pay) {
    const request = fake.pending(pay[1])
    if (!request) return [404, page('申し込みが見つかりません', '<p>もう支払ったか、サーバーを動かし直したあとです。アプリから、もう一度申し込んでください。</p>')]
    if (method !== 'POST') return [200, page('疑似の支払い', '<p>プラン：' + escapeHtml(request.plan) + '　人数：' + request.seats + '</p>' + button(path, '支払う（疑似）'))]
    const reply = await deliver(fake.pay(pay[1]))
    return [reply.status, page(reply.status === 200 ? '支払いが済みました（疑似）' : '知らせを、受け付けてもらえませんでした', '<p>アプリに戻ってください。</p>')]
  }
  const portal = /^\/fake\/portal\/(fsub_[0-9a-f]+)(?:\/(renewed|past_due|canceled|refunded))?$/.exec(path)
  if (portal) {
    const [, subscription, kind] = portal
    const labels = { renewed: '更新する', past_due: '支払いを遅らせる', canceled: '解約する', refunded: '返金する' }
    if (method === 'POST' && kind) {
      const webhook = fake.notify(kind, subscription)
      if (!webhook) return [404, page('契約が見つかりません', '')]
      await deliver(webhook)
    }
    const buttons = Object.entries(labels).map(([name, label]) => button('/fake/portal/' + subscription + '/' + name, label + '（疑似）'))
    return [200, page('契約の管理（疑似）', (kind ? '<p>知らせを送りました：' + escapeHtml(labels[kind]) + '</p>' : '') + '<p>押すと、その知らせが、ライセンスの窓口に届きます。</p>' + buttons.join(''))]
  }
  return null
}

// ---- HTTP ----
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > 300 * 1024) reject(new Error('too_large'))
      else chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

// ほかのサイトのページから、この PC のサーバーを呼ばせない（名前を偽って、つながせる手口を防ぐ）
const hostOk = (request) => [HOST + ':' + port, 'localhost:' + port].includes(String(request.headers.host))

const server = createServer(async (request, response) => {
  const send = (status, type, body) => {
    response.writeHead(status, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' })
    response.end(body)
  }
  try {
    if (!hostOk(request)) return send(403, 'text/plain', 'この PC の中からだけ、つなげます')
    const path = new URL(request.url ?? '/', baseUrl).pathname
    const method = request.method ?? 'GET'
    const body = method === 'POST' ? await readBody(request) : ''
    if (path.startsWith('/v1/')) {
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([, value]) => typeof value === 'string'))
      const reply = await handleLicenseHttp(httpDeps, { method, path, headers, body, ip: request.socket.remoteAddress ?? 'unknown' })
      return send(reply.status, 'application/json', JSON.stringify(reply.body))
    }
    const fakePage = await fakePages(method, path)
    if (fakePage) return send(fakePage[0], 'text/html', fakePage[1])
    if (path === '/') return send(200, 'application/json', JSON.stringify({ relay: 'ws://' + HOST + ':' + port + '/relay', license: baseUrl, publicKey: local.publicKey, kid: local.kid, requireLicense }, null, 2))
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
  console.log('  ライセンス（HTTP）    ' + baseUrl)
  console.log('  署名の公開鍵          ' + local.publicKey + '   （16進：' + Buffer.from(local.publicKey, 'base64').toString('hex') + '）')
  console.log('  鍵の名前（kid）       ' + local.kid)
  console.log('  app.config.json に入れる形   "licenseKeys": ' + JSON.stringify([{ kid: local.kid, key: local.publicKey }]))
  console.log('  ライセンスが要る      ' + (requireLicense ? 'はい（--require-license）' : 'いいえ'))
  console.log('  支払い                疑似（申し込みで返る URL を、ブラウザで開いて「支払う」を押す）')
  console.log('アプリの側の向け方は、docs/setup/cloud-local.md を見てください。ひととおり試すには、別の画面で： node cloud/dev/smoke.mjs')
})
