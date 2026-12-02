// スマホ版（mobile/src-tauri）のための、Tauri の CLI を動かす。
//   npm run mobile -- android init --ci
//   npm run mobile -- android build --apk --aab --ci
//   npm run mobile -- ios init --ci
//   npm run mobile -- ios build --export-method app-store-connect --ci
//   npm run mobile -- dev            … PC の上で、スマホ版の画面を試す
//   npm run mobile -- icon           … スマホのアイコン（Android・iOS）を、アプリのアイコンの元の絵から作り直す
// 0.6.20：init のあとは、アイコンを自動で作り直す（Tauri の init が置く仮のアイコンを、アプリのものにする）。
// iOS のアイコンは背景を透明にできないので、背景の色（ICON_BG）で塗る。
// デスクトップ版（src-tauri）と同じリポジトリにあるので、CLI に「どちらのアプリか」を、環境変数で教える。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyAppConfig } from './lib/app-config.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
if (args.length === 0) {
  console.error('使い方: npm run mobile -- <android|ios|dev> [引数...]')
  process.exit(2)
}

// アプリの名前の設定（app.config.json）を、スマホ版の設定にも反映してから動かす
try {
  const changed = applyAppConfig(root)
  if (changed.length) console.log('名前の設定を反映しました：' + changed.join('、'))
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err))
  process.exit(1)
}

const env = { ...process.env, TAURI_APP_PATH: join(root, 'mobile', 'src-tauri'), TAURI_FRONTEND_PATH: root }
const cargoBin = join(homedir(), '.cargo', 'bin')
if (existsSync(cargoBin)) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  env[key] = `${cargoBin}${delimiter}${env[key] ?? ''}`
}

/** アイコンの元の絵（デスクトップ版と同じ）と、iOS のアイコンの背景の色 */
const ICON_SOURCE = join(root, 'src-tauri', 'app-icon.png')
const ICON_BG = '#0A2149'
const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const iconArgs = ['icon', ICON_SOURCE, '--ios-color', ICON_BG]

function runCli(cliArgs, then) {
  const child = spawn(process.execPath, [cli, ...cliArgs], { cwd: root, env, stdio: 'inherit' })
  child.on('error', (err) => {
    console.error(String(err))
    process.exit(1)
  })
  child.on('exit', (code) => (code === 0 && then ? then() : process.exit(code ?? 1)))
}

if (args[0] === 'icon' && args.length === 1) runCli(iconArgs)
else if ((args[0] === 'android' || args[0] === 'ios') && args[1] === 'init') runCli(args, () => runCli(iconArgs))
else runCli(args)
