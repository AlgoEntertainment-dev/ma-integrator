import type { CustomProviderDef } from '../providers/custom'
import type { PlayPlatform } from './play'
import type { Catalog } from '../catalog'
import type { AgentCommandResult, AgentJob, AgentKind, AgentRunResult, AttachmentRef, CliSeatHost, CliStatus, CliTry, FileExcerpt, IntegrationBuild, IntegrationCheck, LargeFile, PlaceFile, Provider, SeatFile } from '../engine'
import type { CoreCommand, CoreEvent } from './protocol'
import type { McpPlatform } from './mcp'
import type { MemoryStore } from './memory'
import type { ImagePlatform } from './images'
import type { GenPlatform } from './generators'
import type { ToolSource } from './tools'
import type { MailItem } from './watch'
import type { Conversation, KeyReadiness, Settings } from './types'

// コア（実行）と画面が、動いている環境に頼むことの窓口。
// デスクトップアプリでは Tauri（Rust）が、ブラウザでの開発時とテストでは、その場の代用品が受け持つ。

/** 会話と設定の保存先 */
export interface StorageAdapter {
  load(): Promise<{ conversations: Conversation[]; settings: unknown }>
  saveConversation(conversation: Conversation): Promise<void>
  deleteConversation(id: string): Promise<void>
  saveSettings(settings: Settings): Promise<void>
  /** 名前を付けた小さなデータ（モデルを初めて見た時刻の記録など）を読み書きする */
  loadBlob(name: string): Promise<unknown>
  saveBlob(name: string, value: unknown): Promise<void>
}

/** 設定ファイル（カタログ）の出どころ。0.5.4 から、アプリに同梱した版だけ（外からは取りにいかない） */
export interface CatalogSource {
  /** アプリに同梱した版 */
  bundled: Catalog
  /** カタログを使う前に、環境に合わせて手を入れる（テスト用） */
  adapt?(catalog: Catalog): Catalog
}

/**
 * 会話ごとの作業場所（フォルダ）。git は、git のリポジトリの中か（そうでなければ、エージェントには使えない）。
 * consent は、隔離できないエージェントを、この作業場所で動かすことに同意したエージェントの種類
 */
export interface WorkspaceInfo {
  path: string
  git: boolean
  consent?: string[]
  /** Windows で、Claude Code を WSL2 の中（Linux の囲いの中）で動かすときの、Linux の名前 */
  wsl?: string | null
  /** いまのコミット（「効果を測る」で、A と B を同じところから始めるのに使う） */
  head?: string | null
  /** この作業場所で、作ったものを動かして試す（作ったものを開く）ことに、同意したか */
  play?: boolean
  /** エージェントのネット・MCP の許し方 */
  netPolicy?: NetPolicy
  /** この作業場所の秘密の名前（値は来ない）。テスト・準備・作ったものを開くときにだけ渡す */
  secrets?: string[]
  /** 0.6.0：作業場所の設定と、自分の MCP を、作業者に読ませるか（既定はオン） */
  projectConfig?: boolean
}

/** 0.6.0（E）：人が公式のアプリで直したあとの、読み直しの結果 */
export interface RereadOutcome {
  changed: boolean
  files: string[]
  additions: number
  deletions: number
  test?: AgentCommandResult
}

/** 0.6.0：作業者が読む、自分の MCP（利用者が CLI に登録したもの）の名前。名前だけで、中身は来ない */
export interface OwnMcp {
  claude: string[]
  codex: string[]
}

/** ファイルを選んで添付した結果。skipped は、添付できなかったファイルと、その理由 */
export interface PickResult {
  attached: AttachmentRef[]
  skipped: { name: string; reason: string }[]
}

/**
 * 添付と作業場所の操作。PC の画面から Rust に直接頼む（コマンドとイベントの経路は通さない）。
 * ファイルやフォルダを選ぶダイアログは、画面の窓からだけ開ける。画面に返るのは、名前・種類・大きさだけ。
 */
export interface FilesApi {
  /** この環境で、作業場所を選べるか（ブラウザでの開発時は false） */
  workspaces: boolean
  /** ファイルを選ぶダイアログを開いて、添付にする */
  pickFiles(convId: string): Promise<PickResult>
  /** 送る前に外した添付を消す */
  discard(convId: string, id: string): Promise<void>
  /** フォルダを選ぶダイアログを開いて、その会話の作業場所にする */
  pickWorkspace(convId: string): Promise<WorkspaceInfo | null>
  clearWorkspace(convId: string): Promise<void>
  /** 作業場所のファイルの一覧（git が無視しているファイルと、秘密が入りがちなファイルは出ない） */
  workspaceFiles(convId: string): Promise<string[]>
  /** 作業場所のファイルを、添付にする */
  attachFromWorkspace(convId: string, paths: string[]): Promise<PickResult>
  /**
   * サーバーにつないでいるとき：サーバーの設定にある作業場所の一覧（この中から、名前で選ぶ。場所は、選べない）。
   * これがある環境では、フォルダを選ぶダイアログの代わりに、一覧を出す
   */
  workspaceChoices?(): Promise<{ name: string; git: boolean }[]>
  chooseWorkspace?(convId: string, name: string | null): Promise<WorkspaceInfo | null>
  /** その会話の作業場所の、サーバーでの名前 */
  workspaceName?(convId: string): Promise<string | null>
}

