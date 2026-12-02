// 疑似エージェント（本物の git を使うもの）。比較検証の、キーなしの予行演習（--fake）と、テストで使う。
// 本物のエージェント（Claude Code・Codex CLI など）は、起動しない。本物の API も、呼ばない。
//
// 本物（Rust 側の run_agent）と、同じことをする：
// - 作業ごとに、作業用のコピー（git worktree）を、ブランチ maic/<実行ID>/<作業の名前> で作る（始めるコミットから）
// - その中だけを書き換える。作業場所のフォルダ（いまのブランチ・未コミットの変更）には、触れない
// - 終わったら、変更をブランチにコミットして、差分を取り、公開のテストを動かす
// - 取り込みは、しない（頼まれたら、断る）
// 「何を書くか」は、台本（respond）で決める。出力は、本物のツールと同じ形（1行ずつの JSON）で流す。
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { validToken } from '../../src/bench/config.ts'
import { git, gitOk, runCommand } from './proc.mjs'

const AUTHOR = ['-c', 'user.name=bench-fake-agent', '-c', 'user.email=bench@localhost']

/** 疑似エージェントの版（「疑似」と、はっきり書く） */
export const FAKE_VERSIONS = { claude: '疑似 2.1.0 (Claude Code)', codex: '疑似 codex-cli 0.150.0', antigravity: '疑似 agy 1.6.0', gemini: '疑似 gemini 0.40.0' }

/** 台本が無いときの、モデルの名前とトークン数（疑似の値） */
const DEFAULT_TOKENS = [{ model: 'fake-agent-model', input: 1200, cachedInput: 8000, cacheWrite: 400, output: 300 }]

/**
 * @param {{
 *   dataDir: string,
 *   workspace: { name: string, path: string, test?: string },
 *   respond?: (job: object, context: { dir: string, fresh: boolean }) => (object | undefined | Promise<object | undefined>),
 *   delayMs?: number,
 *   kinds?: string[],
 * }} options
 */
