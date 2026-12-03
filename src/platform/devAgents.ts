import { netPolicyOf, type AgentAdminApi, type AgentInfo, type AgentPlatform, type EnvName, type FilesApi, type SharedConfig, type WorkspaceCommands, type WorkspaceInfo } from '../app/platform'
import { createFakeAgentRunner, type AgentKind, type FakeAgentOptions } from '../engine'

// 疑似エージェントを使う、エージェントの窓口の代用品（テストと、ブラウザでの開発用）。本物のエージェントは呼ばない。
// 見つける・登録する・同意する・動かす・止める・取り込む・片付ける、を、メモリの中だけで真似る。

/** Rust 側と同じ決まり：記号を含むコマンドは、登録できない */
const validCommand = (command: string): boolean =>
  command.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9 _\-./:=@,]*$/.test(command) && !command.split(' ').includes('..')

export interface DevAgentsOptions extends FakeAgentOptions {
  /** 見つかるエージェント（省くと、Claude Code と Codex CLI の疑似。Claude Code は「隔離できない」扱いにして、同意の流れを試せるようにする） */
  candidates?: AgentInfo[]
  /** 最初から登録してあるエージェント */
  registered?: AgentKind[]
  /** 取り込みの結果を決める（省くと、うまくいく） */
  integrate?(runId: string, taskIds: string[]): { ok: boolean; reason?: string; files: string[]; task?: string }
  /** 0.6.13：取り込みの取り消しの結果を決める（省くと、うまくいく） */
  revert?(runId: string, before: string, after: string): { ok: boolean; reason?: string; files: string[]; commit?: string }
}

export interface DevAgents {
  platform: AgentPlatform
  admin: AgentAdminApi
  /** コアに渡す、作業場所の読み取り */
  workspace(convId: string): Promise<WorkspaceInfo | null>
  /** 画面に渡す、作業場所の選び方（見本の場所を選んだことにする） */
  files: Pick<FilesApi, 'workspaces' | 'pickWorkspace' | 'clearWorkspace'>
  /** テスト用：作業場所を決める */
  setWorkspace(convId: string, info: { path: string; git: boolean } | null): void
  /** テスト用：片付けの記録（「実行ID」か「実行ID/作業の名前」と、ブランチも消したか） */
  cleanups: { target: string; deleteBranches: boolean }[]
  /** テスト用：取り込みの記録 */
  integrations: { runId: string; taskIds: string[] }[]
  /** テスト用：取り込みの取り消しの記録（0.6.13） */
  reverts: { runId: string; before: string; after: string }[]
  /** テスト用：人が公式のアプリで直したものの読み直し（「実行ID/作業の名前」。0.6.0） */
  rereads: string[]
  runner: ReturnType<typeof createFakeAgentRunner>
}

const DEFAULT_CANDIDATES: AgentInfo[] = [
  { kind: 'claude', program: 'C:\\dev\\fake\\claude.exe', version: '疑似 2.1.0', isolated: false },
  { kind: 'codex', program: 'C:\\dev\\fake\\codex.exe', version: '疑似 0.144.0', isolated: true },
  { kind: 'antigravity', program: 'C:\\dev\\fake\\agy.exe', version: '疑似 1.5.9', isolated: false },
  // 0.6.33：席にだけ使う CLI（画面の確かめ用）
  { kind: 'copilot', program: 'C:\\dev\\fake\\copilot.exe', version: '疑似 1.0.0', isolated: false },
  { kind: 'kiro', program: 'C:\\dev\\fake\\kiro-cli.exe', version: '疑似 2.0.0', isolated: false },
]

