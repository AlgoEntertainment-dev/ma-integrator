// リリースの前に、版の番号がそろっているかを確かめる。
//   node scripts/release-check.mjs            … 手元で（書いてある場所どうしが、同じか）
//   GitHub Actions では、タグ（v0.3.0）とも同じかを確かめる（環境変数 GITHUB_REF_NAME）
// Windows・Mac のアプリ、サーバー版（Linux・Docker）、スマホ版（Android・iPhone）の、どのワークフローも、最初にこれを動かす。
// 版を上げるのは `npm run release:version <版>`（書いてある場所を、まとめて書き換える）。
import { fileURLToPath } from 'node:url'
import { CARGO_FILES, checkVersions, pinnedInternalCrates, readVersions } from './lib/versions.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined
const versions = readVersions(root)
const problems = [...checkVersions(versions, tag), ...pinnedInternalCrates(root, CARGO_FILES).map((line) => `Rust の部品どうしの参照に、版の番号が書いてあります（消してください）：${line}`)]

if (problems.length > 0) {
  console.error('版の番号が、そろっていません。`npm run release:version <版>` で、まとめて直してください。')
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log(`版の番号は、そろっています：${versions['package.json']}${tag ? `（タグ ${tag}）` : ''}`)
