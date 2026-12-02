import { beforeEach, describe, expect, it } from 'vitest'
import { devRemote } from '../platform/devRemote'
import { noKeyApi } from '../platform/memory'
import { auditLine, parseAmount } from '../ui/Team'
import { getAppState, resetClientForTest, send, updateSeat } from './client'
import { pairWith, remoteRequest, resetConnectionsForTest, setupConnections, useConnection, useRemote } from './connections'
import type { TeamInfo } from './types'

// チームで動かしているサーバーに、画面からつないだときの流れ。
// サーバーの側は、同じ形のメッセージで話す代用品（platform/devRemote.ts）。権限の確かめ・記録の本物は、Rust 側のテストにある。

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await tick(5)
  }
  throw new Error(`timed out: ${what}`)
}

beforeEach(() => {
  resetClientForTest()
  resetConnectionsForTest()
})

async function joinTeam(): Promise<ReturnType<typeof devRemote>> {
  const server = devRemote()
  setupConnections({ api: server.api, openers: noKeyApi })
  await useRemote(await pairWith('maic1:team-sample', 'わたしの PC'))
  await until(() => getAppState().loaded && useConnection.getState().status?.state === 'online' && !!getAppState().team, 'team loaded')
  return server
}

describe('チームのサーバーにつないだ画面', () => {
  it('つなぐと、自分の権限と、チームのメンバー・予算が分かる', async () => {
    await joinTeam()
    const connection = useConnection.getState()
    expect(connection.caps.team).toBe(true)
    expect(connection.member).toEqual({ id: 'm1', name: 'さくら', role: 'admin' })
    expect(getAppState().team?.members.map((m) => m.role)).toEqual(['admin', 'runner', 'viewer'])
    expect(getAppState().team?.budgetUsd).toBe(50)
  })

  it('チームでないサーバーには、チームの情報も、チームの頼みごとも無い', async () => {
    const server = devRemote()
    setupConnections({ api: server.api, openers: noKeyApi })
    await useRemote(await pairWith('maic1:sample', 'わたしの PC'))
    await until(() => getAppState().loaded && useConnection.getState().status?.state === 'online', 'loaded')
    expect(useConnection.getState().caps.team).toBeUndefined()
    expect(useConnection.getState().member).toBeNull()
    expect(getAppState().team ?? null).toBeNull()
    await expect(remoteRequest('team_get')).rejects.toThrow('not_allowed')
  })

  it('メンバーを足す・権限と上限を変える・外すと、画面のチームの情報が、イベントで変わる', async () => {
    await joinTeam()
    const added = await remoteRequest<{ team: TeamInfo; added: string }>('team_member_add', { name: 'はなこ', role: 'approver', limitUsd: 5 })
    await until(() => getAppState().team?.members.length === 4, 'member added')
    await remoteRequest('team_member_update', { id: added.added, patch: { role: 'runner', limitUsd: null } })
    await until(() => getAppState().team?.members[3].role === 'runner', 'member updated')
    expect(getAppState().team?.members[3].limitUsd).toBeNull()
    await remoteRequest('team_member_remove', { id: added.added })
    await until(() => getAppState().team?.members[3].active === false, 'member removed')
    // 管理できる人が、1人もいなくなる変更は、断られる
    await expect(remoteRequest('team_member_update', { id: 'm1', patch: { role: 'viewer' } })).rejects.toThrow('team_last_admin')
    await expect(remoteRequest('team_budget_set', { budgetUsd: -5 })).rejects.toThrow('team_bad_amount')
    await remoteRequest('team_budget_set', { budgetUsd: null })
    await until(() => getAppState().team?.budgetUsd === null, 'budget cleared')
    // 招待は、コードと QR コードが返る
    const invite = await remoteRequest<{ code: string; svg: string; minutes: number }>('team_invite', { id: 'm2' })
    expect(invite.code.startsWith('maic1:')).toBe(true)
    expect(invite.svg.startsWith('<svg')).toBe(true)
  })

  it('画面から、チームの情報を書き換えるコマンドは、通らない', async () => {
    const server = await joinTeam()
    const before = getAppState().team
    // 画面が、エンジンの中だけで使うコマンドを送っても、サーバーが通さない
    server.api.send({ t: 'cmd', command: { type: 'team_sync', team: { budgetUsd: 999999, members: [] } } })
    await until(() => useConnection.getState().refused?.command === 'team_sync', 'refused')
    expect(useConnection.getState().refused?.reason).toBe('bad_command')
    expect(getAppState().team).toEqual(before)
  })

  it('だれが始めた実行かが、会話に残る', async () => {
    await joinTeam()
    const conv = getAppState().conversations[0]
    updateSeat(conv.id, conv.seats[0].id, { providerId: 'mock', modelId: 'mock/model' })
    await until(() => getAppState().conversations[0].seats[0].providerId === 'mock', 'seat set')
    send(conv.id, 'こんにちは')
    await until(() => getAppState().conversations[0].runs.length === 1, 'run started')
    expect(getAppState().conversations[0].runs[0].by).toEqual({ id: 'm1', name: 'さくら' })
    expect(getAppState().conversations[0].entries[0].speakerName).toBe('さくら')
  })
})

describe('チームの画面の部品', () => {
  it('額の入力：空は「上限なし」、数でないものは、受け付けない', () => {
    expect(parseAmount('')).toBeNull()
    expect(parseAmount('  ')).toBeNull()
    expect(parseAmount('12.5')).toBe(12.5)
    expect(parseAmount('0')).toBe(0)
    expect(parseAmount('-1')).toBeUndefined()
    expect(parseAmount('たくさん')).toBeUndefined()
  })

  it('記録の1行は、操作の種類と、相手の名前だけで、文になる', () => {
    const members = [{ id: 'm2', name: 'さくら', role: 'runner' as const, active: true }]
    const base = { seq: 1, at: 0, who: null }
    expect(auditLine({ ...base, action: 'member_add', detail: { member: 'm2', role: 'runner' } }, members)).toBe('メンバーの追加（さくら・実行できる）')
    expect(auditLine({ ...base, action: 'refused', detail: { command: 'agent_integrate' } }, members)).toBe('権限が足りず、通らなかった操作：「エージェントの成果の取り込み」')
    expect(auditLine({ ...base, action: 'send', detail: { convId: 'c1' } }, members)).toBe('送信（実行を始める）')
    // 知らない種類は、そのまま出す
    expect(auditLine({ ...base, action: 'something_new', detail: {} }, members)).toBe('something_new')
  })
})