export function devAgents(options: DevAgentsOptions = {}): DevAgents {
  const candidates = options.candidates ?? DEFAULT_CANDIDATES
  let registered: AgentInfo[] = candidates.filter((c) => options.registered?.includes(c.kind))
  const listeners: (() => void)[] = []
  const changed = (): void => listeners.forEach((l) => l())
  const workspaces = new Map<string, { path: string; git: boolean }>()
  const commands = new Map<string, WorkspaceCommands>()
  const sharedConfigs = new Map<string, SharedConfig>()
  const logs = new Map<string, string[]>()
  const diffs = new Map<string, string>()
  const runner = createFakeAgentRunner({
    delayMs: options.delayMs ?? 1500,
    respond:
      options.respond ??
      ((job) => ({
        // 差し戻しの続きでは、開発用のモックのマネージャーが合格にする印を付ける
        text: `${job.taskId} の作業を終えました。ファイルを1つ書き、テストが通ることを確かめました。${job.prompt.startsWith('# 差し戻し') ? '\n（差し戻しを受けて修正済み）' : ''}`,
        files: { [`src/${job.taskId}.ts`]: `// ${job.taskId}\nexport const ${job.taskId} = () => 'done'\n` },
        costUsd: 0.02,
        testPassed: true,
      })),
  })
  const signedIn = new Set<AgentKind>()
  let nodePath: string | null = null
  let googleAppKey = false
  let agyApiKey = false
  let agentAppKeys: AgentKind[] = []
  // 開発用の見本：子プロセスに渡す環境変数の一覧（名前だけ）
  let envPolicy: { block: string[]; allow: string[] } = { block: [], allow: [] }
  const envRows = (): EnvName[] => {
    const has = (list: string[], name: string): boolean => list.some((n) => n.toUpperCase() === name.toUpperCase())
    const base: { name: string; reason: EnvName['reason']; locked: boolean }[] = [
      { name: 'PATH', reason: 'pass', locked: false },
      { name: 'HTTP_PROXY', reason: 'pass', locked: false },
      { name: 'GITHUB_TOKEN', reason: 'secret', locked: false },
      { name: 'GIT_AUTHOR_EMAIL', reason: 'personal', locked: false },
      { name: 'OPENAI_API_KEY', reason: 'provider', locked: true },
    ]
    const rows = base.map((row): EnvName => {
      if (row.locked) return { ...row, passed: false, present: true }
      if (has(envPolicy.block, row.name)) return { name: row.name, reason: 'user', passed: false, locked: false, present: true }
      if (row.reason !== 'pass' && has(envPolicy.allow, row.name)) return { name: row.name, reason: 'allowed', passed: true, locked: false, present: true }
      return { ...row, passed: row.reason === 'pass', present: true }
    })
    for (const name of envPolicy.block) if (!base.some((b) => b.name.toUpperCase() === name.toUpperCase())) rows.push({ name, reason: 'user', passed: false, locked: false, present: false })
    return rows
  }
  const commandsOf = (convId: string): WorkspaceCommands => commands.get(workspaces.get(convId)?.path ?? '') ?? { allowed: [] }
  const info = (convId: string): WorkspaceInfo | null => {
    const workspace = workspaces.get(convId)
    const secrets = commandsOf(convId).secrets ?? []
    return workspace
      ? { ...workspace, consent: commandsOf(convId).consent ?? [], wsl: commandsOf(convId).wsl ?? null, head: 'a'.repeat(40), ...(commandsOf(convId).play ? { play: true } : {}), ...(secrets.length > 0 ? { secrets } : {}) }
      : null
  }

  const dev: DevAgents = {
    runner,
    cleanups: [],
    integrations: [],
    reverts: [],
    rereads: [],
    setWorkspace(convId, workspace) {
      if (workspace) workspaces.set(convId, workspace)
      else workspaces.delete(convId)
    },
    workspace: async (convId) => info(convId),
    files: {
      workspaces: true,
      pickWorkspace: async (convId) => {
        workspaces.set(convId, { path: 'C:\\dev\\sample-repo（開発用の見本）', git: true })
        return info(convId)
      },
      clearWorkspace: async (convId) => {
        workspaces.delete(convId)
      },
    },
    platform: {
      // 0.6.51：Rust の key_billed と同じ決まり（開発用の見本）
      registered: async () =>
        registered.map(({ kind, version, isolated }) => ({
          kind,
          version,
          isolated,
          keyBilled: kind === 'gemini' || kind === 'deepseek' || (kind === 'antigravity' && agyApiKey) || ((kind === 'opencode' || kind === 'grok') && agentAppKeys.includes(kind)),
        })),
      onChanged: (listener) => {
        listeners.push(listener)
      },
      async run(convId, job, onLine) {
        // Rust 側と同じ順で確かめる：作業場所 → 登録 → 隔離できないエージェントへの同意
        const workspace = workspaces.get(convId)
        if (!workspace) throw new Error('no_workspace')
        if (!workspace.git) throw new Error('workspace_not_git')
        const agent = registered.find((a) => a.kind === job.agent)
        if (!agent) throw new Error('agent_not_registered')
        const inWsl = job.agent === 'claude' && !!commandsOf(convId).wsl
        if (!agent.isolated && !inWsl && !commandsOf(convId).consent?.includes(job.agent)) throw new Error('agent_needs_consent')
        const key = `${job.runId}/${job.taskId}`
        const lines = logs.get(key) ?? []
        logs.set(key, lines)
        const result = await runner.run(job, (line) => {
          lines.push(line)
          onLine(line)
        })
        diffs.set(key, result.diff.diff)
        return result
      },
      stop: (runId) => runner.stop(runId),
      stopTask: async (runId, taskId) => runner.stopTask(runId, taskId),
      inject: async (runId, taskId, text) => runner.inject(runId, taskId, text),
      async integrate(_convId, runId, taskIds) {
        dev.integrations.push({ runId, taskIds: [...taskIds] })
        // 取り込めたときは、取り込む前と後のコミット（見本の値）を返す
        const outcome = options.integrate?.(runId, taskIds) ?? { ok: true, files: [] }
        return outcome.ok ? { before: 'b'.repeat(40), after: 'c'.repeat(40), ...outcome } : outcome
      },
      async revertIntegration(_convId, runId, before, after) {
        dev.reverts.push({ runId, before, after })
        return options.revert?.(runId, before, after) ?? { ok: true, files: [], commit: 'd'.repeat(40) }
      },
      async cleanup(_convId, runId, deleteBranches) {
        dev.cleanups.push({ target: runId, deleteBranches })
      },
      async cleanupTask(_convId, runId, taskId, deleteBranch) {
        dev.cleanups.push({ target: `${runId}/${taskId}`, deleteBranches: deleteBranch })
      },
      // 0.6.0（E）：人が公式のアプリで直したことにする（human.txt を足した）
      async reread(_convId, runId, taskId) {
        dev.rereads.push(`${runId}/${taskId}`)
        return { changed: true, files: ['human.txt'], additions: 1, deletions: 0, test: { command: 'npm test', passed: true, exitCode: 0, timedOut: false, output: 'ok' } }
      },
      view: async (runId, taskId, what) => (what === 'diff' ? (diffs.get(`${runId}/${taskId}`) ?? '') : (logs.get(`${runId}/${taskId}`) ?? []).join('\n')),
    },
    admin: {
      discover: async () => ({ candidates, registered }),
      async register(kind, program) {
        const chosen = candidates.find((c) => c.kind === kind && c.program === program)
        if (!chosen) throw new Error('agent_not_registered')
        registered = [...registered.filter((a) => a.kind !== kind), chosen]
        changed()
        return registered
      },
      async unregister(kind) {
        registered = registered.filter((a) => a.kind !== kind)
        changed()
        return registered
      },
      // 0.6.56：開発用の見本：ログインの手引きを試す。「ログインする」で開いたことにして、3秒たつとログインしたことにする
      cliStatus: async (kind) =>
        registered
          .filter((a) => !kind || a.kind === kind)
          .map((a) => ({ kind: a.kind, loggedIn: a.kind === 'copilot' ? null : signedIn.has(a.kind), method: signedIn.has(a.kind) ? ('subscription' as const) : null })),
      async cliLogin(kind) {
        setTimeout(() => signedIn.add(kind), 3000)
      },
      // 0.6.58：開発用の見本：ログインしたことにしてあれば、動いたことにする
      cliTry: async (kind) => (signedIn.has(kind) ? { ok: true } : { ok: false, reason: 'login' as const }),
      commands: async (convId) => commandsOf(convId),
      // 開発用の見本：使える Linux が1つ、足りないものがある Linux が1つ
      wslStatus: async () => [
        { name: 'Ubuntu', version: 2, default: true, claude: '疑似 2.1.0', git: true, bwrap: true, socat: true, ready: true },
        { name: 'Debian', version: 2, default: false, claude: null, git: true, bwrap: false, socat: false, ready: false },
      ],
      tools: async () => ({ nodePath: nodePath, nodeFound: nodePath ?? 'C:\\dev\\fake\\node.exe', googleAppKey, agyApiKey, agentAppKeys }),
      setNodePath: async (path) => {
        if (path && !/node(\.exe)?$/i.test(path)) throw new Error('node_not_found')
        nodePath = path
        return { nodePath, nodeFound: nodePath ?? 'C:\\dev\\fake\\node.exe', googleAppKey, agentAppKeys }
      },
      setAgentAppKey: async (kind, enabled) => {
        agentAppKeys = [...agentAppKeys.filter((k) => k !== kind), ...(enabled ? [kind] : [])]
        for (const l of listeners) l()
        return { nodePath, nodeFound: nodePath ?? 'C:\dev\fake\node.exe', googleAppKey, agentAppKeys }
      },
      setGoogleAppKey: async (enabled) => {
        googleAppKey = enabled
        return { nodePath, nodeFound: nodePath ?? 'C:\\dev\\fake\\node.exe', googleAppKey, agyApiKey, agentAppKeys }
      },
      setAgyApiKey: async (enabled) => {
        agyApiKey = enabled
        // 0.6.51：作業者の払い方が変わるので、一覧を読み直してもらう（Rust と同じ）
        for (const l of listeners) l()
        return { nodePath, nodeFound: nodePath ?? 'C:\\dev\\fake\\node.exe', googleAppKey, agyApiKey, agentAppKeys }
      },
      async setCommands(convId, next) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        const tidy = (c?: string | null): string | null => c?.trim() || null
        const cleaned: WorkspaceCommands = {
          setup: tidy(next.setup),
          test: tidy(next.test),
          allowed: next.allowed.map((c) => c.trim()).filter(Boolean),
          network: netPolicyOf(next) === 'always',
          netPolicy: netPolicyOf(next),
          consent: [...new Set(next.consent ?? [])],
          wsl: next.wsl || null,
          ...(next.play === true ? { play: true } : {}),
          // 秘密の名前は、ここでは変えない（setSecret・deleteSecret だけ）
          secrets: commandsOf(convId).secrets ?? [],
          copy: (next.copy ?? []).map((c) => c.trim()).filter(Boolean),
          cleanup: tidy(next.cleanup),
          sharedOk: next.sharedOk ?? null,
        }
        if ([cleaned.setup, cleaned.test, cleaned.cleanup, ...cleaned.allowed].some((c) => c && !validCommand(c))) throw new Error('agent_bad_command')
        commands.set(path, cleaned)
        return cleaned
      },
      // 0.6.17：開発用の見本の共有の設定（ファイルには書かない。中身の印は、中身そのもの）
      async shared(convId) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        const config = sharedConfigs.get(path)
        const hash = config ? JSON.stringify(config) : null
        return { path: '.multiaichat/workspace.json', exists: !!config, config: config ?? null, hash, approved: !!hash && commandsOf(convId).sharedOk === hash }
      },
      async approveShared(convId, hash) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        commands.set(path, { ...commandsOf(convId), sharedOk: hash })
        return this.shared!(convId)
      },
      async saveShared(convId, config) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        sharedConfigs.set(path, config)
        commands.set(path, { ...commandsOf(convId), sharedOk: JSON.stringify(config) })
        return this.shared!(convId)
      },
      // 開発用の見本：値は持たない（名前だけ）。形の確かめは、Rust 側と同じ考え
      async setSecret(convId, name, value) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || ['PATH', 'HOME'].includes(name.toUpperCase())) throw new Error('workspace_secret_bad_name')
        if (!value.trim()) throw new Error('workspace_secret_bad_value')
        const current = commandsOf(convId)
        const next = { ...current, secrets: [...new Set([...(current.secrets ?? []), name])] }
        commands.set(path, next)
        return next
      },
      async deleteSecret(convId, name) {
        const path = workspaces.get(convId)?.path
        if (!path) throw new Error('no_workspace')
        const current = commandsOf(convId)
        const next = { ...current, secrets: (current.secrets ?? []).filter((n) => n !== name) }
        commands.set(path, next)
        return next
      },
      envNames: async () => ({ names: envRows(), policy: envPolicy }),
      async setEnvPolicy(block, allow) {
        if (allow.some((n) => n.toUpperCase() === 'OPENAI_API_KEY')) throw new Error('env_locked_name')
        envPolicy = { block, allow }
        return { names: envRows(), policy: envPolicy }
      },
    },
  }
  return dev
}