/** 見つけた（または登録した）エージェント。program は、実行ファイルの場所 */
export interface AgentInfo {
  kind: AgentKind
  program: string
  version: string
  /** この OS で、OS の囲い（隔離）の中で動かせるか。動かせないものは、作業場所ごとの同意が要る */
  isolated: boolean
}

export type NetPolicy = 'plan' | 'always' | 'never'

/** 作業場所の、ネット・MCP の許し方（古い形の値も、読み替える） */
export const netPolicyOf = (c: Pick<WorkspaceCommands, 'network' | 'netPolicy'> | undefined): NetPolicy => c?.netPolicy ?? (c?.network ? 'always' : 'plan')

/** 作業場所ごとに、ユーザーが決める「使ってよいコマンド」 */
export interface WorkspaceCommands {
  /** 作業用のコピーを作った直後に、アプリが1回だけ動かす、準備のコマンド（依存物を入れる、など） */
  setup?: string | null
  /** エージェントが終わったあと、アプリが動かす、テストのコマンド */
  test?: string | null
  /** エージェントが使ってよいコマンド（テスト・ビルドなど） */
  allowed: string[]
  /** 古い形の「ネットワークを使わせる」（0.5.0 まで。読むだけ。オン＝いつも許す、オフ＝計画に任せる） */
  network?: boolean
  /** ネット・MCP の許し方：plan＝計画の承認で、その作業だけ許す（既定）／always＝ネットはいつも許す／never＝いつも断る（承認より強い） */
  netPolicy?: NetPolicy | null
  /** 隔離できないエージェントを、この作業場所で動かすことに同意したエージェントの種類 */
  consent?: AgentKind[]
  /** Windows で、Claude Code を WSL2 の中で動かすときの、Linux の名前（選んでいなければ、Windows でそのまま動かす） */
  wsl?: string | null
  /** この作業場所で、作ったものを動かして試す（作ったものを開く）ことに、同意した */
  play?: boolean
  /** この作業場所の秘密の名前（値は来ない。変えるのは setSecret・deleteSecret だけ） */
  secrets?: string[]
  /** 0.6.0：作業場所の設定（.claude の設定・フック・スキル・AGENTS.md など）と、自分の MCP を、作業者に読ませる（null・無しは、既定のオン） */
  projectConfig?: boolean | null
  /** 0.6.17：新しい作業用のコピーへ、元の作業場所から写すファイルのパターン（自分だけの上書き。秘密らしいファイルは写さない） */
  copy?: string[]
  /** 0.6.17：作業用のコピーを消す前に、アプリが動かす片づけの台本（自分だけの上書き） */
  cleanup?: string | null
  /** 0.6.17：人が確かめて OK した、共有の設定（.multiaichat/workspace.json）の中身の SHA-256 */
  sharedOk?: string | null
}

/** 0.6.17：巻き戻した作業（to＝戻した控え、undo＝戻す前に控えた今の状態） */
export interface RewindItem {
  runId: string
  taskId: string
  to: number
  undo: number
  /** 戻したあとの、その作業のブランチの差分の大きさ（ブランチも、その時点に戻るため。作業のカードの数を直す） */
  stat?: { files: string[]; additions: number; deletions: number }
}

/** 0.6.17：作業場所の共有の設定（.multiaichat/workspace.json。リポジトリに入れて共有できる） */
export interface SharedConfig {
  setup?: string | null
  copy?: string[]
  cleanup?: string | null
}

/** 0.6.17：共有の設定の様子 */
export interface SharedView {
  path: string
  exists: boolean
  config?: SharedConfig | null
  hash?: string | null
  /** 人が、この中身を確かめて OK したか */
  approved: boolean
  error?: string | null
}

/** 子プロセスに渡す、この PC の環境変数の1行（名前と、渡すかどうかだけ。値は来ない） */
export interface EnvName {
  name: string
  passed: boolean
  /** pass＝決まりに当たらない／allowed＝人が渡すに戻した／provider・app・session＝外せない／secret＝秘密らしい名前／personal＝個人の情報らしい名前／user＝人が渡さないにした */
  reason: 'pass' | 'allowed' | 'provider' | 'app' | 'session' | 'secret' | 'personal' | 'user'
  /** 渡すに戻せない */
  locked: boolean
  /** いまの環境にある */
  present: boolean
}

