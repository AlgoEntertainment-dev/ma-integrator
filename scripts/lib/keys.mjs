// 署名用の鍵を扱う共通の部品。鍵は、アプリ本体の更新用の1つだけ（Tauri の更新の仕組みの鍵。minisign の形式）。
//   秘密鍵 ~/.tauri/multiaichat-updater.key ／ 公開鍵 同じ名前 + .pub → tauri.conf.json の plugins.updater.pubkey
// 置き場所は、環境変数 UPDATER_SIGNING_KEY（ファイルのパス）で変えられる。
// パスワードは、ここでは受け取った値を使うだけで、どこにも書き出さない。
// （0.5.4 から、カタログはアプリに入れたもの（catalog/catalog.json）だけを使い、別に配らない。
//   アプリ本体の署名で守られるので、カタログ用の鍵は、もう使わない）
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const UPDATER_KEY = process.env.UPDATER_SIGNING_KEY ?? join(homedir(), '.tauri', 'multiaichat-updater.key')
const TAURI_CLI = join(ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')

// ---- 前の鍵を、日付つきの名前で残す ----

const pad = (n) => String(n).padStart(2, '0')
export const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** 「<元の名前>.<日付>」がどれも空いている日付の目印を返す。同じ日に2回目なら「<日付>-2」になる */
export function datedSuffix(paths, date = today(), exists = existsSync) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? date : `${date}-${n}`
    if (!paths.some((path) => exists(`${path}.${suffix}`))) return suffix
  }
}

/**
 * 作りたての鍵（fresh）を、決まった場所（target）に置く。
 * そこに前の鍵があれば、上書きせずに「<元の名前>.<日付>」に名前を変えて残す。残した名前の一覧を返す。
 */
export function replaceKeeping(files, date = today()) {
  const suffix = datedSuffix(
    files.map((file) => file.target),
    date,
  )
  const kept = []
  for (const { target } of files) {
    if (!existsSync(target)) continue
    renameSync(target, `${target}.${suffix}`)
    kept.push(`${target}.${suffix}`)
  }
  for (const { fresh, target } of files) renameSync(fresh, target)
  return kept
}

// ---- アプリ本体の更新用の鍵（Tauri） ----

/** 更新用の鍵を作る（path に秘密鍵、path + .pub に公開鍵）。パスワードは、標準入力で子のプロセスへ渡す */
export function createUpdaterKey(path, password) {
  if (!password) throw new Error('パスワードが空です。')
  mkdirSync(dirname(path), { recursive: true })
  // CI という環境変数があると、Tauri の道具の動きが変わる（入力を聞かない）ので、渡さない
  const { CI: _ci, ...env } = process.env
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'lib', 'tauri-keygen.mjs'), path], {
    cwd: ROOT,
    input: password,
    encoding: 'utf8',
    env,
  })
  if (result.status !== 0 || !existsSync(path) || !existsSync(`${path}.pub`)) {
    throw new Error(`更新用の鍵を作れませんでした。\n${(result.stderr || result.stdout || String(result.error ?? '')).trim()}`)
  }
}

/**
 * そのビルド（tauri build の引数）は、更新ファイルを作らないか。
 * `--config` で渡した設定（ファイル、または JSON の文字）が `bundle.createUpdaterArtifacts: false` なら、作らない
 * （例：`--config src-tauri/tauri.ci.conf.json`）。作らないビルドは、署名をしないので、鍵もパスワードも要らない。
 * 設定がいくつもあるときは、あとに書いたものが勝つ。読めない設定は、無いものとする（＝署名が要るとみなす）
 */
export function buildSkipsUpdateSigning(args, root = ROOT) {
  let skips = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    let value
    if (arg === '--config' || arg === '-c') value = args[++i]
    else if (arg.startsWith('--config=')) value = arg.slice('--config='.length)
    if (value === undefined) continue
    try {
      const text = value.trimStart().startsWith('{') ? value : readFileSync(isAbsolute(value) ? value : join(root, value), 'utf8')
      const flag = JSON.parse(text)?.bundle?.createUpdaterArtifacts
      if (flag !== undefined) skips = flag === false
    } catch {
      // 読めない設定は、数えない
    }
  }
  return skips
}

/** 更新用の鍵と、そのパスワードの環境変数の名前 */
export const SIGNING_ENV = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']