export function createGitFakeAgents(options) {
  const { dataDir, workspace } = options
  const kinds = options.kinds ?? Object.keys(FAKE_VERSIONS)
  /** 会話 → 選んだ作業場所 */
  const chosen = new Set()
  /** 実行ID/作業の名前 → 始めたコミット */
  const bases = new Map()
  const sessions = new Map()
  const stopped = new Set()
  const record = { jobs: [], integrations: [], cleanups: [] }
  let nextSession = 1

  const info = async () => ({ path: workspace.path, git: true, consent: [], wsl: null, head: (await git(workspace.path, ['rev-parse', 'HEAD'])).trim() })

  const platform = {
    registered: async () => kinds.map((kind) => ({ kind, version: FAKE_VERSIONS[kind], isolated: true })),
    onChanged: () => undefined,
    async run(convId, job, onLine) {
      if (!chosen.has(convId)) throw new Error('workspace_not_set')
      if (!kinds.includes(job.agent)) throw new Error('agent_not_registered')
      if (!validToken(job.runId) || !validToken(job.taskId) || job.dependsOn.some((d) => !validToken(d))) throw new Error('agent_bad_id')
      record.jobs.push({ ...job })
      const key = `${job.runId}/${job.taskId}`
      const dir = join(dataDir, 'worktrees', job.runId, job.taskId)
      const branch = `maic/${job.runId}/${job.taskId}`
      const fresh = !existsSync(join(dir, '.git'))
      if (fresh) {
        // 依存する作業があれば、そのブランチから。無ければ、始めるコミット（指定が無ければ、作業場所のいまのコミット）から
        const start = job.dependsOn[0] ? `maic/${job.runId}/${job.dependsOn[0]}` : (job.base ?? (await git(workspace.path, ['rev-parse', 'HEAD'])).trim())
        mkdirSync(dirname(dir), { recursive: true })
        await git(workspace.path, ['worktree', 'add', '--quiet', '-b', branch, dir, start])
        bases.set(key, (await git(workspace.path, ['rev-parse', start])).trim())
      }
      const emit = (event) => onLine(JSON.stringify(event))
      const sessionId = job.resume ?? sessions.get(key) ?? `fake-session-${nextSession++}`
      sessions.set(key, sessionId)
      if (job.agent === 'claude') emit({ type: 'system', subtype: 'init', session_id: sessionId })
      else if (job.agent === 'codex') emit({ type: 'thread.started', thread_id: sessionId })
      else emit({ type: 'init', session_id: sessionId })

      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs))
      const script = (await options.respond?.(job, { dir, fresh })) ?? {}
      const outcome = async (process) => {
        const base = bases.get(key)
        await git(dir, ['add', '-A'])
        if ((await git(dir, ['status', '--porcelain'])).trim()) await git(dir, [...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', `maic: ${job.taskId}`])
        const diff = await git(dir, ['diff', '--no-color', '--no-ext-diff', base, 'HEAD'])
        let [additions, deletions] = [0, 0]
        const files = []
        for (const line of (await git(dir, ['diff', '--numstat', base, 'HEAD'])).split('\n')) {
          const [added, deleted, path] = line.split('\t')
          if (!path) continue
          additions += Number(added) || 0
          deletions += Number(deleted) || 0
          files.push(path)
        }
        return { process, branch, diff: { diff, truncated: false, files, additions, deletions }, setup: null, test: null }
      }
      if (stopped.has(job.runId)) return outcome({ exitCode: null, timedOut: false, stopped: true, stderr: '' })
      if (script.fail) {
        if (job.agent === 'claude') emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: script.fail, session_id: sessionId })
        else if (job.agent === 'codex') emit({ type: 'turn.failed', error: { message: script.fail } })
        else emit({ type: 'result', status: 'error', error: { message: script.fail } })
        return outcome({ exitCode: 1, timedOut: false, stopped: false, stderr: script.fail })
      }

      // 書き換えは、作業用のコピーの中だけ（null は、そのファイルを消す）
      const files = script.files ?? { 'bench-fake-note.txt': `疑似エージェント（${job.agent}）が、${job.taskId} で書いたファイルです。\n` }
      for (const [path, content] of Object.entries(files)) {
        if (path.split(/[\\/]/).includes('..') || /^([\\/]|[A-Za-z]:)/.test(path)) throw new Error('agent_bad_id')
        const target = join(dir, path)
        if (content === null) rmSync(target, { force: true })
        else {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, content)
        }
        if (job.agent === 'claude') emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: path } }] } })
        else if (job.agent === 'codex') emit({ type: 'item.completed', item: { type: 'file_change', changes: [{ path, kind: 'update' }] } })
        else emit({ type: 'tool_use', tool_name: 'write_file', parameters: { file_path: path } })
      }
      const text = script.text ?? `（疑似エージェント）${job.taskId} の作業を終えました。`
      const tokens = script.tokens ?? DEFAULT_TOKENS
      if (job.agent === 'claude') {
        emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
        const modelUsage = Object.fromEntries(tokens.map((t) => [t.model, { inputTokens: t.input, outputTokens: t.output, cacheReadInputTokens: t.cachedInput ?? 0, cacheCreationInputTokens: t.cacheWrite ?? 0, costUSD: t.costUsd ?? 0 }]))
        emit({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId, total_cost_usd: script.costUsd ?? 0, usage: { input_tokens: tokens[0].input, output_tokens: tokens[0].output }, modelUsage, permission_denials: [] })
      } else if (job.agent === 'codex') {
        emit({ type: 'item.completed', item: { type: 'agent_message', text } })
        const used = tokens[0]
        emit({ type: 'turn.completed', usage: { input_tokens: used.input + (used.cachedInput ?? 0), cached_input_tokens: used.cachedInput ?? 0, output_tokens: used.output, reasoning_output_tokens: 0 } })
      } else {
        emit({ type: 'message', role: 'assistant', content: text })
        emit({ type: 'result', status: 'success', stats: { input_tokens: tokens[0].input, output_tokens: tokens[0].output } })
      }
      const result = await outcome({ exitCode: 0, timedOut: false, stopped: false, stderr: '' })
      // 公開のテスト（登録してあるときだけ）を、作業用のコピーで動かす
      if (workspace.test) result.test = await runCommand(workspace.test, dir, 600)
      return result
    },
    stop(runId) {
      stopped.add(runId)
    },
    // 比較検証では、取り込まない。頼まれたら、断る（頼まれたことは、記録に残す）
    async integrate(_convId, runId, taskIds) {
      record.integrations.push({ runId, taskIds })
      throw new Error('bench_never_integrates')
    },
    async cleanup(_convId, runId, deleteBranches) {
      record.cleanups.push({ runId, deleteBranches })
      if (!validToken(runId)) throw new Error('agent_bad_id')
      const root = join(dataDir, 'worktrees', runId)
      for (const name of existsSync(root) ? readdirSync(root) : []) {
        const dir = join(root, name)
        if (await gitOk(dir, ['rev-parse', '--is-inside-work-tree'])) {
          // 残すときは、途中までの変更を、ブランチに記録してから片付ける
          await git(dir, ['add', '-A']).catch(() => undefined)
          if (!deleteBranches && (await git(dir, ['status', '--porcelain']).catch(() => '')).trim()) await git(dir, [...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', 'maic: work in progress']).catch(() => undefined)
        }
        await git(workspace.path, ['worktree', 'remove', '--force', dir]).catch(() => undefined)
      }
      rmSync(root, { recursive: true, force: true })
      await git(workspace.path, ['worktree', 'prune']).catch(() => undefined)
      if (deleteBranches) {
        for (const branch of (await git(workspace.path, ['for-each-ref', '--format=%(refname:short)', `refs/heads/maic/${runId}`])).split('\n').filter(Boolean)) {
          await git(workspace.path, ['branch', '-D', branch]).catch(() => undefined)
        }
      }
    },
    async cleanupTask() {
      // 比較検証では、使わない（中断からの復帰のための操作）
    },
    view: async () => '',
  }

  return {
    record,
    /** 疑似のエンジン（src/bench/fakeEngine.ts）に渡す、奥の部分 */
    backend: {
      agents: platform,
      agentList: () => kinds.map((kind) => ({ kind, version: FAKE_VERSIONS[kind], isolated: true })),
      workspaces: () => [{ name: workspace.name, git: true }],
      choose(convId, name) {
        if (name !== workspace.name) return null
        chosen.add(convId)
        return { path: workspace.path, git: true, consent: [] }
      },
      workspace: async (convId) => (chosen.has(convId) ? info() : null),
    },
  }
}
