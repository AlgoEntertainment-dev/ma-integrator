// 比較検証の、ファイルと git を受け持つ側（src/bench/batch.ts の Workbench の、Node での実体）。
//
// フォルダの使い方（どれも、比較検証の作業フォルダ workDir の中。作業は、この中だけで行う）：
//   checkouts/<実行>/   その実行のための、使い捨ての作業フォルダ（課題のリポジトリを、始めるコミットで写したもの。リモートは、外す）
//   engine/<実行>/      その実行のための、エンジンのデータ（エージェントの作業用のコピーも、この中にできる）
//   grading/<実行>/     採点のための、別の新しいコピー（隠しておいたテストは、ここにだけ写す）
//   baseline/<課題>/    始める前の、公開のテストを動かすためのコピー
// 結果の置き場所 outDir：
//   runs/<実行>.json・patches/<実行>.diff・reviews/<実行>.md・baseline/<課題>.json・results.csv・results.json・summary.md・
//   swebench_pro_predictions.<組み合わせ>.r<回>.json・superseded/（やり直しで置き換えた、前の結果。使った額の合計に、数え続ける）
//
// 守ること：課題のもとのリポジトリには、書き込まない（読むだけ）。どこにも push しない。取り込まない。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { BENCH_WORKSPACE } from '../../src/bench/serverToml.ts'
import { git, gitOk, runCommand } from './proc.mjs'

const AUTHOR = ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost']
const SETUP_TIMEOUT_SEC = 600
const TEST_TIMEOUT_SEC = 600

/** 途中で止まっても、壊れたファイルが残らないように書く（別の名前で書いてから、名前を替える） */
export function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

/** リポジトリを、そのコミットで、新しいフォルダに写す。リモートは、外す（どこにも push できないように） */
async function cloneAt(source, dir, commit) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dirname(dir), { recursive: true })
  await git(dirname(dir), ['clone', '--quiet', '--no-hardlinks', '--no-checkout', source, dir])
  await git(dir, ['checkout', '--quiet', '--detach', commit])
}

/**
 * @param {{
 *   config: import('../../src/bench/config.ts').BenchConfig,
 *   configDir: string,
 *   openEngine: (spec: object, checkout: { workspace: string, path: string }, dirs: { dataDir: string }) => Promise<object>,
 *   keepWork?: boolean,
 *   log?: (line: string) => void,
 * }} options
 */
