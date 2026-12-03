import { t } from '../i18n'

/**
 * 0.6.63：マネージャーの作業記録（計画・確かめ・レビュー・直しの作業・作業ノート）は、AI に JSON で返させている。
 * そのまま出すと読めないので、形が分かるものだけ、人が読める Markdown に直す。分からない形・読めないときは undefined（元の文のまま出す）
 */
export function readableLog(content: string): string | undefined {
  const data = parseObject(content)
  if (!data) return undefined
  const g = t.board.log
  const lines: string[] = []

  if (Array.isArray(data.tasks) || Array.isArray(data.overallCriteria)) {
    const open = obj(data.open)
    const action = str(open?.action)
    if (open && action) {
      lines.push(`**${g.open(action, str(open.file) || str(open.target))}**`)
      if (str(open.reply)) lines.push('', str(open.reply))
    }
    const tasks = arr(data.tasks).map(obj).filter((x): x is Record<string, unknown> => !!x)
    if (tasks.length > 0 || !action) {
      if (lines.length > 0) lines.push('')
      lines.push(`**${g.plan(tasks.length)}**`)
    }
    for (const task of tasks) {
      lines.push('', `**${[str(task.id), str(task.seat) && `（${str(task.seat)}）`].filter(Boolean).join('')}**`)
      if (str(task.instruction)) lines.push(str(task.instruction))
      list(lines, g.done, strs(task.doneCriteria))
      const after = strs(task.dependsOn)
      if (after.length) lines.push(`- ${g.after(after.join('・'))}`)
      const media = (['images', 'music', 'models3d', 'videos'] as const)
        .map((k) => [g.media[k], num(task[k])] as const)
        .filter(([, n]) => n > 0)
        .map(([label, n]) => `${label} ${n}`)
      if (media.length) lines.push(`- ${g.makes(media.join('・'))}`)
      const needs = strs(task.needs)
      if (needs.length) lines.push(`- ${g.needs(needs.join('・'))}`)
      const files = strs(task.attachments)
      if (files.length) lines.push(`- ${g.attachments(files.join('・'))}`)
      if (task.checkpoint === true) lines.push(`- ${g.checkpoint}`)
      const sites = strs(task.sites)
      if (sites.length) lines.push(`- ${g.sites(sites.join('・'))}`)
      list(lines, g.playChecks, strs(task.playChecks))
    }
    list(lines, g.overall, strs(data.overallCriteria), true)
    return lines.join('\n').trim() || undefined
  }

  if (Array.isArray(data.criteria) || Array.isArray(data.issues)) {
    if (str(data.summary)) lines.push(`**${g.summary}**：${str(data.summary)}`)
    const criteria = arr(data.criteria).map(obj).filter((x): x is Record<string, unknown> => !!x)
    if (criteria.length) {
      lines.push('', `**${g.criteria}**`)
      for (const c of criteria) lines.push(`- ${c.met === true ? '✓' : '✗'} ${g.criterion(num(c.index))}${str(c.evidence) ? `：${str(c.evidence)}` : ''}`)
    }
    const issues = arr(data.issues).map(obj).filter((x): x is Record<string, unknown> => !!x && !!str(x.note))
    if (issues.length) {
      lines.push('', `**${g.issues}**`)
      for (const i of issues) lines.push(`- ${i.severity === 'major' ? g.major : g.minor}：${str(i.note)}`)
    }
    return lines.join('\n').trim() || undefined
  }

  if (Array.isArray(data.findings)) {
    if (str(data.summary)) lines.push(`**${g.summary}**：${str(data.summary)}`)
    const findings = arr(data.findings).map(obj).filter((x): x is Record<string, unknown> => !!x && !!str(x.note))
    if (findings.length) {
      lines.push('', `**${g.findings}**`)
      for (const f of findings) lines.push(`- ${str(f.file) ? `\`${str(f.file)}\`：` : ''}${str(f.note)}`)
    }
    return lines.join('\n').trim() || undefined
  }

  if (typeof data.instruction === 'string' && 'seat' in data) {
    lines.push(`**${g.repair(str(data.seat))}**`, '', str(data.instruction))
    list(lines, g.done, strs(data.doneCriteria))
    return lines.join('\n').trim()
  }

  if ('decisions' in data || 'progress' in data || 'artifacts' in data) {
    for (const key of ['decisions', 'progress', 'artifacts'] as const) {
      const text = str(data[key])
      if (text) lines.push('', `**${g.note[key]}**`, text)
    }
    list(lines, g.note.replaced, strs(data.replaced), true)
    return lines.join('\n').trim() || undefined
  }

  return undefined
}

/** 返事の文から、JSON のオブジェクトを取り出す（```json の囲み・前後の文があってもよい） */
function parseObject(content: string): Record<string, unknown> | undefined {
  const text = content.trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return obj(JSON.parse(text.slice(start, end + 1)))
  } catch {
    return undefined
  }
}

function list(lines: string[], title: string, items: string[], gap = false): void {
  if (items.length === 0) return
  lines.push(...(gap ? [''] : []), `- ${title}`, ...items.map((x) => `  - ${x}`))
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const strs = (v: unknown): string[] => arr(v).map(str).filter(Boolean)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
