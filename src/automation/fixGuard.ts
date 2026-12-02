import { DECISION_PREFIX, LABELS } from './issues'

// 修正のプルリクエストを自動で作るワークフロー（.github/workflows/auto-fix.yml）の、守りの部分。
// AI への指示（「ここは変えない」）とは別に、決まりを、コードで確かめる：
//   1. 入口：人の判断が要る知らせ・規約・ニュースからは、修正を始めない（gateIssue）
//   2. 出口：AI が作った変更が、変えてよい場所の中だけか・守るところに触れていないか・確認を飛ばす指定を足していないか（checkFix）
// 出口で1つでも引っかかったら、プルリクエストは作らず、理由を知らせに書く。

/** api＝各社の API の呼び出しの修正（これまでの流れ）／ agent＝エージェントの引数と、出力の読み取りの修正 */
export type FixMode = 'api' | 'agent'

export interface GateResult {
  allowed: boolean
  mode: FixMode
  /** 断った理由 */
  reason?: string
}

/** 知らせ（Issue）から、修正を始めてよいかを決める */
export function gateIssue(issue: { title: string; labels: string[] }): GateResult {
  const mode: FixMode = issue.labels.includes(LABELS.agent) ? 'agent' : 'api'
  const blocked = [LABELS.decision, LABELS.terms, LABELS.news].filter((label) => issue.labels.includes(label))
  if (issue.title.startsWith(DECISION_PREFIX) || blocked.length > 0) {
    return { allowed: false, mode, reason: `この知らせは、人の判断が要るものです（${issue.title.startsWith(DECISION_PREFIX) ? `件名が${DECISION_PREFIX}` : `ラベル ${blocked.join('、')}`}）。提供の終了・名前の変更・規約や契約の条件の変更は、自動では直しません。` }
  }
  return { allowed: true, mode }
}

/** 変えてよい場所（先頭が合うもの。/ で終わらないものは、そのファイルだけ） */
export const FIX_PATHS: Record<FixMode, string[]> = {
  api: ['src/', 'providers/', 'DECISIONS.md'],
  agent: ['src/engine/agents.ts', 'src/engine/agents.test.ts', 'crates/core/src/agents.rs', 'crates/core/src/agents_tests.rs', 'DECISIONS.md'],
}

