// 配布元（CloudFront のドメイン）を、アプリの設定に書く。
//   npm run dist:configure -- <配布元のドメイン（例: d1234abcd.cloudfront.net）>
//
// 書き換えるのは1か所（このドメインの決まった場所を指す）：
//   - src-tauri/tauri.conf.json の plugins.updater.endpoints … https://<ドメイン>/app/latest.json
// （0.5.4 から、カタログは配らない。アプリに入れたもの（catalog/catalog.json）だけを使うので、カタログの URL は書かない）
// 書き換えたら、コミットして、アプリをビルドし直して配る（それより前に配ったアプリは、前の設定のまま）。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// テストでは、CATALOG_AUTOMATION_ROOT で、書き換える先（リポジトリの写し）を変える（automation/ と同じ名前）
const root = process.env.CATALOG_AUTOMATION_ROOT ?? fileURLToPath(new URL('..', import.meta.url))
const input = (process.argv[2] ?? '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '')
if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(input) || input.endsWith('.invalid')) {
  console.error('使い方: npm run dist:configure -- <配布元のドメイン（例: d1234abcd.cloudfront.net）>')
  console.error('ドメインは、AWS のスタックの出力「DistributionDomain」に出ます（README「配布元（AWS）を作る」）。')
  process.exit(2)
}
const domain = input.toLowerCase()

function edit(path, change) {
  const file = join(root, path)
  const json = JSON.parse(readFileSync(file, 'utf8'))
  change(json)
  writeFileSync(file, JSON.stringify(json, null, 2) + '\n')
}

const updateUrl = `https://${domain}/app/latest.json`
edit(join('src-tauri', 'tauri.conf.json'), (json) => (json.plugins.updater.endpoints = [updateUrl]))

console.log('配布元を設定しました。')
console.log(`  アプリ本体の更新：       ${updateUrl}`)
console.log('\n次に、検査をして、変更をコミットしてください：')
console.log('  npm run check')
