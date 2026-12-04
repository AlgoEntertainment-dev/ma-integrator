import { ALL_DAYS, cleanTimes, everyHours } from './schedule'

// 0.6.65：入力欄の文から、決まった時間の予定を読み取る（「毎朝9時に CI を見て」「平日の18時に…」「every day at 9am …」）。
// 読み取れたら、入力欄の上に「決まった時間にできそうです」と出し、押すと、予定の画面を、中身を入れた状態で開く（決めるのは人）。
// 取り違えを減らすため、くり返しの言葉（毎日・毎朝・平日・毎週…・N時間ごと・every …）が無ければ、読まない。

export interface ScheduleDraft {
  times: string[]
  days: number[]
  /** 送る依頼（予定の言葉を外したもの） */
  text: string
}

const WEEK_JA = '日月火水木金土'
const WEEK_EN = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const pad = (n: number): string => String(n).padStart(2, '0')
const hhmm = (h: number, m: number): string | undefined => (h >= 0 && h <= 23 && m >= 0 && m <= 59 ? `${pad(h)}:${pad(m)}` : undefined)

/** 時刻の言葉（日本語）。「午後3時」「夜9時半」「9:30」「21時15分」 */
const TIME_JA = /(午前|午後|朝|昼|夕方|夕|夜|晩)?\s*(\d{1,2})\s*(?:時(?!間)\s*(?:(半)|(\d{1,2})\s*分)?|[:：](\d{2}))/g
/** くり返しの言葉（日本語） */
const REPEAT_JA = /毎日|毎朝|毎昼|毎夕|毎晩|毎夜|平日|土日|週末|毎週\s*[日月火水木金土](?:\s*曜日?)?(?:\s*[と・、,]\s*[日月火水木金土](?:\s*曜日?)?)*|\d{1,2}\s*時間\s*(?:ごと|おき|毎)/g

function parseJa(raw: string): { times: string[]; days: number[]; spans: [number, number][] } | undefined {
  const repeats = [...raw.matchAll(REPEAT_JA)]
  if (repeats.length === 0) return undefined
  const spans: [number, number][] = repeats.map((m) => [m.index!, m.index! + m[0].length])
  let days: number[] | undefined
  let fallback: string | undefined
  let every: number | undefined
  for (const m of repeats) {
    const w = m[0]
    if (/^毎(日|朝|昼|夕|晩|夜)/.test(w)) days = ALL_DAYS
    if (w === '毎朝') fallback = '08:00'
    else if (w === '毎昼') fallback = '12:00'
    else if (w === '毎夕') fallback = '18:00'
    else if (w === '毎晩' || w === '毎夜') fallback = '21:00'
    else if (w === '平日') days = [1, 2, 3, 4, 5]
    else if (w === '土日' || w === '週末') days = [0, 6]
    else if (w.startsWith('毎週')) days = [...new Set([...w.slice(2)].map((c) => WEEK_JA.indexOf(c)).filter((d) => d >= 0))].sort()
    else if (/時間/.test(w)) every = Number(w.match(/\d+/)![0])
  }
  const times: string[] = []
  for (const m of raw.matchAll(TIME_JA)) {
    const [, part, h0, half, min, colon] = m
    let h = Number(h0)
    const minute = colon !== undefined ? Number(colon) : half ? 30 : min !== undefined ? Number(min) : 0
    if (part && /午後|夕|夜|晩/.test(part) && h < 12) h += 12
    if (part === '昼' && h < 6) h += 12
    const time = hhmm(h, minute)
    if (!time) continue
    times.push(time)
    spans.push([m.index!, m.index! + m[0].length])
  }
  if (every !== undefined) return { times: everyHours(times[0] ?? '00:00', every), days: days ?? ALL_DAYS, spans }
  const chosen = times.length > 0 ? times : fallback ? [fallback] : []
  if (chosen.length === 0 || !days || days.length === 0) return undefined
  return { times: chosen, days, spans }
}

const TIME_EN = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi
const REPEAT_EN = /\bevery\s+(?:(\d{1,2})\s+hours?|day|morning|noon|evening|night|weekday|weekend|(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?:\s*(?:and|,)\s*(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))*)\b|\b(?:daily|on weekdays)\b/gi

function parseEn(raw: string): { times: string[]; days: number[]; spans: [number, number][] } | undefined {
  const repeats = [...raw.matchAll(REPEAT_EN)]
  if (repeats.length === 0) return undefined
  const spans: [number, number][] = repeats.map((m) => [m.index!, m.index! + m[0].length])
  let days: number[] | undefined
  let fallback: string | undefined
  let every: number | undefined
  for (const m of repeats) {
    const w = m[0].toLowerCase()
    if (m[1]) every = Number(m[1])
    else if (/day$|daily|morning|noon|evening|night/.test(w) && !/weekday|sunday|monday|tuesday|wednesday|thursday|friday|saturday/.test(w)) days = ALL_DAYS
    if (/weekday/.test(w)) days = [1, 2, 3, 4, 5]
    else if (/weekend/.test(w)) days = [0, 6]
    else if (WEEK_EN.some((d) => w.includes(d))) days = WEEK_EN.map((d, i) => (w.includes(d) ? i : -1)).filter((d) => d >= 0)
    if (/morning/.test(w)) fallback = '08:00'
    else if (/noon/.test(w)) fallback = '12:00'
    else if (/evening/.test(w)) fallback = '18:00'
    else if (/night/.test(w)) fallback = '21:00'
  }
  const times: string[] = []
  for (const m of raw.matchAll(TIME_EN)) {
    let h = Number(m[1])
    const ap = m[3]?.toLowerCase()
    if (ap === 'pm' && h < 12) h += 12
    if (ap === 'am' && h === 12) h = 0
    const time = hhmm(h, m[2] !== undefined ? Number(m[2]) : 0)
    if (!time) continue
    times.push(time)
    spans.push([m.index!, m.index! + m[0].length])
  }
  if (every !== undefined) return { times: everyHours(times[0] ?? '00:00', every), days: days ?? ALL_DAYS, spans }
  const chosen = times.length > 0 ? times : fallback ? [fallback] : []
  if (chosen.length === 0 || !days || days.length === 0) return undefined
  return { times: chosen, days, spans }
}

/** 予定の言葉を外した、送る依頼（つなぎの言葉「に」「の」「、」も外す） */
function stripSpans(raw: string, spans: [number, number][]): string {
  const sorted = [...spans].sort((a, b) => b[0] - a[0])
  let s = raw
  for (const [a, b] of sorted) s = s.slice(0, a) + '\u0000' + s.slice(b)
  return s
    .replace(/\u0000(?:\s*(?:の|に|は|、|,|と|・))*/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/^[\s、,。]+|[\s、,]+$/g, '')
    .trim()
}

export function parseScheduleText(raw: string): ScheduleDraft | undefined {
  if (!raw.trim() || raw.length > 4000) return undefined
  const found = parseJa(raw) ?? parseEn(raw)
  if (!found) return undefined
  const times = cleanTimes(found.times)
  const text = stripSpans(raw, found.spans)
  if (times.length === 0 || !text) return undefined
  return { times, days: found.days, text }
}