export interface EnvView {
  names: EnvName[]
  policy: { block: string[]; allow: string[] }
}

/** WSL に入っている Linux の状態（Claude Code を、その中の囲いで動かせるか） */
export interface WslStatus {
  name: string
  /** WSL の版（囲いが使えるのは 2 だけ） */
  version: number
  default: boolean
  /** 見つけた Claude Code の版（見つからなければ、無い） */
  claude?: string | null
  git: boolean
  bwrap: boolean
  socat: boolean
  /** 全部そろっていて、囲いの中で動かせる */
  ready: boolean
}

/** 道具の場所（node）。nodePath は、ユーザーが指定した場所。nodeFound は、いま実際に見つかる場所 */
export interface ToolsView {
  nodePath?: string | null
  nodeFound?: string | null
  /** Google のエージェントに、このアプリに登録した Google のキーを使わせるか */
  googleAppKey?: boolean
  /** 0.6.30：Antigravity CLI の作業者を、API キーで動かすか（既定は、契約のログイン） */
  agyApiKey?: boolean
  /** このアプリに登録したキーを渡すエージェント（OpenCode・DeepSeek Harness・Grok Build） */
  agentAppKeys?: AgentKind[]
  /** 0.6.4（A）：これより大きいファイルは、git に入れない（MB） */
  largeFileMb?: number
}

/** 取り込みの結果。ok でなければ、理由（作業中の変更が残っている／ぶつかった）と、そのファイル */
export interface IntegrateOutcome {
  ok: boolean
  reason?: string | null
  files: string[]
  /** ぶつかった作業（作業の名前） */
  task?: string | null
  /** 0.6.4（A）：大きいので git に入れず、作業場所へファイルとして写したもの */
  large?: LargeFile[]
  /** 0.6.13：取り込む前と、取り込んだあとのコミット（取り込めたときだけ。「取り消す」で戻す範囲） */
  before?: string | null
  after?: string | null
}

/** 0.6.13：取り込みの取り消しの結果。ok でなければ、理由（作業中の変更が残っている／あとの変更とぶつかった／取り込んだコミットが、いまのブランチに無い）と、そのファイル */
export interface RevertOutcome {
  ok: boolean
  reason?: string | null
  files: string[]
  /** 取り消しのコミット */
  commit?: string | null
}

/**
 * コアが使う、エージェントの窓口。起動するのは Rust 側だけで、ここから渡せるのは「どの作業を、どのエージェントで、どんな指示で」だけ
 * （コマンド行は渡せない）。作業場所は、会話ごとに PC の画面で選んだものを、Rust 側が使う。
 */
