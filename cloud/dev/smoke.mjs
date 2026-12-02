#!/usr/bin/env node
// 手元のサーバー（node cloud/dev-server.mjs）に対して、ひととおりの流れを通して確かめる。
//   node cloud/dev/smoke.mjs [--url http://127.0.0.1:8788]
// 試用 → 札 → 申し込み → 疑似の支払い → 番号の受け取り → 札 → 中継（エンジンと端末）→ 枠 → 通知。
// つなぐ先は、この PC の中の、手元のサーバーだけ。本物のサービスには、つながない。
import { createHash, randomBytes } from 'node:crypto'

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

async function post(path, body) {
  const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() }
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
  ok('サーバーにつながった（kid ' + info.kid + '、ライセンスが要る：' + (info.requireLicense ? 'はい' : 'いいえ') + '）')

  const plans = await (await fetch(base + '/v1/plans')).json()
  check(plans.plans?.length === 2, 'プランの一覧')
  ok('プランの一覧を読んだ')

  // 試用
  const trial = await post('/v1/trial', { email: 'smoke-' + id().slice(0, 8) + '@example.com', device: engineId })
  check(trial.status === 200 && /^MAIC-/.test(trial.body.licenseKey), '試用（' + JSON.stringify(trial.body) + '）')
  const trialToken = await post('/v1/activate', { licenseKey: trial.body.licenseKey, device: engineId })
  check(trialToken.status === 200, '試用の札')
  ok('試用を始めて、札を受け取った')

  // 申し込み → 疑似の支払い → 番号の受け取り
  const claimSecret = randomBytes(32).toString('base64url')
  const checkout = await post('/v1/checkout', { plan: 'team', seats: 2, claim: createHash('sha256').update(claimSecret).digest('hex') })
  check(checkout.status === 200 && checkout.body.url.startsWith(base + '/fake/pay/'), '申し込み')
  check((await post('/v1/claim', { claimSecret })).body.error === 'pending', '支払いの前は pending')
  const paid = await fetch(checkout.body.url, { method: 'POST' })
  check(paid.status === 200, '疑似の支払い')
  const claimed = await post('/v1/claim', { claimSecret })
  check(claimed.status === 200 && /^MAIC-/.test(claimed.body.licenseKey), '番号の受け取り')
  check((await post('/v1/claim', { claimSecret })).status === 410, '2回目の受け取りは gone')
  ok('申し込み → 疑似の支払い → 番号を、1回だけ受け取った')

  const activated = await post('/v1/activate', { licenseKey: claimed.body.licenseKey, device: engineId })
  check(activated.status === 200, '札の発行')
  const payload = JSON.parse(Buffer.from(activated.body.token.split('.')[0], 'base64url').toString())
  check(payload.plan === 'team' && payload.seats === 2 && payload.sub === engineId && payload.kid === info.kid, '札の中身')
  check((await post('/v1/refresh', { licenseKey: claimed.body.licenseKey, device: engineId })).status === 200, '札の取り直し')
  ok('札を受け取った（team・2人・この端末向け）')

  // 中継：エンジン
  const engine = connect()
  await engine.opened
  engine.say({ a: 'engine_hello', engine: engineId, secret: randomBytes(32).toString('base64url'), license: activated.body.token, devices: [deviceId], pairing: false })
  check((await engine.next()).a === 'ready', 'エンジンの名乗り')
  ok('エンジンが、中継につないだ')

  // なりすまし
  const impostor = connect()
  await impostor.opened
  impostor.say({ a: 'engine_hello', engine: engineId, secret: randomBytes(32).toString('base64url'), license: activated.body.token, devices: [], pairing: true })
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
