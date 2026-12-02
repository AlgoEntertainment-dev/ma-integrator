#!/usr/bin/env node
// KMS の公開鍵（aws kms get-public-key が返す、base64 の文字列）から、アプリに埋め込む値を作る。
// このスクリプトは、AWS を呼ばない。AWS から読むのは、持ち主が、自分で行う：
//
//   aws kms get-public-key --key-id <SigningKeyArn> --query PublicKey --output text | node cloud/dev/public-key.mjs
//
// 出るのは、公開鍵（32バイトを base64 にしたもの・16進にしたもの）と、鍵の名前（kid）。どれも、秘密ではない。
import { readFileSync } from 'node:fs'

const { kidOf, rawPublicKey } = await import('../src/license/token.ts')

const input = (process.argv[2] ?? readFileSync(0, 'utf8')).trim()
try {
  const raw = rawPublicKey(Buffer.from(input, 'base64'))
  console.log('公開鍵（base64）  ' + Buffer.from(raw).toString('base64'))
  console.log('公開鍵（16進）    ' + Buffer.from(raw).toString('hex'))
  console.log('鍵の名前（kid）   ' + kidOf(raw))
} catch {
  console.error('Ed25519 の公開鍵として、読めませんでした。aws kms get-public-key の PublicKey の値（base64）を、そのまま渡してください。')
  process.exit(1)
}