export interface AgentPlatform {
  /** 設定画面で登録してあるエージェント */
  /** 0.6.51：keyBilled＝このアプリの設定で、API キー（従量）で動かす。前の版のサーバーは返さない */
  registered(): Promise<{ kind: AgentKind; version: string; isolated: boolean; keyBilled?: boolean }[]>
  /** 登録が変わったら知らせる */
  onChanged(listener: () => void): void
  run(convId: string, job: AgentJob, onLine: (line: string) => void): Promise<AgentRunResult>
  /** その実行のエージェントを、全部止める */
  stop(runId: string): void
  /** その実行の成果を、ユーザーのいまのブランチに取り込む */
  integrate(convId: string, runId: string, taskIds: string[]): Promise<IntegrateOutcome>
  /** 0.6.13：取り込み（before から after まで）を、取り消す（取り込みの分だけを戻すコミットを足す）。無ければ、取り消せない */
  revertIntegration?(convId: string, runId: string, before: string, after: string): Promise<RevertOutcome>
  /** 0.6.0（D）：PR 用のブランチを作る・送る（送るのは、人が押したときだけ）。無ければ、PR にはできない */
  pr?: {
    prepare(convId: string, runId: string, taskIds: string[]): Promise<PrPrepared>
    push(convId: string, runId: string): Promise<void>
    /** 0.6.24：作業場所の origin の、持ち主と名前（無ければ null） */
    repo?(convId: string): Promise<{ owner: string; repo: string } | null>
  }
  /** その実行の作業用のコピーを片付ける。deleteBranches が true なら、ブランチも消す */
  cleanup(convId: string, runId: string, deleteBranches: boolean): Promise<void>
  /** 1つの作業の、作業用のコピーを片付ける。deleteBranch が true なら、ブランチも消す */
  cleanupTask(convId: string, runId: string, taskId: string, deleteBranch: boolean): Promise<void>
  /** 取っておいた差分か、エージェントの全部の出力を読む */
  view(runId: string, taskId: string, what: 'diff' | 'log'): Promise<string>
  /** 作業用のコピーの中の画像のファイルを読む（base64 と種類）。画像でないもの・大きすぎるもの・作業用のコピーの外は、断られる */
  readImage?(runId: string, taskId: string, path: string, seat?: boolean): Promise<{ base64: string; mime: string }>
  /** 0.6.10（A）：API キーのチャットの席の置き場に置いて（prepared なら、前の作業の成果物として）、置き場の成果物の一覧を返す */
  seatFiles?(convId: string, runId: string, taskId: string, files: PlaceFile[], prepared: boolean): Promise<SeatFile[]>
  /** 人が、その作業用のコピーの、書き換わった台本を確かめて、秘密を渡すことを OK した（その実行の中で、いまの中身だけ）。OK したファイルを返す */
  approveSecrets?(convId: string, runId: string, taskId: string): Promise<string[]>
  /** その作業用のコピーで、テストをもう一度動かす（秘密を渡して。まだ確かめていない台本があれば、渡さない） */
  retest?(convId: string, runId: string, taskId: string): Promise<AgentCommandResult | null>
  /** 0.6.0（E）：人が公式のアプリで直した変更を、読み直す（その作業のブランチにコミットして、差分とテストを取り直す） */
  reread?(convId: string, runId: string, taskId: string): Promise<RereadOutcome>
  /** 0.6.0（A）：1つの作業だけを止める（「今すぐ割り込む」。止めたあと、続きとして話しかけを渡す） */
  stopTask?(runId: string, taskId: string): Promise<boolean>
  /** 0.6.17：巻き戻し。その実行の、残っている作業用のコピーのファイルを、その時刻（ミリ秒）の状態に戻す。戻した作業と、戻す前の控えを返す */
  rewind?(convId: string, runIds: string[], at: number): Promise<RewindItem[]>
  /** 0.6.17：戻すのをやめる（戻す前の控えに戻す） */
  unrewind?(convId: string, items: RewindItem[]): Promise<RewindItem[] | void>
  /** 0.6.17：作業ごとの巻き戻し（その作業の作業用のコピーだけ、その控えに戻す） */
  rewindTask?(convId: string, runId: string, taskId: string, seq: number): Promise<RewindItem>
  /** 0.6.0（A）：動いている作業に、話しかけを公式の差し込みで渡す（Claude Code だけ。差し込めなければ、断られる） */
  inject?(runId: string, taskId: string, text: string): Promise<void>
  /** 仕上げ（全部の作業を、合わせるための作業用のコピーで合わせる・テスト・ぶつかりの直し）。無ければ、仕上げをしない */
  integration?: IntegrationPlatform
}

/** 仕上げの窓口（エンジンが使う形と同じ。convId だけ、アプリが足す） */
export interface IntegrationPlatform {
  build(convId: string, runId: string, taskIds: string[], files: PlaceFile[]): Promise<IntegrationBuild>
  check(convId: string, runId: string): Promise<IntegrationCheck>
  prepareFix(convId: string, runId: string, fixId: string, taskId: string): Promise<string[]>
  mergeFix(convId: string, runId: string, fixId: string): Promise<string[]>
  /** 合わせた結果に、作業ノート（docs/maic-notes.md）を置く */
  writeNote?(convId: string, runId: string, text: string): Promise<void>
}

/** 0.6.17：作業場所の中のターミナル（人のためのもの。AI には出力を見せない） */
export interface TermView {
  id: string
  convId: string
  title: string
  dir: string
  runId?: string
  taskId?: string
  shell: string
  /** 0.6.19：シェルの自分用の設定（プロファイル・.bashrc など）を読んで起動したか */
  loadProfile?: boolean
  running: boolean
  ports?: { base: number; count: number }
}

export interface TermOutput {
  text: string
  next: number
  running: boolean
  truncated: boolean
}

/** 0.6.17：ターミナルの窓口。PC の画面からだけ（スマホ・サーバーには無い） */
export interface TerminalApi {
  open(convId: string, runId?: string, taskId?: string): Promise<TermView>
  list(convId: string): Promise<TermView[]>
  read(id: string, from: number): Promise<TermOutput>
  /** 0.6.18：打った文字を、そのまま疑似端末に送る（Enter・Ctrl+C・矢印なども） */
  write(id: string, data: string): Promise<void>
  /** 0.6.18：窓の大きさ（列・行）を伝える */
  resize(id: string, cols: number, rows: number): Promise<void>
  interrupt(id: string): Promise<TermView>
  close(id: string): Promise<void>
  /** 会話に貼る文（選んだ部分か、画面に出ている最後の部分を渡す。返るのは、色などの指示を外し、秘密らしき文字を伏せたもの） */
  paste(id: string, selected?: string): Promise<string>
  /** loadProfile：シェルの自分用の設定（プロファイル・.bashrc など）を読むか（0.6.19。既定は読む） */
  shell(): Promise<{ shell: string; shells: string[]; loadProfile?: boolean }>
  setShell(shell: string): Promise<void>
  /** 0.6.19：自分用の設定を読むか。次に開くターミナルから効く */
  setLoadProfile(load: boolean): Promise<void>
  /** 開いた・閉じた（focus は、いま開いたもの。チャットの「ターミナル開いて」でも届く）。戻り値で、聞くのをやめる */
  onChanged(listener: (event: { convId?: string; focus?: string }) => void): () => void
}

