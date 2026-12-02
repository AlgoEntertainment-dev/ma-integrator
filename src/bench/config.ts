import { AGENT_KINDS, AGENT_LABEL, AGENT_LIMITS, AGENT_VENDOR, LIMITS, vendorOfSeat, type AgentKind } from '../engine'
import { KEY_PROVIDERS } from '../providers'

// 比較検証（ベンチマーク）の設定ファイルの形と、その検査。
// 設定ファイルは JSON。知らない項目・足りない項目・形の違う値は、どこが違うかを日本語で言って、断る（黙って既定に直さない）。
// ここには、ファイルを読む処理は無い（読むのは、Node の側。ここは、読んだ中身を確かめるだけ）。

/** API のモデルの席（接続先と、モデルの ID） */
export interface BenchModelRef {
  provider: string
  model: string
}

/** 採点：作業が終わったあとに、別の新しいコピーに、隠しておいたテストを写してから、コマンドを動かす */
export interface BenchGrading {
  /** 採点用のテストを置いたフォルダ（エージェントの作業フォルダには、置かない） */
  testsDir: string
  /** 写す先（リポジトリの中の、相対の場所）。省くと、リポジトリの一番上 */
  dest?: string
  /** 採点のコマンド（シェルは通さない。記号を含むものは、使えない） */
  command: string
  /** 時間の上限（秒） */
  timeoutSec: number
}

export interface BenchTask {
  id: string
  /** 手元に、もう取ってある git のリポジトリの場所（このツールは、ダウンロードしない） */
  repo: string
  /** 始めるコミット（どの組み合わせも、ここから始める） */
  baseCommit: string
  /** 指示の文章（どの組み合わせにも、同じものを渡す）。instructionFile と、どちらか1つ */
  instruction?: string
  instructionFile?: string
  /** 作業用のコピーを作った直後に、1回動かす準備のコマンド */
  setup?: string
  /** 公開のテスト（エージェントも動かせる。作業のあとに、アプリも動かす）。もとからあるテストを壊したかを見るのにも使う */
  publicTest?: string
  /** エージェントが使ってよいコマンド */
  allowed: string[]
  /** 採点（無ければ、この PC では採点しない。SWE-Bench Pro の課題は、公式の評価に渡す） */
  grading?: BenchGrading
  /** SWE-Bench Pro の課題のとき：公式の課題の ID（instance_id） */
  swebenchPro?: { instanceId: string }
}

/**
 * 組み合わせ（アーム）。
 * - plan が fixed・solo が true：書き手のエージェントだけ
 * - plan が fixed・solo が false：書き手が書いて、reviewer（API のモデル）が、差分のレビューと確認をする
 * - plan が manager：manager（API のモデル）が計画と確認、書き手が作業、reviewer（あれば）が「別の会社のレビュー」
 */
export interface BenchArm {
  id: string
  label: string
  plan: 'fixed' | 'manager'
  solo: boolean
  writer: AgentKind
  manager?: BenchModelRef
  reviewer?: BenchModelRef
}

/** 単価（100万トークンあたりの米ドル） */
export interface BenchPrice {
  input: number
  /** キャッシュから読んだ入力。省くと、input と同じ（高めに見積もる） */
  cachedInput?: number
  /** キャッシュに書いた入力。省くと、input と同じ */
  cacheWrite?: number
  output: number
}

export interface BenchLimits {
  /** エージェントの1つの作業の、時間の上限（分） */
  timeLimitMin: number
  /** エージェントの1つの作業の、回数（ターン）の上限 */
  maxTurns: number
  /** 差し戻しの回数の上限 */
  maxRejects: number
  /** API のモデルの、出力の上限（max_tokens）。省くと、アプリの既定 */
  maxOutputTokens?: number
}

