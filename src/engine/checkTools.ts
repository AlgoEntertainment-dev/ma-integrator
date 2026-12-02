import type { ToolHost, ToolRun, ToolSpec } from './tools'
import type { ChatMessage, Seat } from './types'

// 0.5.6「動かして確かめる」を、API キーのチャットの席でも。
// ブラウザの道具は、Rust 側の中継（契約の CLI の席と同じ決まり：開けるのは、その実行で動かしたものだけ・ファイルの引数は断る・
// 画面の写しは、人に見せるために保存する）を通して呼ぶ。エンジンは、道具の定義と結果（文と画像）だけを受け取る。

/**
 * 道具の結果の画像を、その席のモデルに渡せる形（各社の公式の文書で確かめたもの。docs/design/tools.md と DECISIONS 0.5.6）：
 * - inline：道具の結果の中に入れる（Anthropic の tool_result・OpenAI Responses の function_call_output・Gemini 3 以降の functionResponse.parts）
 * - followup：道具の結果は文だけにして、すぐあとの user の発言に画像を添える（Chat Completions の形。OpenRouter・OpenAI 互換の接続先）
 * - undefined：渡せない（契約の CLI の席・エージェント・Gemini 2 まで）
 */
export type ToolImageMode = 'inline' | 'followup'

export function toolImageMode(providerId: string, modelId: string): ToolImageMode | undefined {
  if (providerId === 'anthropic' || providerId === 'openai') return 'inline'
  if (providerId === 'google') {
    // Gemini は、3 の世代から、functionResponse に画像を入れられる（2.5 までは、公式の形が無い）
    const major = /^(?:models\/)?gemini-(\d+)/i.exec(modelId)?.[1]
    return major !== undefined && Number(major) >= 3 ? 'inline' : undefined
  }
  if (providerId === 'cli' || providerId === 'agent' || providerId === 'mock') return undefined
  return 'followup'
}

