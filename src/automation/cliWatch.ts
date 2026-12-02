import { AGENT_LABEL, type AgentKind as AnyAgentKind } from '../engine/agents'
import { validVersion } from './agentWatch'

// 新しく足したエージェント（OpenCode・Cursor CLI・DeepSeek Harness・Grok Build・Muse Code）の、軽い見張りの判断の部分。
// - 実際に作業はさせない（確認用のキーとログインを、CI に用意していないため）。代わりに：
//   1. 新しい版が出たかを見る（npm の公開情報か、公式のインストーラーが読む場所から）
//   2. 新しい版が出たら、その版を入れて、--help に、アプリが渡している旗がまだあるかを確かめる（引数が通るか）
//   3. 道具の一覧（公式の文書・ソースの表）を、前に見たものと比べ、新しい道具の名前を知らせる
// - 知らせるだけ。直さない（止める一覧に足すかは、人が判断する）
// 通信も、プロセスの起動も、ここには無い（automation/cli-watch.mjs が行う）。

export type CliKind = Extract<AnyAgentKind, 'opencode' | 'cursor' | 'deepseek' | 'grok' | 'muse'>
export const CLI_KINDS: readonly CliKind[] = ['opencode', 'cursor', 'deepseek', 'grok', 'muse']
/** 道具の一覧を見比べるもの（公式の一覧があるものだけ） */
export type ToolListKind = CliKind | 'claude'

/** 版の出どころ：npm＝dist-tags の latest ／ text＝公式のインストーラーが読む場所（pattern の最初の組、無ければ全体） */
export type CliVersionSource = { type: 'npm'; package: string } | { type: 'text'; url: string; pattern?: string }

/** 入れ方：npm ／ 公式のインストーラー（versionArg があれば、版を指定できる） */
export type CliInstall = { type: 'npm'; package: string } | { type: 'script'; url: string; versionArg?: boolean }

/** --help を見る：コマンドと引数、そこに出てくるはずの旗（アプリが渡しているもの。crates/core/src/agents.rs の build_args） */
export interface HelpCheck {
  args: string[]
  flags: string[]
}

export interface CliSource {
  command: string
  version: CliVersionSource
  install: CliInstall
  help: HelpCheck[]
  /** 変更履歴の場所（知らせに、その版に触れている行を添える） */
  changelog?: string
}

/**
 * 出どころ。どれも 2026-11-19 に、公式の場所で確かめた（DECISIONS.md「0.5.1：見張りを広げる」）。
 * 旗は、アプリが実際に渡しているものだけ（ほかの旗は、無くなっても困らない）
 */
export const CLI_SOURCES: Record<CliKind, CliSource> = {
  opencode: {
    command: 'opencode',
    version: { type: 'npm', package: '@opencode/cli' },
    install: { type: 'npm', package: '@opencode/cli' },
    help: [{ args: ['run', '--help'], flags: ['--format', '--model', '--session', '--standalone'] }],
    changelog: 'https://github.com/anomalyco/opencode/releases',
  },
  cursor: {
    command: 'cursor-agent',
    // 公式のインストーラー（https://cursor.com/install）が、取りに行く場所に版を書いている
    version: { type: 'text', url: 'https://cursor.com/install', pattern: 'downloads\\.cursor\\.com/lab/([0-9][0-9A-Za-z.+-]{0,63})/' },
    install: { type: 'script', url: 'https://cursor.com/install' },
    help: [{ args: ['--help'], flags: ['--output-format', '--force', '--trust', '--workspace', '--model', '--resume', '--approve-mcps'] }],
    changelog: 'https://cursor.com/changelog',
  },
  deepseek: {
    command: 'dsh',
    version: { type: 'npm', package: '@deepseek-ai/dsh' },
    install: { type: 'npm', package: '@deepseek-ai/dsh' },
    help: [
      { args: ['--help'], flags: ['--profile', '--patch'] },
      { args: ['headless', '--help'], flags: ['--json', '--session-id', '--permission-mode', '--approval-policy'] },
    ],
    changelog: 'https://github.com/deepseek-ai/deepseek-harness/releases',
  },
  grok: {
    command: 'grok',
    // 公式のインストーラー（https://x.ai/cli/install.sh）が読む、いちばん新しい安定版
    version: { type: 'text', url: 'https://x.ai/cli/stable' },
    install: { type: 'script', url: 'https://x.ai/cli/install.sh', versionArg: true },
    help: [{ args: ['--help'], flags: ['--output-format', '--max-turns', '--disable-web-search'] }],
    changelog: 'https://docs.x.ai/build/changelog',
  },
  muse: {
    command: 'muse',
    // npm では配られていない。公式の変更履歴の、いちばん上の版
    version: { type: 'text', url: 'https://dev.meta.ai/docs/muse-code/changelog.md', pattern: '^## ([0-9][0-9A-Za-z.+-]{0,63})\\s*$' },
    install: { type: 'script', url: 'https://dev.meta.ai/install.sh' },
    help: [
      {
        args: ['exec', '--help'],
        flags: [
          '--json',
          '--prompt-file',
          '--contributor-mode',
          '--approval-mode',
          '--approval-judge',
          '--disable-request-user-input',
          '--sandbox-network',
          '--max-model-steps',
          '--disable-reminders',
          '--model',
          '--session-id',
          '--workspace',
        ],
      },
    ],
    changelog: 'https://dev.meta.ai/docs/muse-code/changelog.md',
  },
}

