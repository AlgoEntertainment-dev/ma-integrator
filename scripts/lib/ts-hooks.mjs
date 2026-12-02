// アプリ本体の TypeScript（src/）を、ビルドなしで Node からそのまま読み込めるようにする。
//   node --import ./scripts/lib/ts-hooks.mjs automation/watch.mjs
//
// 自動の見張り（automation/）は、アプリと同じコード（各社向けのリクエストの組み立て、エラーの対応表、カタログの検査）を
// 使って動作確認をする。別に書き直すと、アプリと見張りで動きがずれるため。
// Node は TypeScript の型を消して実行できる（22.18 以降）ので、足りないのは次の3つだけ。ここで補う：
//   1. 拡張子なしの読み込み（'./http' → './http.ts'、'../engine' → '../engine/index.ts'）
//   2. JSON の読み込み（カタログや接続先の定義）
//   3. import.meta.env.〜（Vite が埋める値。DEV は false ＝ 本番と同じ。ほかの値は「設定していない」にする）
// npm install は要らない（GitHub Actions の実行時間を短くするため、外部のパッケージは使っていない）。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SRC = pathToFileURL(fileURLToPath(new URL('../../src/', import.meta.url))).href

const isFile = (url) => {
  try {
    return statSync(fileURLToPath(url)).isFile()
  } catch {
    return false
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL
    if (parent?.startsWith('file:') && (specifier.startsWith('./') || specifier.startsWith('../'))) {
      const base = new URL(specifier, parent).href
      if (base.endsWith('.json')) {
        return { url: base, format: 'json', importAttributes: { type: 'json' }, shortCircuit: true }
      }
      if (!/\.[cm]?[jt]s$/.test(base)) {
        for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
          if (isFile(candidate)) return { url: candidate, format: 'module-typescript', shortCircuit: true }
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(SRC) && url.endsWith('.ts') && existsSync(fileURLToPath(url))) {
      const source = readFileSync(fileURLToPath(url), 'utf8')
      if (source.includes('import.meta.env.')) {
        const filled = source.replaceAll('import.meta.env.DEV', 'false').replace(/import\.meta\.env\.[A-Z_][A-Z0-9_]*/g, 'undefined')
        return { format: 'module-typescript', source: filled, shortCircuit: true }
      }
    }
    return nextLoad(url, context)
  },
})
