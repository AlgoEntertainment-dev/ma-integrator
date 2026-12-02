import type { BenchConfig } from './config'
import type { RunSpec } from './matrix'

// サーバー版（画面なしで動かす drive）に渡す設定ファイル（TOML）を、1回の実行ごとに作る。
// - 入口（[listen]）と中継（[relay]）は、書かない（drive は、書いてあっても開かないが、そもそも書かない）
// - API キーは、書かない（サーバー版が、環境変数から読む）
// - 作業場所は、その実行のための、使い捨ての作業フォルダ1つだけ
// - エージェントは、その組み合わせの書き手だけ。API キーで動かす（費用を、正しく出すため）

/** 作業場所の名前（エンジンは、この名前で選ぶ。場所は、選べない） */
export const BENCH_WORKSPACE = 'bench'

/** TOML の文字列（JSON の文字列と、同じ書き方で足りる） */
const quoted = (text: string): string => JSON.stringify(text)

/** TOML に書く場所は、/ 区切りにする（\ は、エスケープの記号になるため） */
const slashed = (path: string): string => path.replace(/\\/g, '/')

export interface ServerTomlInput {
  spec: RunSpec
  config: BenchConfig
  /** エンジンのデータの置き場所（作業用のコピーも、ここにできる） */
  dataDir: string
  /** 使い捨ての作業フォルダ */
  checkout: string
}

export function serverToml(input: ServerTomlInput): string {
  const { spec, config } = input
  const { task, arm } = spec
  const lines = [
    '# 比較検証が、1回の実行のために作った設定ファイル（自動で作ったもの。書き換えても、次の実行で作り直される）',
    `name = ${quoted(`比較検証 ${spec.key}`)}`,
    `data_dir = ${quoted(slashed(input.dataDir))}`,
    '',
    '[agents]',
    `use = [${quoted(arm.writer)}]`,
    '# 費用を、トークン数から正しく出すために、エージェントも API キーで動かす（月額のプランのログインは、使わない）',
    'api_keys = true',
    `subagents = ${config.subagents === 'on' ? 'true' : 'false'}`,
    '',
    '[[workspace]]',
    `name = ${quoted(BENCH_WORKSPACE)}`,
    `path = ${quoted(slashed(input.checkout))}`,
    ...(task.setup ? [`setup = ${quoted(task.setup)}`] : []),
    ...(task.publicTest ? [`test = ${quoted(task.publicTest)}`] : []),
    `allowed = [${task.allowed.map(quoted).join(', ')}]`,
    `network = ${config.network ? 'true' : 'false'}`,
    // 隔離できないエージェントへの同意は、持ち主が、比較検証の設定に書いたものだけ
    `consent = [${config.consent.filter((kind) => kind === arm.writer).map(quoted).join(', ')}]`,
    '',
  ]
  return lines.join('\n')
}
