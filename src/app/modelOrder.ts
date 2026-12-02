import type { ModelInfo } from '../engine'

// モデル選びの一覧の、並べ方（状態は持たない。計算だけ）。
//
// 並べ方の決まり：
//   1. 系列（同じ名前で、版の番号だけが違うもの。例：claude-opus の 4.7 と 4.8）ごとに、新しい版から順に、番号を付ける（最新＝0）
//      ただし、仲間の系列（claude-opus と claude-haiku のように、最初の言葉が同じもの）に、もっと新しい世代（版の最初の数字）があるときは、
//      その世代の数だけ、番号を後ろにずらす（止まっている古い系列が、いちばん上に来ないように）
//   2. その番号の小さい順に並べる。同じ番号どうしは、賢い系列を先にする（料金の高い順。料金が分からなければ、名前の言葉からの見当）
//   3. 料金の分からないモデル（埋め込み・音声など、チャットに使えないものが多い）は、いちばん後ろ
// こうすると、「いちばん賢い系列の最新版 → 次に賢い系列の最新版 → … → いちばん賢い系列の1つ前の版 → …」の順になる。
//
// 系列と版は、モデルIDの文字から読み取る（提供元ごとの決まりは、書かない）。読み取りは「だいたい合う」程度で、並べる順番にだけ使う。
// 席の「新しい版」の知らせには、使わない（そちらは、src/catalog の newerByName が、もっと厳しく名前で決める）。

export interface ParsedModelId {
  /** 系列の名前（提供元/ と :変種 を含む。版の番号・日付・「preview」などは含まない） */
  line: string
  /** 版の番号（例：4.7 → [4, 7]）。読み取れなければ、空 */
  version: number[]
  /** 日付や刻み（例：20251001）。無ければ 0 */
  stamp: number
}

/** 系列の名前には入れない言葉（同じ系列の、公開前の版に付く） */
const NOISE = new Set(['preview', 'latest', 'exp', 'experimental', 'beta'])
/** 数字のあとに付くと、版ではなく大きさを表す文字（70b・128k など） */
const SIZE_LETTERS = new Set(['b', 'k', 'm', 'x'])
const isYear = (token: string | undefined): boolean => !!token && /^(19|20)\d\d$/.test(token)
const numbers = (text: string): number[] => text.split('.').map(Number)

/** モデルIDから、系列・版・日付を読み取る */
export function parseModelId(id: string): ParsedModelId {
  const lower = id.trim().toLowerCase()
  const colon = lower.indexOf(':')
  const path = colon >= 0 ? lower.slice(0, colon) : lower
  const variant = colon >= 0 ? lower.slice(colon) : ''
  const slash = path.lastIndexOf('/')
  const tokens = path
    .slice(slash + 1)
    .split(/[-_\s]+/)
    .filter(Boolean)

  const words: string[] = []
  const version: number[] = []
  let stamp = ''
  // 版の番号は、ひと続きで読む（「3-5-sonnet」の 3 と 5）。あいだに言葉が入ったら、そこで終わり
  let lastWasVersion = false
  const open = (): boolean => version.length === 0 || lastWasVersion

  tokens.forEach((token, i) => {
    let match: RegExpExecArray | null
    if (/^\d+$/.test(token)) {
      // 日付や刻み：3桁以上、0 で始まる2桁、日付の続き、最後が「月-年」（12-2024）のときの月
      const monthBeforeYear = token.length === 2 && i + 2 === tokens.length && isYear(tokens[i + 1])
      const dateLike = token.length >= 3 || (token.length === 2 && token[0] === '0') || stamp !== '' || monthBeforeYear
      if (dateLike || !open()) stamp += token
      else {
        version.push(Number(token))
        lastWasVersion = true
        return
      }
    } else if (/^\d+(\.\d+)+$/.test(token) && open()) {
      version.push(...numbers(token))
      lastWasVersion = true
      return
    } else if ((match = /^v(\d+(?:\.\d+)*)$/.exec(token)) && open()) {
      version.push(...numbers(match[1]))
      lastWasVersion = true
      return
    } else if ((match = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(token)) && version.length === 0 && Number(match[1]) < 20 && !SIZE_LETTERS.has(match[2])) {
      // 「4o」「3n」：数字が版。うしろの文字は、系列の名前には入れない（gpt-4o は、gpt の 4 の仲間）
      version.push(...numbers(match[1]))
    } else if ((match = /^([a-z]+)(\d+(?:\.\d+)*)$/.exec(token)) && version.length === 0 && Number(match[2].split('.')[0]) < 100) {
      // 「o3」「qwen3」：前の文字が系列、数字が版
      words.push(match[1])
      version.push(...numbers(match[2]))
    } else if (!NOISE.has(token)) {
      words.push(token)
    }
    lastWasVersion = false
  })

  return { line: path.slice(0, slash + 1) + words.join('-') + variant, version, stamp: Number(stamp.slice(0, 12)) || 0 }
}

