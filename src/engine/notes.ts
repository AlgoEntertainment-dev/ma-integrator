import { NOTE_ADD_HEADING } from './prompts'

// 作業ノート：会話ごとに1つ。マネージャーが、実行の終わり（最終報告の前）に書き直す。人も、画面で読んで直せる。
// - 決めたこと：いまの状態だけ（変わったら、書き換える）。作業者に、自動で渡るのは、ここだけ
// - 進み具合：終わったこと・残っていること・実行ごとの短いまとめ
// - 成果物の一覧：どの作業が、何を、どこに作ったか
// 人が直した行は、人の言い分が勝つ（マネージャーが書き直しても、消えない。アプリが、足し戻す）

export type NoteSection = 'decisions' | 'progress' | 'artifacts'
export const NOTE_SECTIONS: NoteSection[] = ['decisions', 'progress', 'artifacts']

export const NOTE_TITLES: Record<NoteSection, string> = {
  decisions: '決めたこと',
  progress: '進み具合',
  artifacts: '成果物の一覧',
}

export interface WorkNote {
  decisions: string
  progress: string
  artifacts: string
  /** 人が直した、各欄の行（マネージャーが書き直しても、消さない） */
  human?: Partial<Record<NoteSection, string[]>>
  /** 最後に書き直した時刻と、だれが（manager・human） */
  updatedAt?: number
  updatedBy?: 'manager' | 'human'
  /** リポジトリにも置く（既定はオフ。オンなら、仕上げで docs/maic-notes.md に置く） */
  inRepo?: boolean
}

/** ノートの長さの上限（3つの欄の合計の文字数）。超えたら、マネージャーに縮めてもらう */
export const NOTE_LIMIT = 6000

export const emptyNote = (): WorkNote => ({ decisions: '', progress: '', artifacts: '' })

export const noteLength = (note: Pick<WorkNote, NoteSection>): number => NOTE_SECTIONS.reduce((n, s) => n + note[s].length, 0)

/** ノートの全体（計画の指示に入れる形） */
export function noteText(note: WorkNote | undefined): string {
  if (!note || noteLength(note) === 0) return ''
  return NOTE_SECTIONS.filter((s) => note[s].trim())
    .map((s) => `## ${NOTE_TITLES[s]}\n${note[s].trim()}`)
    .join('\n\n')
}

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())

/**
 * 人が欄を直したときの、人の行を控える：直したあとの欄の行のうち、マネージャーが書いた前の版に無かった行。
 * 人が消した行は、マネージャーの版から消えるだけ（控えには入らない）
 */
export function humanEdit(before: WorkNote, section: NoteSection, text: string): WorkNote {
  const old = new Set(lines(before[section]).map((l) => l.trim()))
  const added = lines(text).filter((l) => !old.has(l.trim()))
  const kept = (before.human?.[section] ?? []).filter((l) => lines(text).some((x) => x.trim() === l.trim()))
  const human = { ...(before.human ?? {}), [section]: [...new Set([...kept, ...added])] }
  return { ...before, [section]: text.trim(), human, updatedAt: Date.now(), updatedBy: 'human' }
}

/**
 * マネージャーが書き直したノートを、取り込む。人が直した行が消えていたら、その欄の頭に足し戻す（人の言い分が勝つ）
 */