/** 動かして確かめるときの、ブラウザの道具の窓口（デスクトップ版の Rust 側） */
export interface CheckToolsPlatform {
  /** 呼び出しを始める。返すのは、見せる道具の定義 */
  open(checkId: string, requestId: string, label: string): Promise<{ name: string; description: string; inputSchema: Record<string, unknown>; title?: string }[]>
  /** 道具を呼ぶ。返すのは、MCP の道具の結果（content に、文と画像） */
  call(requestId: string, name: string, input: Record<string, unknown>): Promise<{ content?: { type?: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }>
  /** 呼び出しを終える。保存した写し（「呼び出しの ID/名前」）と、呼んだ回数・断った回数 */
  close(requestId: string): Promise<{ shots: string[]; calls: number; refused: number }>
  /**
   * 0.6.9（C）：API キーのチャットの席が、ふだんの作業で、アプリの内蔵ブラウザを使う呼び出しを始める。返すのは、見せる道具の定義。
   * 決まりはエージェントと同じ（開くサイトは計画で決めたもの・送信や上げるは人に聞く・人が触ったら止まる）。呼ぶのは call、終えるのは close
   */
  seatOpen?(runId: string, taskId: string, requestId: string, external: boolean, sites: string[]): Promise<Awaited<ReturnType<CheckToolsPlatform['open']>>>
  /** 0.6.9（C）：画面の写しを縮める（長いほうの辺を 768px までの JPEG。トークンの料金を減らす）。できなければ undefined */
  shrink?(base64: string, mime: string): Promise<{ base64: string; mime: string } | undefined>
}

/** 0.6.9（C）：ふだんの作業の内蔵ブラウザで、1つの呼び出しで、写しを読む回数の上限と、縮めた写し1枚の、入力のトークンの目安 */
export const SEAT_BROWSER_CALLS = 30
export const SHOT_TOKENS = 1000
/**
 * 0.6.13（A）：内蔵ブラウザの道具の行き来1回ぶんの、入力のトークンの多めの目安。
 * 偽のサイトで 0.6.11 と同じ流れを測った平均（指示・道具の説明・いちばん新しい読んだ結果・写し1枚。約 7,000）を、多めに丸めたもの。
 * 自動のキャッシュは数えない（効けば、もっと安い）
 */
export const SEAT_ROUND_TOKENS = 8000

/** 0.6.9（C）：ふだんの道具と、内蔵ブラウザの道具を、1つの窓口にする（名前で振り分ける） */
export function combineHosts(base: ToolHost | undefined, browser: ToolHost | undefined): ToolHost | undefined {
  if (!browser) return base
  if (!base) return browser
  return {
    toolsFor: (seat) => {
      const own = browser.toolsFor(seat)
      const names = new Set(own.map((t) => t.name))
      return [...base.toolsFor(seat).filter((t) => !names.has(t.name)), ...own]
    },
    run: (seat, call, hooks) => (browser.toolsFor(seat).some((t) => t.name === call.name) ? browser.run(seat, call, hooks) : base.run(seat, call, hooks)),
    ...(base.noteFor ? { noteFor: (seat: Seat, runId: string) => base.noteFor!(seat, runId) } : {}),
    ...(base.verify ? { verify: (seat: Seat, entryId: string) => base.verify!(seat, entryId) } : {}),
  }
}

/** 1回の呼び出しで、ブラウザの道具を呼んでよい回数（契約の CLI の席に伝える目安と同じ） */
/**
 * 軽いモデルか（モデルの名前で見る：flash・lite・mini・nano・haiku・small など）。
 * 動かして確かめるレビューに選ぶと、画面のずれを見落とすことがある（ISSUES 236）。名刺と承認の画面に注意を出すためだけに使う
 */
export function isLightModel(modelId: string): boolean {
  const name = modelId.toLowerCase().replace(/^.*[/:]/, '')
  return /(^|[-_.])(flash|lite|mini|nano|haiku|small|tiny|micro)([-_.]|$)|(^|[-_.])\d{1,2}b([-_.]|$)/.test(name)
}

export const CHECK_TOOL_CALLS = 30

/** 履歴に残す画像の数（古い写しは、文に置き換える。毎回の呼び出しで、同じ写しを何度も送って、料金がかさまないように） */
export const CHECK_KEEP_IMAGES = 3

/** 0.6.13（A・ISSUES 329）：ふだんの作業（API キーの席の内蔵ブラウザ）で、履歴に残す写しの数（いちばん新しい1枚だけ） */
export const SEAT_KEEP_IMAGES = 1

/** 0.6.13（A）：ふだんの作業の写しを縮める大きさ（長いほうの辺。前は 768px） */
export const SEAT_SHOT_SIDE = 640

/** 0.6.13（A）：ページを読む道具（内蔵ブラウザの read・Chrome の take_snapshot） */
const READ_TOOL = /(^|__)(read|take_snapshot)$/
/** 0.6.13（A）：新しいほうから、この数の道具の結果は、そのまま残す（長いものも。ふだんの作業の写しも、この中のものだけ） */
const KEEP_RECENT_RESULTS = 2
/** 0.6.13（A）：いちばん新しい読んだ結果も、新しいほうから、この数の道具の結果の中にあるときだけ、全部残す（それより前は、ページが変わっている） */
const READ_WINDOW = 3
/** 0.6.13（A）：それより前の長い結果は、頭だけにする */
const OLD_LONG_CHARS = 2000
const OLD_HEAD_CHARS = 600
export const OLD_READ_NOTE = '（前に読んだページです。費用を抑えるため、部品の一覧と本文は、この履歴から省きました。いまのページは、read で読み直してください）'
export const OLD_LONG_NOTE = '（前の長い結果です。費用を抑えるため、この履歴では、ここで切りました）'
export const OLD_SHOT_NOTE = '（前の画面の写しです。費用を抑えるため、画像は、この履歴から省きました。いまの画面は、read か screenshot で確かめてください）'

/**
 * 0.6.13（A・ISSUES 329）：ブラウザの道具の行き来の履歴を短くする（毎回の呼び出しで、同じ長い結果を送り直さない）。
 * - ページを読んだ結果は、いちばん新しいもの（新しい READ_WINDOW 回の結果の中にあるとき）だけ全部残す。前のものは、URL と題名の行だけにする
 * - そのほかの長い結果は、新しい KEEP_RECENT_RESULTS 回ぶんを除いて、頭だけにする
 * - recentImages：写しを、新しい KEEP_RECENT_RESULTS 回ぶんの結果の中のものだけ残す（ふだんの作業。動かして確かめる確認は、枚数だけで残す）
 * 新しい結果が来るたびに、省く境目が後ろへ動くだけ（前に省いたものは、いつも同じ形）なので、その前の部分は、毎回同じ文になる
 * （Gemini などの、自動のキャッシュが効く）
 */
export function compactToolHistory(messages: ChatMessage[], options: { recentImages?: boolean } = {}): ChatMessage[] {
  const tools = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []))
  const recent = new Set(tools.slice(-KEEP_RECENT_RESULTS))
  const readable = new Set(tools.slice(-READ_WINDOW))
  let latestRead: [number, number] | undefined
  for (const i of tools) messages[i].toolResults?.forEach((r, j) => {
    if (READ_TOOL.test(r.name) && !r.isError) latestRead = [i, j]
  })
  if (latestRead && !readable.has(latestRead[0])) latestRead = undefined
  return messages.map((m, i) => {
    if (m.role !== 'tool' || !m.toolResults) return m
    let changed = false
    const results = m.toolResults.map((r, j) => {
      if (READ_TOOL.test(r.name) && !r.isError && !(latestRead && latestRead[0] === i && latestRead[1] === j)) {
        changed = true
        // 枠の行・URL・題名（Chrome の結果は、頭の数行）だけを残す
        return { ...r, content: `${r.content.split('\n').slice(0, 3).join('\n').slice(0, OLD_HEAD_CHARS)}\n${OLD_READ_NOTE}` }
      }
      if (!recent.has(i) && r.content.length > OLD_LONG_CHARS) {
        changed = true
        return { ...r, content: `${r.content.slice(0, OLD_HEAD_CHARS)}\n${OLD_LONG_NOTE}` }
      }
      if (options.recentImages && !recent.has(i) && r.images?.length) {
        changed = true
        const { images: _old, ...rest } = r
        return { ...rest, content: `${r.content}\n${OLD_SHOT_NOTE}` }
      }
      return r
    })
    return changed ? { ...m, toolResults: results } : m
  })
}