/**
 * 道具の一覧の出どころ（公式の、版ごとに作られる表）。line の正規表現の最初の組から、`…` で囲まれた名前を拾う。
 * OpenCode・Cursor・Grok・Muse は、道具の一覧を出す公式の場所が見つからなかった（DECISIONS に書いた）ので、見比べない
 */
export const TOOL_SOURCES: Partial<Record<ToolListKind, { url: string; line: string }>> = {
  claude: { url: 'https://code.claude.com/docs/en/tools-reference.md', line: '^\\| (`[A-Za-z][A-Za-z0-9_]*`) \\|' },
  deepseek: { url: 'https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/docs/tool-catalog.md', line: '^\\| `@[^`]+` \\| ([^|]+) \\|' },
}

export const cliName = (kind: ToolListKind): string => AGENT_LABEL[kind]
export const isCliKind = (value: unknown): value is CliKind => CLI_KINDS.some((kind) => kind === value)

export const cliVersionUrl = (source: CliVersionSource): string => (source.type === 'npm' ? `https://registry.npmjs.org/-/package/${source.package}/dist-tags` : source.url)

/** 版の出どころの応答から、いちばん新しい版を読む。形が違えば例外 */
export function readCliVersion(source: CliVersionSource, body: string): string {
  let version: unknown
  if (source.type === 'npm') {
    try {
      version = (JSON.parse(body) as Record<string, unknown>).latest
    } catch {
      throw new Error('JSON として読めませんでした')
    }
  } else if (source.pattern) {
    version = new RegExp(source.pattern, 'm').exec(body)?.[1]
  } else {
    version = body.trim().split(/\s+/)[0]
  }
  if (!validVersion(version)) throw new Error('版の番号が見つかりませんでした')
  return version
}

/** 道具の一覧の文書から、道具の名前を拾う（並べ替えて、重ねない） */
export function readToolNames(kind: ToolListKind, body: string): string[] {
  const source = TOOL_SOURCES[kind]
  if (!source) return []
  const line = new RegExp(source.line)
  const names = new Set<string>()
  for (const row of body.split('\n')) {
    const cell = line.exec(row.trim())?.[1]
    if (!cell) continue
    for (const m of cell.matchAll(/`([A-Za-z][A-Za-z0-9_]{0,63})`/g)) names.add(m[1])
  }
  return [...names].sort()
}

/** --help の出力に、要る旗が全部あるか。無いものを返す（旗の前後が、英数字や - でないこと） */
export function missingFlags(help: string, flags: string[]): string[] {
  return flags.filter((flag) => !new RegExp(`(^|[^A-Za-z0-9-])${flag.replace(/[-]/g, '\\-')}(?![A-Za-z0-9-])`).test(help))
}

// ---- 記録（automation/state/clis.json） ----

export type CliVerdict = 'ok' | 'broken' | 'skipped'

export interface CliEntry {
  version?: string
  seenAt?: string
  failures: number
  lastError?: string
  /** 引数を確かめた版と、その結果 */
  checked?: { version: string; at: string; verdict: CliVerdict; missing?: string[] }
}

export interface ToolEntry {
  names: string[]
  at: string
}