export function mergeManagerNote(before: WorkNote, written: Pick<WorkNote, NoteSection>, replaced: string[] = []): WorkNote {
  const out: WorkNote = { ...before, updatedAt: Date.now(), updatedBy: 'manager' }
  // 人の新しい依頼が、人の書いた決めたことを、はっきり変えたとき（0.5.5）：その行は、人の行の控えから外す（新しい人の言葉が勝つ）。
  // 黙って消さないように、進み具合に「置き換えた」と残す。決めたこと以外の欄の人の行は、外さない
  const retire = new Set(replaced.map(bare).filter(Boolean))
  const retired = (before.human?.decisions ?? []).filter((l) => retire.has(bare(l)))
  const human0: WorkNote['human'] = retired.length > 0 ? { ...before.human, decisions: (before.human?.decisions ?? []).filter((l) => !retired.includes(l)) } : before.human
  if (retired.length > 0) out.human = human0
  for (const s of NOTE_SECTIONS) {
    // 人の行は、マネージャーに「【人】」を付けて見せ、返ってきた文からは外す。
    // 人が自分で「【人】」を付けて書いた行もあるので、比べるときは、頭の「【人】」を外して比べる
    const human = new Map((human0?.[s] ?? []).map((l) => [bare(l), l] as const))
    const used = new Set<string>()
    const kept: string[] = []
    for (const line of (written[s] ?? '').trim().split('\n')) {
      const mine = line.trim() ? human.get(bare(line)) : undefined
      if (mine === undefined) {
        kept.push(line)
        continue
      }
      // 人の行と同じ行は、人の書いたとおりに戻す。2回目からは、捨てる（同じ行が2つにならないように）
      if (used.has(mine)) continue
      used.add(mine)
      kept.push(mine)
    }
    const lost = [...human.values()].filter((l) => !used.has(l))
    // 置き換えた人の行を、マネージャーがそのまま返していたら、外す
    const fresh = s === 'decisions' ? kept.filter((l) => !retire.has(bare(l))) : kept
    out[s] = [...lost, ...fresh].join('\n').trim()
  }
  if (retired.length > 0) {
    const log = retired.map((l) => `- 人が決めた「${bare(l).replace(/^[-*・]\s*/, '')}」は、新しい依頼で置き換えた`).join('\n')
    out.progress = [out.progress, log].filter((x) => x.trim()).join('\n')
  }
  return out
}

/**
 * 0.6.1（ISSUES 241）：1つの実行で、マネージャーがノートを書き直したときの、変えた行（欄ごとに、足した行・消した行）。
 * 人の行は、数えない（人の行は、捨てても残すため）
 */
export interface NoteDelta {
  added: Partial<Record<NoteSection, string[]>>
  removed: Partial<Record<NoteSection, string[]>>
}

/** 印：捨てた実行のあいだに、人が書いた行（行は残して、この印を頭に付ける） */
export const DISCARDED_RUN_MARK = '（捨てた実行のときに書いた）'

/** 人の行を、全部の欄から集める（比べる形で） */
export const humanLines = (note: WorkNote | undefined): string[] => NOTE_SECTIONS.flatMap((s) => (note?.human?.[s] ?? []).map(bare))

/** 前の版と、マネージャーが書き直した版の違い。同じ実行で前にも書いていれば、それに重ねる */
export function noteDelta(before: WorkNote | undefined, after: WorkNote, prev?: NoteDelta): NoteDelta {
  const human = new Set([...humanLines(before), ...humanLines(after)])
  const out: NoteDelta = { added: { ...(prev?.added ?? {}) }, removed: { ...(prev?.removed ?? {}) } }
  for (const s of NOTE_SECTIONS) {
    const old = lines(before?.[s] ?? '').map((l) => l.trim())
    const now = lines(after[s]).map((l) => l.trim())
    const oldSet = new Set(old)
    const nowSet = new Set(now)
    const added = now.filter((l) => !oldSet.has(l) && !human.has(bare(l)))
    const removed = old.filter((l) => !nowSet.has(l) && !human.has(bare(l)))
    // 前に足した行を、あとで消したら、足していないのと同じ。前に消した行を、あとで戻したら、消していないのと同じ
    const prevAdded = (out.added[s] ?? []).filter((l) => !removed.includes(l))
    const prevRemoved = (out.removed[s] ?? []).filter((l) => !added.includes(l))
    const a = [...new Set([...prevAdded, ...added.filter((l) => !(out.removed[s] ?? []).includes(l))])]
    const r = [...new Set([...prevRemoved, ...removed.filter((l) => !(out.added[s] ?? []).includes(l))])]
    if (a.length > 0) out.added[s] = a.slice(0, 200)
    else delete out.added[s]
    if (r.length > 0) out.removed[s] = r.slice(0, 200)
    else delete out.removed[s]
  }
  return out
}