/**
 * エージェントの登録と、「使ってよいコマンド」の設定。PC の画面から Rust に直接頼む（コマンドとイベントの経路は通さない）。
 * 登録できるのは、Rust 側が自分で探して見つけたものだけ。
 */
export interface AgentAdminApi {
  /** 見るだけ（登録と、決まりの変更は、エンジンのある側で行う。サーバーにつないでいるとき） */
  readOnly?: boolean
  /** PATH と、よくある置き場所から探す */
  discover(): Promise<{ candidates: AgentInfo[]; registered: AgentInfo[] }>
  register(kind: AgentKind, program: string): Promise<AgentInfo[]>
  unregister(kind: AgentKind): Promise<AgentInfo[]>
  commands(convId: string): Promise<WorkspaceCommands>
  setCommands(convId: string, commands: WorkspaceCommands): Promise<WorkspaceCommands>
  /** 0.6.17：共有の設定（.multiaichat/workspace.json）を見る・確かめて OK する・書く */
  shared?(convId: string): Promise<SharedView>
  /** 0.6.17：作業場所の中のターミナル */
  terminal?: TerminalApi
  approveShared?(convId: string, hash: string): Promise<SharedView>
  saveShared?(convId: string, config: SharedConfig): Promise<SharedView>
  /** Windows で、WSL に入っている Linux と、それぞれに足りないもの（Windows でなければ、空） */
  wslStatus?(): Promise<WslStatus[]>
  /** node の場所（見つからないときに、場所を指定できる） */
  tools?(): Promise<ToolsView>
  setNodePath?(path: string | null): Promise<ToolsView>
  /** Google のエージェントに、このアプリに登録した Google のキーを使わせるか（キーそのものは、画面に来ない） */
  setGoogleAppKey?(enabled: boolean): Promise<ToolsView>
  /** 0.6.30：Antigravity CLI の作業者を、API キーで動かすか（既定は、契約のログイン。ログインの情報は、アプリは読まない） */
  setAgyApiKey?(enabled: boolean): Promise<ToolsView>
  setAgentAppKey?(kind: AgentKind, enabled: boolean): Promise<ToolsView>
  /** 0.6.4（A）：これより大きいファイルは、git に入れない（MB） */
  setLargeLimit?(mb: number): Promise<ToolsView>
  /** 0.6.4（A）：git に入れなかった大きいファイルを、作業場所の .gitignore に足す（人がボタンを押したときだけ）。足した行を返す */
  ignoreLarge?(convId: string, paths: string[]): Promise<string[]>
  /** 登録してある CLI の、ログインの状態（ログインしているか・契約かキーか、だけ） */
  cliStatus?(kind?: AgentKind): Promise<CliStatus[]>
  /** その CLI のログインのコマンドを、新しいターミナルで開く（ログインそのものは、利用者がする） */
  cliLogin?(kind: AgentKind): Promise<void>
  /** 0.6.58：確かめるコマンドが無い CLI（GitHub Copilot CLI）が動くかを、1回だけ聞いて確かめる（契約の枠を1回使う） */
  cliTry?(kind: AgentKind): Promise<CliTry>
  /** 0.6.41：入っていない CLI を、公式の入れ方で、新しいターミナルで入れる（動かす1行は、Rust の決まった表から） */
  cliInstall?(kind: AgentKind): Promise<void>
  cliInstallLines?(): Promise<{ kind: string; command: string }[]>
  /** 作ったものを開く：作業用のコピーのフォルダを開く（Godot・Unity など、このアプリでは動かせないもの） */
  playFolder?(runId: string, taskId: string): Promise<void>
  /** 0.6.0（E）：作業用のコピーを、公式のアプリ（VS Code・Claude Code）で開く。PC の画面からだけ */
  openIn?(runId: string, taskId: string, app: 'vscode' | 'claude'): Promise<void>
  /** この作業場所の秘密を登録する（値は OS の安全な保存領域へ。返るのは名前だけ） */
  setSecret?(convId: string, name: string, value: string): Promise<WorkspaceCommands>
  deleteSecret?(convId: string, name: string): Promise<WorkspaceCommands>
  /** 子プロセスに渡す、この PC の環境変数の一覧（名前だけ） */
  envNames?(): Promise<EnvView>
  setEnvPolicy?(block: string[], allow: string[]): Promise<EnvView>
  /** 0.6.0（B）：アプリの内蔵ブラウザ（デスクトップ版の画面からだけ） */
  browser?: BrowserAdminApi
  /** 0.6.7（C）：データの大きさと、古い実行の記録を消す（デスクトップ版の画面からだけ） */
  data?: DataAdminApi
  /** 0.6.40：ほかの AI から操作する MCP（デスクトップ版の画面からだけ） */
  control?: ControlAdminApi
}