/** 仲間の系列をまとめる名前：提供元/ と、最初の言葉（claude-opus と claude-haiku は、どちらも claude） */
const groupOf = (line: string): string => {
  const slash = line.lastIndexOf('/')
  return line.slice(0, slash + 1) + line.slice(slash + 1).split(/[-:]/)[0]
}

/** 版の番号を比べる（大きいほうが新しい。[5] < [5, 1]） */
export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1)
    if (diff !== 0) return diff
  }
  return 0
}

/** 料金が分からないときの、言葉からの見当（100万トークンあたりの米ドル。並べる順番にだけ使う） */
const HIGH_WORDS = ['ultra', 'max', 'pro', 'large', 'heavy', 'plus']
const LOW_WORDS = ['mini', 'small', 'lite', 'nano', 'fast', 'flash', 'tiny', 'micro', 'instant']
function nominalPrice(line: string): number {
  const words = line.split(/[-/:]/)
  if (words.some((w) => LOW_WORDS.includes(w))) return 1
  if (words.some((w) => HIGH_WORDS.includes(w))) return 30
  return 8
}

/** そのモデルの、出力の単価（100万トークンあたり）。分からなければ undefined */
const pricePerM = (model: ModelInfo): number | undefined => {
  const price = model.completionPrice ?? model.promptPrice
  return price === undefined ? undefined : price * 1_000_000
}

/**
 * モデルの一覧を、並べる。上から順に、次の決まりで比べる：
 *   1. 料金の分からない系列は、いちばん後ろ（埋め込み・音声など、チャットに使えないものが多い）。料金が1つも分からない一覧では、この決まりは使わない
 *   2. 系列の中で、何番目に新しいか（最新＝0）。仲間に新しい世代がある系列は、その数だけ後ろ
 *   3. 料金の高い順（料金が分からなければ、名前の言葉からの見当）
 */
export function orderModels<T extends ModelInfo>(list: T[]): T[] {
  const parsed = list.map((model) => ({ model, ...parseModelId(model.id) }))
  type Row = (typeof parsed)[number]
  const newerFirst = (a: Row, b: Row): number =>
    compareVersions(b.version, a.version) ||
    // 同じ版：日付なしの名前（いつも最新を指す名前）を先に、次に、日付の新しいもの
    Number(a.stamp !== 0) - Number(b.stamp !== 0) ||
    b.stamp - a.stamp ||
    a.model.id.localeCompare(b.model.id)

  const lines = new Map<string, Row[]>()
  for (const row of parsed) lines.set(row.line, [...(lines.get(row.line) ?? []), row])

  // 仲間の系列（最初の言葉が同じ）にある、世代（版の最初の数字）
  const generations = new Map<string, Set<number>>()
  for (const row of parsed) {
    if (row.version.length === 0) continue
    const group = groupOf(row.line)
    generations.set(group, (generations.get(group) ?? new Set()).add(row.version[0]))
  }

  const anyPrice = parsed.some((row) => pricePerM(row.model) !== undefined)
  const rank = new Map<Row, number>()
  /** 系列ごとの、並べるときの鍵 */
  const keys = new Map<string, { unknown: boolean; tier: number }>()
  for (const [line, rows] of lines) {
    rows.sort(newerFirst)
    // この系列の最新版より、新しい世代が、仲間にいくつあるか（版の読めない名前は、ずらさない）
    const newest = rows[0].version[0]
    const behind = newest === undefined ? 0 : [...(generations.get(groupOf(line)) ?? [])].filter((g) => g > newest).length
    let n = -1 + behind
    let last: number[] | undefined
    for (const row of rows) {
      if (!last || compareVersions(last, row.version) !== 0) n++
      last = row.version
      rank.set(row, n)
    }
    const price = rows.map((r) => pricePerM(r.model)).find((p) => p !== undefined)
    keys.set(line, { unknown: anyPrice && price === undefined, tier: price ?? nominalPrice(line) })
  }

  return parsed
    .sort((a, b) => {
      const x = keys.get(a.line)!
      const y = keys.get(b.line)!
      return (
        Number(x.unknown) - Number(y.unknown) ||
        rank.get(a)! - rank.get(b)! ||
        y.tier - x.tier ||
        a.line.localeCompare(b.line) ||
        newerFirst(a, b)
      )
    })
    .map((row) => row.model)
}
