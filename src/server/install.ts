import { createBridge, type Outgoing } from './channel'
import { installPolyfills } from './polyfills'

// いちばん先に動かす部分：Rust との通り道を作り、足りない道具（タイマー、URL、中断の合図など）を入れる。
// エンジンのほかの部品には、読み込まれた時点でこれらの道具を使うものがあるので、それらより先に、ここを読み込むこと。

declare const __hostSend: (json: string) => void
declare const __hostRandom: (bytes: number) => string

export const bridge = createBridge((message: Outgoing) => __hostSend(JSON.stringify(message)))
installPolyfills({ ...bridge.timers, random: (n) => __hostRandom(n) })