/** 0.6.40：ほかの AI から操作する MCP の様子（Rust の control::ControlView と同じ形。合言葉そのものは入らない） */
export interface ControlView {
  enabled: boolean
  port: number
  listening: boolean
  url: string
  error?: string
  tokenLast4?: string
  recent: { at: number; tool: string; ok: boolean }[]
}

export interface ControlAdminApi {
  status(): Promise<ControlView>
  set(enabled: boolean, port: number): Promise<ControlView>
  /** 写すボタンを押したときだけ。画面には出さず、クリップボードに写す */
  connectInfo(): Promise<{ url: string; token: string }>
  resetToken(): Promise<ControlView>
}

/** 0.6.7（C）：データの大きさの内訳（Rust の datasize.rs と同じ形） */
export interface DataSizeView {
  parts: { key: string; bytes: number; files: number }[]
  total: number
}

/** 0.6.7（C）：消せる（消した）古い実行の記録 */
export interface OldRecordsView {
  runs: number
  bytes: number
  files: number
  shots: number
  orphans: number
}

export interface DataAdminApi {
  size(): Promise<DataSizeView>
  oldRecords(days: number): Promise<OldRecordsView>
  deleteOldRecords(days: number): Promise<OldRecordsView>
  /** 0.6.20：前の版のデータの引き継ぎ（PC 版だけ） */
  previous?: PreviousDataApi
}

/** 0.6.20：前の版（マルチAIチャット）のデータの引き継ぎの様子（Rust の migrate::Status と同じ形） */
export interface PreviousDataView {
  migrated: boolean
  /** 引き継いだ時刻（UNIX 秒） */
  at: number
  /** 「引き継ぎました」を知らせたか */
  notified: boolean
  /** 写したキーの数 */
  keys: number
  files: number
  /** 前のデータが、まだ残っているか */
  previousExists: boolean
  previousDeleted: boolean
}

/** 0.6.20：前の版のデータ。消すかは、人が決める */
export interface PreviousDataApi {
  status(): Promise<PreviousDataView>
  /** 「引き継ぎました」を知らせた（次からは出さない） */
  seen(): Promise<PreviousDataView>
  /** 前のデータの大きさ（バイト） */
  size(): Promise<number>
  /** 前のデータ（前の置き場所のフォルダと、前の保存先のキー）を消す */
  remove(): Promise<PreviousDataView>
}

/** 0.6.0（D）：PR 用のブランチ（Rust の pr.rs と同じ形） */
export interface PrPrepared {
  ok: boolean
  branch: string
  base: string
  head: string
  owner: string
  repo: string
  conflict?: string | null
  files: string[]
}

/** 0.6.0（B）：内蔵ブラウザのタブ */
export interface BrowserTabView {
  tab: string
  owner: { kind: 'human' } | { kind: 'ai'; runId: string; taskId: string }
  url: string
  host: string
  /** 人が触ったので、AI が待っている */
  paused: boolean
  /** 人が止めた */
  stopped: boolean
  /** 人がこの内蔵ブラウザで開いたことのあるサイト（ログインしているかもしれない） */
  loggedIn: boolean
}

/** 0.6.1（A）：AI のタブからの送信で、人に聞いているもの（中身の要点は、秘密らしき値を伏せてある） */
export interface PendingSend {
  id: string
  tab: string
  runId: string
  taskId: string
  site: string
  method: string
  url: string
  /** form（ページの移動を伴う送信）・fetch・upload・websocket・beacon・other */
  kind: string
  summary: string
  at: number
  /** 0.6.3（A）：AI がファイルの欄に入れたファイル（名前と大きさ）。無ければ省く */
  files?: { name: string; size: number }[]
  /** 0.6.12（ISSUES 323）：AI の操作のあとではない送信（ページが自分で出す裏の送信）。帯では、まとめて出す */
  background?: boolean
  /** 0.6.12：この送信の前の AI の操作（「押す「生成」」など） */
  cause?: string
  /** 0.6.13：人に聞く理由（money・share・account・offplan） */
  reason?: string
}