export interface BenchConfig {
  version: 1
  /** 使い捨ての作業フォルダと、結果の置き場所（設定ファイルから見た場所） */
  workDir: string
  outDir: string
  tasks: BenchTask[]
  arms: BenchArm[]
  /** 課題×組み合わせを、何回ずつ動かすか */
  repeats: number
  limits: BenchLimits
  /** エージェントの中の下請け（サブエージェント）を、どの組み合わせでも同じにする：on＝使わせる／off＝使わせない */
  subagents: 'on' | 'off'
  /** 人の判断が要る場面（確認の結果を読めなかった）で、どうするか：stop＝その実行をやめる／accept＝採用して進む。どちらも、介入として数える */
  decisions: 'stop' | 'accept'
  cost: { perRunUsd: number; totalUsd: number }
  /** モデルの ID → 単価 */
  prices: Record<string, BenchPrice>
  /** モデルの名前を知らせないエージェント（Codex CLI など）が使っているモデル（単価を引くのに使う。持ち主が、書いておく） */
  agentModels: Partial<Record<AgentKind, string>>
  /** OS の囲いで隔離できないエージェントを、使い捨ての作業フォルダで動かすことに、同意するエージェントの種類 */
  consent: AgentKind[]
  /** エージェントに、ネットワークを使わせる（既定は、使わせない） */
  network: boolean
}

export class BenchConfigError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(`設定ファイルに、直すところがあります：\n${problems.map((p) => `- ${p}`).join('\n')}`)
    this.name = 'BenchConfigError'
    this.problems = problems
  }
}

/** 名前に使える文字（フォルダとファイルの名前に、そのまま入るため）：英数字で始まり、英数字と - _ だけ。64文字まで */
export const validToken = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)

/** コマンドの形（Rust 側の valid_command と同じ決まり）：シェルの記号・引用符・括弧・改行を含むものは、断る */
export const validCommand = (command: unknown): command is string =>
  typeof command === 'string' && command.trim().length > 0 && command.trim().length <= 200 && /^[A-Za-z0-9][A-Za-z0-9 _\-./:=@,]*$/.test(command.trim()) && !command.trim().split(' ').includes('..')

const validCommit = (id: unknown): id is string => typeof id === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(id)

type Raw = Record<string, unknown>
const isObject = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

export const BENCH_DEFAULTS = {
  workDir: 'bench-work',
  outDir: 'bench-results',
  repeats: 3,
  limits: { timeLimitMin: AGENT_LIMITS.timeMin.default, maxTurns: AGENT_LIMITS.turns.default, maxRejects: LIMITS.defaultRejects },
  subagents: 'off',
  decisions: 'stop',
  gradingTimeoutSec: 600,
} as const