/**
 * 実行を捨てたとき：その実行でマネージャーが足した行を外し、消した行を戻す（後の実行の作業者が、捨てた決めごとに従わないように）。
 * 人の行は残す。その実行のあいだに人が書いた行（humanAtStart に無い行）には、印を付ける
 */
export function revertRunNote(note: WorkNote, delta: NoteDelta | undefined, humanAtStart: string[] = []): WorkNote {
  const start = new Set(humanAtStart.map(bare))
  const human = new Set(humanLines(note))
  const mark = (l: string): string => (start.has(bare(l)) || l.includes(DISCARDED_RUN_MARK) ? l : `${l.replace(/^(\s*(?:[-*・•]\s*)?)/, `$1${DISCARDED_RUN_MARK}`)}`)
  const out: WorkNote = { ...note, updatedAt: Date.now() }
  const nextHuman: Partial<Record<NoteSection, string[]>> = {}
  let changed = false
  for (const s of NOTE_SECTIONS) {
    const added = new Set(delta?.added[s] ?? [])
    const kept = lines(note[s]).filter((l) => human.has(bare(l)) || !added.has(l.trim()))
    const present = new Set(kept.map((l) => l.trim()))
    const back = (delta?.removed[s] ?? []).filter((l) => !present.has(l))
    const text = [...kept.map((l) => (human.has(bare(l)) ? mark(l) : l)), ...back].join('\n').trim()
    if (text !== note[s].trim()) changed = true
    out[s] = text
    const h = note.human?.[s]
    if (h) nextHuman[s] = h.map(mark)
  }
  if (note.human) out.human = nextHuman
  return changed ? out : note
}

/** 比べるための形：前後の空白と、頭の「【人】」を外す */
const bare = (line: string): string => line.trim().replace(/^【人】\s*/, '').trim()

/** 作業者の報告から、「ノートに足すこと」の箇条書きを取り出す（無い・「なし」なら空） */
export function noteAdditions(report: string): string[] {
  const at = report.search(new RegExp(`^#{1,4}\\s*${NOTE_ADD_HEADING}\\s*$`, 'm'))
  if (at < 0) return []
  const rest = report.slice(at).split('\n').slice(1)
  const out: string[] = []
  for (const line of rest) {
    if (/^#{1,4}\s/.test(line)) break
    const item = line.replace(/^\s*(?:[-*・•]|\d+[.)．])\s*/, '').trim()
    if (item && !/^(なし|特になし|none)[。.]?$/i.test(item)) out.push(item)
  }
  return out.slice(0, 20)
}

/** 保存されていたノートを読む（知らない形は、捨てる） */
export function normalizeNote(raw: unknown): WorkNote | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v.slice(0, NOTE_LIMIT * 2) : '')
  const human: Partial<Record<NoteSection, string[]>> = {}
  const h = (r.human && typeof r.human === 'object' ? r.human : {}) as Record<string, unknown>
  for (const s of NOTE_SECTIONS) {
    const list = h[s]
    if (Array.isArray(list)) human[s] = list.filter((x): x is string => typeof x === 'string').slice(0, 100)
  }
  return {
    decisions: str(r.decisions),
    progress: str(r.progress),
    artifacts: str(r.artifacts),
    ...(Object.keys(human).length > 0 ? { human } : {}),
    ...(typeof r.updatedAt === 'number' ? { updatedAt: r.updatedAt } : {}),
    ...(r.updatedBy === 'manager' || r.updatedBy === 'human' ? { updatedBy: r.updatedBy } : {}),
    ...(r.inRepo === true ? { inRepo: true } : {}),
  }
}
