// アプリの名前・識別子（app.config.json）を、書いてある場所すべてに反映する。
//   npm run app:name            … 反映する
//   npm run app:name -- --check … ずれていないかだけを確かめる（ずれていれば、失敗で終わる）
import { fileURLToPath } from 'node:url'
import { applyAppConfig } from './lib/app-config.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const check = process.argv.includes('--check')
try {
  const changed = applyAppConfig(root, { write: !check })
  if (!changed.length) console.log('名前の設定は、すべての場所に反映されています。')
  else if (check) {
    console.error('app.config.json とずれているファイルがあります：' + changed.join('、') + '\n「npm run app:name」で反映してください。')
    process.exit(1)
  } else console.log('反映しました：' + changed.join('、'))
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err))
  process.exit(1)
}
