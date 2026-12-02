// パスワードを、画面に出さずに聞く。
//
// ふつうは、端末（PowerShell・コマンドプロンプト・ターミナル）で1文字ずつ受け取り、何も表示しない。
// 自動の処理やテストのために、--password-stdin を付けたときだけ、標準入力から1行ずつ読む。
// パスワードは、コマンドの引数・環境変数・ファイルからは受け取らない。
import { readFileSync } from 'node:fs'

/** 端末でないところ（入力を隠せないところ）で実行された */
export class NoTerminalError extends Error {
  constructor() {
    super('パスワードを隠して入力できる端末（PowerShell・コマンドプロンプト・ターミナルなど）で実行してください。')
  }
}

/** パスワードが空だった、または2回の入力が合わなかった（標準入力から読むときは、聞き直せないので止める） */
export class PasswordInputError extends Error {}

let lines // --password-stdin のときの、まだ使っていない行

const fromStdin = () => process.argv.includes('--password-stdin')

/** 1つ聞いて、入力された文字列を返す（表示しない） */
export function askHidden(label) {
  if (fromStdin()) {
    lines ??= readFileSync(0, 'utf8').split(/\r?\n/)
    return Promise.resolve(lines.shift() ?? '')
  }
  const { stdin, stderr } = process
  if (!stdin.isTTY) return Promise.reject(new NoTerminalError())
  return new Promise((resolve) => {
    stderr.write(`${label}: `)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const finish = () => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      stderr.write('\n')
    }
    const onData = (chunk) => {
      // 矢印キーなどの制御の並びは、まるごと捨てる
      if (chunk.startsWith('\u001b')) return
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish()
          resolve(value)
          return
        }
        if (ch === '\u0003') {
          // Ctrl+C
          finish()
          process.exit(130)
        }
        if (ch === '\b' || ch === '\u007f') value = [...value].slice(0, -1).join('')
        else if (ch >= ' ') value += ch
      }
    }
    stdin.on('data', onData)
  })
}

/** 新しいパスワードを決めてもらう（2回入力して、合ったものを返す。空は受け付けない） */
export async function askNewPassword(label) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const first = await askHidden(label)
    const problem = first === '' ? 'パスワードが空です。' : (await askHidden('  もう一度（確認）')) !== first ? '2回の入力が合いません。' : null
    if (!problem) return first
    if (fromStdin()) throw new PasswordInputError(problem)
    console.error(`${problem}もう一度入力してください。`)
  }
  throw new PasswordInputError('パスワードを決められませんでした。最初からやり直してください。')
}
