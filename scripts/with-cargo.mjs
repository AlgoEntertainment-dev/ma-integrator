// Rust（cargo）を使うコマンドを実行する。
// cargo が PATH に無くても、rustup の既定の置き場所（~/.cargo/bin）にあれば、それを使う。
// 使い方： node scripts/with-cargo.mjs tauri dev ／ node scripts/with-cargo.mjs cargo test
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyAppConfig } from './lib/app-config.mjs'
import { applySigningPlan, canSignUpdates, signingPlan, UPDATER_KEY } from './lib/keys.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const [command, ...args] = process.argv.slice(2)
if (!command) {
  console.error('使い方: node scripts/with-cargo.mjs <tauri|cargo> [引数...]')
  process.exit(2)
}

// アプリの名前の設定（app.config.json）を、Tauri の設定などに反映してから動かす
try {
  const changed = applyAppConfig(root)
  if (changed.length) console.log('名前の設定を反映しました：' + changed.join('、'))
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err))
  process.exit(1)
}

const cargoBin = join(homedir(), '.cargo', 'bin')
const env = { ...process.env }
if (existsSync(cargoBin)) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  env[key] = `${cargoBin}${delimiter}${env[key] ?? ''}`
}

// 更新ファイルに署名するための秘密鍵。署名する `tauri build` のときだけ、環境変数で渡されていなければ、既定の置き場所のファイルを使う。
// 鍵が無いと、更新ファイルを作るビルドは署名のところで失敗する（README「アプリ本体の更新」）
// 鍵のパスワードは、環境変数 TAURI_SIGNING_PRIVATE_KEY_PASSWORD で受け取る（ここでは聞かない・保存しない）。
// `tauri dev`・更新ファイルを作らないビルド（`--config src-tauri/tauri.ci.conf.json`）・cargo のコマンドには、鍵もパスワードも渡さない
// （開発用のアプリから、作業者・MCP のサーバー・遊んでみるの台本に、鍵が渡らないように。scripts/lib/keys.mjs の signingPlan）
const signing = signingPlan(command, args, root)
applySigningPlan(signing, env, () => (existsSync(UPDATER_KEY) ? readFileSync(UPDATER_KEY, 'utf8').trim() : undefined))
if (signing === 'sign' && env.TAURI_SIGNING_PRIVATE_KEY) {
  // 無いままだと、Tauri が署名のところで入力を待って止まる
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= ''
  // ビルドは数分かかり、署名は最後にある。パスワードの入れ忘れ・間違いは、始める前に確かめて止める
  if (args[0] === 'build' && !canSignUpdates(env)) {
    const lines = [
      env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === ''
        ? '更新用の鍵のパスワードが、環境変数 TAURI_SIGNING_PRIVATE_KEY_PASSWORD に入っていません。'
        : '環境変数 TAURI_SIGNING_PRIVATE_KEY_PASSWORD のパスワードでは、更新用の鍵を開けられませんでした。',
      '次のコマンドでパスワードを入れてから、同じ端末でもう一度実行してください（入力は画面に出ず、コマンドの履歴にもパスワードは残りません）。',
      '  PowerShell:',
      "    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host -AsSecureString '更新用の鍵のパスワード')).Password",
      '  macOS・Linux（bash / zsh）:',
      '    read -rs TAURI_SIGNING_PRIVATE_KEY_PASSWORD && export TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
      '（詳しくは README「署名用の鍵とパスワード」）',
    ]
    for (const line of lines) console.error(line)
    process.exit(1)
  }
}

const isWindows = process.platform === 'win32'
const run =
  command === 'tauri'
    ? // Tauri の CLI（npm で入れたもの）
      { file: process.execPath, args: [join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), ...args], cwd: root }
    : // cargo は、リポジトリの直下（Rust のプロジェクトの全体）で動かす
      { file: isWindows ? 'cargo.exe' : 'cargo', args, cwd: root }

const child = spawn(run.file, run.args, { cwd: run.cwd, env, stdio: 'inherit' })
child.on('error', (err) => {
  console.error(
    err.code === 'ENOENT'
      ? 'Rust（cargo）が見つかりません。https://rustup.rs の手順で Rust を入れてください。'
      : String(err),
  )
  process.exit(1)
})
child.on('exit', (code) => process.exit(code ?? 1))
