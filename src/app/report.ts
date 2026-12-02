// 0.6.8（B）：不具合の報告に使う情報。人がボタンを押したときに、クリップボードに写すだけ（どこにも送らない）。
// 入れるのは、アプリの版・OS の版・画面の言葉・最後のエラーの短い説明と場所・入っている CLI の名前と版だけ。
// 会話の中身・ファイルの場所の利用者の名前・キー・メールアドレスは、入れない（見つけたら伏せる）。

import { language, t } from '../i18n'

export interface LastError {
  /** 短い説明（伏せたあと） */
  message: string
  /** 場所（画面の区切りの名前と、部品の名前） */
  where: string
}

/** 報告に使う、この PC のことを聞く口（PC 版だけ。無ければ「分かりません」） */
export interface ReportPlatform {
  osVersion?: () => Promise<string>
}

let platform: ReportPlatform = {}
export const setReportPlatform = (p: ReportPlatform): void => {
  platform = p
}

const LAST_ERROR_KEY = 'maic.lastError'
const MAX_MESSAGE = 200
const MAX_WHERE = 160

const storage = (): Storage | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/**
 * 伏せる：ファイルの場所の利用者の名前・メールアドレス・キーらしいもの・長い引用（会話の中身が入りうる）。
 * 伏せすぎてもよい（報告に要るのは、エラーの種類と場所）
 */
