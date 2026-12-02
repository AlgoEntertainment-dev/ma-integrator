// CI（GitHub Actions）で、ビルドしたインストーラーを、配布元に置く形にそろえる。
//   node scripts/release-artifacts.mjs
//
// dist-release/<版>/ に、配るファイルと、その一覧（manifest-<OS>.json）を作る。ワークフローが、これを配布元の app/<版>/ に置く。
// 更新ファイルへの署名は、ここではしない（アプリ本体の更新用の鍵は、CI に置かない）。
// 署名は、あとで手元の PC で行う（npm run release:sign）。
//
// 一覧（manifest-<OS>.json）の中身：
//   { version, os, files: [{ file, sha256, size, platforms }] }
//   platforms は、そのファイルを自動更新に使う環境（windows-x86_64 など）。空なら、手で入れる人向けの配布物（.msi や .dmg）
//
// OS ごとに置くもの（どれを配るかの決まりは scripts/lib/release-files.mjs）：
//   Windows … -setup.exe（インストーラー。自動更新にも使う）と .msi
//   macOS   … .dmg（インストーラー）と、アプリ（.app）を tar.gz にまとめたもの（自動更新に使う）。
//             Apple シリコンと Intel の両方で動く1つのアプリ（universal）なら、darwin-aarch64 と darwin-x86_64 の両方に届ける。
//             macOS のコード署名と公証は、この前の手順（tauri build と、ワークフロー）で済ませておく。ここでは、できたものをまとめるだけ。
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { archiveProblems, BUNDLE_FOLDERS, planRelease, releaseProblems } from './lib/release-files.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const stop = (message) => {
  console.error(message)
  process.exit(1)
}
const { version } = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
// 0.6.20：配るファイルの名前は、英数字の名前（app.config.json の productName）。Tauri の productName は、人に見える名前（空白あり）
const { productName } = JSON.parse(readFileSync(join(root, 'app.config.json'), 'utf8'))
const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined
if (tag && tag !== `v${version}`) {
  stop(`タグ（${tag}）と、版の番号（${version}）が合っていません。npm run release:version で版をそろえてから、タグを付け直してください。`)
}

const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
const target = join(root, 'src-tauri', 'target')
const out = join(root, 'dist-release', version)
mkdirSync(out, { recursive: true })

const list = (dir) => (existsSync(dir) ? readdirSync(dir) : [])
/** target/release と、target/<種類>/release の両方から、bundle のフォルダを探す */
const bundles = ['', ...list(target)]
  .map((triple) => ({ triple, dir: join(target, triple, 'release', 'bundle') }))
  .filter((bundle) => existsSync(bundle.dir))
  .map((bundle) => ({ ...bundle, folders: Object.fromEntries(BUNDLE_FOLDERS.map((folder) => [folder, list(join(bundle.dir, folder))])) }))
const dirOf = new Map(bundles.map((bundle) => [bundle.triple, bundle.dir]))

/** アプリ（.app）を、更新の仕組みが受け付ける形の tar.gz にまとめる（いちばん上のフォルダが、.app の1つだけ） */
function pack(folder, app, dest) {
  // COPYFILE_DISABLE：macOS の tar が「._」で始まるファイルを足さないようにする（足されると、アプリの署名が壊れ、更新の入れ替えにも失敗する）
  const packed = spawnSync('tar', ['-czf', dest, '-C', folder, app], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  if (packed.status !== 0) stop(`アプリを tar.gz にまとめられませんでした: ${app}`)
  const listed = spawnSync('tar', ['-tzf', dest], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  const problems = listed.status === 0 ? archiveProblems(listed.stdout.split('\n'), app) : ['中身の一覧を取れませんでした。']
  if (problems.length) stop(`まとめた tar.gz が、更新に使える形になっていません: ${dest}\n${problems.map((p) => `  - ${p}`).join('\n')}`)
}

const files = []
for (const item of planRelease({ bundles, version, productName })) {
  const folder = join(dirOf.get(item.triple), item.folder)
  const dest = join(out, item.name)
  if (item.pack) pack(folder, item.file, dest)
  else copyFileSync(join(folder, item.file), dest)
  files.push({ file: item.name, sha256: createHash('sha256').update(readFileSync(dest)).digest('hex'), size: statSync(dest).size, platforms: item.platforms })
}

const problems = releaseProblems(os, files, version)
if (problems.length) stop(problems.join('\n'))

writeFileSync(join(out, `manifest-${os}.json`), JSON.stringify({ version, os, files }, null, 2) + '\n')
console.log(`配るファイルを dist-release/${version}/ にそろえました：`)
for (const f of files) console.log(`  ${f.file}（${(f.size / 1048576).toFixed(1)} MB）${f.platforms.length ? ` … 自動更新：${f.platforms.join('、')}` : ''}`)