export function createWorkbench(options) {
  const { config, configDir } = options
  const workDir = resolve(configDir, config.workDir)
  const outDir = resolve(configDir, config.outDir)
  const keepWork = options.keepWork !== false
  const log = options.log ?? ((line) => console.error(line))
  const repoOf = (task) => resolve(configDir, task.repo)
  const dirs = (key) => ({ checkout: join(workDir, 'checkouts', key), engine: join(workDir, 'engine', key), grading: join(workDir, 'grading', key) })
  const baselines = new Map()
  /** そのフォルダの、結果のファイルを、全部読む（読めないものは、飛ばして、知らせる） */
  const readResults = (dir) => {
    const results = []
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      if (!name.endsWith('.json')) continue
      try {
        const result = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (result?.version === 1 && typeof result.key === 'string') results.push(result)
        else log(`読めない結果のファイルを、飛ばしました：${name}`)
      } catch {
        log(`読めない結果のファイルを、飛ばしました：${name}`)
      }
    }
    return results
  }
  /** 課題のもとのリポジトリ（読むだけ）。リポジトリと、始めるコミットがあることを、先に確かめる */
  const sourceOf = async (task) => {
    const source = repoOf(task)
    if (!existsSync(source) || !(await gitOk(source, ['rev-parse', '--is-inside-work-tree']))) throw new Error(`課題 ${task.id} の repo（${source}）が、git のリポジトリではありません`)
    if (!(await gitOk(source, ['cat-file', '-e', `${task.baseCommit}^{commit}`]))) throw new Error(`課題 ${task.id} の baseCommit（${task.baseCommit}）が、リポジトリにありません`)
    return source
  }

  return {
    workDir,
    outDir,
    log,
    now: () => Date.now(),

    async instruction(task) {
      return task.instruction ?? readFileSync(resolve(configDir, task.instructionFile), 'utf8')
    },

    async prepare(spec) {
      const source = await sourceOf(spec.task)
      const { checkout } = dirs(spec.key)
      await cloneAt(source, checkout, spec.task.baseCommit)
      await git(checkout, ['remote', 'remove', 'origin'])
      return { workspace: BENCH_WORKSPACE, path: checkout }
    },

    async open(spec, checkout) {
      const dataDir = dirs(spec.key).engine
      rmSync(dataDir, { recursive: true, force: true })
      mkdirSync(dataDir, { recursive: true })
      return options.openEngine(spec, checkout, { dataDir })
    },

    async baseline(task) {
      if (!task.publicTest) return null
      const id = `${task.baseCommit}:${task.setup ?? ''}:${task.publicTest}`
      if (baselines.has(task.id)) return baselines.get(task.id)
      const file = join(outDir, 'baseline', `${task.id}.json`)
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'))
        if (saved.id === id) {
          baselines.set(task.id, saved.outcome)
          return saved.outcome
        }
      } catch {
        // まだ動かしていない
      }
      const dir = join(workDir, 'baseline', task.id)
      await cloneAt(await sourceOf(task), dir, task.baseCommit)
      await git(dir, ['remote', 'remove', 'origin'])
      const setup = task.setup ? await runCommand(task.setup, dir, SETUP_TIMEOUT_SEC) : null
      const outcome = setup && !setup.passed ? { ...setup, output: `準備のコマンドが失敗しました：${setup.output}` } : await runCommand(task.publicTest, dir, TEST_TIMEOUT_SEC)
      writeAtomic(file, `${JSON.stringify({ id, outcome }, null, 2)}\n`)
      baselines.set(task.id, outcome)
      if (!keepWork) rmSync(dir, { recursive: true, force: true })
      return outcome
    },

    async grade(spec, checkout, branches) {
      const { task } = spec
      const dir = dirs(spec.key).grading
      // 採点は、作業のフォルダとは別の、新しいコピーで行う（作業のブランチは、写した先では origin/… として見える）
      await cloneAt(checkout.path, dir, task.baseCommit)
      const found = []
      for (const branch of branches) if (await gitOk(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])) found.push(branch)
      let merged = true
      let mergeError
      for (const branch of found) {
        try {
          await git(dir, [...AUTHOR, 'merge', '--no-edit', '--quiet', `origin/${branch}`])
        } catch (err) {
          // 作業どうしが、ぶつかった（アプリの「取り込む」でも、取り込めない形）
          merged = false
          mergeError = err instanceof Error ? err.message : String(err)
          await git(dir, ['merge', '--abort']).catch(() => undefined)
          break
        }
      }
      // 差分は、始めたコミットから（公式の評価に渡すのも、これ）
      const patch = await git(dir, ['diff', '--no-color', '--no-ext-diff', task.baseCommit, 'HEAD'])
      let [additions, deletions] = [0, 0]
      const files = []
      for (const line of (await git(dir, ['diff', '--numstat', task.baseCommit, 'HEAD'])).split('\n')) {
        const [added, deleted, path] = line.split('\t')
        if (!path) continue
        additions += Number(added) || 0
        deletions += Number(deleted) || 0
        files.push(path)
      }
      await git(dir, ['remote', 'remove', 'origin'])
      const setup = task.setup ? await runCommand(task.setup, dir, SETUP_TIMEOUT_SEC) : null
      // 先に、公開のテスト（もとからあるテストを、壊していないか）。隠しておいたテストは、まだ写していない
      const publicAfter = task.publicTest ? (setup && !setup.passed ? { ...setup, command: task.publicTest, output: `準備のコマンドが失敗しました：${setup.output}` } : await runCommand(task.publicTest, dir, TEST_TIMEOUT_SEC)) : null
      let grading = null
      if (task.grading) {
        // 隠しておいたテストを、ここで初めて写す（同じ名前のファイルがあれば、上書きする。エージェントが、テストを書き換えていても、効かない）
        const from = resolve(configDir, task.grading.testsDir)
        if (!existsSync(from)) throw new Error(`課題 ${task.id} の採点用のテストのフォルダ（${from}）が、ありません`)
        cpSync(from, join(dir, task.grading.dest ?? '.'), { recursive: true, force: true })
        grading = await runCommand(task.grading.command, dir, task.grading.timeoutSec)
      }
      return { branches: found, merged, ...(mergeError ? { mergeError } : {}), patch, files, additions, deletions, publicAfter, grading }
    },

    async save(result, patch, review) {
      // 同じ実行の、前の結果があれば、消さずに、置き換えられたものとして取っておく（使った額の合計に、数え続けるため）
      const current = join(outDir, 'runs', `${result.key}.json`)
      if (existsSync(current)) {
        mkdirSync(join(outDir, 'superseded'), { recursive: true })
        renameSync(current, join(outDir, 'superseded', `${result.key}.${Date.now()}.json`))
      }
      // 結果の JSON を、最後に書く（このファイルがあることが、「済んだ」の印になる）
      writeAtomic(join(outDir, 'patches', `${result.key}.diff`), patch)
      writeAtomic(join(outDir, 'reviews', `${result.key}.md`), review)
      writeAtomic(join(outDir, 'runs', `${result.key}.json`), `${JSON.stringify(result, null, 2)}\n`)
    },

    load: async () => readResults(join(outDir, 'runs')),

    superseded: async () => readResults(join(outDir, 'superseded')),

    async patch(key) {
      try {
        return readFileSync(join(outDir, 'patches', `${key}.diff`), 'utf8')
      } catch {
        return undefined
      }
    },

    async report(files) {
      for (const [name, text] of Object.entries(files)) writeAtomic(join(outDir, name), text)
      // 前に作った、公式の評価に渡すファイルのうち、もう要らないもの（結果が無くなった組み合わせ）は、消す
      for (const name of existsSync(outDir) ? readdirSync(outDir) : []) {
        if (/^swebench_pro_predictions\..+\.json$/.test(name) && !(name in files)) rmSync(join(outDir, name), { force: true })
      }
    },

    async cleanup(spec) {
      if (keepWork) return
      const { checkout, engine, grading } = dirs(spec.key)
      // 消すのは、この仕組みが、この実行のために作ったフォルダだけ
      for (const dir of [checkout, engine, grading]) rmSync(dir, { recursive: true, force: true })
    },
  }
}
