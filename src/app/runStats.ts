import type { RunRecord } from './types'

// 0.6.36：返事ごとに「何秒かかったか」「変えたファイルの数と行数」を出す。画面の材料だけ（状態は変えない）

/** かかった時間（ミリ秒）。人の操作（計画の承認など）を待っていた時間は入れない。終わっていなければ undefined */
export function runElapsedMs(run: Pick<RunRecord, 'startedAt' | 'endedAt' | 'waitedMs'>): number | undefined {
  if (run.endedAt === undefined || !Number.isFinite(run.startedAt)) return undefined
  return Math.max(0, run.endedAt - run.startedAt - (run.waitedMs ?? 0))
}

/** エージェントが変えたファイル（作業ごとの数を合わせる。同じファイルは1つと数える）。変えたものが無ければ undefined */
export function runChanges(run: Pick<RunRecord, 'board'>): { files: number; additions: number; deletions: number } | undefined {
  const agents = (run.board ?? []).map((s) => s.agent).filter((a) => !!a)
  const files = new Set(agents.flatMap((a) => a.files ?? []))
  const additions = agents.reduce((n, a) => n + (a.additions ?? 0), 0)
  const deletions = agents.reduce((n, a) => n + (a.deletions ?? 0), 0)
  if (files.size === 0 && additions === 0 && deletions === 0) return undefined
  return { files: files.size, additions, deletions }
}

/** 時間を短く：59秒まで「12秒」、1時間まで「3分12秒」、それより長ければ「1時間5分」 */
export function shortDuration(ms: number): { h: number; m: number; s: number } {
  const total = Math.round(ms / 1000)
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 }
}
