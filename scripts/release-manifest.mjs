// アプリ本体の更新のお知らせファイル（latest.json）を作る。
// 配布済みのアプリは、tauri.conf.json の plugins.updater.endpoints に書いた場所からこのファイルを取り、
// いまより新しい版が書いてあれば、そこに書かれたインストーラーを取って、署名を検証してから入れ替える。
//
//   node scripts/release-manifest.mjs --base-url <インストーラーを置く場所のURL> [--notes <更新内容を書いたファイル>]
//                                     [--merge <別のPCで作った latest.json>] [--out <書き出し先>]
//
// 先に npm run app:build で、インストーラーと署名（.sig）を作っておくこと。
// Windows と macOS は別々の PC で作るので、あとから作るほうで --merge に先の latest.json を渡すと、1つにまとまる。
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { macPlatforms } from './lib/release-files.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)

const baseUrl = option('--base-url')?.replace(/\/+$/, '')
if (!baseUrl || !baseUrl.startsWith('https://')) {
  console.error('使い方: node scripts/release-manifest.mjs --base-url https://… [--notes ファイル] [--merge latest.json] [--out 書き出し先]')
  console.error('インストーラーを置く場所は https で始まるURLにしてください（アプリは https の場所からしか更新を取りません）。')
  process.exit(2)
}

const { version } = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const target = join(root, 'src-tauri', 'target')

/** 更新に使うファイルを探す。[置き場所のフォルダ, ファイル名の条件, 環境の名前を決める関数] */
const SOURCES = [
  ['nsis', (f) => f.endsWith('-setup.exe'), (f) => [f.includes('arm64') ? 'windows-aarch64' : f.includes('x86-') ? 'windows-i686' : 'windows-x86_64']],
  // macOS：universal（Apple シリコンと Intel の両方で動く1つのアプリ）なら、darwin-aarch64 と darwin-x86_64 の両方が、同じファイルを指す
  ['macos', (f) => f.endsWith('.app.tar.gz'), (_f, triple) => macPlatforms(triple)],
  ['appimage', (f) => f.endsWith('.AppImage'), (f) => [f.includes('aarch64') ? 'linux-aarch64' : 'linux-x86_64']],
]

const platforms = {}
const uploads = []
// target/release（ビルドした PC 向け）と、target/<種類>/release（種類を指定したビルド）の両方を見る
const triples = ['', ...(existsSync(target) ? readdirSync(target).filter((d) => existsSync(join(target, d, 'release', 'bundle'))) : [])]
for (const triple of triples) {
  for (const [folder, matches, platformsOf] of SOURCES) {
    const dir = join(target, triple, 'release', 'bundle', folder)
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir)) {
      // 版の番号が入るファイル名は、いまの版のものだけを使う（前の版の残りを拾わない）
      if (!matches(file) || (folder !== 'macos' && !file.includes(`_${version}_`))) continue
      const signature = join(dir, `${file}.sig`)
      if (!existsSync(signature)) {
        console.error(`署名がありません: ${signature}\n署名用の鍵を置いてから、npm run app:build をやり直してください（README「アプリ本体の更新」）。`)
        process.exit(1)
      }
      const entry = { signature: readFileSync(signature, 'utf8').trim(), url: `${baseUrl}/${encodeURIComponent(file)}` }
      for (const platform of platformsOf(file, triple)) platforms[platform] = entry
      uploads.push(join(dir, file))
    }
  }
}

if (Object.keys(platforms).length === 0) {
  console.error(`版 ${version} のインストーラーが見つかりません。先に npm run app:build を実行してください。`)
  process.exit(1)
}

const notesFile = option('--notes')
const merge = option('--merge')
const previous = merge ? JSON.parse(readFileSync(merge, 'utf8')) : undefined
if (previous && previous.version !== version) {
  console.error(`--merge に渡した latest.json の版（${previous.version}）が、いまの版（${version}）と違います。`)
  process.exit(1)
}

const manifest = {
  version,
  notes: notesFile ? readFileSync(notesFile, 'utf8').trim() : (previous?.notes ?? ''),
  pub_date: new Date().toISOString(),
  platforms: { ...(previous?.platforms ?? {}), ...platforms },
}
const out = option('--out') ?? join(target, 'release', 'bundle', 'latest.json')
writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n')

console.log(`更新のお知らせファイルを作りました: ${out}`)
console.log(`  版: ${version} ／ 対象: ${Object.keys(manifest.platforms).join('、')}${manifest.notes ? '' : ' ／ 更新内容: なし（--notes で渡せます）'}`)
console.log(`次のファイルを ${baseUrl}/ に置いてください：`)
for (const file of uploads) console.log(`  ${basename(file)}  （${file}）`)
console.log('そのあと、latest.json を、tauri.conf.json の plugins.updater.endpoints に書いた場所に置きます（最後に置くこと。先に置くと、まだ無いファイルを取りにいってしまいます）。')
