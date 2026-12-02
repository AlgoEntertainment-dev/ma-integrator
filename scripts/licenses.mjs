// このアプリに入っている OSS（ほかの人が作って公開している部品）の一覧と、ライセンスの全文を、自動で作る。
//
// - npm の部品：package-lock.json から、アプリに入るもの（開発のときだけ使うものは除く）。文書は、node_modules から読む
// - Rust の部品：cargo metadata から、アプリの Rust 側が使うもの。文書は、cargo が取ってきた部品のフォルダーから読む
//
// 作るもの：
// - src/licenses.json            … 設定画面の「このアプリについて」に出す一覧
// - THIRD-PARTY-LICENSES.md      … 配布物に入れる短い一覧（名前・版・ライセンスの種類）
// - THIRD-PARTY-NOTICES.txt      … 配布物に入れる、ライセンスの全文（著作権の表示をふくむ）
//
// 使い方： npm run licenses        （部品を足したり、版を上げたりしたら、動かす。テストが、古いままになっていないかを確かめる）
//         npm run licenses -- --check   （書き換えずに、古くなっていないかだけを調べる）
//
// cargo が無いところでは、Rust 側は、前に作ったものをそのまま使う（--check も、画面側だけを確かめて、そう知らせる）。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NPM_LABEL, RUST_LABEL, collectNotices, joinNotices, pendingSide, renderData, renderSide, splitNotices } from './lib/licenses-notices.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const JSON_FILE = join(root, 'src', 'licenses.json')
const MD_FILE = join(root, 'THIRD-PARTY-LICENSES.md')
const NOTICES_FILE = join(root, 'THIRD-PARTY-NOTICES.txt')

/**
 * 0.6.48：部品ではないが、アプリに入れているデータのライセンス。いまは、AI のサービスの一覧（providers/presets.json と
 * preset-models.json。models.dev から作る。MIT）。文は、データのファイルに書いてあるものを、そのまま使う
 */
export function dataNotices(base = root) {
  const presets = JSON.parse(readFileSync(join(base, 'providers', 'presets.json'), 'utf8'))
  return [{ name: 'models.dev（AI のサービスとモデルの一覧。providers/presets.json・providers/preset-models.json）', source: presets.source, text: presets.license }]
}

