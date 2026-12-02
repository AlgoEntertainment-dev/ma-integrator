#!/usr/bin/env node
// 手元のサーバー（node cloud/dev-server.mjs）に対して、ひととおりの流れを通して確かめる。
//   node cloud/dev/smoke.mjs [--url http://127.0.0.1:8788]
// 中継（エンジンと端末）→ 枠 → 通知。前の版のアプリが送ってくる license を、見ずに受け付けることも確かめる。
// つなぐ先は、この PC の中の、手元のサーバーだけ。本物のサービスには、つながない。
import { randomBytes } from 'node:crypto'

const at = process.argv.indexOf('--url')
const base = at >= 0 ? process.argv[at + 1] : 'http://127.0.0.1:8788'
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base)) {
  console.error('--url には、この PC の中の宛先（http://127.0.0.1:<ポート>）を入れてください')
  process.exit(1)
}

let step = 0
const ok = (text) => console.log('  ' + String(++step).padStart(2) + '. ' + text)
function check(condition, what) {
  if (!condition) {
    console.error('失敗：' + what)
    process.exit(1)
  }
}

/** WebSocket をつないで、届いたものを順に受け取れるようにする */
function connect() {
  const ws = new WebSocket(base.replace('http', 'ws') + '/relay')
  const inbox = []
  const waiting = []
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    const next = waiting.shift()
    if (next) next(message)
    else inbox.push(message)
  })
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', () => reject(new Error('つなげませんでした。手元のサーバーは、動いていますか？')))
  })
  return {
    opened,
    say: (message) => ws.send(JSON.stringify(message)),
    next: () =>
      new Promise((resolve, reject) => {
        if (inbox.length) return resolve(inbox.shift())
        const timer = setTimeout(() => reject(new Error('返事が来ませんでした')), 5000)
        waiting.push((message) => {
          clearTimeout(timer)
          resolve(message)
        })
      }),
    close: () => ws.close(),
  }
}

const id = () => randomBytes(16).toString('hex')
const engineId = id()
const deviceId = id()

try {
  const info = await (await fetch(base + '/')).json()
  check(typeof info.relay === 'string', 'サーバーの案内')
  ok('サーバーにつながった')

  // 中継：エンジン
  const engine = connect()
  await engine.opened
  // 前の版のアプリは license を付けてくる。中継は、見ずに受け付ける
  engine.say({ a: 'engine_hello', engine: engineId, secret: randomBytes(32).toString('base64url'), license: 'old.license.token', devices: [deviceId], pairing: false })
  check((await engine.next()).a === 'ready', 'エンジンの名乗り')
  ok('エンジンが、中継につないだ（license は見ずに受け付けた）')

  // なりすまし
  const impostor = connect()
  await impostor.opened
  impostor.say({ a: 'engine_hello', engine: engineId, secret: randomBytes(32).toString('base64url'), devices: [], pairing: true })
  check((await impostor.next()).code === 'bad_secret', 'なりすましは bad_secret')
  ok('違う secret の、なりすましは、断られた')

  // 中継：端末
  const device = connect()
  await device.opened
  device.say({ a: 'join', engine: engineId, device: deviceId })
  check((await device.next()).a === 'joined', '端末の join')
  const opened = await engine.next()
  check(opened.a === 'open' && opened.device === deviceId, 'エンジンへの open')
  ok('端末が、エンジンにつながった（sid ' + opened.sid + '）')

  // 枠（大きめのものも）
  const big = randomBytes(20_000).toString('base64')
  device.say({ a: 'frame', d: big })
  const toEngine = await engine.next()
  check(toEngine.a === 'frame' && toEngine.sid === opened.sid && toEngine.d === big, '端末 → エンジンの枠')
  engine.say({ a: 'frame', sid: opened.sid, d: 'cmVwbHk=' })
  const toDevice = await device.next()
  check(toDevice.a === 'frame' && toDevice.d === 'cmVwbHk=', 'エンジン → 端末の枠')
  ok('枠が、両方の向きに、そのまま届いた')

  // 通知
  device.say({ a: 'push_register', provider: 'fcm', token: 'smoke-test-token-' + id() })
  engine.say({ a: 'notify', devices: [deviceId], kind: 'done' })
  engine.say({ a: 'ping' })
  check((await engine.next()).a === 'pong', 'ping')
  ok('通知を頼んだ（手元のサーバーは、送らずに、画面に出すだけ）')

  // 切れたとき
  device.close()
  const closed = await engine.next()
  check(closed.a === 'close' && closed.sid === opened.sid, '端末が切れた知らせ')
  ok('端末が切れたことが、エンジンに伝わった')
  engine.close()
  impostor.close()

  console.log('全部、通りました。')
  process.exit(0)
} catch (error) {
  console.error('失敗：' + (error instanceof Error ? error.message : String(error)))
  process.exit(1)
}
