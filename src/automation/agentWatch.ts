import { AGENT_LABEL, createAgentParser, type AgentKind as AnyAgentKind } from '../engine/agents'

/**
 * 見張るエージェント（版の確認と、動作確認）。OpenCode・Cursor CLI・DeepSeek Harness・Grok Build・Muse Code は、ここでは動かさない
 * （動作確認に使うキーとログインを、CI に用意していない。ISSUES に書いた）。それらは、軽い見張り（cliWatch.ts：版・--help の旗・道具の一覧）で見る
 */
export type AgentKind = Extract<AnyAgentKind, 'claude' | 'codex' | 'antigravity' | 'gemini'>
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'antigravity', 'gemini']

// コーディングエージェント（Claude Code・Codex CLI・Antigravity CLI・Gemini CLI）の見張りの、判断の部分。
//   1. 新しい版が出たかを見る（npm の公開情報か、公式のインストーラーが読む一覧から）
//   2. どのエージェントを、実際に動かして確かめるかを決める（新しい版が出たとき・週に1回・前回が「あとでやり直す」だったとき）
//   3. 動かした結果（アプリと同じ引数で起動して、アプリと同じ読み取り方で読んだもの）から、通ったかどうかを決める
// 通信も、プロセスの起動も、ここには無い（automation/agents.mjs と automation/lib/agent-probe.mjs が行う）。

/** 版の出どころ。npm＝公開情報の dist-tags の latest ／ manifest＝公式のインストーラーが読む一覧の version */
export type VersionSource = { type: 'npm'; package: string } | { type: 'manifest'; url: string }

export interface AgentSource {
  version: VersionSource
  /** 動作確認に使うキーの、環境変数の名前（GitHub の秘密情報の名前と同じ。先に見つかったものを使う） */
  keyEnv: string[]
  /**
   * 動作確認のときだけ、エージェントの子プロセスに渡す環境変数の名前。
   * アプリは、この環境変数を子プロセスに渡さない（crates/core/src/agents.rs の STRIPPED_ENV）。見張りの動作確認だけが、
   * テスト専用の入口から渡す。Google のツールは、もともと GEMINI_API_KEY をそのまま渡すので、指定しない
   */
  childKeyEnv?: string
  /** このエージェントの変更履歴（automation/config.json の changelogs の id）。失敗の知らせに、その版に触れている行を添える */
  changelog: string
}

/** npm のパッケージ名は、Rust 側（crates/core/src/agents.rs の npm_package）と同じもの。テストで確かめている */
export const AGENT_SOURCES: Record<AgentKind, AgentSource> = {
  claude: { version: { type: 'npm', package: '@anthropic-ai/claude-code' }, keyEnv: ['ANTHROPIC_API_KEY'], childKeyEnv: 'ANTHROPIC_API_KEY', changelog: 'claude-code-changelog' },
  codex: { version: { type: 'npm', package: '@openai/codex' }, keyEnv: ['CODEX_API_KEY', 'OPENAI_API_KEY'], childKeyEnv: 'CODEX_API_KEY', changelog: 'codex-cli-changelog' },
  // npm では配られていない。公式のインストーラー（https://antigravity.google/cli/install.sh）が読む一覧を見る
  antigravity: {
    version: { type: 'manifest', url: 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json' },
    keyEnv: ['GEMINI_API_KEY'],
    changelog: 'antigravity-changelog',
  },
  gemini: { version: { type: 'npm', package: '@google/gemini-cli' }, keyEnv: ['GEMINI_API_KEY'], changelog: 'gemini-cli-changelog' },
}

/** 版の番号として受け付ける形（コマンドの引数に、そのまま入るため。記号や空白は通さない） */
export const validVersion = (version: unknown): version is string => typeof version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(version)

export const versionUrl = (source: VersionSource): string => (source.type === 'npm' ? `https://registry.npmjs.org/-/package/${source.package}/dist-tags` : source.url)

/** 版の出どころの応答（JSON）から、いちばん新しい版を読む。形が違えば例外 */
export function readVersion(source: VersionSource, body: string): string {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    throw new Error('JSON として読めませんでした')
  }
  const version = json && typeof json === 'object' ? (json as Record<string, unknown>)[source.type === 'npm' ? 'latest' : 'version'] : undefined
  if (!validVersion(version)) throw new Error('版の番号が見つかりませんでした')
  return version
}