/**
 * with-cargo.mjs が、子のプロセスに、更新用の鍵をどう渡すか。
 *   - 'sign'：更新ファイルに署名する `tauri build`。鍵が環境変数に無ければ、既定の置き場所のファイルから入れる
 *   - 'strip'：`tauri dev`・署名しない build・cargo のコマンド。鍵もパスワードも、渡さない（環境変数にあっても外す）。
 *     開発用のアプリから、作業者・MCP のサーバー・遊んでみるの台本に、鍵が渡らないように（0.5.2 で、本物で試して見つけた）
 *   - 'keep'：そのほか（`tauri signer` など）。ファイルからは入れない。利用者が自分で環境変数に入れたものは、そのまま渡す
 */
export function signingPlan(command, args, root = ROOT) {
  if (command === 'cargo') return 'strip'
  if (command !== 'tauri') return 'keep'
  const [first, second] = args
  if (first === 'dev' || (['android', 'ios'].includes(first) && second === 'dev')) return 'strip'
  if (first === 'build') return buildSkipsUpdateSigning(args, root) ? 'strip' : 'sign'
  return 'keep'
}

/** signingPlan に合わせて、子のプロセスの環境を整える（env を書き換える）。readKey は、既定の置き場所の鍵を読む（無ければ undefined） */
export function applySigningPlan(plan, env, readKey) {
  if (plan === 'strip') {
    for (const name of SIGNING_ENV) delete env[name]
    return env
  }
  if (plan === 'sign' && !env.TAURI_SIGNING_PRIVATE_KEY) {
    const key = readKey()
    if (key) env.TAURI_SIGNING_PRIVATE_KEY = key
  }
  return env
}

/**
 * 更新用の鍵とパスワードで、実際に署名できるかを確かめる（小さなファイルに試しに署名する）。
 * env の TAURI_SIGNING_PRIVATE_KEY（鍵の中身）と TAURI_SIGNING_PRIVATE_KEY_PASSWORD を使う。
 */
export function canSignUpdates(env) {
  const dir = mkdtempSync(join(tmpdir(), 'multiaichat-sign-'))
  try {
    const file = join(dir, 'check.txt')
    writeFileSync(file, 'check')
    const result = spawnSync(process.execPath, [TAURI_CLI, 'signer', 'sign', file], {
      cwd: ROOT,
      env: { ...env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '' },
      stdio: 'ignore',
      timeout: 180_000,
    })
    return result.status === 0 && existsSync(`${file}.sig`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 更新ファイルに署名して、署名（.sig の中身）を返す。env の TAURI_SIGNING_PRIVATE_KEY と TAURI_SIGNING_PRIVATE_KEY_PASSWORD を使う。
 * version を渡すと、署名に版の番号を結び付ける（お知らせファイルの版の番号だけを書き換える、すり替えを防ぐ）。
 */
export function signUpdateFile(file, env, version) {
  const result = spawnSync(process.execPath, [TAURI_CLI, 'signer', 'sign', ...(version ? ['--app-version', version] : []), file], {
    cwd: ROOT,
    env: { ...env, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 600_000,
  })
  if (result.status !== 0 || !existsSync(`${file}.sig`)) throw new Error(`署名できませんでした: ${file}`)
  return readFileSync(`${file}.sig`, 'utf8').trim()
}

/** 更新用の鍵が「パスワードなし」（空のパスワード）で使えてしまうか */
export const updaterKeyHasNoPassword = (keyText) =>
  canSignUpdates({ ...process.env, TAURI_SIGNING_PRIVATE_KEY: keyText.trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' })

// ---- 公開鍵を、リポジトリの設定に反映する ----

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')

/**
 * 新しい更新用の公開鍵を、tauri.conf.json の plugins.updater.pubkey に書く。
 * 書き換えたら true、すでに同じ公開鍵だったら false を返す。
 */
export function applyPublicKeys({ root = ROOT, updaterPublicKey }) {
  const confPath = join(root, 'src-tauri', 'tauri.conf.json')
  const conf = readJson(confPath)

  const pubkey = String(updaterPublicKey ?? '').trim()
  if (!pubkey || !conf.plugins?.updater) throw new Error('更新用の公開鍵、または tauri.conf.json の plugins.updater がありません。')

  const changed = conf.plugins.updater.pubkey !== pubkey
  conf.plugins.updater.pubkey = pubkey
  writeJson(confPath, conf)
  return changed
}
