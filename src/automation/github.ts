// GitHub への知らせ（Issue）と、ほかのワークフローの起動。GitHub の REST API を、そのまま呼ぶ。
// 知らせは、すべて Issue で行う。同じ件名の Issue が開いていれば、新しく作らずに本文を更新する
// （同じことで、何度も通知を鳴らさないため）。直ったら、ひとこと書いて閉じる。

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 知らせの下書き。title が、同じ知らせを見分ける鍵になる */
export interface IssueDraft {
  title: string
  body: string
  labels: string[]
}

export interface GitHubOptions {
  /** "owner/name" */
  repo: string
  token: string
  fetch?: FetchLike
  /** Issue の担当者にする GitHub のユーザー名（通知が届くように） */
  assignee?: string
}

/** 自動で作った知らせに付けるラベル */
export const AUTOMATION_LABEL = 'automation'

export interface GitHub {
  /** 同じ件名の開いている Issue があれば本文を更新し、無ければ作る。作ったときだけ created が true */
  ensureIssue(draft: IssueDraft): Promise<{ number: number; created: boolean }>
  /** 同じ件名の開いている Issue があれば、ひとこと書いて閉じる */
  resolveIssue(title: string, comment: string): Promise<number | undefined>
  /** ほかのワークフローを起動する（workflow_dispatch） */
  dispatch(workflowFile: string, ref: string, inputs: Record<string, string>): Promise<void>
  /** ワークフローの、いちばん新しい実行（status を指定すると、その結果のもの） */
  latestRun(workflowFile: string, status?: 'success' | 'failure' | 'completed'): Promise<{ createdAt: string; conclusion: string | null; url: string } | undefined>
}

export function createGitHub(options: GitHubOptions): GitHub {
  const fetchImpl = options.fetch ?? fetch
  const base = `https://api.github.com/repos/${options.repo}`
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${options.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`)
    return res.status === 204 ? undefined : res.json()
  }

  async function findOpen(title: string): Promise<number | undefined> {
    const issues = (await call('GET', `/issues?state=open&labels=${encodeURIComponent(AUTOMATION_LABEL)}&per_page=100`)) as { number: number; title: string; pull_request?: unknown }[]
    return issues.find((issue) => issue.title === title && !issue.pull_request)?.number
  }

  return {
    async ensureIssue(draft) {
      const existing = await findOpen(draft.title)
      if (existing !== undefined) {
        await call('PATCH', `/issues/${existing}`, { body: draft.body })
        return { number: existing, created: false }
      }
      const created = (await call('POST', '/issues', {
        title: draft.title,
        body: draft.body,
        labels: [...new Set([AUTOMATION_LABEL, ...draft.labels])],
        ...(options.assignee ? { assignees: [options.assignee] } : {}),
      })) as { number: number }
      return { number: created.number, created: true }
    },
    async resolveIssue(title, comment) {
      const existing = await findOpen(title)
      if (existing === undefined) return undefined
      await call('POST', `/issues/${existing}/comments`, { body: comment })
      await call('PATCH', `/issues/${existing}`, { state: 'closed', state_reason: 'completed' })
      return existing
    },
    async dispatch(workflowFile, ref, inputs) {
      await call('POST', `/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`, { ref, inputs })
    },
    async latestRun(workflowFile, status) {
      const query = `per_page=1${status ? `&status=${status}` : ''}`
      const json = (await call('GET', `/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${query}`)) as {
        workflow_runs?: { created_at: string; conclusion: string | null; html_url: string }[]
      }
      const run = json.workflow_runs?.[0]
      return run ? { createdAt: run.created_at, conclusion: run.conclusion, url: run.html_url } : undefined
    },
  }
}
