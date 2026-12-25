import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { CALLS_PER_SESSION, failureText, readCalls } from '../hooks/advice/advice'
import { standInForEngine, start } from './engine'

const WITH_MODEL = { options: { adviceModel: ' opus ' } }
const ASK = { question: 'A or B?', context: 'A is fast. B is safe.' }

const ask = async ($: Engine, input: Record<string, unknown> = ASK) =>
  (await $.tool.call({ tool: 'mcp__hubblerc__get_advice', ...input } as never)) as { result?: string; deny?: string }

test('with no model named there is no tool, and a call asks no model', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  expect(standIn.tools.some(tool => tool.name === 'get_advice')).toBe(false)
  expect((await ask($)).deny).toContain('adviceModel')
  expect(standIn.completions.length).toBe(0)
})

test('the named model gets the question and the context alone, through the session and not the API key, and its reply is the result', WITH_MODEL, async ($, on) => {
  const standIn = standInForEngine(on)
  standIn.messages = [{ role: 'user', text: 'SECRET TALK', toolUses: [] }]
  standIn.completion = 'Take B.'
  await start($)

  expect(standIn.tools.some(tool => tool.name === 'get_advice')).toBe(true)
  const { result } = await ask($)
  expect(result).toBe('Take B.\n\n(opus · 입력 120 · 출력 1 토큰 · 이 세션 1/10번째)')
  expect(standIn.completions.length).toBe(1)
  expect(standIn.completions[0]?.model).toBe('opus')
  expect(standIn.completions[0]?.prompt).toBe('<question>\nA or B?\n</question>\n\n<context>\nA is fast. B is safe.\n</context>')
  expect(JSON.stringify(standIn.completions[0])).not.toContain('SECRET TALK')
  expect(standIn.anthropicCalls.length).toBe(0)
})

test('a call without context asks no model and takes none of the calls', WITH_MODEL, async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  expect((await ask($, { question: 'A or B?' })).deny).toContain('question and context')
  expect(standIn.completions.length).toBe(0)
  expect((await ask($)).result).toContain('1/10번째')
})

test('calls made together are each counted, and past the cap none is sent; another session has its own', WITH_MODEL, async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  const answers = await Promise.all(Array.from({ length: CALLS_PER_SESSION + 2 }, () => ask($)))
  expect(answers.filter(answer => answer.result !== undefined).length).toBe(CALLS_PER_SESSION)
  expect(answers.at(-1)?.deny).toContain('다 썼습니다')
  expect(standIn.completions.length).toBe(CALLS_PER_SESSION)

  standIn.sessionId = 'session-2'
  expect((await ask($)).result).toContain('1/10번째')
})

test('a failed request says why and to go on without advice', WITH_MODEL, async ($, on) => {
  const standIn = standInForEngine(on)
  standIn.completion = null
  await start($)

  expect((await ask($)).deny).toBe('조언을 받지 못했습니다(opus: API 오류 529 overloaded). 조언 없이 진행하세요.')
})

test('the reasons without text, and a store of another shape', () => {
  expect(failureText({ isAnswered: false, reason: 'empty-reply' } as never)).toBe('답이 비어 있음')
  expect(failureText({ isAnswered: false, reason: 'aborted' } as never)).toBe('시간 초과 또는 중단')
  expect(readCalls(undefined)).toEqual([])
  expect(readCalls({ a: 2, b: 'x' })).toEqual([['a', 2]])
})
