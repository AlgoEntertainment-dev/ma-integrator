// 比較検証（ベンチマーク）を、まとめて回す。使い方は docs/benchmark.md。
//
//   npm run bench -- --fake --demo                        見本の課題で、予行演習（疑似。キーは要らない。費用は、かからない）
//   npm run bench -- --config <設定.json> --fake           自分の設定で、予行演習（疑似）
//   npm run bench -- --config <設定.json> --plan           何を動かすかを、見るだけ
//   npm run bench -- --config <設定.json> --trial          試験運転（本物。最初の課題を、どの組み合わせも1回ずつ）
//   npm run bench -- --config <設定.json> --full           本番（本物。全部。済んだ実行は、飛ばす）
//   npm run bench -- --config <設定.json> --report         まとめのファイルを、作り直すだけ
//
// 本物で動かすとき：サーバー版の実行ファイルが要る（npm run bench:server で作る。別の場所のものは、--server <場所> か、環境変数 MAIC_SERVER_BIN で指定する）。
// API キーは、環境変数に入れておく（このスクリプトは、名前があるかどうかを見るだけ。値は、読まない・出さない・書かない）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBench, writeReports } from '../src/bench/batch.ts'
import { BenchConfigError, parseBenchConfig, requiredEnv, subagentsApplied } from '../src/bench/config.ts'
import { matrix } from '../src/bench/matrix.ts'
import { projectionLines } from '../src/bench/report.ts'
import { createDemo, demoRespond } from './bench/demo.mjs'
import { fakeEngineOpener, serverEngineOpener } from './bench/engines.mjs'
import { createWorkbench } from './bench/workbench.mjs'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name) => {
  const at = args.indexOf(name)
  return at >= 0 && args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : undefined
}
const list = (name) => option(name)?.split(',').map((s) => s.trim()).filter(Boolean)
const say = (line = '') => console.log(line)

const USAGE = `使い方：
  npm run bench -- --fake --demo                 見本の課題で、予行演習（疑似。キーは要らない）
  npm run bench -- --config <設定.json> --fake    自分の設定で、予行演習（疑似。費用は、かからない）
  npm run bench -- --config <設定.json> --plan    何を動かすかを、見るだけ
  npm run bench -- --config <設定.json> --trial   試験運転（本物。最初の課題を、どの組み合わせも1回ずつ）
  npm run bench -- --config <設定.json> --full    本番（本物。全部。済んだ実行は、飛ばす）
  npm run bench -- --config <設定.json> --report  まとめのファイルを、作り直すだけ
オプション：
  --server <場所>      サーバー版の実行ファイル（環境変数 MAIC_SERVER_BIN でもよい。既定は、npm run bench:server で作った場所）
  --trial-tasks <数>   試験運転で使う課題の数（既定は 1）
  --only-arms A,B      その組み合わせだけ　　--only-tasks x,y  その課題だけ
  --redo               済んだ実行も、やり直す
  --clean              1回終わるたびに、その実行の作業フォルダを消す（既定は、残す）
  --dir <フォルダ>     --demo の見本を作る場所（既定は、一時フォルダ）
くわしくは docs/benchmark.md`

const mode = ['--plan', '--trial', '--full', '--report'].find(flag) ?? (flag('--fake') ? '--full' : undefined)
const fake = flag('--fake')
if (flag('--help') || !mode || (!flag('--demo') && !option('--config'))) {
  say(USAGE)
  process.exit(flag('--help') ? 0 : 2)
}

// ---- 設定を読む ----
let configPath
if (flag('--demo')) {
  if (!fake) {
    console.error('--demo（見本の課題）は、--fake（疑似）といっしょにだけ、使えます。見本の答えは、疑似エージェントの台本にしか、入っていません。')
    process.exit(2)
  }
  const dir = resolve(option('--dir') ?? join(tmpdir(), 'maic-bench-demo'))
  mkdirSync(dir, { recursive: true })
  configPath = join(dir, 'bench.json')
  writeFileSync(configPath, `${JSON.stringify(await createDemo(dir), null, 2)}\n`)
  say(`見本を作りました：${dir}`)
} else {
  configPath = resolve(option('--config'))
}

let config
try {
  config = parseBenchConfig(JSON.parse(readFileSync(configPath, 'utf8')))
} catch (err) {
  console.error(err instanceof BenchConfigError ? err.message : `設定ファイルを、読めませんでした（${configPath}）：${err instanceof Error ? err.message : String(err)}`)
  process.exit(2)
}
// 疑似の結果と、本物の結果が、混ざらないように、置き場所を分ける
if (fake) config = { ...config, workDir: `${config.workDir}-fake`, outDir: `${config.outDir}-fake` }
const configDir = dirname(configPath)

const options = {
  trial: mode === '--trial' || (fake && flag('--trial')),
  ...(option('--trial-tasks') ? { trialTasks: Number(option('--trial-tasks')) || 1 } : {}),
  ...(list('--only-arms') ? { onlyArms: list('--only-arms') } : {}),
  ...(list('--only-tasks') ? { onlyTasks: list('--only-tasks') } : {}),
  redo: flag('--redo'),
}
const specs = matrix(config, options)
const arms = config.arms.filter((a) => specs.some((s) => s.arm.id === a.id))

