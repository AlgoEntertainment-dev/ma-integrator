// 比較検証の、Node の側の道具：git を動かす、コマンド（テスト・採点）を動かす。
// 決まり：
// - シェル（sh -c、cmd /c）は、通さない。コマンドは、空白で区切って、そのまま起動する（形は、アプリと同じ決まりで確かめる）
// - 採点のコマンドには、API キーなどの秘密の環境変数を、渡さない（動くのは、エージェントが書き換えたコードなので）
// - 時間の上限を過ぎたら、子の子まで止める
// - ここから、エージェント（Claude Code・Codex CLI など）を起動することは、無い（起動するのは、エンジンの奥の Rust 側だけ）
import { execFile, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { validCommand } from '../../src/bench/config.ts'

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }

/** git を動かして、標準出力を返す。失敗したら、例外（git の言ったことを、短くして付ける） */
export function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=off', ...args], { cwd, env: { ...process.env, ...GIT_ENV }, maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git_failed: ${String(stderr || error.message).trim().slice(0, 400)}`))
      else resolve(stdout)
    })
  })
}

/** git が成功するか（ブランチがあるか、などの確かめに使う） */
export const gitOk = (cwd, args) => git(cwd, args).then(
  () => true,
  () => false,
)

const isFile = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * コマンドの名前から、実行ファイルを探す（PATH から。シェルには、探させない）。
 * Windows の npm・npx は .cmd なので、その隣の node.exe と、本体の JavaScript を、直接動かす（アプリと同じやり方）。
 * それ以外の .cmd / .bat は、シェルが要るので、使えない
 */
export function resolveProgram(name, env = process.env) {
  if (!name || /[\\/]/.test(name)) return null
  const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  if (process.platform !== 'win32') {
    for (const dir of dirs) if (isFile(join(dir, name))) return { program: join(dir, name), prefix: [] }
    return null
  }
  for (const dir of dirs) {
    for (const ext of ['.exe', '.com']) if (isFile(join(dir, name + ext))) return { program: join(dir, name + ext), prefix: [] }
  }
  if (name === 'npm' || name === 'npx') {
    for (const dir of dirs) {
      const [node, cli] = [join(dir, 'node.exe'), join(dir, 'node_modules', 'npm', 'bin', `${name}-cli.js`)]
      if (isFile(join(dir, `${name}.cmd`)) && isFile(node) && isFile(cli)) return { program: node, prefix: [cli] }
    }
  }
  return null
}

/** 秘密が入りがちな環境変数（API キー・トークン・クラウドの認証）は、採点のコマンドに渡さない */
export function safeEnv(env = process.env) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)$/i.test(name)) continue
    if (/^(MAIC_|AWS_|ANTHROPIC_|OPENAI_|CODEX_|GEMINI_|GOOGLE_|AZURE_|OPENROUTER_|DEEPSEEK_|XAI_|CLAUDE_)/i.test(name)) continue
    out[name] = value
  }
  return out
}

/** 子プロセスを、その子の子まで止める */
export function killTree(child) {
  if (!child.pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else process.kill(-child.pid, 'SIGKILL')
  } catch {
    // もう終わっている
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // もう終わっている
  }
}

const OUTPUT_TAIL = 8000

/**
 * コマンド（テスト・採点）を、そのフォルダで動かす。結果は、アプリのテストの結果と同じ形（合否・終了コード・時間切れ・出力の最後の部分）。
 * 動かせなかったとき（形が違う・見つからない）も、例外にはせず、不合格として返す
 */
export function runCommand(commandLine, cwd, timeoutSec) {
  const command = String(commandLine).trim()
  const failed = (output) => ({ command, passed: false, exitCode: null, timedOut: false, output })
  if (!validCommand(command)) return Promise.resolve(failed('agent_bad_command'))
  const [name, ...args] = command.split(/\s+/)
  const found = resolveProgram(name)
  if (!found) return Promise.resolve(failed('command_not_found'))
  if (!existsSync(cwd)) return Promise.resolve(failed('folder_not_found'))
  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    const child = spawn(found.program, [...found.prefix, ...args], { cwd, env: safeEnv(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    const collect = (chunk) => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL * 2)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutSec * 1000)
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve(failed(`spawn_failed: ${err.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ command, passed: code === 0 && !timedOut, exitCode: code, timedOut, output: output.slice(-OUTPUT_TAIL).trim() })
    })
  })
}