/** 0.6.13（A）：ブラウザの道具の行き来の履歴を、送る形にする（動かして確かめる確認：写し 3 枚／ふだんの作業：写し 1 枚。どちらも古い読んだ結果は短くする） */
export const browserHistory = (messages: ChatMessage[], keepImages: number): ChatMessage[] =>
  compactToolHistory(trimToolImages(messages, keepImages), { recentImages: keepImages === SEAT_KEEP_IMAGES })

/** 写しの名前の頭（実行の中で、作業と確認ごとに重ならない。英数字と - _ だけ） */
export function checkLabel(taskId: string, kind: 'review' | 'xreview', attempt: number): string {
  const safe = taskId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 't'
  return `${safe}-${kind}${attempt}`
}

/** Rust 側の道具の定義と呼び出しを、エンジンの道具の窓口にする */
export function checkToolHost(platform: CheckToolsPlatform, requestId: string, defs: Awaited<ReturnType<CheckToolsPlatform['open']>>, options: { shrink?: boolean } = {}): ToolHost {
  const specs: ToolSpec[] = defs
    .filter((d) => typeof d.name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(d.name))
    .map((d) => ({
      name: d.name,
      description: String(d.description ?? '').slice(0, 1500),
      inputSchema: d.inputSchema && typeof d.inputSchema === 'object' ? d.inputSchema : { type: 'object', properties: {} },
      title: (d.title ?? d.name).slice(0, 80),
      group: 'check',
    }))
  return {
    toolsFor: () => specs,
    run: async (_seat: Seat, call): Promise<ToolRun> => {
      const result = await platform.call(requestId, call.name, call.input)
      const texts: string[] = []
      const images: { mime: string; data: string }[] = []
      for (const part of result.content ?? []) {
        if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text)
        else if (part.type === 'image' && typeof part.data === 'string' && /^image\/(png|jpeg|webp)$/.test(part.mimeType ?? '')) images.push({ mime: part.mimeType!, data: part.data })
      }
      // 0.6.9（C）：ふだんの作業の写しは、縮めてから渡す（縮められなければ、そのまま）
      if (options.shrink && platform.shrink) {
        for (let i = 0; i < images.length; i++) {
          const small = await platform.shrink(images[i].data, images[i].mime).catch(() => undefined)
          if (small) images[i] = { mime: small.mime, data: small.base64 }
        }
      }
      const content = texts.join('\n').trim() || (images.length > 0 ? '(screenshot)' : '(no output)')
      const summary = images.length > 0 ? `${content.slice(0, 200)}（画面の写し ${images.length}枚）` : undefined
      return { content, ...(result.isError ? { isError: true } : {}), ...(images.length > 0 ? { images } : {}), ...(summary ? { summary } : {}) }
    },
  }
}

/** 古い道具の結果の画像を、文に置き換える（新しい keep 枚だけ残す） */
export function trimToolImages(messages: ChatMessage[], keep = CHECK_KEEP_IMAGES): ChatMessage[] {
  let left = keep
  const out = [...messages]
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]
    if (m.role !== 'tool' || !m.toolResults?.some((r) => r.images?.length)) continue
    const results = [...m.toolResults]
    for (let j = results.length - 1; j >= 0; j--) {
      const r = results[j]
      if (!r.images?.length) continue
      if (left >= r.images.length) {
        left -= r.images.length
        continue
      }
      const kept = r.images.slice(r.images.length - left)
      left = 0
      const { images: _old, ...rest } = r
      results[j] = { ...rest, content: `${r.content}\n(An older screenshot was removed from this history to save cost.)`, ...(kept.length > 0 ? { images: kept } : {}) }
    }
    out[i] = { ...m, toolResults: results }
  }
  return out
}
