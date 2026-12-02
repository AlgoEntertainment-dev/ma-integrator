// アプリの名前・識別子を、1か所の設定（app.config.json）から、書いてある場所すべてに反映する。
// - TypeScript（src/appConfig.ts）と Rust（crates/core/build.rs）は、app.config.json を直接読む。
// - ここで書き換えるのは、直接読めないファイル：Tauri の設定（デスクトップ・スマホ）、ページの題名、自動修正の指示文。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function readAppConfig(root) {
  return JSON.parse(readFileSync(join(root, 'app.config.json'), 'utf8'))
}

const KEYS = ['displayName', 'productName', 'slug', 'identifier', 'mobileIdentifier', 'mobileDisplayName', 'serverName', 'shortDescription', 'gitAuthorName', 'gitAuthorEmail']

/** 設定の形を確かめる。問題があれば、理由の一覧を返す */
export function checkAppConfig(config) {
  const problems = []
  for (const key of KEYS) if (typeof config[key] !== 'string' || !config[key].trim()) problems.push(key + ' がありません')
  if (problems.length) return problems
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(config.productName)) problems.push('productName は、英数字だけにしてください（配るファイルの名前になります）')
  // 0.6.20：displayName は、Windows の「アプリと機能」・スタートメニュー・入れる場所のフォルダの名前にもなる
  if (/[\\/:*?"<>|]/.test(config.displayName) || config.displayName !== config.displayName.trim()) problems.push('displayName に、ファイル名に使えない文字（\\ / : * ? " < > |）や、前後の空白を入れないでください')
  if (!/^[a-z][a-z0-9-]*$/.test(config.slug)) problems.push('slug は、小文字の英数字とハイフンだけにしてください')
  if (!/^[a-z][a-z0-9-]*$/.test(config.serverName)) problems.push('serverName は、小文字の英数字とハイフンだけにしてください')
  for (const key of ['identifier', 'mobileIdentifier']) {
    if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*){2,}$/.test(config[key])) problems.push(key + ' は、com.example.app のような形にしてください（小文字の英数字とピリオド）')
  }
  if (config.identifier === config.mobileIdentifier) problems.push('identifier と mobileIdentifier は、別の値にしてください')
  return problems
}

function editJson(file, edit) {
  const before = readFileSync(file, 'utf8')
  const json = JSON.parse(before)
  edit(json)
  return [before, JSON.stringify(json, null, 2) + '\n']
}

function editText(file, edit) {
  const before = readFileSync(file, 'utf8')
  return [before, edit(before)]
}

/** 反映する。write が false なら、書き換えずに、ずれているファイルの一覧だけを返す */
export function applyAppConfig(root, { write = true } = {}) {
  const config = readAppConfig(root)
  const problems = checkAppConfig(config)
  if (problems.length) throw new Error('app.config.json: ' + problems.join(' / '))
  const title = (name) => (text) => text.replace(/<title>[^<]*<\/title>/, '<title>' + name + '</title>')
  const targets = [
    [
      join('src-tauri', 'tauri.conf.json'),
      (file) =>
        editJson(file, (json) => {
          // 0.6.20：Tauri の productName は、人に見える名前（窓・アプリと機能・スタートメニュー・インストーラー）。
          // 配るファイルの名前は、英数字の productName にそろえる（scripts/lib/release-files.mjs）。実行ファイルの名前は Cargo のまま（multi-ai-chat）
          json.productName = config.displayName
          json.identifier = config.identifier
          for (const window of json.app.windows) window.title = window.label === 'host' ? config.displayName + '（エンジン）' : config.displayName
          json.bundle.shortDescription = config.shortDescription
        }),
    ],
    [
      join('mobile', 'src-tauri', 'tauri.conf.json'),
      (file) =>
        editJson(file, (json) => {
          json.productName = config.productName + 'Remote'
          json.identifier = config.mobileIdentifier
          for (const window of json.app.windows) window.title = config.mobileDisplayName
        }),
    ],
    // 0.6.20：iOS のホーム画面の名前
    [
      join('mobile', 'src-tauri', 'Info.ios.plist'),
      (file) => editText(file, (text) => text.replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, (_, a, b) => a + config.mobileDisplayName.replace(/&/g, '&amp;').replace(/</g, '&lt;') + b)),
    ],
    ['index.html', (file) => editText(file, title(config.displayName))],
    ['mobile.html', (file) => editText(file, title(config.mobileDisplayName))],
    [
      join('.github', 'workflows', 'auto-fix.yml'),
      (file) => editText(file, (text) => text.replace(/デスクトップアプリ「[^」]*」/g, 'デスクトップアプリ「' + config.displayName + '」')),
    ],
  ]
  const changed = []
  for (const [path, edit] of targets) {
    const file = join(root, path)
    if (!existsSync(file)) continue
    const [before, after] = edit(file)
    // Windows で取り出すと、改行が CRLF になることがある（GitHub の Windows の実行環境）。改行の違いは、ずれと数えない
    if (before === after || before.replace(/\r\n/g, '\n') === after.replace(/\r\n/g, '\n')) continue
    changed.push(path)
    if (write) writeFileSync(file, after)
  }
  return changed
}