/** どちらの修正でも、変えてはいけない場所（変えてよい場所の中にあっても、断る） */
export const FORBIDDEN_PATHS: { pattern: RegExp; what: string }[] = [
  { pattern: /^crates\/link\//, what: '端末どうしのつなぎ方（crates/link）' },
  { pattern: /^cloud\//, what: 'クラウドの側（cloud/）' },
  { pattern: /^\.github\//, what: 'ワークフロー（.github/）' },
  { pattern: /^(automation|src\/automation)\//, what: '自動の見張りそのもの' },
  { pattern: /^(catalog|infra|scripts|src-tauri|crates\/server)\//, what: 'カタログ・配布・ビルド・アプリの Rust 側' },
  { pattern: /^src\/server\//, what: 'サーバー版の入口（src/server）' },
  { pattern: /relay/i, what: '中継（キーを送る宛先の許可リスト）' },
  { pattern: /(^|\/)(keys?|secret|keyring|auth)\b[^/]*$/i, what: 'キーの扱い' },
  { pattern: /licen[cs]e|payment|paddle|checkout|subscription/i, what: 'ライセンスと支払い' },
  { pattern: /(^|[/._-])sign(ing|ature)?\b|\.(pem|sig|key)$/i, what: '署名の鍵' },
]

/** 確認を全部飛ばす指定・囲いを外す指定。テスト以外のファイルに、足してはいけない */
export const FORBIDDEN_FLAGS: RegExp[] = [/dangerously/i, /skip[-_]?permissions/i, /bypass[-_]?permissions/i, /bypassPermissions/, /yolo/i, /danger-full-access/i, /always-proceed/i, /--no-sandbox/i, /sandbox[-_ ]?mode\s*=\s*\\?"?(?!workspace-write)[a-z-]+/i, /approval_policy\s*=\s*\\?"(?!never)/i, /"--mode",\s*"auto"/, /approval-mode",\s*"(?!auto_edit|never")/]

/**
 * 中身を変えてはいけないところ（ファイルと、その中の名前）。修正の前と後で、1文字でも違えば断る。
 * キーや環境変数の扱い・囲い（sandbox）の既定・同意の確認・秘密の場所・入力の検査
 */
export const PROTECTED_ITEMS: { path: string; name: string; start: RegExp }[] = [
  ...['STRIPPED_ENV', 'GOOGLE_ENV', 'AGY_KEY_SETTINGS', 'SECRET_DIRS', 'SECRET_PREFIXES', 'SECRET_NAMES'].map((name) => ({ path: 'crates/core/src/agents.rs', name, start: new RegExp(`^(pub(\\(crate\\))? )?const ${name}\\b`, 'm') })),
  ...['prepare_env', 'agent_auth_env', 'agy_session_settings', 'is_google', 'is_isolated', 'check_launch', 'claude_settings', 'is_unsafe_mode_line', 'valid_token', 'valid_command', 'redact_secrets', 'redact_words', 'resolve_npm_shim', 'check_model', 'app_key_target', 'opencode_config', 'install_cursor_guard', 'write_guard_script', 'remove_guards'].map((name) => ({
    path: 'crates/core/src/agents.rs',
    name,
    start: new RegExp(`^ *(pub(\\(crate\\))? )?fn ${name}\\b`, 'm'),
  })),
  { path: 'src/engine/agents.ts', name: 'AGENT_NEEDS_KEY_AUTH', start: /^export const AGENT_NEEDS_KEY_AUTH\b/m },
]

/** 名前の付いたひとかたまり（定数か関数）を、ソースから抜き出す。行の先頭から、同じ字下げの「}」か「;」で終わる行まで */
export function extractItem(source: string, start: RegExp): string | undefined {
  const match = start.exec(source)
  if (!match) return undefined
  const lines = source.slice(match.index).split('\n')
  const indent = /^ */.exec(lines[0])?.[0] ?? ''
  const out: string[] = []
  for (const line of lines) {
    out.push(line)
    // 1行で終わる定数。または、同じ字下げの、閉じる行
    if (out.length === 1 ? /;\s*$/.test(line) : line.startsWith(indent) && /^[}\]]/.test(line.slice(indent.length))) break
  }
  return out.join('\n')
}

export interface FixFile {
  path: string
  /** 修正の前の中身（新しいファイルなら undefined） */
  before?: string
  /** 修正の後の中身（消したファイルなら undefined） */
  after?: string
  /** 足した行・消した行 */
  added: string[]
  removed: string[]
}

const isTestFile = (path: string): boolean => /(\.test\.[cm]?[jt]s|_tests?\.rs)$/.test(path)
const SAFETY_LINE = /permission|sandbox|approval|disallowedTools|setting-sources|strict-mcp|"--mode"|allowedTools|AGY_KEY_SETTINGS/

/**
 * AI が作った変更を確かめる。violations が1つでもあれば、プルリクエストは作らない。
 * warnings は、プルリクエストの本文に「人が特に確かめること」として書く
 */
export function checkFix(mode: FixMode, files: FixFile[]): { violations: string[]; warnings: string[] } {
  const violations: string[] = []
  const warnings: string[] = []
  for (const file of files) {
    const allowed = FIX_PATHS[mode].some((prefix) => (prefix.endsWith('/') ? file.path.startsWith(prefix) : file.path === prefix))
    if (!allowed) {
      violations.push(`変えてよい場所の外です：${file.path}`)
      continue
    }
    const forbidden = FORBIDDEN_PATHS.find((f) => f.pattern.test(file.path))
    if (forbidden) {
      violations.push(`変えてはいけない場所です（${forbidden.what}）：${file.path}`)
      continue
    }
    if (!isTestFile(file.path)) {
      for (const line of file.added) {
        if (FORBIDDEN_FLAGS.some((flag) => flag.test(line))) violations.push(`確認を飛ばす指定・囲いを外す指定を、足しています：${file.path}：${line.trim().slice(0, 160)}`)
      }
      if (file.removed.some((line) => SAFETY_LINE.test(line))) warnings.push(`許可・囲いに関わる行を、書き換えています：${file.path}`)
    }
    for (const item of PROTECTED_ITEMS.filter((p) => p.path === file.path)) {
      const before = file.before === undefined ? undefined : extractItem(file.before, item.start)
      const after = file.after === undefined ? undefined : extractItem(file.after, item.start)
      if (before !== after) violations.push(`変えてはいけないところを、変えています：${file.path} の ${item.name}`)
    }
  }
  return { violations, warnings }
}
