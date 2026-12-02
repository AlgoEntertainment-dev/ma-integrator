import { describe, expect, it } from 'vitest'
import { buildAnthropicChatRequest } from './anthropic'
import { TOOL_IMAGES_NOTE } from './chatCompletions'
import { buildGoogleChatRequest } from './google'
import { buildOpenAIChatRequest } from './openai'
import { buildOpenRouterChatRequest } from './openrouter'
import type { ChatMessage } from '../engine'

// 0.5.6：道具の結果に含まれる画像（動かして確かめるときの画面の写し）を、各社の公式の形で渡す（DECISIONS 0.5.6）

const calls = [{ id: 'c1', name: 'take_screenshot', input: {} }]
const results = [{ callId: 'c1', name: 'take_screenshot', content: '撮りました', images: [{ mime: 'image/png', data: 'AAAA' }] }]
const messages: ChatMessage[] = [{ role: 'user', content: '確かめて' }, { role: 'assistant', content: '', toolCalls: calls }, { role: 'tool', content: '', toolResults: results }]

describe('道具の結果の画像（0.5.6）', () => {
  it('Anthropic：tool_result の content に、文と image（base64）のブロックを並べる', () => {
    const body = buildAnthropicChatRequest({ model: 'm', messages }).body as { messages: { role: string; content: unknown }[] }
    expect(body.messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: '撮りました' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }],
    })
  })

  it('OpenAI（Responses）：function_call_output の output を、input_text と input_image の配列にする', () => {
    const body = buildOpenAIChatRequest({ model: 'm', messages }).body as { input: unknown[] }
    expect(body.input.at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'c1',
      output: [{ type: 'input_text', text: '撮りました' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }],
    })
  })

  it('Google（Gemini 3 以降）：functionResponse の parts に inlineData で入れ、response から $ref で指す', () => {
    const body = buildGoogleChatRequest({ model: 'gemini-3-flash', messages }).body as { contents: unknown[] }
    expect(body.contents.at(-1)).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c1',
            name: 'take_screenshot',
            response: { result: '撮りました', images: [{ $ref: 'screenshot-1-1' }] },
            parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA', displayName: 'screenshot-1-1' } }],
          },
        },
      ],
    })
  })

  it('Chat Completions（OpenRouter など）：道具の結果は文だけにして、すぐあとの user の発言に image_url で添える', () => {
    const body = buildOpenRouterChatRequest({ model: 'm', messages }).body as { messages: unknown[] }
    expect(body.messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: '撮りました' },
      { role: 'user', content: [{ type: 'text', text: TOOL_IMAGES_NOTE }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    ])
    // 画像が無ければ、これまでどおり（user の発言を足さない）
    const plain = buildOpenRouterChatRequest({ model: 'm', messages: [...messages.slice(0, 2), { role: 'tool', content: '', toolResults: [{ ...results[0], images: undefined }] }] }).body as { messages: { role: string }[] }
    expect(plain.messages.at(-1)!.role).toBe('tool')
  })

  it('画像が無い道具の結果は、どの会社でも、これまでどおり文だけ', () => {
    const text: ChatMessage[] = [...messages.slice(0, 2), { role: 'tool', content: '', toolResults: [{ callId: 'c1', name: 'take_screenshot', content: '撮りました' }] }]
    const a = buildAnthropicChatRequest({ model: 'm', messages: text }).body as { messages: { content: { content: unknown }[] }[] }
    expect(a.messages.at(-1)!.content[0].content).toBe('撮りました')
    const o = buildOpenAIChatRequest({ model: 'm', messages: text }).body as { input: { output?: unknown }[] }
    expect(o.input.at(-1)!.output).toBe('撮りました')
    const g = buildGoogleChatRequest({ model: 'gemini-3-flash', messages: text }).body as { contents: { parts: { functionResponse: Record<string, unknown> }[] }[] }
    expect(g.contents.at(-1)!.parts[0].functionResponse.parts).toBeUndefined()
  })
})
