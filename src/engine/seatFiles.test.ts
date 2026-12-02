import { describe, expect, it } from 'vitest'
import { createFakeAgentRunner, type PlaceFile, type SeatFile } from './agents'
import { executePlan, type TaskState } from './manager'
import { createMockProvider, type MockReply } from './mock'
import type { Plan } from './plan'
import { DEFAULT_MODE } from './presets'
import { RunContext, SEAT_IMAGE_NOTE, seatFilesNote, type TaskImageRequest } from './runner'
import { idGen, seat, userEntry } from './testUtil'
import type { ChatRequest, ModeConfig, Seat } from './types'

// 0.6.10（A）：API キーのチャットの席にも、その作業だけの置き場。前の作業の成果物を写して、そこから上げる。落としたものは、作業の成果物として次へ渡す

const PASS = '{"criteria":[{"index":1,"met":true,"evidence":"ok"}],"issues":[],"summary":"ok"}'
const m = seat('m', 'マネージャー')
const claude: Seat = { id: 'a', name: '実装係', providerId: 'agent', modelId: 'claude' }
const gemini: Seat = { id: 'g', name: 'Gemini', providerId: 'openai', modelId: 'gpt-test' }
const cfg: ModeConfig = { ...DEFAULT_MODE, roles: 'manager', managerSeatId: 'm' }