say(`設定：${configPath}`)
say(`動かし方：${fake ? '予行演習（疑似。本物の API も、本物のエージェントも、呼びません）' : mode === '--trial' ? '試験運転（本物）' : mode === '--full' ? '本番（本物）' : mode === '--plan' ? '見るだけ' : 'まとめの作り直し'}`)
say(`実行の数：${specs.length} 回（課題 ${new Set(specs.map((s) => s.task.id)).size}・組み合わせ ${arms.length}・${options.trial ? 1 : config.repeats} 回ずつ）`)
say(`上限：1回 $${config.cost.perRunUsd}・全体 $${config.cost.totalUsd}　／　作業の時間 ${config.limits.timeLimitMin} 分・回数 ${config.limits.maxTurns}・差し戻し ${config.limits.maxRejects} 回まで`)
say(`下請け（サブエージェント）：${config.subagents === 'off' ? '使わせない' : '使わせる'}（${arms.map((a) => `${a.id}=${subagentsApplied(config.subagents, a.writer)}`).join('、')}）`)
for (const arm of arms) say(`  ${arm.id}：${arm.label}`)

if (mode === '--plan') {
  for (const spec of specs) say(`  ${spec.key}`)
  process.exit(0)
}

// ---- エンジンの起動のしかた ----
let openEngine
if (fake) {
  openEngine = fakeEngineOpener(config, { respond: flag('--demo') ? demoRespond : undefined })
} else if (mode !== '--report') {
  // 指定が無ければ、npm run bench:server で作った場所を見る
  const built = fileURLToPath(new URL(`../src-tauri/target/release/maic-server${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url))
  const serverBin = option('--server') ?? process.env.MAIC_SERVER_BIN ?? built
  if (!existsSync(serverBin)) {
    console.error(`サーバー版の実行ファイルが、見つかりません（${serverBin}）。npm run bench:server で作るか、--server <場所>・環境変数 MAIC_SERVER_BIN で指定してください（docs/benchmark.md）。`)
    process.exit(2)
  }
  // キーは、名前があるかどうかだけを見る（値は、読まない・出さない）
  const has = (name) => typeof process.env[name] === 'string' && process.env[name].trim() !== ''
  const missing = requiredEnv(arms).filter((e) => !has(e.name) && !(e.alternatives ?? []).some(has))
  if (missing.length > 0) {
    console.error('足りない環境変数があります（API キー。値は、このスクリプトには渡さず、環境変数に入れてください）：')
    for (const e of missing) console.error(`  ${e.name}${e.alternatives ? `（または ${e.alternatives.join('・')}）` : ''}　… ${e.why}`)
    process.exit(2)
  }
  openEngine = serverEngineOpener(config, { serverBin: resolve(serverBin), log: (line) => console.error(line) })
}

const wb = createWorkbench({ config, configDir, openEngine, keepWork: !flag('--clean'), log: say })

if (mode === '--report') {
  await writeReports(config, wb, await wb.load())
  say(`まとめを、作り直しました：${wb.outDir}`)
  process.exit(0)
}

// ---- 動かす（Ctrl+C で、いまの実行を止めて、やめる。済んだ結果は、残っている） ----
let stopping = false
let current
process.on('SIGINT', () => {
  if (stopping) process.exit(130)
  stopping = true
  console.error('\nやめます。いまの実行を止めています（もう一度 Ctrl+C で、すぐに終わります）…')
  void current?.close()
})

const outcome = await runBench(config, wb, { ...options, shouldStop: () => stopping, onDriver: (driver) => (current = driver) })

say()
say(`今回動かした実行：${outcome.ran.length} 回　／　済んでいて飛ばした：${outcome.skipped} 回　／　始めなかった：${outcome.notStarted} 回`)
say(`ここまでの費用：$${outcome.spentUsd.toFixed(4)}（全体の上限 $${config.cost.totalUsd}）`)
const notRun = outcome.ran.filter((r) => r.harnessError)
if (notRun.length > 0) say(`動かせなかった実行が ${notRun.length} 回あります（理由は、上の行と、runs/ のファイルの error）。直してから、同じコマンドで、もう一度動かすと、そこだけ動きます。`)
if (outcome.stoppedBy === 'total_cap') say('全体の上限に達しそうなので、途中でやめました。上限（cost.totalUsd）を上げて、同じコマンドで動かすと、続きから動きます。')
if (outcome.stoppedBy === 'interrupted') say('途中でやめました。同じコマンドで動かすと、続きから動きます。')
if (options.trial) {
  say()
  say('試験運転からの見込み：')
  for (const line of projectionLines(outcome.projection, config)) say(line)
}
say()
say(`結果：${wb.outDir}`)
say('  summary.md（まとめ）・results.csv・results.json・runs/（1回ごとの結果）・reviews/（レビューの指摘と差分）・patches/（差分）')
process.exit(outcome.stoppedBy === 'interrupted' ? 130 : 0)