/** 読んだ JSON を確かめて、設定にする。直すところがあれば、全部まとめて知らせる（BenchConfigError） */
export function parseBenchConfig(raw: unknown): BenchConfig {
  const problems: string[] = []
  const bad = (where: string, what: string): void => void problems.push(`${where}：${what}`)
  /** 知らない項目を見つける（書き間違いに、気づけるように） */
  const onlyKeys = (value: Raw, where: string, keys: string[]): void => {
    for (const key of Object.keys(value)) if (!keys.includes(key)) bad(where, `知らない項目「${key}」があります（使えるのは：${keys.join('、')}）`)
  }
  const text = (value: unknown, where: string): string => {
    if (typeof value === 'string' && value.trim()) return value
    bad(where, '空でない文字列を、書いてください')
    return ''
  }
  const number = (value: unknown, where: string, min: number, max: number, whole = false): number => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value))) return value
    bad(where, `${min} から ${max} までの${whole ? '整数' : '数'}を、書いてください`)
    return min
  }
  const command = (value: unknown, where: string): string => {
    if (validCommand(value)) return value.trim()
    bad(where, 'コマンドに、使えない文字が入っています（シェルは通しません。使えるのは、英数字と、空白 _ - . / : = @ , だけ）')
    return ''
  }
  const agentKind = (value: unknown, where: string): AgentKind => {
    const kind = AGENT_KINDS.find((k) => k === value)
    if (!kind) bad(where, `エージェントの種類は、${AGENT_KINDS.join('・')} のどれかにしてください`)
    return kind ?? 'claude'
  }
  const providers = KEY_PROVIDERS.map((p) => p.id)
  const modelRef = (value: unknown, where: string): BenchModelRef => {
    if (!isObject(value)) {
      bad(where, '{ "provider": "接続先", "model": "モデルの ID" } の形で、書いてください')
      return { provider: '', model: '' }
    }
    onlyKeys(value, where, ['provider', 'model'])
    const provider = text(value.provider, `${where}.provider`)
    if (provider && !providers.includes(provider)) bad(`${where}.provider`, `知らない接続先「${provider}」です（使えるのは：${providers.join('、')}）`)
    return { provider, model: text(value.model, `${where}.model`) }
  }

  if (!isObject(raw)) throw new BenchConfigError(['設定ファイルの中身が、JSON のオブジェクト（{ … }）ではありません'])
  onlyKeys(raw, '設定', ['version', 'workDir', 'outDir', 'tasks', 'arms', 'repeats', 'limits', 'subagents', 'decisions', 'cost', 'prices', 'agentModels', 'consent', 'network'])
  if (raw.version !== 1) bad('version', '1 と書いてください（この版の設定の形）')

  // ---- 課題 ----
  const tasks: BenchTask[] = []
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) bad('tasks', '課題を、1つ以上書いてください')
  for (const [i, item] of (Array.isArray(raw.tasks) ? raw.tasks : []).entries()) {
    const where = `tasks[${i}]`
    if (!isObject(item)) {
      bad(where, 'オブジェクト（{ … }）で、書いてください')
      continue
    }
    onlyKeys(item, where, ['id', 'repo', 'baseCommit', 'instruction', 'instructionFile', 'setup', 'publicTest', 'allowed', 'grading', 'swebenchPro'])
    if (!validToken(item.id)) bad(`${where}.id`, '英数字で始まり、英数字と - _ だけの名前（64文字まで）にしてください')
    else if (tasks.some((t) => t.id === item.id)) bad(`${where}.id`, `同じ名前の課題が、もうあります（${item.id}）`)
    const hasText = typeof item.instruction === 'string' && item.instruction.trim() !== ''
    const hasFile = typeof item.instructionFile === 'string' && item.instructionFile.trim() !== ''
    if (hasText === hasFile) bad(where, 'instruction（指示の文章）か instructionFile（指示を書いたファイル）の、どちらか1つを書いてください')
    if (!validCommit(item.baseCommit)) bad(`${where}.baseCommit`, 'コミットの番号を、省略せずに（16進の40桁か64桁で）書いてください')
    const allowed = item.allowed === undefined ? [] : Array.isArray(item.allowed) ? item.allowed.map((c, n) => command(c, `${where}.allowed[${n}]`)) : (bad(`${where}.allowed`, 'コマンドの並び（[ … ]）で、書いてください'), [])
    if (allowed.length > 20) bad(`${where}.allowed`, '使ってよいコマンドは、20個までです')
    let grading: BenchGrading | undefined
    if (item.grading !== undefined) {
      if (!isObject(item.grading)) bad(`${where}.grading`, 'オブジェクト（{ … }）で、書いてください')
      else {
        onlyKeys(item.grading, `${where}.grading`, ['testsDir', 'dest', 'command', 'timeoutSec'])
        const dest = item.grading.dest
        if (dest !== undefined && (typeof dest !== 'string' || /^([/\\]|[A-Za-z]:)/.test(dest) || dest.split(/[/\\]/).includes('..'))) bad(`${where}.grading.dest`, 'リポジトリの中の、相対の場所を書いてください（.. は、使えません）')
        grading = {
          testsDir: text(item.grading.testsDir, `${where}.grading.testsDir`),
          ...(typeof dest === 'string' && dest.trim() ? { dest } : {}),
          command: command(item.grading.command, `${where}.grading.command`),
          timeoutSec: item.grading.timeoutSec === undefined ? BENCH_DEFAULTS.gradingTimeoutSec : number(item.grading.timeoutSec, `${where}.grading.timeoutSec`, 10, 7200, true),
        }
      }
    }
    let swebenchPro: BenchTask['swebenchPro']
    if (item.swebenchPro !== undefined) {
      if (!isObject(item.swebenchPro)) bad(`${where}.swebenchPro`, '{ "instanceId": "課題の ID" } の形で、書いてください')
      else {
        onlyKeys(item.swebenchPro, `${where}.swebenchPro`, ['instanceId'])
        swebenchPro = { instanceId: text(item.swebenchPro.instanceId, `${where}.swebenchPro.instanceId`) }
      }
    }
    if (!grading && !swebenchPro) bad(where, 'grading（この PC での採点）か swebenchPro（公式の評価に渡す課題）の、少なくとも1つを書いてください')
    tasks.push({
      id: validToken(item.id) ? item.id : `task${i}`,
      repo: text(item.repo, `${where}.repo`),
      baseCommit: validCommit(item.baseCommit) ? item.baseCommit.toLowerCase() : '',
      ...(hasText ? { instruction: item.instruction as string } : {}),
      ...(hasFile ? { instructionFile: item.instructionFile as string } : {}),
      ...(item.setup !== undefined ? { setup: command(item.setup, `${where}.setup`) } : {}),
      ...(item.publicTest !== undefined ? { publicTest: command(item.publicTest, `${where}.publicTest`) } : {}),
      allowed,
      ...(grading ? { grading } : {}),
      ...(swebenchPro ? { swebenchPro } : {}),
    })
  }

  // ---- 組み合わせ ----
  const arms: BenchArm[] = []
  if (!Array.isArray(raw.arms) || raw.arms.length === 0) bad('arms', '組み合わせを、1つ以上書いてください')
  for (const [i, item] of (Array.isArray(raw.arms) ? raw.arms : []).entries()) {
    const where = `arms[${i}]`
    if (!isObject(item)) {
      bad(where, 'オブジェクト（{ … }）で、書いてください')
      continue
    }
    onlyKeys(item, where, ['id', 'label', 'plan', 'solo', 'writer', 'manager', 'reviewer'])
    if (!validToken(item.id)) bad(`${where}.id`, '英数字で始まり、英数字と - _ だけの名前（64文字まで）にしてください')
    else if (arms.some((a) => a.id === item.id)) bad(`${where}.id`, `同じ名前の組み合わせが、もうあります（${item.id}）`)
    const plan = item.plan === 'fixed' || item.plan === 'manager' ? item.plan : (bad(`${where}.plan`, '"fixed"（決まった1つの作業）か "manager"（マネージャーの計画）にしてください'), 'fixed' as const)
    const solo = typeof item.solo === 'boolean' ? item.solo : (bad(`${where}.solo`, 'true（エージェントだけ）か false（レビューと確認をする）にしてください'), true)
    const writer = agentKind(item.writer, `${where}.writer`)
    const manager = item.manager === undefined ? undefined : modelRef(item.manager, `${where}.manager`)
    const reviewer = item.reviewer === undefined ? undefined : modelRef(item.reviewer, `${where}.reviewer`)
    if (plan === 'fixed' && solo) {
      if (manager || reviewer) bad(where, 'エージェントだけの組み合わせ（plan が fixed・solo が true）には、manager も reviewer も書けません')
    } else if (plan === 'fixed') {
      if (!reviewer) bad(where, '「書いて、レビューする」組み合わせ（plan が fixed・solo が false）には、reviewer（レビューと確認をする API のモデル）を書いてください')
      if (manager) bad(where, 'plan が fixed の組み合わせには、manager は書けません（レビューと確認は、reviewer がします）')
    } else {
      if (solo) bad(where, 'plan が manager の組み合わせでは、solo は false にしてください')
      if (!manager) bad(where, 'plan が manager の組み合わせには、manager（計画と確認をする API のモデル）を書いてください')
      // 「別の会社のレビュー」の席は、書き手のエージェントと、違う会社のモデルであること（アプリの決まり）
      if (reviewer?.provider && vendorOfSeat({ providerId: reviewer.provider, modelId: reviewer.model }) === AGENT_VENDOR[writer]) {
        bad(`${where}.reviewer`, `plan が manager の組み合わせの reviewer は、書き手（${AGENT_LABEL[writer]}）と違う会社のモデルにしてください。同じ会社のモデルにレビューさせるなら、plan を fixed にします`)
      }
    }
    arms.push({
      id: validToken(item.id) ? item.id : `arm${i}`,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : validToken(item.id) ? item.id : `arm${i}`,
      plan,
      solo,
      writer,
      ...(manager ? { manager } : {}),
      ...(reviewer ? { reviewer } : {}),
    })
  }

  // ---- 上限・費用・そのほか ----
  const limitsRaw = raw.limits === undefined ? {} : isObject(raw.limits) ? raw.limits : (bad('limits', 'オブジェクト（{ … }）で、書いてください'), {})
  onlyKeys(limitsRaw, 'limits', ['timeLimitMin', 'maxTurns', 'maxRejects', 'maxOutputTokens'])
  const limits: BenchLimits = {
    timeLimitMin: limitsRaw.timeLimitMin === undefined ? BENCH_DEFAULTS.limits.timeLimitMin : number(limitsRaw.timeLimitMin, 'limits.timeLimitMin', AGENT_LIMITS.timeMin.min, AGENT_LIMITS.timeMin.max, true),
    maxTurns: limitsRaw.maxTurns === undefined ? BENCH_DEFAULTS.limits.maxTurns : number(limitsRaw.maxTurns, 'limits.maxTurns', AGENT_LIMITS.turns.min, AGENT_LIMITS.turns.max, true),
    maxRejects: limitsRaw.maxRejects === undefined ? BENCH_DEFAULTS.limits.maxRejects : number(limitsRaw.maxRejects, 'limits.maxRejects', LIMITS.minRejects, LIMITS.maxRejects, true),
    ...(limitsRaw.maxOutputTokens === undefined ? {} : { maxOutputTokens: number(limitsRaw.maxOutputTokens, 'limits.maxOutputTokens', LIMITS.minMaxTokens, 1_000_000, true) }),
  }

  let cost = { perRunUsd: 0, totalUsd: 0 }
  if (!isObject(raw.cost)) bad('cost', '{ "perRunUsd": 1回の上限, "totalUsd": 全体の上限 } を、書いてください（上限なしでは、動かせません）')
  else {
    onlyKeys(raw.cost, 'cost', ['perRunUsd', 'totalUsd'])
    cost = { perRunUsd: number(raw.cost.perRunUsd, 'cost.perRunUsd', 0.01, 100_000), totalUsd: number(raw.cost.totalUsd, 'cost.totalUsd', 0.01, 1_000_000) }
    if (cost.perRunUsd > cost.totalUsd) bad('cost', '1回の上限（perRunUsd）が、全体の上限（totalUsd）より大きくなっています')
  }

  const prices: Record<string, BenchPrice> = {}
  if (raw.prices !== undefined && !isObject(raw.prices)) bad('prices', '{ "モデルの ID": { "input": …, "output": … } } の形で、書いてください')
  for (const [model, item] of Object.entries(isObject(raw.prices) ? raw.prices : {})) {
    const where = `prices.${model}`
    if (!isObject(item)) {
      bad(where, '{ "input": …, "output": … } の形で、書いてください（100万トークンあたりの米ドル）')
      continue
    }
    onlyKeys(item, where, ['input', 'cachedInput', 'cacheWrite', 'output'])
    prices[model] = {
      input: number(item.input, `${where}.input`, 0, 100_000),
      ...(item.cachedInput === undefined ? {} : { cachedInput: number(item.cachedInput, `${where}.cachedInput`, 0, 100_000) }),
      ...(item.cacheWrite === undefined ? {} : { cacheWrite: number(item.cacheWrite, `${where}.cacheWrite`, 0, 100_000) }),
      output: number(item.output, `${where}.output`, 0, 100_000),
    }
  }

  const agentModels: Partial<Record<AgentKind, string>> = {}
  if (raw.agentModels !== undefined && !isObject(raw.agentModels)) bad('agentModels', '{ "codex": "モデルの ID" } の形で、書いてください')
  for (const [kind, model] of Object.entries(isObject(raw.agentModels) ? raw.agentModels : {})) {
    agentModels[agentKind(kind, `agentModels.${kind}`)] = text(model, `agentModels.${kind}`)
  }

  const consent = raw.consent === undefined ? [] : Array.isArray(raw.consent) ? [...new Set(raw.consent.map((k, n) => agentKind(k, `consent[${n}]`)))] : (bad('consent', 'エージェントの種類の並び（[ … ]）で、書いてください'), [])
  const pick = <T extends string>(value: unknown, where: string, choices: readonly T[], fallback: T): T => {
    if (value === undefined) return fallback
    const found = choices.find((c) => c === value)
    if (!found) bad(where, `${choices.map((c) => `"${c}"`).join(' か ')} にしてください`)
    return found ?? fallback
  }
  const config: BenchConfig = {
    version: 1,
    workDir: raw.workDir === undefined ? BENCH_DEFAULTS.workDir : text(raw.workDir, 'workDir'),
    outDir: raw.outDir === undefined ? BENCH_DEFAULTS.outDir : text(raw.outDir, 'outDir'),
    tasks,
    arms,
    repeats: raw.repeats === undefined ? BENCH_DEFAULTS.repeats : number(raw.repeats, 'repeats', 1, 50, true),
    limits,
    subagents: pick(raw.subagents, 'subagents', ['on', 'off'] as const, BENCH_DEFAULTS.subagents),
    decisions: pick(raw.decisions, 'decisions', ['stop', 'accept'] as const, BENCH_DEFAULTS.decisions),
    cost,
    prices,
    agentModels,
    consent,
    network: raw.network === undefined ? false : typeof raw.network === 'boolean' ? raw.network : (bad('network', 'true か false にしてください'), false),
  }
  if (problems.length > 0) throw new BenchConfigError(problems)
  return config
}