describe('0.6.10（A）：API キーの席の置き場', () => {
  it('置き場の決まりと、画像の道具の結果に添える場所', () => {
    expect(seatFilesNote(['assets/front.png'])).toContain('assets/front.png')
    expect(seatFilesNote([])).toContain('前の作業のファイルはありません')
    expect(seatFilesNote([])).toContain('assets/downloads/')
    expect(SEAT_IMAGE_NOTE('assets/images/img-1.png')).toContain('assets/images/img-1.png')
  })

  it('前の作業の絵を置き場に写し、上げる → 落とした glb を、確認の絵と次の作業に渡す', async () => {
    const plan: Plan = {
      tasks: [
        { id: 't1', seatId: 'a', instruction: '正面の絵を作る', doneCriteria: '絵がある', dependsOn: [] },
        { id: 't2', seatId: 'g', instruction: 'Tripo のサイトで 3D にする', doneCriteria: 'glb がある', dependsOn: ['t1'], needs: ['browser:web'], sites: ['tripo3d.ai'] },
        { id: 't3', seatId: 'a', instruction: 'glb をゲームに入れる', doneCriteria: '入っている', dependsOn: ['t2'] },
      ],
    }
    const puts: { taskId: string; files: PlaceFile[]; prepared: boolean }[] = []
    const opened: unknown[][] = []
    const called: { name: string; input: Record<string, unknown> }[] = []
    const asked: TaskImageRequest[] = []
    const seatSystems: string[] = []
    const made: SeatFile = { path: 'assets/downloads/chest model.glb', place: 'assets/downloads/chest_model.glb', size: 1200 }
    const provider = createMockProvider({
      delayMs: 1,
      respond: (req: ChatRequest): MockReply | string => {
        const sys = req.messages[0].content
        if (sys.includes('"criteria"')) return PASS
        if (sys.includes('最終報告')) return '最終報告です'
        if (req.tools?.some((t) => t.name === 'app_browser__upload')) {
          seatSystems.push(sys)
          const done = req.messages.some((x) => x.role === 'tool')
          return done ? { text: 'glb を落としました', costUsd: 0.001 } : { text: '', toolCalls: [{ id: 'c1', name: 'app_browser__upload', input: { files: ['assets/front.png'] } }], costUsd: 0.001 }
        }
        return { text: 'x', costUsd: 0.001 }
      },
    })
    const agents = createFakeAgentRunner({ respond: (job) => (job.taskId.endsWith('t1') ? { files: { 'assets/front.png': 'png', 'src/a.ts': 'a' } } : {}) })
    const boards: TaskState[][] = []
    const ctx = new RunContext({
      runId: 'r1',
      seats: [m, claude, gemini],
      transcript: [userEntry('宝箱の 3D を作って')],
      resolveProvider: () => provider,
      budgetUsd: 10,
      newId: idGen(),
      agents,
      acceptsAttachment: () => true,
      seatTools: (s) => (s.id === 'g' ? { browser: true } : {}),
      taskImages: async (request) => {
        asked.push(request)
        return []
      },
      checkTools: {
        open: async () => [],
        call: async (_id, name, input) => {
          called.push({ name, input })
          return { content: [{ type: 'text', text: 'uploaded' }] }
        },
        close: async () => ({ shots: [], calls: 1, refused: 0 }),
        seatOpen: async (...args) => {
          opened.push(args)
          return [{ name: 'app_browser__upload', description: 'upload', inputSchema: { type: 'object' } }]
        },
      },
      seatFiles: {
        put: async (taskId, files, prepared) => {
          puts.push({ taskId, files, prepared })
          return prepared ? [] : [made]
        },
        image: async () => undefined,
      },
    })
    const result = await executePlan(ctx, { plan, config: cfg, request: '宝箱の 3D を作って', onBoard: (b) => boards.push(b) })
    expect(result.outcome).toBe('completed')
    // 始める前：前の作業（エージェント）の絵だけを、置き場に写す（コードのファイルは写さない）
    expect(puts[0]).toEqual({ taskId: 't2', files: [{ path: 'assets/front.png', attachment: 'assets/front.png', agent: expect.any(String) }], prepared: true })
    expect(opened[0]).toEqual(['r1', 't2', expect.any(String), true, ['tripo3d.ai']])
    // 作業者には、置き場にあるファイルを伝える
    expect(seatSystems[0]).toContain('assets/front.png')
    expect(seatSystems[0]).toContain('置き場')
    expect(called[0]).toEqual({ name: 'app_browser__upload', input: { files: ['assets/front.png'] } })
    // 終わったあと：置き場の成果物を読み、作業の成果物にする。glb は、確認の絵（4つの向き）に頼む
    expect(puts[1]).toEqual({ taskId: 't2', files: [], prepared: false })
    const last = boards[boards.length - 1].find((s) => s.taskId === 't2')!
    expect(last.seatFiles).toEqual([made])
    expect(asked).toContainEqual({ agent: { runId: 'r1', taskKey: 't2', files: ['assets/downloads/chest model.glb'], seat: true } })
    // 次の作業（エージェント）には、置き場から写す（置く場所は、決まった文字に直したもの）
    const t3 = agents.jobs.find((j) => j.taskId.endsWith('t3'))!
    expect(t3.files).toContainEqual({ path: 'assets/downloads/chest_model.glb', attachment: 'assets/downloads/chest model.glb', seat: 't2' })
  })

  it('0.6.11：落としたファイルは、計画の置く場所（同じ種類）に置く。合わない種類は、置き場と同じ形', async () => {
    const plan: Plan = {
      tasks: [
        { id: 't2', seatId: 'g', instruction: 'Tripo のサイトで 3D にする', doneCriteria: 'glb がある', dependsOn: [], needs: ['browser:web'], sites: ['tripo3d.ai'], imageFiles: ['assets/models/chest.glb'] },
        { id: 't3', seatId: 'a', instruction: 'glb をゲームに入れる', doneCriteria: '入っている', dependsOn: ['t2'] },
      ],
    }
    const made: SeatFile[] = [
      { path: 'assets/downloads/chest model.glb', place: 'assets/downloads/chest_model.glb', size: 1200 },
      { path: 'assets/downloads/chest model (2).glb', place: 'assets/downloads/chest_model__2_.glb', size: 1300 },
      { path: 'assets/downloads/preview.png', place: 'assets/downloads/preview.png', size: 100 },
    ]
    const provider = createMockProvider({
      delayMs: 1,
      respond: (req: ChatRequest): MockReply | string => {
        const sys = req.messages[0].content
        if (sys.includes('"criteria"')) return PASS
        if (sys.includes('最終報告')) return '最終報告です'
        return { text: 'glb を落としました', costUsd: 0.001 }
      },
    })
    const agents = createFakeAgentRunner({ respond: () => ({}) })
    const ctx = new RunContext({
      runId: 'r1',
      seats: [m, claude, gemini],
      transcript: [userEntry('宝箱の 3D を作って')],
      resolveProvider: () => provider,
      budgetUsd: 10,
      newId: idGen(),
      agents,
      acceptsAttachment: () => true,
      seatTools: (s) => (s.id === 'g' ? { browser: true } : {}),
      taskImages: async () => [],
      checkTools: {
        open: async () => [],
        call: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        close: async () => ({ shots: [], calls: 0, refused: 0 }),
        seatOpen: async () => [{ name: 'app_browser__upload', description: 'upload', inputSchema: { type: 'object' } }],
      },
      seatFiles: { put: async (_taskId, _files, prepared) => (prepared ? [] : made), image: async () => undefined },
    })
    const result = await executePlan(ctx, { plan, config: cfg, request: '宝箱の 3D を作って' })
    expect(result.outcome).toBe('completed')
    // エージェントの作業は1つ（t3）だけ
    expect(agents.jobs).toHaveLength(1)
    const t3 = agents.jobs[0]
    // 最初の glb だけが、計画の場所に。2つ目の glb と png は、置き場と同じ形
    expect(t3.files).toContainEqual({ path: 'assets/models/chest.glb', attachment: 'assets/downloads/chest model.glb', seat: 't2' })
    expect(t3.files).toContainEqual({ path: 'assets/downloads/chest_model__2_.glb', attachment: 'assets/downloads/chest model (2).glb', seat: 't2' })
    expect(t3.files).toContainEqual({ path: 'assets/downloads/preview.png', attachment: 'assets/downloads/preview.png', seat: 't2' })
  })
})
