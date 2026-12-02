// 本物のエンジン：サーバー版の実行ファイルを、画面なし（drive）で起動して、標準入力と標準出力の、1行ずつの JSON でやり取りする。
// - ここから起動するのは、サーバー版の実行ファイルだけ。エージェント（Claude Code・Codex CLI など）は、その奥の Rust 側が起動する
// - API キーは、ここでは読まない・書かない・出さない。サーバー版が、自分で環境変数から読む（子プロセスに、いまの環境を、そのまま渡すだけ）
// - 入口も、中継も、開かない（drive は、設定に書いてあっても開かない）
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { killTree } from './proc.mjs'

const READY_MS = 180_000
const REQUEST_MS = 150_000
const EXIT_MS = 30_000

/**
 * @param {{ serverBin: string, tomlPath: string, log?: (line: string) => void, offline?: boolean }} options
 *   offline は、つなぎ方を確かめるためのもの（エンジンが、外への通信をしない。API のモデルは、呼べない）
 * @returns {Promise<import('../../src/bench/session.ts').EngineDriver>}
 */
export function openServerEngine(options) {
  const log = options.log ?? ((line) => console.error(line))
  return new Promise((resolve, reject) => {
    const child = spawn(options.serverBin, ['drive', '--config', options.tomlPath, ...(options.offline ? ['--offline'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false })
    const listeners = []
    const closedListeners = []
    const pending = new Map()
    let ready
    let exited = false
    let nextId = 1
    const write = (message) => {
      if (!exited && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`)
    }
    const failAll = (reason) => {
      for (const { reject: fail, timer } of pending.values()) {
        clearTimeout(timer)
        fail(new Error(reason))
      }
      pending.clear()
    }
    const startTimer = setTimeout(() => {
      killTree(child)
      reject(new Error('エンジン（サーバー版）の準備が、時間内に終わりませんでした'))
    }, READY_MS)

    // サーバー版が、人に向けて出した知らせ（標準エラー出力）は、そのまま見せる
    createInterface({ input: child.stderr }).on('line', (line) => log(`  [エンジン] ${line}`))
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (message.t === 'ready') {
        ready = message
        clearTimeout(startTimer)
        resolve(driver)
      } else if (message.t === 'evt') {
        for (const listener of listeners) listener(message.event)
      } else if (message.t === 'res') {
        const waiting = pending.get(message.id)
        if (!waiting) return
        pending.delete(message.id)
        clearTimeout(waiting.timer)
        if (message.ok) waiting.resolve(message.value)
        else waiting.reject(new Error(String(message.error ?? 'request_failed')))
      } else if (message.t === 'lagged') {
        // イベントを取りこぼした：全体を、取り直す
        write({ t: 'cmd', command: { type: 'hello' } })
      } else if (message.t === 'refused') {
        log(`  [エンジン] コマンドを、通しませんでした：${message.command ?? ''}（${message.reason ?? ''}）`)
      }
    })
    child.on('error', (err) => {
      clearTimeout(startTimer)
      exited = true
      reject(new Error(`サーバー版の実行ファイルを、起動できませんでした（${options.serverBin}）：${err.message}`))
    })
    child.on('exit', (code) => {
      exited = true
      clearTimeout(startTimer)
      const reason = `engine_exited: ${code ?? 'signal'}`
      failAll(reason)
      if (!ready) reject(new Error(`エンジン（サーバー版）が、準備の途中で終わりました（終了コード ${code ?? '不明'}）。上の [エンジン] の行を見てください`))
      for (const listener of closedListeners) listener(reason)
    })

    const driver = {
      info: () => ({ name: String(ready?.engine?.name ?? ''), version: String(ready?.engine?.version ?? '') }),
      send: (command) => write({ t: 'cmd', command }),
      request(op, args = {}) {
        return new Promise((res, rej) => {
          if (exited) return rej(new Error('engine_exited'))
          const id = nextId++
          const timer = setTimeout(() => {
            pending.delete(id)
            rej(new Error('timeout'))
          }, REQUEST_MS)
          pending.set(id, { resolve: res, reject: rej, timer })
          write({ t: 'req', id, op, args })
        })
      },
      onEvent: (listener) => void listeners.push(listener),
      onClosed: (listener) => void closedListeners.push(listener),
      close() {
        return new Promise((done) => {
          if (exited) return done()
          const timer = setTimeout(() => killTree(child), EXIT_MS)
          child.once('exit', () => {
            clearTimeout(timer)
            done()
          })
          // 止める合図を送って、入力を閉じる（エンジンは、動いているエージェントを止めてから、終わる）
          write({ t: 'bye' })
          child.stdin.end()
        })
      },
    }
  })
}