// 並べる順は、PC の言葉の設定に左右されないように、'en' と決めておく
const byName = (a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en')
const row = ({ name, version, license }) => ({ name, version, license })

/** package-lock.json から、アプリに入る npm の部品を、フォルダーの場所（path）つきで取り出す */
export function npmPackages(lock) {
  const seen = new Map()
  for (const [path, info] of Object.entries(lock.packages ?? {})) {
    // 先頭の空の名前は、このアプリ自身。dev は、開発のときだけ使う部品
    if (!path || info.dev) continue
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    seen.set(`${name}@${info.version}`, { name, version: info.version, license: info.license ?? '不明', path })
  }
  return [...seen.values()].sort(byName)
}

/** package-lock.json から、アプリに入る npm の部品（名前・版・ライセンス）を取り出す */
export function npmLicenses(lock) {
  return npmPackages(lock).map(row)
}

/** npm の部品の、ライセンスの文書を集める（base は、node_modules があるフォルダー） */
export function npmNotices(lock, base = root) {
  return collectNotices(npmPackages(lock).map((p) => ({ ...p, dir: join(base, p.path) })))
}

/**
 * cargo metadata から、Rust の部品を、フォルダーの場所つきで取り出す。
 * cargo が無ければ { missing: true }、cargo はあるのに失敗したら { error }
 */
function rustPackages() {
  const cargoBin = join(homedir(), '.cargo', 'bin')
  const cargo = existsSync(join(cargoBin, process.platform === 'win32' ? 'cargo.exe' : 'cargo')) ? join(cargoBin, 'cargo') : 'cargo'
  let metadata
  try {
    metadata = JSON.parse(execFileSync(cargo, ['metadata', '--format-version', '1', '--locked'], { cwd: root, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString())
  } catch (e) {
    return e.code === 'ENOENT' ? { missing: true } : { error: String(e.stderr ?? e.message).trim() }
  }
  const own = new Set(metadata.workspace_members)
  const packages = metadata.packages
    .filter((p) => !own.has(p.id))
    .map((p) => ({ name: p.name, version: p.version, license: p.license ?? (p.license_file ? 'ライセンス文書を同梱' : '不明'), dir: dirname(p.manifest_path), licenseFile: p.license_file }))
    .sort(byName)
  return { packages }
}

function markdown(data) {
  const table = (rows) => ['| 名前 | 版 | ライセンス |', '|---|---|---|', ...rows.map((r) => `| ${r.name} | ${r.version} | ${r.license} |`)].join('\n')
  return [
    '# このアプリに入っている OSS の一覧',
    '',
    'このアプリは、次の公開されている部品を使っています。それぞれのライセンスの全文（著作権の表示をふくむ）は、一緒に入っている `THIRD-PARTY-NOTICES.txt` にあります。',
    'この一覧は、`npm run licenses` で自動で作っています（手で書き換えないこと）。',
    '',
    `## ${NPM_LABEL}：${data.npm.length}件`,
    '',
    table(data.npm),
    '',
    `## ${RUST_LABEL}：${data.rust.length}件`,
    '',
    table(data.rust),
    '',
  ].join('\n')
}

/** ファイルを、改行を LF にそろえて読む（Windows で取り出すと、CRLF になっていることがある）。無ければ null */
const readLf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null)

function main() {
  const check = process.argv.includes('--check')
  if (!existsSync(join(root, 'node_modules'))) {
    console.error('node_modules がありません。ライセンスの文書を読むので、先に npm install（または npm ci）を動かしてください。')
    process.exit(1)
  }
  const previous = existsSync(JSON_FILE) ? JSON.parse(readFileSync(JSON_FILE, 'utf8')) : { npm: [], rust: [] }
  const previousNotices = splitNotices(readLf(NOTICES_FILE) ?? '')
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))

  const cargo = rustPackages()
  if (cargo.error) {
    console.error(`cargo metadata が失敗しました：\n${cargo.error}`)
    // cargo があるのに確かめられないのは、たいてい Cargo.lock が古いとき。確かめたことにはしない
    if (check) process.exit(1)
  }
  if (!cargo.packages) console.warn(`cargo が使えないので、Rust 側は、前に作ったものをそのまま使います${check ? '（Rust 側は、確かめていません）' : ''}。`)

  const data = { npm: npmLicenses(lock), rust: cargo.packages?.map(row) ?? previous.rust }
  const npmSide = npmNotices(lock)
  const rustSide = cargo.packages ? collectNotices(cargo.packages) : null
  const notices = joinNotices(renderSide(NPM_LABEL, npmSide), rustSide ? renderSide(RUST_LABEL, rustSide) : (previousNotices?.rust ?? pendingSide(RUST_LABEL)), renderData(dataNotices()))
  const outputs = [
    [JSON_FILE, `${JSON.stringify(data, null, 1)}\n`],
    [MD_FILE, markdown(data)],
    [NOTICES_FILE, notices],
  ]
  const counts = `npm ${data.npm.length}件、Rust ${data.rust.length}件`

  if (npmSide.none.length || rustSide?.none.length) {
    const rustCount = rustSide ? `${rustSide.none.length}件` : '数えていません'
    console.warn(`注意：ライセンスの文書が入っていない部品があります（npm ${npmSide.none.length}件、Rust ${rustCount}）。THIRD-PARTY-NOTICES.txt の先頭に、並べてあります。`)
  }
  if (check) {
    const stale = outputs.filter(([file, content]) => readLf(file) !== content).map(([file]) => relative(root, file))
    if (stale.length) {
      console.error(`OSS の一覧か、ライセンスの全文が、古くなっています（${stale.join('、')}）。npm run licenses を動かしてください。`)
      process.exit(1)
    }
    console.log(cargo.packages ? `OSS の一覧と、ライセンスの全文は、最新です（${counts}）。` : `画面側（npm）の一覧と、ライセンスの全文は、最新です（${data.npm.length}件）。Rust 側は、確かめていません。`)
    return
  }
  for (const [file, content] of outputs) writeFileSync(file, content)
  const kinds = rustSide ? `、文書 npm ${npmSide.groups.length}種類・Rust ${rustSide.groups.length}種類` : ''
  console.log(`OSS の一覧と、ライセンスの全文を作りました（${counts}${kinds}）。`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
