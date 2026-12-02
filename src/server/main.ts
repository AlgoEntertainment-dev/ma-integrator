// サーバー版のエンジンの入口。Rust に組み込んだ JS エンジン（QuickJS）の中で、1回だけ動く。
// 外への出口は、Rust が先に用意した2つの関数だけ：
//   __hostSend(json)  … Rust へ、JSON の文字列を1つ渡す
//   __hostRandom(n)   … 乱数を n バイトぶん、16進の文字列でもらう
// Rust からは、__maicReceive(json) が呼ばれる。
// 画面は無い。つないできた画面（PC・スマホ）からのコマンドは、Rust が、認証と権限を確かめてから、ここに渡す。

// 先に、足りない道具を入れる（下の部品より前に読み込むこと）
import { bridge } from './install'
import { createCore } from '../app/core'
import { bridgePlatform, type Incoming } from './bridge'

const core = createCore(bridgePlatform(bridge), (event) => bridge.emit(event))
bridge.onCommand((command, actor) => core.handle(command, actor))
;(globalThis as unknown as { __maicReceive: (json: string) => void }).__maicReceive = (json) => bridge.receive(JSON.parse(json) as Incoming)

void core.init().then(
  () => bridge.ready(),
  (err) => {
    bridge.timers.log('init failed: ' + String(err instanceof Error ? err.message : err))
    bridge.ready()
  },
)