/** 0.6.3（A）：AI のタブが落としたファイル（saved・executable・too_large・wrong_type・denied・timeout・no_files・outside_site・failed・stopped） */
export interface DownloadRecord {
  runId: string
  taskId: string
  name: string
  size: number
  from: string
  status: string
  /** 作業用のコピーの中の、保存した場所 */
  path?: string | null
  at: number
}

/** 0.6.1（A）：答えた送信（allowed・site・denied・timeout・closed） */
export interface SendRecord {
  taskId: string
  site: string
  method: string
  kind: string
  answer: string
  at: number
}

export interface BrowserView {
  enabled: boolean
  /** この版で、内蔵ブラウザを動かせるか（いまは Windows だけ） */
  available: boolean
  tabs: BrowserTabView[]
  humanSites: string[]
  pendingSends: PendingSend[]
  recentSends: SendRecord[]
  /** 0.6.3（B）：人の答えを待つ時間（秒）。帯にそのまま出す */
  sendWaitSecs?: number
  /** 0.6.3（A）：最近落としたファイル */
  downloads?: DownloadRecord[]
}

export interface BrowserAdminApi {
  status(): Promise<BrowserView>
  setEnabled(enabled: boolean): Promise<BrowserView>
  open(url: string): Promise<BrowserView>
  tab(tab: string, action: 'show' | 'stop' | 'resume' | 'close'): Promise<BrowserView>
  forget(clearData: boolean): Promise<BrowserView>
  /** 0.6.1（A）：AI のタブからの送信に答える。site：この作業の間、このサイトへの送信は許す */
  send(id: string, allow: boolean, site: boolean): Promise<BrowserView>
  /** 0.6.12（ISSUES 323）：そのタブの、ページが自分で出す裏の送信を、まとめて止める。quiet：この作業の間、これからの裏の送信も聞かずに止める */
  sendBackground(tab: string, quiet: boolean): Promise<BrowserView>
  /** 0.6.1（A）：人に聞く送信が変わったら知らせる */
  onChanged(listener: () => void): void
  /** 0.6.24：デザインモード。人のタブで、ページの部品を選ぶ（start・poll・stop） */
  pick?(tab: string, action: 'start' | 'poll' | 'stop'): Promise<PickView>
  /** 0.6.24：アプリの窓を左半分に、そのタブの窓を右半分に置く */
  tile?(tab: string): Promise<void>
}

/** 0.6.24：選んだ部品（Rust の browser/pick.rs と同じ形。どれも、ページが書いた文字で、長さは切ってある） */
export interface PickedElement {
  url: string
  title: string
  selector: string
  tag: string
  html: string
  text: string
  style: string
  size: string
}

/** 0.6.24：選ぶ様子 */
export interface PickView {
  status: 'waiting' | 'picked' | 'cancelled' | 'lost'
  element?: PickedElement
}

/** コアが動くのに必要なもの */
export interface CorePlatform {
  /** 接続先の実体。キーはこの奥（Rust 側の中継）で付くので、コアはキーを知らない */
  provider(id: string): Provider | undefined
  storage: StorageAdapter
  /** キーが使える状態か（キーそのものは返さない） */
  keyReadiness(): Promise<KeyReadiness>
  /** キーの登録・削除・本人確認があったら知らせる */
  onKeysChanged(listener: () => void): void
  catalog: CatalogSource
  /** 添付の中身を読む（テキストは文字列そのまま、画像と PDF は base64）。無ければ、添付は使えない */
  attachments?: { load(convId: string, id: string): Promise<string> }
  /** その会話の作業場所。決めるのは PC の画面（フォルダ選択のダイアログ）だけで、コアは読むだけ */
  workspace?(convId: string): Promise<WorkspaceInfo | null>
  /** 作業場所のファイルの名前の一覧（マネージャーの計画に添える）。無ければ、添えない */
  workspaceFiles?(convId: string): Promise<string[]>
  /** 計画を立てる席に渡す、ファイルの中身の要点（README・設定・入口・主なスクリプト・作業ノート。全部で約 30KB）。無ければ、名前だけ */
  workspaceExcerpts?(convId: string): Promise<FileExcerpt[]>
  /** 0.6.0：作業者が読む、自分の MCP の名前（承認の画面に出して、外せるようにする）。無ければ、出さない */
  ownMcp?(convId: string): Promise<OwnMcp>
  /** コーディングエージェントの窓口。無ければ、エージェントの席は使えない */
  agents?: AgentPlatform
  /** 「開く」（作ったものを、この PC の中だけで動かす）。デスクトップ版だけ */
  play?: PlayPlatform
  /** アプリに入っているもののほかに足す、道具の出どころ（テストで、その場で作った道具を渡すのに使う） */
  toolSources?: ToolSource[]
  /** 外のサービスとつなぐ（MCP）。つなぐのは Rust 側。無ければ、使えない */
  mcp?: McpPlatform
  /** 0.6.65：出来事で動かす。保管した受け箱から、決めた送り主のメールを読む（読むだけ。既読にしない）。デスクトップ版だけ */
  // 0.8.46：sender が空なら、送り主を問わない。limit は読む数の上限（無ければ 8）
  mail?: { list(mailboxId: string, sender: string, since: number, skip: number[], limit?: number): Promise<MailItem[]> }
  /** 記憶のメモの置き場所（PC の中）。無ければ、記憶は使えない */
  memory?: MemoryStore
  /** 画像の生成と保存。無ければ、画像は作れない */
  images?: ImagePlatform
  /** 生成の道具（音楽・3D・動画と、画像の一部の会社）。無ければ、使えない */
  gen?: GenPlatform
  /** 契約で動く席（ログインしてある CLI を、読むだけで動かす）。無ければ、使えない */
  cliSeats?: CliSeatHost
  /** 0.5.5：実行中は PC を眠らせない（OS の公式の方法。画面は消える）。id ごとに頼み、全部を戻すと、元に戻る。デスクトップ版だけ */
  power?: { hold(id: string): Promise<void>; release(id: string): Promise<void> }
  /** 0.6.40：ほかの AI から操作する MCP の道具に、答えを返す（受け口は Rust 側。デスクトップ版だけ） */
  control?: { answer(reqId: string, content: string, isError: boolean): Promise<void> }
}

