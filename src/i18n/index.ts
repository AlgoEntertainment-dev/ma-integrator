import { ja, type Messages } from './ja'

// 画面の言葉（日本語・英語）。
// - どちらを使うかは、その画面（PC の窓・スマホ）ごとに、ブラウザの保存領域に控える。控えが無ければ、OS の言葉が日本語なら日本語、ほかは英語
// - 切り替えると、その画面を開き直す（言葉は、起動のときに1回だけ決める。途中では、変えない）
// - 保存領域が無い環境（テスト、サーバー版のエンジン）では、日本語

export type Language = 'ja' | 'en'
export const LANGUAGES: { id: Language; label: string }[] = [
  { id: 'ja', label: '日本語' },
  { id: 'en', label: 'English' },
]

const STORAGE_KEY = 'maic.language'

/** 言葉を決める：控えてあるもの → OS の言葉 → 日本語 */
export function detectLanguage(storage: Pick<Storage, 'getItem'> | undefined, osLanguage: string | undefined): Language {
  if (!storage) return 'ja'
  try {
    const saved = storage.getItem(STORAGE_KEY)
    if (saved === 'ja' || saved === 'en') return saved
  } catch {
    // 保存領域が読めなければ、OS の言葉で決める
  }
  return !osLanguage || osLanguage.toLowerCase().startsWith('ja') ? 'ja' : 'en'
}

const browserStorage = (): Storage | undefined => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** いまの言葉（起動のときに決めたもの） */
export const language: Language = detectLanguage(browserStorage(), typeof navigator === 'undefined' ? undefined : navigator.language)

/** その言葉の文言。英語は、使うときだけ読む（0.6.1（D）：起動のときに読む量を減らす） */
export const messagesFor = async (lang: Language): Promise<Messages> => (lang === 'en' ? (await import('./en')).en : ja)

/**
 * いまの言葉の文言。起動のときは日本語で、英語の画面では loadLanguage() が済むと英語に替わる。
 * 画面は、loadLanguage() のあとで読む（モジュールの読み込みのときに t を写し取る部品があるため）
 */
export let t: Messages = ja

/** 起動のときに1回：いまの言葉の文言を読む（日本語なら、何もしない） */
export async function loadLanguage(): Promise<void> {
  if (language !== 'ja') t = await messagesFor(language)
}

/**
 * 0.6.2（D・ISSUES 256）：データの中の名前（接続先の「OpenAI（直接）」など）を、英語の画面では、英語の句読点にする。
 * 日本語の画面では、そのまま返す
 */
export function localLabel(label: string): string {
  if (language === 'ja') return label
  return label
    .replace(/（直接）/g, ' (direct)')
    .replace(/\s*（/g, ' (')
    .replace(/）/g, ')')
    .replace(/：\s*/g, ': ')
    .replace(/、\s*/g, ', ')
    .replace(/・/g, ' / ')
}

/** 言葉を切り替える：控えて、その画面を開き直す */
export function setLanguage(lang: Language): void {
  if (lang === language) return
  try {
    browserStorage()?.setItem(STORAGE_KEY, lang)
  } catch {
    return
  }
  if (typeof location !== 'undefined') location.reload()
}

export type { Messages }
