// 署名用の鍵（アプリ本体の更新用）を、パスワード付きで作り直す。
//
//   npm run keys:generate … アプリ本体の更新用の鍵を、パスワード付きで作る
//   npm run keys:apply    … 新しい公開鍵を src-tauri/tauri.conf.json（plugins.updater.pubkey）に書く
//
// 鍵は、アプリ本体の更新用の1つだけ。0.5.4 から、カタログはアプリに入れたもの（catalog/catalog.json）だけを使い、
// 別に配らない。カタログはアプリ本体の署名で守られるので、カタログ用の鍵は、もう作らない（前の「catalog」「both」の指定は、なくした）。
//
// パスワードは、実行した人が端末で入力する（画面には出ない）。コマンドの引数・環境変数・ファイルには書かない。
// 作る先は、いまと同じ場所（scripts/lib/keys.mjs の先頭）。前の鍵は上書きせず、「<元の名前>.<日付>」で残す。
// 自動の処理やテストでは、--password-stdin を付けると、標準入力から1行ずつ読む（聞かれる順に書く）。
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { applyPublicKeys, createUpdaterKey, replaceKeeping, UPDATER_KEY, updaterKeyHasNoPassword } from './lib/keys.mjs'
import { askNewPassword } from './lib/prompt.mjs'

const USAGE = '使い方: node scripts/keys.mjs <generate|apply>'
const [command, ...rest] = process.argv.slice(2)
const words = rest.filter((arg) => !arg.startsWith('--'))

function stop(message) {
  console.error(message)
  process.exit(1)
}

async function generate() {
  // 前の書き方（-- updater）は、そのまま受け付ける。ほかの指定（catalog・both など）は、もう無い
  if (words.length > 1 || (words[0] !== undefined && words[0] !== 'updater')) {
    stop('使い方: npm run keys:generate\n（カタログ用の鍵は、0.5.4 から使いません。作るのは、アプリ本体の更新用の鍵だけです）')
  }

  console.log('アプリ本体の更新用の鍵を、パスワード付きで作り直します。')
  console.log('  - 入力したパスワードは、画面には出ません。2回入力します。')
  console.log('  - 長いもの（16文字以上）をおすすめします。忘れると、その鍵は使えなくなります。')
  console.log('  - いまの鍵は消さずに、日付つきの名前で残します。\n')

  // 先にパスワードを聞く（ここでやめれば、何も変わらない）
  const password = await askNewPassword('アプリ本体の更新用の鍵のパスワード')

  // 作業用の名前で作ってから、決まった場所へ移す（作るのに失敗しても、いまの鍵はそのまま）
  const fresh = `${UPDATER_KEY}.new`
  const scratch = [fresh, `${fresh}.pub`]
  for (const file of scratch) rmSync(file, { force: true })
  try {
    createUpdaterKey(fresh, password)
  } catch (error) {
    // 作りかけの作業用のファイルだけを片づける
    for (const file of scratch) rmSync(file, { force: true })
    throw error
  }
  const kept = replaceKeeping([
    { fresh, target: UPDATER_KEY },
    { fresh: `${fresh}.pub`, target: `${UPDATER_KEY}.pub` },
  ])

  console.log('\n新しい鍵を作りました。')
  console.log(`  アプリ本体の更新用: ${UPDATER_KEY}\n                      ${UPDATER_KEY}.pub（公開鍵）`)
  if (kept.length > 0) {
    console.log('前の鍵は、次の名前で残しました（新しい鍵で問題なく動くのを確かめたら、自分で消してください）。')
    for (const file of kept) console.log(`  ${file}`)
  }
  console.log('\n次に、新しい公開鍵をアプリの設定に反映します：')
  console.log('  npm run keys:apply')
}

function apply() {
  if (!existsSync(UPDATER_KEY) || !existsSync(`${UPDATER_KEY}.pub`)) {
    stop(`更新用の鍵がありません: ${UPDATER_KEY}（と .pub）\n先に npm run keys:generate を実行してください。`)
  }
  if (updaterKeyHasNoPassword(readFileSync(UPDATER_KEY, 'utf8'))) {
    stop(`更新用の鍵（${UPDATER_KEY}）は、まだパスワードなしです。\n先に npm run keys:generate を実行してください。`)
  }

  const changed = applyPublicKeys({ updaterPublicKey: readFileSync(`${UPDATER_KEY}.pub`, 'utf8') })
  console.log('\n反映しました。')
  console.log(`  src-tauri/tauri.conf.json（plugins.updater.pubkey）: ${changed ? '新しい公開鍵に書き換えました' : '変更なし（すでに同じ公開鍵でした）'}`)
  console.log('\n次に、全体の検査をしてから、変更をコミットしてください：')
  console.log('  npm run check')
  console.log('アプリをビルドするとき（npm run app:build）は、更新用の鍵のパスワードを、環境変数')
  console.log('TAURI_SIGNING_PRIVATE_KEY_PASSWORD に入れておきます（入れ方は README「署名用の鍵とパスワード」）。')
}

try {
  if (command === 'generate') await generate()
  else if (command === 'apply') apply()
  else {
    console.error(USAGE)
    process.exit(2)
  }
} catch (error) {
  stop(String(error?.message ?? error))
}