/** 画面とコアをつなぐ経路 */
export interface Transport {
  send(command: CoreCommand): void
  onEvent(listener: (event: CoreEvent) => void): void
}

/** 設定画面に出す、キーの状態。キーそのものは含まず、末尾4文字だけ */
export interface KeyStatus {
  /** このアプリでキーを登録できるか（ブラウザでの開発時は false） */
  available: boolean
  /** 起動時の本人確認がまだで、キーを使えない */
  locked: boolean
  /** この OS で本人確認（Windows Hello など）が使えるか */
  authSupported: boolean
  /** 「起動時に本人確認してからキーを使う」がオンか */
  requireAuth: boolean
  /** host は、そのキーを送る先のドメイン（Rust 側の中継の許可リストにある、実際の宛先） */
  providers: Record<string, { configured: boolean; last4: string; host?: string }>
  /** 0.6.45：利用者が自分で足した接続先（名前と URL） */
  custom?: CustomProviderDef[]
}

export type KeySetResult =
  /** 疎通確認が通り、保存した */
  | { ok: true; status: KeyStatus; check: 'ok' }
  /** 提供元に届かず確認できなかったが、保存した */
  | { ok: true; status: KeyStatus; check: 'unverified'; detail: string }
  /** 保存しなかった（無効なキーなど） */
  | { ok: false; reason: string }

/**
 * キーの管理。PC の画面から Rust に直接頼む（コマンドとイベントの経路は通さない）。
 * 画面は、登録のときにユーザーが打ったキーを Rust に渡すだけで、あとからキーを読むことはできない。
 */
export interface KeyApi {
  status(): Promise<KeyStatus>
  set(providerId: string, key: string): Promise<KeySetResult>
  remove(providerId: string): Promise<KeyStatus>
  /** 0.6.45：「OpenAI 互換」の接続先を自分で足す（そのキーで、モデルの一覧を1回読んで、通ったときだけ足す）。無ければ、このつなぎ先では足せない */
  /** 0.6.46：format・auth・models（/models が無いサービスのモデルの名前）。catalog：同梱の一覧にモデルがある（/models が無くても足せる）。verified：/models で確かめられたか */
  addCustom?(input: {
    label: string
    baseUrl: string
    preset?: string
    format: 'openai' | 'anthropic'
    auth: 'bearer' | 'x-api-key' | 'api-key'
    models: string[]
    catalog: boolean
    key: string
  }): Promise<{ ok: true; status: KeyStatus; id: string; verified: boolean } | { ok: false; reason: string }>
  /** 0.6.45：自分で足した接続先を外す（そのキーも消す） */
  removeCustom?(id: string): Promise<KeyStatus>
  /** 本人確認をして、キーを使えるようにする */
  unlock(): Promise<KeyStatus>
  setRequireAuth(required: boolean): Promise<KeyStatus>
  onChanged(listener: () => void): void
  /** 各社のキー管理ページを、既定のブラウザで開く */
  openKeyPage(providerId: string): void
  /** 各社の決まったページ（残高の追加など）を、既定のブラウザで開く */
  openUrl(url: string): void
  /** 返事の中のリンクや、検索の出典を、既定のブラウザで開く（https の宛先だけ。Rust 側が確かめる） */
  openLink(url: string): void
  /** Google の「検索の候補」を、既定のブラウザで開く（Google の検索の宛先だけ。Rust 側が確かめる） */
  openSuggestion?(url: string): void
}