export function maskSecrets(text: string): string {
  return (
    text
      // Windows の利用者のフォルダ（C:\Users\名前\、C:/Users/名前/、JSON の中の C:\\Users\\名前\\）
      .replace(/([A-Za-z]:(?:\\\\|\\|\/)(?:Users|Documents and Settings)(?:\\\\|\\|\/))[^\\/"'\n:*?<>|]+/gi, '$1<user>')
      // Mac・Linux の利用者のフォルダ
      .replace(/(\/(?:Users|home)\/)[^/"'\s]+/g, '$1<user>')
      // WSL から見た Windows の利用者のフォルダ
      .replace(/(\/mnt\/[a-z]\/Users\/)[^/"'\s]+/gi, '$1<user>')
      // メールアドレス
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '<email>')
      // キーらしいもの（各社の決まった頭・Bearer のあと・長い英数字の並び）
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '<secret>')
      .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '<secret>')
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/g, '<secret>')
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, '<secret>')
      .replace(/(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <secret>')
      .replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"']+/gi, '$1<secret>')
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<secret>')
      // 長い引用（会話の中身・ファイルの中身が入りうる）
      .replace(/"[^"\n]{25,}"/g, '"<text>"')
      .replace(/'[^'\n]{25,}'/g, "'<text>'")
      .replace(/`[^`\n]{25,}`/g, '`<text>`')
  )
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** エラーを、短い説明（1行・伏せたもの）にする */
export function describeError(error: unknown): string {
  let text: string
  if (error instanceof Error) text = `${error.name}: ${shortReact(error.message)}`
  else if (typeof error === 'string') text = error
  else {
    try {
      text = JSON.stringify(error) ?? String(error)
    } catch {
      text = String(error)
    }
  }
  return clip(maskSecrets(text.replace(/\s+/g, ' ').trim()), MAX_MESSAGE)
}

/** 配る版の React のエラー（「Minified React error #31; visit https://react.dev/errors/31?args[]=… for the full message…」）を短くする */
function shortReact(message: string): string {
  const m = /^Minified React error #(\d+); visit \S+?(?:\?(\S*))? for the full message/.exec(message)
  if (!m) return message
  let args = ''
  try {
    args = new URLSearchParams(m[2] ?? '').getAll('args[]').join(', ')
  } catch {
    args = ''
  }
  return `React error #${m[1]}${args ? ` (${args})` : ''}`
}

/**
 * React の部品の並び（componentStack）から、近いほうの部品の名前を、3つまで取り出す。
 * 配る版で短くなった名前（1〜3文字）は、役に立たないので入れない
 */
export function componentPath(componentStack: string | null | undefined): string {
  if (!componentStack) return ''
  const names: string[] = []
  for (const line of componentStack.split('\n')) {
    const m = /^\s*(?:at\s+)?([A-Z][A-Za-z0-9_$]*)/.exec(line)
    if (m && m[1].length > 3 && !names.includes(m[1])) names.push(m[1])
    if (names.length >= 3) break
  }
  return names.join(' < ')
}

/** 最後のエラーを控える（この画面の保存領域にだけ。再読み込みのあとも、報告に使えるように） */
export function recordError(error: unknown, where: string): void {
  const entry: LastError = { message: describeError(error), where: clip(maskSecrets(where), MAX_WHERE) }
  memoryLast = entry
  try {
    storage()?.setItem(LAST_ERROR_KEY, JSON.stringify(entry))
  } catch {
    // 控えられなくても、この画面のあいだは覚えている
  }
}

let memoryLast: LastError | null = null

export function lastError(): LastError | null {
  if (memoryLast) return memoryLast
  try {
    const raw = storage()?.getItem(LAST_ERROR_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<LastError>
    if (typeof v.message !== 'string' || typeof v.where !== 'string') return null
    return { message: clip(maskSecrets(v.message), MAX_MESSAGE), where: clip(maskSecrets(v.where), MAX_WHERE) }
  } catch {
    return null
  }
}

/** 画面の外で起きたエラー（受け止める所の無いもの）も、最後のエラーとして控える */
export function watchGlobalErrors(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('error', (e) => recordError(e.error ?? e.message, 'window'))
  window.addEventListener('unhandledrejection', (e) => recordError(e.reason, 'promise'))
}

export interface ReportInput {
  appVersion: string | null
  /** 入っている CLI（名前と版）。調べられなければ null */
  clis: { kind: string; version: string; registered: boolean }[] | null
  osVersion: string | null
  lastError: LastError | null
}

/** 報告用の文を組み立てる（どの欄も、伏せてから入れる） */
export function reportText(input: ReportInput): string {
  const r = t.report
  const none = r.none
  const clis =
    input.clis === null
      ? r.unknown
      : input.clis.length === 0
        ? none
        : input.clis.map((c) => `${clip(maskSecrets(c.kind), 20)} ${clip(maskSecrets(c.version), 40) || '?'}${c.registered ? '' : r.notRegistered}`).join(' / ')
  const lines = [
    r.heading,
    `${r.app}: ${input.appVersion ? clip(maskSecrets(input.appVersion), 30) : r.unknown}`,
    `${r.os}: ${input.osVersion ? clip(maskSecrets(input.osVersion), 80) : r.unknown}`,
    `${r.language}: ${language}`,
    `${r.error}: ${input.lastError ? input.lastError.message : none}`,
    `${r.where}: ${input.lastError?.where || none}`,
    `${r.clis}: ${clis}`,
  ]
  return lines.join('\n')
}

/** いまの情報を集める（CLI は、PC で調べる。時間がかかれば、待たない） */
export async function collectReport(options: { appVersion: string | null; discover?: () => Promise<{ candidates: { kind: string; version: string }[]; registered: { kind: string; version: string }[] }> }): Promise<string> {
  const timeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([p.catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))])
  const [osVersion, found] = await Promise.all([
    platform.osVersion ? timeout(platform.osVersion(), 5000) : Promise.resolve(null),
    options.discover ? timeout(options.discover(), 15000) : Promise.resolve(null),
  ])
  let clis: ReportInput['clis'] = null
  if (found) {
    const seen = new Set<string>()
    clis = []
    for (const a of found.registered) {
      if (seen.has(a.kind)) continue
      seen.add(a.kind)
      clis.push({ kind: a.kind, version: a.version, registered: true })
    }
    for (const a of found.candidates) {
      if (seen.has(a.kind)) continue
      seen.add(a.kind)
      clis.push({ kind: a.kind, version: a.version, registered: false })
    }
  }
  return reportText({ appVersion: options.appVersion, clis, osVersion, lastError: lastError() })
}