// ---- 見張りの記録（automation/state/agents.json） ----

/** 動作確認の結果の種類（API の動作確認と同じ考え方。src/automation/probe.ts） */
export type AgentVerdict =
  /** 起動・出力の読み取り・ファイルの書き換えが、すべて通った */
  | 'ok'
  /** 引数か、出力の形が、合わなくなった疑い */
  | 'broken'
  /** 確認用のキーの問題（無効・残高不足・利用上限）。エージェントのせいではない */
  | 'key'
  /** 時間切れ・提供元の混雑。次の回に、やり直す */
  | 'unavailable'
  /** 動かしていない（キーが無い・入れられなかった） */
  | 'skipped'

export interface AgentEntry {
  /** 最後に見た版 */
  version?: string
  seenAt?: string
  /** 版を続けて取れなかった回数 */
  failures: number
  lastError?: string
  /** 最後の動作確認 */
  checked?: { version: string; at: string; verdict: AgentVerdict }
  /** 動作確認が最後に通った版（1回も通っていなければ、無い） */
  passed?: { version: string; at: string }
  /** 「あとでやり直す」が続いた回数 */
  retries?: number
  /** 動かさなかった理由の種類（同じ理由で、何度も知らせないための控え） */
  skipped?: string
}

export type AgentWatchState = Partial<Record<AgentKind, AgentEntry>>
export type FetchedVersions = Partial<Record<AgentKind, { version: string } | { error: string }>>

/** 取れた版を記録に入れる。新しい版が出たもの（初めて見たものは含まない）を返す */
export function noteVersions(state: AgentWatchState, fetched: FetchedVersions, now: string): { state: AgentWatchState; updated: { kind: AgentKind; from: string; to: string }[] } {
  const next: AgentWatchState = { ...state }
  const updated: { kind: AgentKind; from: string; to: string }[] = []
  for (const kind of AGENT_KINDS) {
    const got = fetched[kind]
    if (!got) continue
    const entry: AgentEntry = { failures: 0, ...state[kind] }
    if ('error' in got) {
      entry.failures += 1
      entry.lastError = got.error.slice(0, 300)
    } else {
      entry.failures = 0
      delete entry.lastError
      if (entry.version !== got.version) {
        if (entry.version) updated.push({ kind, from: entry.version, to: got.version })
        entry.version = got.version
        entry.seenAt = now
      }
    }
    next[kind] = entry
  }
  return { state: next, updated }
}

/** なぜ動かすか：first＝初めて ／ new＝新しい版が出た ／ retry＝前回が「あとでやり直す」だった ／ weekly＝週に1回の定期 */
export type ProbeReason = 'first' | 'new' | 'retry' | 'weekly'
export interface ProbeTarget {
  kind: AgentKind
  version: string
  reason: ProbeReason
}

/**
 * 実際に動かして確かめるエージェントを決める（記録は、noteVersions に通す前のもの）。
 * - all（週に1回の定期・手で動かしたとき）：版が分かるもの全部
 * - それ以外：まだ確かめていない版（初めて・新しい版）と、前回が「あとでやり直す」だったもの
 * 同じ版を、通ったあと・壊れていたあと・飛ばしたあとに、毎日は動かさない（費用と、同じ知らせの繰り返しを避ける）
 */
export function probeTargets(state: AgentWatchState, fetched: FetchedVersions, all = false): ProbeTarget[] {
  const targets: ProbeTarget[] = []
  for (const kind of AGENT_KINDS) {
    const entry = state[kind]
    const got = fetched[kind]
    const version = got && 'version' in got ? got.version : undefined
    if (all) {
      // 版を取れなかった回でも、最後に見た版で確かめる
      const known = version ?? entry?.version
      if (known) targets.push({ kind, version: known, reason: 'weekly' })
      continue
    }
    if (!version) continue
    if (!entry?.checked) targets.push({ kind, version, reason: entry?.version && entry.version !== version ? 'new' : 'first' })
    else if (entry.checked.version !== version) targets.push({ kind, version, reason: 'new' })
    else if (entry.checked.verdict === 'unavailable') targets.push({ kind, version, reason: 'retry' })
  }
  return targets
}