export interface CliWatchState {
  clis: Partial<Record<CliKind, CliEntry>>
  tools: Partial<Record<ToolListKind, ToolEntry>>
}

export type CliFetched = Partial<Record<CliKind, { version: string } | { error: string }>>

/** 引数を確かめるもの：初めて・新しい版・all（週に1回）。同じ版は、毎日は確かめない */
export function cliTargets(state: CliWatchState, fetched: CliFetched, all = false): { kind: CliKind; version: string }[] {
  const out: { kind: CliKind; version: string }[] = []
  for (const kind of CLI_KINDS) {
    const got = fetched[kind]
    const version = got && 'version' in got ? got.version : all ? state.clis[kind]?.version : undefined
    if (!version) continue
    if (all || state.clis[kind]?.checked?.version !== version) out.push({ kind, version })
  }
  return out
}

/** 引数の確かめの結果（automation/cli-watch.mjs が作る） */
export interface CliCheckResult {
  kind: CliKind
  version: string
  verdict: CliVerdict
  /** --help に無かった旗 */
  missing?: string[]
  reason?: string
}

/** 道具の一覧の見比べ：前に見たものより増えた名前・消えた名前（初めて見たときは、知らせない） */
export function diffTools(before: ToolEntry | undefined, names: string[]): { added: string[]; removed: string[] } {
  if (!before || names.length === 0) return { added: [], removed: [] }
  return { added: names.filter((n) => !before.names.includes(n)), removed: before.names.filter((n) => !names.includes(n)) }
}

export type CliEvent = { kind: 'version'; cli: CliKind; from: string; to: string } | { kind: 'check'; result: CliCheckResult; firstFailure: boolean } | { kind: 'tools'; tool: ToolListKind; added: string[]; removed: string[] }

/** 取れた版・引数の確かめ・道具の一覧を、記録に入れて、知らせることを決める */
export function applyCliWatch(
  state: CliWatchState,
  fetched: CliFetched,
  results: CliCheckResult[],
  tools: Partial<Record<ToolListKind, string[]>>,
  now: string,
): { state: CliWatchState; events: CliEvent[] } {
  const next: CliWatchState = { clis: { ...state.clis }, tools: { ...state.tools } }
  const events: CliEvent[] = []
  for (const kind of CLI_KINDS) {
    const got = fetched[kind]
    if (!got) continue
    const entry: CliEntry = { failures: 0, ...state.clis[kind] }
    if ('error' in got) {
      entry.failures += 1
      entry.lastError = got.error.slice(0, 300)
    } else {
      entry.failures = 0
      delete entry.lastError
      if (entry.version !== got.version) {
        if (entry.version) events.push({ kind: 'version', cli: kind, from: entry.version, to: got.version })
        entry.version = got.version
        entry.seenAt = now
      }
    }
    next.clis[kind] = entry
  }
  for (const result of results) {
    const before = next.clis[result.kind] ?? { failures: 0 }
    // 同じ理由で通らないあいだは、知らせを新しく作らない（同じ件名の知らせを、更新する）
    const firstFailure = result.verdict !== 'ok' && before.checked?.verdict !== result.verdict
    next.clis[result.kind] = { ...before, checked: { version: result.version, at: now, verdict: result.verdict, ...(result.missing?.length ? { missing: result.missing } : {}) } }
    events.push({ kind: 'check', result, firstFailure })
  }
  for (const [tool, names] of Object.entries(tools) as [ToolListKind, string[]][]) {
    if (names.length === 0) continue
    const { added, removed } = diffTools(next.tools[tool], names)
    next.tools[tool] = { names, at: now }
    if (added.length > 0 || removed.length > 0) events.push({ kind: 'tools', tool, added, removed })
  }
  return { state: next, events }
}

/** 変更履歴のうち、その版か、新しい道具の名前に触れている行（前後1行も） */
export function changelogLines(text: string, keys: string[], maxChars = 3000): string {
  const words = keys.map((k) => k.toLowerCase()).filter((k) => k.length >= 3)
  if (words.length === 0) return ''
  const lines = text.split('\n')
  const hits = new Set<number>()
  lines.forEach((line, i) => {
    const lower = line.toLowerCase()
    if (words.some((w) => lower.includes(w))) for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < lines.length) hits.add(j)
  })
  return [...hits]
    .sort((a, b) => a - b)
    .map((i) => lines[i])
    .join('\n')
    .slice(0, maxChars)
}
