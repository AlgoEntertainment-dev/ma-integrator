// アプリのアイコンを、元の絵から作り直す（0.6.20：MA Integration のアイコン）。
// 使い方： node scripts/make-icon.mjs
//   1. 元の絵（design/icon/ma_integration_icon_1024.png。1024×1024、外側は透明）を src-tauri/app-icon.png に写す
//   2. Tauri の icon の命令で、デスクトップ（Windows の ico・Mac の icns・各大きさの png）と、スマホ（Android・iOS）のアイコンを作る
//      iOS のアイコンは背景を透明にできないので、背景の色（#0A2149）で塗る
//   3. 画面の「このアプリについて」で使う絵（src/assets/app-icon.png）を、128 ピクセルのものにそろえる
// スマホ版の Android・iOS のプロジェクト（mobile/src-tauri/gen）に入れるのは「npm run mobile -- icon」（init のあとは自動）。
import { spawnSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const source = join(root, 'design', 'icon', 'ma_integration_icon_1024.png')
const appIcon = join(root, 'src-tauri', 'app-icon.png')
copyFileSync(source, appIcon)
const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const made = spawnSync(process.execPath, [cli, 'icon', appIcon, '-o', join(root, 'src-tauri', 'icons'), '--ios-color', '#0A2149'], { stdio: 'inherit' })
if (made.status !== 0) process.exit(made.status ?? 1)
copyFileSync(join(root, 'src-tauri', 'icons', '128x128.png'), join(root, 'src', 'assets', 'app-icon.png'))
console.log('アイコンを作り直しました。')
