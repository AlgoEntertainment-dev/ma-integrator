// アプリ本体の更新用の鍵を、Tauri の道具（tauri signer generate）で作る。scripts/lib/keys.mjs から呼ばれる。
//   node scripts/lib/tauri-keygen.mjs <秘密鍵の書き出し先>   （公開鍵は、同じ名前に .pub を付けた場所にできる）
// パスワードは、標準入力で受け取る。Tauri の道具は、別のプロセスとしてではなく、このプロセスの中で呼ぶ。
// こうすると、パスワードが、ほかのプロセスから見えるコマンドの引数にも、環境変数にも載らない。
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const { run } = createRequire(import.meta.url)('@tauri-apps/cli')
const password = readFileSync(0, 'utf8')
const target = process.argv[2]
if (!target || password === '') {
  console.error('使い方: node scripts/lib/tauri-keygen.mjs <秘密鍵の書き出し先>（パスワードは標準入力から）')
  process.exit(2)
}
try {
  // 「--password=値」の形にする（値が - で始まっていても、別の指定と取り違えられない）
  await run(['signer', 'generate', `--password=${password}`, '--write-keys', target, '--force'], 'tauri')
} catch (error) {
  console.error(String(error?.message ?? error).replaceAll(password, '***'))
  process.exit(1)
}
