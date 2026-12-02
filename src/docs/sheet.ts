// 表：中身は CSV の文字。「=」で始まるセルは、計算式（合計などの、かんたんな計算）。
// 状態は持たない。計算だけ。式を動かすのは、ここに書いた小さな読み取り器だけ（eval などは、使わない）。

export type Rows = string[][]

export const SHEET_LIMITS = { maxRows: 2000, maxCols: 52 } as const

/**
 * CSV を、行と列に読む（"…" で囲んだセル、"" の重ね書き、セルの中の改行に対応）。
 * 式のかっこの中の , は、セルの区切りにしない（AI が、=ROUND(B2/C2,2) を、囲まずに書くことがあるため）
 */
export function parseCsv(text: string): Rows {
  const rows: Rows = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  /** 式のセルの中の、開いたままのかっこの数 */
  let depth = 0
  const src = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === ',' && depth <= 0) {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
      if (cell[0] === '=') depth += ch === '(' ? 1 : ch === ')' ? -1 : 0
    }
    if (cell === '') depth = 0
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.slice(0, SHEET_LIMITS.maxRows).map((r) => r.slice(0, SHEET_LIMITS.maxCols))
}

const quote = (cell: string): string => (/[",\n\r]/.test(cell) || /^\s|\s$/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)

export function formatCsv(rows: Rows): string {
  return rows.map((row) => row.map(quote).join(',')).join('\n') + (rows.length > 0 ? '\n' : '')
}

/** 列の数をそろえる（短い行は、空のセルで埋める） */
export function squareUp(rows: Rows): Rows {
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0)
  return rows.map((r) => (r.length === width ? r : [...r, ...Array<string>(width - r.length).fill('')]))
}

/** 列の名前（0 → A、25 → Z、26 → AA） */
export function colName(index: number): string {
  let n = index
  let name = ''
  do {
    name = String.fromCharCode(65 + (n % 26)) + name
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return name
}

function colIndex(name: string): number {
  let n = 0
  for (const ch of name.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

export const isFormula = (cell: string): boolean => cell.startsWith('=') && cell.length > 1

/** セルの文字を、数として読む（「1,200」「¥300」「12%」も読む）。数でなければ、null */
export function toNumber(text: string): number | null {
  const clean = text.trim().replace(/[,，\s]/g, '').replace(/^[¥￥$]/, '')
  if (clean === '') return null
  const percent = clean.endsWith('%')
  const n = Number(percent ? clean.slice(0, -1) : clean)
  if (!Number.isFinite(n) || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i.test(clean)) return null
  return percent ? n / 100 : n
}

export const ERROR = '#ERR'
export const CYCLE = '#CYCLE'

type Value = number | string

type Token = { kind: 'num'; value: number } | { kind: 'ref'; col: number; row: number } | { kind: 'name'; value: string } | { kind: 'op'; value: string }

function tokenize(src: string): Token[] | null {
  const out: Token[] = []
  let i = 0
  while (i < src.length) {
    const rest = src.slice(i)
    const space = /^\s+/.exec(rest)
    if (space) {
      i += space[0].length
      continue
    }
    const num = /^(\d+\.?\d*|\.\d+)/.exec(rest)
    if (num) {
      out.push({ kind: 'num', value: Number(num[0]) })
      i += num[0].length
      continue
    }
    const ref = /^\$?([A-Za-z]{1,2})\$?(\d{1,5})(?![A-Za-z0-9_(])/.exec(rest)
    if (ref) {
      out.push({ kind: 'ref', col: colIndex(ref[1]), row: Number(ref[2]) - 1 })
      i += ref[0].length
      continue
    }
    const name = /^[A-Za-z]+/.exec(rest)
    if (name) {
      out.push({ kind: 'name', value: name[0].toUpperCase() })
      i += name[0].length
      continue
    }
    if ('+-*/(),:'.includes(src[i])) {
      out.push({ kind: 'op', value: src[i] })
      i++
      continue
    }
    return null
  }
  return out
}

class Fail extends Error {}

const FUNCTIONS: Record<string, (values: number[]) => number> = {
  SUM: (v) => v.reduce((a, b) => a + b, 0),
  AVERAGE: (v) => (v.length > 0 ? v.reduce((a, b) => a + b, 0) / v.length : 0),
  AVG: (v) => (v.length > 0 ? v.reduce((a, b) => a + b, 0) / v.length : 0),
  MIN: (v) => (v.length > 0 ? Math.min(...v) : 0),
  MAX: (v) => (v.length > 0 ? Math.max(...v) : 0),
  COUNT: (v) => v.length,
}

/**
 * 表の全部のセルを、計算する。式でないセルは、そのまま。
 * 使える式：+ - * /、かっこ、セルの名前（B2）、範囲（B2:B9）、SUM・AVERAGE・MIN・MAX・COUNT・ROUND。
 * 計算できない式は #ERR、自分を参照して回る式は #CYCLE
 */
export function evaluate(rows: Rows): Value[][] {
  const cache = new Map<string, Value>()
  const visiting = new Set<string>()

  const cellValue = (r: number, c: number): Value => {
    const raw = rows[r]?.[c] ?? ''
    if (!isFormula(raw)) return raw
    const key = `${r},${c}`
    const known = cache.get(key)
    if (known !== undefined) return known
    if (visiting.has(key)) return CYCLE
    visiting.add(key)
    let value: Value
    try {
      value = round(run(raw.slice(1)))
    } catch (err) {
      value = err instanceof Fail && err.message === CYCLE ? CYCLE : ERROR
    }
    visiting.delete(key)
    cache.set(key, value)
    return value
  }

  /** 式の中で、セルを数として読む（空は 0。文字は、計算できない） */
  const numberAt = (r: number, c: number): number => {
    const v = cellValue(r, c)
    if (typeof v === 'number') return v
    if (v === CYCLE) throw new Fail(CYCLE)
    if (v === ERROR) throw new Fail(ERROR)
    if (v.trim() === '') return 0
    const n = toNumber(v)
    if (n === null) throw new Fail(ERROR)
    return n
  }

  /** 範囲の中の、数のセルだけ（文字と、空のセルは、数えない） */
  const rangeNumbers = (a: { col: number; row: number }, b: { col: number; row: number }): number[] => {
    const out: number[] = []
    for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
      for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
        const v = cellValue(r, c)
        if (v === CYCLE) throw new Fail(CYCLE)
        if (v === ERROR) throw new Fail(ERROR)
        const n = typeof v === 'number' ? v : toNumber(v)
        if (n !== null) out.push(n)
      }
    }
    return out
  }

  function run(src: string): number {
    const tokens = tokenize(src)
    if (!tokens) throw new Fail(ERROR)
    let at = 0
    const peekOp = (value: string): boolean => {
      const tk = tokens[at]
      return tk?.kind === 'op' && tk.value === value
    }
    const eat = (value: string): void => {
      if (!peekOp(value)) throw new Fail(ERROR)
      at++
    }
    const expr = (): number => {
      let left = term()
      while (peekOp('+') || peekOp('-')) {
        const op = (tokens[at++] as { value: string }).value
        const right = term()
        left = op === '+' ? left + right : left - right
      }
      return left
    }
    const term = (): number => {
      let left = factor()
      while (peekOp('*') || peekOp('/')) {
        const op = (tokens[at++] as { value: string }).value
        const right = factor()
        if (op === '/' && right === 0) throw new Fail(ERROR)
        left = op === '*' ? left * right : left / right
      }
      return left
    }
    /** 関数の引数：範囲（B2:B9）は、その中の数。そのほかは、式1つ */
    const args = (): number[][] => {
      const out: number[][] = []
      if (peekOp(')')) return out
      for (;;) {
        const first = tokens[at]
        const colon = tokens[at + 1]
        const second = tokens[at + 2]
        if (first?.kind === 'ref' && colon?.kind === 'op' && colon.value === ':' && second?.kind === 'ref') {
          at += 3
          out.push(rangeNumbers(first, second))
        } else out.push([expr()])
        if (!peekOp(',')) break
        at++
      }
      return out
    }
    const factor = (): number => {
      const tk = tokens[at]
      if (!tk) throw new Fail(ERROR)
      if (tk.kind === 'num') {
        at++
        return tk.value
      }
      if (tk.kind === 'ref') {
        at++
        return numberAt(tk.row, tk.col)
      }
      if (tk.kind === 'name') {
        at++
        eat('(')
        const list = args()
        eat(')')
        if (tk.value === 'ROUND') {
          const digits = list[1]?.[0] ?? 0
          const scale = 10 ** Math.max(0, Math.min(10, Math.round(digits)))
          if (list[0]?.length !== 1) throw new Fail(ERROR)
          return Math.round(list[0][0] * scale) / scale
        }
        const fn = FUNCTIONS[tk.value]
        if (!fn) throw new Fail(ERROR)
        return fn(list.flat())
      }
      if (tk.value === '(') {
        at++
        const v = expr()
        eat(')')
        return v
      }
      if (tk.value === '-') {
        at++
        return -factor()
      }
      if (tk.value === '+') {
        at++
        return factor()
      }
      throw new Fail(ERROR)
    }
    const value = expr()
    if (at !== tokens.length || !Number.isFinite(value)) throw new Fail(ERROR)
    return value
  }

  return rows.map((row, r) => row.map((_, c) => cellValue(r, c)))
}

/** 計算の小さな誤差（0.1+0.2 など）を、見えないようにする */
const round = (n: number): number => Math.round(n * 1e10) / 1e10

/** 計算した値を、画面に出す文字にする */
export const showValue = (value: Value): string => (typeof value === 'number' ? String(value) : value)

/** 式の中の、自分と同じ行のセルの名前（B2 の 2）を、新しい行の番号に直す */
function moveFormula(cell: string, fromRow: number, toRow: number): string {
  if (!isFormula(cell) || fromRow === toRow) return cell
  return cell.replace(/(\$?[A-Za-z]{1,2}\$?)(\d{1,5})(?![A-Za-z0-9_(])/g, (whole, col: string, row: string) => (Number(row) - 1 === fromRow ? `${col}${toRow + 1}` : whole))
}

/** 行の中に、範囲を使う式（合計など）があるか */
const isTotalRow = (row: string[]): boolean => row.some((cell) => isFormula(cell) && /[A-Za-z]{1,2}\d+\s*:\s*[A-Za-z]{1,2}\d+/.test(cell))

/**
 * 並べ替える。1行目（見出し）と、いちばん下の合計の行（範囲を使う式がある行）は、動かさない。
 * 数は数どうしで比べ、文字より先に並べる。空のセルは、いつも最後
 */
export function sortRows(rows: Rows, col: number, direction: 'asc' | 'desc', headerRows = 1): Rows {
  const values = evaluate(rows)
  let end = rows.length
  while (end > headerRows && isTotalRow(rows[end - 1])) end--
  const body = rows.slice(headerRows, end).map((row, i) => ({ row, from: headerRows + i, value: values[headerRows + i]?.[col] ?? '' }))
  const rank = (v: Value): number => (typeof v === 'number' || toNumber(String(v)) !== null ? 0 : String(v).trim() === '' ? 2 : 1)
  const sign = direction === 'asc' ? 1 : -1
  const sorted = [...body].sort((a, b) => {
    const ra = rank(a.value)
    const rb = rank(b.value)
    if (ra === 2 || rb === 2) return ra - rb || a.from - b.from
    if (ra !== rb) return ra - rb
    if (ra === 0) {
      const na = typeof a.value === 'number' ? a.value : toNumber(String(a.value))!
      const nb = typeof b.value === 'number' ? b.value : toNumber(String(b.value))!
      return sign * (na - nb) || a.from - b.from
    }
    return sign * String(a.value).localeCompare(String(b.value), 'ja') || a.from - b.from
  })
  return [...rows.slice(0, headerRows), ...sorted.map((x, i) => x.row.map((cell) => moveFormula(cell, x.from, headerRows + i))), ...rows.slice(end)]
}

/** いちばん下に、合計の行を足す（数が入っている列に、=SUM(…) を入れる）。データの行が無ければ、足さない */
export function addTotalRow(rows: Rows, label: string, headerRows = 1): Rows {
  const square = squareUp(rows)
  if (square.length <= headerRows) return square
  const width = square[0].length
  const last = square.length
  const total = Array.from({ length: width }, (_, c) => {
    const numeric = square.slice(headerRows).some((row) => (isFormula(row[c]) ? true : toNumber(row[c]) !== null))
    return numeric ? `=SUM(${colName(c)}${headerRows + 1}:${colName(c)}${last})` : ''
  })
  if (total.every((cell) => cell === '')) return square
  const at = total.findIndex((cell) => cell === '')
  if (at >= 0) total[at] = label
  return [...square, total]
}
