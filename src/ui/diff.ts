// 差分（git diff の形）を、ファイルごと・行ごとに分ける。差分を見る部品（DiffView）が使う。
// エージェントの成果物の確認で使うので、壊れた入力でも落ちないこと（読めない行は、そのまま文脈の行として残す）。

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'meta'

export interface DiffLine {
  kind: DiffLineKind
  text: string
  /** 変える前・変えたあとの行番号（その側に無い行は undefined） */
  oldNo?: number
  newNo?: number
}

export interface DiffHunk {
  /** 「@@ -1,3 +1,4 @@ 関数名」の行 */
  header: string
  lines: DiffLine[]
}

export type DiffStatus = 'modified' | 'added' | 'deleted' | 'renamed'

export interface DiffFile {
  /** 変えたあとの場所（消したファイルは、消す前の場所） */
  path: string
  /** 名前を変えたときの、前の場所 */
  oldPath?: string
  status: DiffStatus
  /** テキストとして比べられないファイル（画像など） */
  binary: boolean
  hunks: DiffHunk[]
  additions: number
  deletions: number
}

export interface DiffStat {
  files: number
  additions: number
  deletions: number
}

const unquote = (path: string): string => (path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path)
const stripPrefix = (path: string): string => unquote(path).replace(/^[ab]\//, '')

/** git diff の出力を読む */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  let oldNo = 0
  let newNo = 0

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      // diff --git a/src/x.ts b/src/x.ts（場所に空白があるときは、b/ の前で分ける）
      const rest = line.slice('diff --git '.length)
      const split = rest.lastIndexOf(' b/')
      const path = split >= 0 ? stripPrefix(rest.slice(split + 1)) : stripPrefix(rest.split(' ').pop() ?? '')
      file = { path, status: 'modified', binary: false, hunks: [], additions: 0, deletions: 0 }
      files.push(file)
      hunk = undefined
      continue
    }
    if (!file) continue
    if (!hunk) {
      // ファイルの見出しの部分
      if (line.startsWith('new file mode')) file.status = 'added'
      else if (line.startsWith('deleted file mode')) file.status = 'deleted'
      else if (line.startsWith('rename from ')) {
        file.status = 'renamed'
        file.oldPath = unquote(line.slice('rename from '.length))
      } else if (line.startsWith('rename to ')) file.path = unquote(line.slice('rename to '.length))
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) file.binary = true
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = stripPrefix(line.slice(4).replace(/\t.*$/, ''))
      else if (line.startsWith('--- ') && line !== '--- /dev/null' && file.status === 'deleted') file.path = stripPrefix(line.slice(4).replace(/\t.*$/, ''))
    }
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (at) {
      oldNo = Number(at[1])
      newNo = Number(at[2])
      hunk = { header: line, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    if (line.startsWith('+')) {
      hunk.lines.push({ kind: 'add', text: line.slice(1), newNo: newNo++ })
      file.additions++
    } else if (line.startsWith('-')) {
      hunk.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++ })
      file.deletions++
    } else if (line.startsWith(' ')) {
      hunk.lines.push({ kind: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ })
    } else if (line.startsWith('\\')) {
      // \ No newline at end of file
      hunk.lines.push({ kind: 'meta', text: line })
    }
    // それ以外（最後の空行など）は、読み飛ばす
  }
  return files
}

export function diffStat(files: DiffFile[]): DiffStat {
  return {
    files: files.length,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  }
}