// ---- 動かした結果を読む ----

/** 動作確認で、エージェントに作らせるファイル（crates/core/src/agents_tests.rs の live_probe_once と同じ名前） */
export const PROBE_FILE = 'hello.txt'

/** Rust 側の動作確認（live_probe_once）が書き出したもの */
export interface ProbeRaw {
  /** エージェントが、アプリの探し方で見つかったか */
  found: boolean
  /** 見つけたエージェントが名乗った版 */
  version?: string
  exitCode?: number | null
  timedOut?: boolean
  /** 標準エラー出力の最後の部分（秘密らしき文字列は、Rust 側で伏せてある） */
  stderr?: string
  /** 変わったファイル */
  files?: string[]
  /** 起動できなかったときの、アプリのエラーの文字列 */
  error?: string
  /** エージェントの出力（1行ずつ。秘密らしき文字列は、Rust 側で伏せてある） */
  lines: string[]
}

export type Check = 'ok' | 'fail'

export interface AgentProbeResult {
  kind: AgentKind
  /** 確かめた版（見つけたエージェントが名乗ったもの。無ければ、入れようとした版） */
  version: string
  verdict: AgentVerdict
  /** launch＝最後まで動いた ／ output＝出力を、アプリの読み取り方で読めた ／ edit＝ファイルを書き換えられた */
  checks?: { launch: Check; output: Check; edit: Check }
  /** 飛ばした理由・失敗の理由（短い文） */
  reason?: string
  /** 飛ばした理由の種類：no_key＝キーが無い ／ install＝入れられなかった ／ not_found＝入れたのに見つからない */
  skip?: 'no_key' | 'install' | 'not_found'
  /** 見張りの側の失敗（動作確認のテストそのものが動かなかった）。記録には入れず、次の回にやり直す */
  failed?: boolean
  /** 知らせに載せる、くわしい記録（出力の終わりのほう・標準エラー出力） */
  detail?: string
}

const KEY_PATTERN =
  /invalid api key|invalid x-api-key|incorrect api key|api key not valid|api_key_invalid|authentication|unauthenticated|unauthorized|\b401\b|not logged in|\/login|credit balance|insufficient[ _](?:quota|credit|funds)|exceeded your current quota|billing|quota exceeded|resource_exhausted|rate.?limit|\b429\b|GEMINI_API_KEY is not set/i
const UNAVAILABLE_PATTERN = /overloaded|\b529\b|\b50[0234]\b|service unavailable|internal server error|econnreset|etimedout|enotfound|socket hang up|network error|fetch failed/i

const tailText = (text: string, max: number): string => (text.length > max ? `…${text.slice(text.length - max)}` : text)

