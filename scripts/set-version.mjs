// アプリの版の番号を、書いてある場所すべてで同じ値にする。
//   node scripts/set-version.mjs 0.3.0
// 書き換えるのは package.json・package-lock.json・src-tauri/tauri.conf.json・mobile/src-tauri/tauri.conf.json・Cargo.toml（Rust の全体の版）。
// （Cargo.lock は、次のビルドで自動で直る）
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = process.argv[2]
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('使い方: node scripts/set-version.mjs <版の番号（例: 0.3.0）>')
  process.exit(2)
}

function editJson(path, edit) {
  const file = join(root, path)
  const json = JSON.parse(readFileSync(file, 'utf8'))
  edit(json)
  writeFileSync(file, JSON.stringify(json, null, 2) + '\n')
}

const before = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).version
editJson('package.json', (json) => (json.version = version))
editJson('package-lock.json', (json) => {
  json.version = version
  if (json.packages?.['']) json.packages[''].version = version
})
editJson(join('src-tauri', 'tauri.conf.json'), (json) => (json.version = version))
// スマホ版も、同じ版にそろえる
editJson(join('mobile', 'src-tauri', 'tauri.conf.json'), (json) => (json.version = version))

// Cargo.toml は、[workspace.package] の version（最初の version）だけを書き換える
const cargo = join(root, 'Cargo.toml')
const text = readFileSync(cargo, 'utf8')
const next = text.replace(/^version = "[^"]*"/m, `version = "${version}"`)
if (next === text && !text.includes(`version = "${version}"`)) {
  console.error('Cargo.toml の version を見つけられませんでした。')
  process.exit(1)
}
writeFileSync(cargo, next)

console.log(`版の番号を ${before} → ${version} にしました。`)
console.log('配布済みのアプリは、いまより大きい番号の版だけを「新しい版」として受け取ります。')