/**
 * エージェントの中の下請け（サブエージェント）を、このアプリが止められるツールか（公式の文書で、止め方を確かめられたものだけ）。
 * Rust 側の subagent_switch と、同じ表（テストで、そろっていることを確かめている）
 */
export const SUBAGENT_SWITCH: Record<AgentKind, boolean> = { claude: true, codex: true, antigravity: false, gemini: true, opencode: false, cursor: false, deepseek: false, grok: false, muse: false, copilot: false, kiro: false }

/** その組み合わせで、下請けの設定が、どう効くか（結果に書く） */
export function subagentsApplied(setting: BenchConfig['subagents'], writer: AgentKind): 'off' | 'on' | 'not_available' {
  if (!SUBAGENT_SWITCH[writer]) return 'not_available'
  return setting === 'off' ? 'off' : 'on'
}

/** 本物で動かすときに要る、環境変数の名前（値は、ここでは扱わない。足りない名前を知らせるのに使う） */
export function requiredEnv(arms: BenchArm[]): { name: string; alternatives?: string[]; why: string }[] {
  const out: { name: string; alternatives?: string[]; why: string }[] = []
  const add = (name: string, why: string, alternatives?: string[]): void => {
    if (!out.some((e) => e.name === name)) out.push({ name, why, ...(alternatives ? { alternatives } : {}) })
  }
  for (const arm of arms) {
    if (arm.writer === 'claude') add('ANTHROPIC_API_KEY', 'Claude Code を、API キーで動かす')
    else if (arm.writer === 'codex') add('CODEX_API_KEY', 'Codex CLI を、API キーで動かす', ['OPENAI_API_KEY'])
    else add('GEMINI_API_KEY', `${AGENT_LABEL[arm.writer]} を、API キーで動かす`, arm.writer === 'gemini' ? ['GOOGLE_API_KEY'] : undefined)
    for (const ref of [arm.manager, arm.reviewer]) {
      if (ref) add(`MAIC_KEY_${ref.provider.toUpperCase()}`, `API のモデル（${ref.provider}）を呼ぶ`)
    }
  }
  return out
}