/** 動かした結果から、通ったかどうかを決める。出力は、アプリの読み取り方（createAgentParser）で読む */
export function readProbe(kind: AgentKind, target: string, raw: ProbeRaw): AgentProbeResult {
  if (!raw.found) return { kind, version: target, verdict: 'skipped', skip: 'not_found', reason: '入れたはずのエージェントを、アプリの探し方で見つけられませんでした' }
  const parser = createAgentParser(kind)
  for (const line of raw.lines) parser.push(line)
  const summary = parser.summary()
  const checks = {
    launch: raw.error === undefined && raw.exitCode === 0 && raw.timedOut !== true ? ('ok' as const) : ('fail' as const),
    output: summary.ok === true && Boolean(summary.sessionId) && summary.text.length > 0 ? ('ok' as const) : ('fail' as const),
    edit: (raw.files ?? []).includes(PROBE_FILE) ? ('ok' as const) : ('fail' as const),
  }
  const version = raw.version?.trim() || target
  const detail = [
    `終了コード：${raw.exitCode ?? 'なし'} ／ 時間切れ：${raw.timedOut ? 'はい' : 'いいえ'} ／ 変わったファイル：${(raw.files ?? []).join('、') || 'なし'}`,
    raw.error ? `アプリのエラー：${raw.error}` : '',
    `読み取れた報告：${summary.text ? tailText(summary.text, 300) : '（なし）'}`,
    summary.error ? `エージェントが知らせたエラー：${summary.error}` : '',
    summary.denied.length > 0 ? `断られた操作：${summary.denied.slice(0, 5).join(' ／ ')}` : '',
    `出力の終わり（${raw.lines.length}行のうち、最後の8行）：`,
    ...raw.lines.slice(-8).map((line) => `  ${line.slice(0, 400)}`),
    raw.stderr?.trim() ? `標準エラー出力の終わり：\n${tailText(raw.stderr.trim(), 1500)}` : '',
  ]
    .filter((line) => line !== '')
    .join('\n')
  if (checks.launch === 'ok' && checks.output === 'ok' && checks.edit === 'ok') return { kind, version, verdict: 'ok', checks }

  // 失敗の種類を見分ける材料：エージェントが知らせたエラー、標準エラー出力、アプリのエラー、出力そのもの
  const evidence = [summary.error ?? '', raw.stderr ?? '', raw.error ?? '', raw.lines.slice(-20).join('\n')].join('\n')
  const failed = Object.entries({ 起動して最後まで動く: checks.launch, 出力を読み取る: checks.output, ファイルを書き換える: checks.edit })
    .filter(([, value]) => value === 'fail')
    .map(([name]) => name)
    .join('・')
  if (KEY_PATTERN.test(evidence)) return { kind, version, verdict: 'key', checks, reason: '確認用のキーで、断られました（無効・残高不足・利用上限・設定の不足のどれか）', detail }
  if (raw.timedOut || UNAVAILABLE_PATTERN.test(evidence)) return { kind, version, verdict: 'unavailable', checks, reason: raw.timedOut ? '時間の上限までに、終わりませんでした' : '提供元の混雑か、通信の失敗です', detail }
  return { kind, version, verdict: 'broken', checks, reason: `通らなかった確認：${failed}`, detail }
}

/** 「あとでやり直す」が、この回数だけ続いたら、壊れているものとして知らせる */
export const RETRY_LIMIT = 3

/**
 * 結果を記録に入れ、何を知らせるかを決める。
 * - regression：前に通っていたのに、通らなくなった → 修正の下書きへ（いまの API の見張りと同じ流れ）
 * - never_passed：1回も通ったことが無い → 人に知らせるだけ（アプリのせいか、動かす環境のせいかを、見分けられないため）
 */
export type ProbeEvent = 'ok' | 'regression' | 'never_passed' | 'key' | 'retry' | 'skipped' | 'skipped_again'

export function applyProbe(entry: AgentEntry | undefined, result: AgentProbeResult, now: string): { entry: AgentEntry; event: ProbeEvent } {
  const next: AgentEntry = { failures: 0, ...entry, checked: { version: result.version, at: now, verdict: result.verdict } }
  const brokenEvent = (): ProbeEvent => (next.passed ? 'regression' : 'never_passed')
  if (result.verdict === 'skipped') {
    // 同じ理由で動かせないあいだは、1回だけ知らせる（新しい版が出るたびに、同じ知らせを作らない）
    const skip = result.skip ?? 'other'
    next.skipped = skip
    return { entry: next, event: entry?.skipped === skip ? 'skipped_again' : 'skipped' }
  }
  delete next.skipped
  switch (result.verdict) {
    case 'ok':
      next.passed = { version: result.version, at: now }
      next.retries = 0
      return { entry: next, event: 'ok' }
    case 'broken':
      next.retries = 0
      return { entry: next, event: brokenEvent() }
    case 'unavailable':
      next.retries = (entry?.retries ?? 0) + 1
      if (next.retries < RETRY_LIMIT) return { entry: next, event: 'retry' }
      // 続いたら、壊れているものとして扱い、もう毎日は動かさない（次の版か、週に1回の定期で、また確かめる）
      next.checked = { version: result.version, at: now, verdict: 'broken' }
      return { entry: next, event: brokenEvent() }
    default:
      return { entry: next, event: 'key' }
  }
}

export const agentName = (kind: AgentKind): string => AGENT_LABEL[kind]
export const isAgentKind = (value: unknown): value is AgentKind => AGENT_KINDS.some((kind) => kind === value)
