import { describe, expect, it } from 'vitest'
import { attachmentFileName, executePlan, planWithManager } from './manager'
import { createMockProvider } from './mock'
import { parsePlan, taskAttachments, userAttachments, type Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { agentAttachmentsNote, PLAN_FILES_MAX, PLAN_SCHEMA, planInstruction, reviewPlacementNote } from './prompts'
import { RunContext, type RunContextOptions } from './runner'
import { idGen, seat, seatEntry, userEntry } from './testUtil'
import type { AttachmentRef, ChatRequest, ModeConfig, Provider } from './types'

// マネージャー型の作業者に、ユーザーの添付を渡す。どの作業に渡すかは、マネージャーが計画に書く。

const m = seat('m', 'マネージャー')
const w1 = seat('w1', '調査係')
const w2 = seat('w2', '執筆係')
const seats = [m, w1, w2]
const cfg: ModeConfig = { ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm' }

const note: AttachmentRef = { id: 'a1', name: 'メモ.txt', kind: 'text', mime: 'text/plain', size: 12 }
const photo: AttachmentRef = { id: 'a2', name: '写真.png', kind: 'image', mime: 'image/png', size: 2048 }

const ctxOf = (provider: Provider, over: Partial<RunContextOptions> = {}): RunContext =>
  new RunContext({
    runId: 'r1',
    seats,
    transcript: [{ ...userEntry('この資料をもとに記事を作って'), attachments: [note, photo] }],
    resolveProvider: () => provider,
    budgetUsd: 10,
    newId: idGen(),
    loadAttachment: async (ref) => (ref.kind === 'text' ? 'メモの中身です' : 'BASE64DATA'),
    ...over,
  })

const sys = (req: ChatRequest): string => req.messages[0].content
const isReview = (req: ChatRequest): boolean => sys(req).includes('"criteria"')
const isWork = (req: ChatRequest): boolean => sys(req).includes('あなたは作業者')

describe('ユーザーの添付の一覧', () => {
  it('ユーザーの発言の添付だけを集める。同じ名前は、新しいほうだけ', () => {
    const newer = { ...note, id: 'a9', size: 99 }
    const list = userAttachments([
      { ...userEntry('1'), attachments: [note, photo] },
      { ...seatEntry(w1, '返事'), attachments: [{ ...note, name: '席のもの.txt' }] },
      { ...userEntry('2'), attachments: [newer] },
    ])
    expect(list.map((a) => a.id)).toEqual(['a2', 'a9'])
  })

  it('タスクに渡るのは、計画に名前が書かれた、実際にある添付だけ', () => {
    expect(taskAttachments({ attachments: ['写真.png', '無い.pdf'] }, [note, photo])).toEqual([photo])
    expect(taskAttachments({}, [note, photo])).toEqual([])
  })
})

describe('計画に、渡す添付を書かせる', () => {
  it('マネージャーへの指示に、添付の一覧と、書き方が入る', () => {
    const text = planInstruction([{ name: '調査係' }], ['メモ.txt', '写真.png'])
    expect(text).toContain('ユーザーの添付の一覧')
    expect(text).toContain('- メモ.txt')
    expect(text).toContain('"attachments":[]')
    // 添付が無いときは、一覧を出さない
    expect(planInstruction([{ name: '調査係' }])).not.toContain('ユーザーの添付の一覧')
  })

  it('作業場所のファイルの名前を渡すと、一覧と「今あるものを直す」決まりが入る（上限を超えた分は数だけ）', () => {
    const text = planInstruction([{ name: '調査係' }], [], undefined, { files: ['index.html', 'game.js'] })
    expect(text).toContain('今あるファイルの一覧')
    expect(text).toContain('- game.js')
    expect(text).toContain('今あるものを直す')
    expect(planInstruction([{ name: '調査係' }])).not.toContain('今あるファイルの一覧')
    const many = Array.from({ length: PLAN_FILES_MAX + 5 }, (_, i) => `f${i}.txt`)
    const long = planInstruction([{ name: '調査係' }], [], undefined, { files: many })
    expect(long).toContain(`- f${PLAN_FILES_MAX - 1}.txt`)
    expect(long).not.toContain(`- f${PLAN_FILES_MAX}.txt`)
    expect(long).toContain('ほかに 5 個')
  })

  it('チャットの作業者が作ったものの置き場所は、確認の時点では、まだ無いと伝える（契約の席が、空のフォルダを探して差し戻さない）', () => {
    const text = reviewPlacementNote(['assets/bgm.mp3'])
    expect(text).toContain('- assets/bgm.mp3')
    expect(text).toContain('まだ作業フォルダにはありません')
    expect(reviewPlacementNote([])).toBe('')
  })

  it('形の指定（JSON スキーマ）にも attachments がある', () => {
    const task = (PLAN_SCHEMA.schema as { properties: { tasks: { items: { properties: object; required: string[] } } } }).properties.tasks.items
    expect(Object.keys(task.properties)).toContain('attachments')
    expect(task.required).toContain('attachments')
  })

  it('計画を読むとき、実際にある名前だけを残す（無い名前や、重なりは捨てる）', () => {
    const json = JSON.stringify({
      tasks: [
        { id: 't1', seat: '調査係', instruction: 'a', doneCriteria: ['b1', 'b2', 'b3'], dependsOn: [], attachments: ['メモ.txt', 'メモ.txt', '無い.txt'] },
        { id: 't2', seat: '執筆係', instruction: 'a', doneCriteria: ['b1', 'b2', 'b3'], dependsOn: [], attachments: [] },
      ],
    })
    const parsed = parsePlan(json, [w1, w2], ['メモ.txt', '写真.png'])
    expect(parsed.ok && parsed.plan.tasks[0].attachments).toEqual(['メモ.txt'])
    expect(parsed.ok && parsed.plan.tasks[1].attachments).toBeUndefined()
    // 添付の一覧を渡さなければ、何も残らない（前と同じ）
    const plain = parsePlan(json, [w1, w2])
    expect(plain.ok && plain.plan.tasks[0].attachments).toBeUndefined()
  })

  it('マネージャーは、会話の添付の名前を見て、計画を作る', async () => {
    const p = createMockProvider({
      respond: () => JSON.stringify({ tasks: [{ id: 't1', seat: '調査係', instruction: 'a', doneCriteria: ['b1', 'b2', 'b3'], dependsOn: [], attachments: ['写真.png'] }] }),
    })
    const r = await planWithManager(ctxOf(p), cfg)
    expect(p.requests[0].messages[0].content).toContain('- 写真.png')
    expect(r.ok && r.plan.tasks[0].attachments).toEqual(['写真.png'])
  })
})

describe('作業者に、添付を渡す', () => {
  const plan: Plan = {
    tasks: [
      { id: 't1', seatId: 'w1', instruction: '資料を読む', doneCriteria: '要点が3つ', dependsOn: [], attachments: ['メモ.txt', '写真.png'] },
      { id: 't2', seatId: 'w2', instruction: '記事を書く', doneCriteria: '400字', dependsOn: ['t1'] },
    ],
  }
  const provider = () => createMockProvider({ respond: (req) => (isReview(req) ? '{"criteria":[{"index":1,"met":true,"evidence":"ok"},{"index":2,"met":true,"evidence":"ok"},{"index":3,"met":true,"evidence":"ok"},{"index":4,"met":true,"evidence":"ok"},{"index":5,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}' : '成果物') })

  it('計画に名前のあるタスクの作業者にだけ、中身が渡る', async () => {
    const p = provider()
    const r = await executePlan(ctxOf(p), { plan, config: cfg, request: '依頼' })
    expect(r.outcome).toBe('completed')
    const works = p.requests.filter(isWork)
    const first = works.find((req) => req.messages[1].content.includes('資料を読む'))!
    // テキストは本文に、画像は添付として渡る
    expect(first.messages[1].content).toContain('添付ファイル「メモ.txt」の中身')
    expect(first.messages[1].content).toContain('メモの中身です')
    expect(first.messages[1].attachments).toEqual([{ name: '写真.png', kind: 'image', mime: 'image/png', data: 'BASE64DATA' }])
    // 名前を書いていないタスクには、渡らない
    const second = works.find((req) => req.messages[1].content.includes('記事を書く'))!
    expect(second.messages[1].content).not.toContain('メモの中身です')
    expect(second.messages[1].attachments).toBeUndefined()
  })

  it('その席のモデルが受け取れない添付は、送らずに、そのことを書く', async () => {
    const p = provider()
    await executePlan(ctxOf(p, { acceptsAttachment: (_seat, ref) => ref.kind === 'text' }), { plan, config: cfg, request: '依頼' })
    const first = p.requests.filter(isWork).find((req) => req.messages[1].content.includes('資料を読む'))!
    expect(first.messages[1].content).toContain('添付「写真.png」は、この席のモデルでは受け取れないため、送っていません')
    expect(first.messages[1].attachments).toBeUndefined()
  })

  it('エージェントへの指示書には、テキストの添付だけを書き入れる', async () => {
    const ctx = ctxOf(provider())
    const text = await ctx.inlineAttachments([note, photo])
    expect(text).toContain('添付ファイル「メモ.txt」の中身')
    expect(text).toContain('メモの中身です')
    expect(text).toContain('添付「写真.png」は、エージェントには渡せないため、渡していません')
    expect(text).not.toContain('BASE64DATA')
    expect(await ctx.inlineAttachments([])).toBe('')
  })

  it('0.6.5：エージェントに渡す画像の名前は、英数字と - _ . だけ。写しの名前と重ならない', () => {
    const okName = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/
    for (const [ref, i] of [
      [photo, 0],
      [{ ...photo, name: '../../秘密/写真 1.JPG', mime: 'image/jpeg' }, 1],
      [{ ...photo, name: 'C:\\Users\\x\\-.webp', mime: 'image/webp' }, 3],
    ] as const) {
      const file = attachmentFileName(ref, i)
      expect(file, file).toMatch(okName)
      expect(file.startsWith(`attach-${i + 1}-`)).toBe(true)
      expect(file).not.toContain('..')
    }
    expect(attachmentFileName(photo, 0)).toBe('attach-1-image.png')
    expect(attachmentFileName({ name: 'hero_sprite.png', mime: 'image/png' }, 1)).toBe('attach-2-hero_sprite.png')
    expect(attachmentFileName({ name: 'a.jpg', mime: 'image/jpeg' }, 0)).toBe('attach-1-a.jpg')
    const note = agentAttachmentsNote('.maic-shots', [{ name: '写真.png', file: 'attach-1-image.png' }])
    expect(note).toContain('.maic-shots/attach-1-image.png（添付「写真.png」）')
    expect(note).toContain('読むだけ')
  })
})
