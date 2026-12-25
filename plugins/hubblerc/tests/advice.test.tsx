import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { adviceLine, aliasTargets, CALLS_PER_SESSION, failureText, MAX_TOKENS, modelName, readAdviser, readCalls } from '../hooks/advice/advice'
import { standInForEngine as engineStandIn, start } from './engine'

const COMMAND = { command: 'advice', origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 200 } }
const ASK = { question: 'A or B?', context: 'A is fast. B is safe.' }

/** The engine's stand-in with the plugin's store, signed in with a subscription. */
function standInForEngine(on: On) {
  const stored: Record<string, unknown> = {}
  on('store.get', (_, e) => ({ value: stored[e.key] }))
  on('store.set', (_, e) => {
    stored[e.key] = e.value

    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    delete stored[e.key]

    return { value: undefined }
  })

  const standIn = engineStandIn(on)
  standIn.signIn = 'bearer'

  return standIn
}

const ask = async ($: Engine, input: Record<string, unknown> = ASK) =>
  (await $.tool.call({ tool: 'mcp__hubblerc__get_advice', ...input } as never)) as { result?: string; deny?: string }

const advice = async ($: Engine, args: string) => ((await $.command.run({ ...COMMAND, args })) as { text?: string }).text

test('with no model named there is no tool, and a call asks no model', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  expect(standIn.tools.some(tool => tool.name === 'get_advice')).toBe(false)
  expect((await ask($)).deny).toContain('/advice')
  expect(standIn.completions.length).toBe(0)
})

test('the named model gets the question and the context alone, through the session and not the API key, and its reply is the result', async ($, on) => {
  const standIn = standInForEngine(on)
  standIn.messages = [{ role: 'user', text: 'SECRET TALK', toolUses: [] }]
  standIn.completion = 'Take B.'
  await start($)
  await advice($, 'opus')

  expect(standIn.tools.some(tool => tool.name === 'get_advice')).toBe(true)
  const { result } = await ask($)
  expect(result).toBe('Take B.\n\n(opus · 입력 120 · 출력 1 토큰 · 이 세션 1/10번째)')
  expect(standIn.completions.length).toBe(1)
  expect(standIn.completions[0]?.model).toBe('opus')
  expect(standIn.completions[0]?.prompt).toBe('<question>\nA or B?\n</question>\n\n<context>\nA is fast. B is safe.\n</context>')
  expect(JSON.stringify(standIn.completions[0])).not.toContain('SECRET TALK')
  expect(standIn.anthropicCalls.length).toBe(0)
})

test('a call without context asks no model and takes none of the calls', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)
  await advice($, 'opus')

  expect((await ask($, { question: 'A or B?' })).deny).toContain('question and context')
  expect(standIn.completions.length).toBe(0)
  expect((await ask($)).result).toContain('1/10번째')
})

test('calls made together are each counted, and past the cap none is sent; another session has its own', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)
  await advice($, 'opus')

  const answers = await Promise.all(Array.from({ length: CALLS_PER_SESSION + 2 }, () => ask($)))
  expect(answers.filter(answer => answer.result !== undefined).length).toBe(CALLS_PER_SESSION)
  expect(answers.at(-1)?.deny).toContain('다 썼습니다')
  expect(standIn.completions.length).toBe(CALLS_PER_SESSION)

  standIn.sessionId = 'session-2'
  expect((await ask($)).result).toContain('1/10번째')
})

test('a failed request says why and to go on without advice', async ($, on) => {
  const standIn = standInForEngine(on)
  standIn.completion = null
  await start($)
  await advice($, 'opus')

  expect((await ask($)).deny).toBe('조언을 받지 못했습니다(opus: API 오류 529 overloaded). 조언 없이 진행하세요.')
})

test('the reasons without text, and a store of another shape', () => {
  expect(failureText({ isAnswered: false, reason: 'empty-reply', usage: { output_tokens: 40 } } as never)).toBe('답이 비어 있음')
  expect(failureText({ isAnswered: false, reason: 'empty-reply', usage: { output_tokens: MAX_TOKENS } } as never)).toBe('출력 한도 32,000토큰을 생각에 다 써서 답이 비어 있음')
  expect(failureText({ isAnswered: false, reason: 'aborted' } as never)).toBe('시간 초과 또는 중단')
  expect(readCalls(undefined)).toEqual([])
  expect(readCalls({ a: 2, b: 'x' })).toEqual([['a', 2]])
})

test('/advice names the model at once, the tool with it; off stops the calls; a word that is no model changes nothing', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  expect(await advice($, ' Opus ')).toBe('조언 모델: opus · effort 기본값 (다음 질문부터)')
  expect(standIn.tools.filter(tool => tool.name === 'get_advice').length).toBe(1)
  expect(await advice($, 'claude-fable-5-2')).toBe('조언 모델: Fable 5.2 · effort 기본값')
  await ask($)
  expect(standIn.completions[0]?.model).toBe('claude-fable-5-2')
  expect(await advice($, 'opsu')).toContain('조언 모델: Fable 5.2 · effort 기본값 (바꾸지 않음)')

  expect(await advice($, 'off')).toBe('조언 모델: 꺼짐')
  expect((await ask($)).deny).toContain('꺼져 있습니다')
  expect(standIn.completions.length).toBe(1)
})

test('a new session keeps the model named before', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)
  await advice($, 'sonnet')
  standIn.tools = []
  await start($)

  expect(standIn.tools.some(tool => tool.name === 'get_advice')).toBe(true)
  expect((await ask($)).result).toContain('(sonnet ·')
})

test('/advice alone asks the model and then its effort; either closed, it changes nothing', async ($, on) => {
  let labels: (string | null)[] = ['fable', '기본값']
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const label = labels.shift() ?? null

    return label === null ? { deny: 'dismissed' } : { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: label } } as never }
  })
  standInForEngine(on)
  await start($)

  expect(await advice($, '')).toBe('조언 모델: fable · effort 기본값 (다음 질문부터)')
  labels = ['opus', 'high']
  expect(await advice($, '')).toBe('조언 모델: opus · effort high')
  labels = ['sonnet', null]
  expect(await advice($, '')).toContain('조언 모델: opus · effort high (바꾸지 않음)')
  labels = [null]
  expect(await advice($, '')).toContain('조언 모델: opus · effort high (바꾸지 않음)')
  labels = ['끄기']
  expect(await advice($, '')).toBe('조언 모델: 꺼짐')
})

test('an effort named is sent and shown; none named, none is sent; naming the model alone goes back to its default', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)

  expect(await advice($, 'opus HIGH')).toBe('조언 모델: opus · effort high (다음 질문부터)')
  expect((await ask($)).result).toContain('(opus high · 입력')
  expect(standIn.completions[0]).toMatchObject({ model: 'opus', effort: 'high' })
  expect(await advice($, 'opus hihg')).toContain('(바꾸지 않음)')
  expect(await advice($, 'opus')).toBe('조언 모델: opus · effort 기본값')
  await ask($)
  expect((standIn.completions[1] as { effort?: string }).effort).toBeUndefined()

  expect(readAdviser('high')).toBeUndefined()
  expect(readAdviser('opus high now')).toBeUndefined()
})

test('a folded run names who advised on what: while it runs, once answered, and when it failed', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>engine row</Text>
  })
  const call = { tool: 'mcp__hubblerc__get_advice', input: { question: 'A or\nB?', context: 'c' }, isRunning: false, isErrored: false, isInterrupted: false, output: 'Take B.\n\n(opus high · 입력 120 · 출력 1 토큰 · 이 세션 1/10번째)' }
  expect(adviceLine(call)).toBe('조언 opus high: A or B?')
  expect(adviceLine({ ...call, output: [{ type: 'text', text: call.output }] })).toBe('조언 opus high: A or B?')
  expect(adviceLine({ ...call, isRunning: true, output: undefined })).toBe('조언 구하는 중: A or B?')
  expect(adviceLine({ ...call, tool: 'mcp__hubblerc__relay' })).toBeUndefined()

  const failed = { ...call, isErrored: true, output: '조언을 받지 못했습니다(opus: 답이 비어 있음).' }
  const ui = await $.ui.mount({ plugin: 'hubblerc', component: 'ToolGroup', surface: 'terminal', requestId: 'group-1', props: { calls: [call, failed], isActive: false, isExpanded: false, isCallsOnly: true } })
  expect((await ui.find({ type: 'Text', text: /조언 opus high/ }))?.text).toBe('조언 opus high: A or B?')
  expect(await ui.find({ type: 'Text', text: /^조언: A or B\?$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: / · 실패/ }))?.text).toBe(' · 실패')
  await ui.unmount()
})

test('a reply that stopped at the cap says it was cut, and the folded line still names who advised; one below it does not', async ($, on) => {
  const standIn = standInForEngine(on)
  standIn.completion = 'Take'
  standIn.completionTokens = MAX_TOKENS
  await start($)
  await advice($, 'fable high')

  const cut = (await ask($)).result ?? ''
  expect(cut).toBe('Take\n\n(fable high · 입력 120 · 출력 32000 토큰 · 이 세션 1/10번째 · 길이 제한으로 잘림)')
  expect(standIn.completions[0]).toMatchObject({ maxTokens: 32_000, timeoutMs: 600_000 })
  expect(adviceLine({ tool: 'mcp__hubblerc__get_advice', input: ASK, isRunning: false, isErrored: false, isInterrupted: false, output: cut })).toBe('조언 fable high: A or B?')
  standIn.completionTokens = MAX_TOKENS - 1
  expect((await ask($)).result).not.toContain('잘림')
})

test('signed in with an API key, or with nothing the engine holds, no model is asked and no call is taken', async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)
  await advice($, 'opus')

  for (const signIn of ['api-key', null] as const) {
    standIn.signIn = signIn
    expect((await ask($)).deny).toContain('구독 로그인이 아닌')
  }
  expect(standIn.completions.length).toBe(0)
  standIn.signIn = 'bearer'
  expect((await ask($)).result).toContain('1/10번째')
})

test("a subagent's call is refused: no model is asked and none of the session's calls is taken", async ($, on) => {
  const standIn = standInForEngine(on)
  await start($)
  await advice($, 'opus')

  expect((await ask($, { ...ASK, agentId: 'sub-1' })).deny).toContain('main conversation only')
  expect(standIn.completions.length).toBe(0)
  expect((await ask($)).result).toContain('1/10번째')
})

test('a version named is the one asked: typed as people say it or as an id, and shown that way; no version, the alias', async ($, on) => {
  expect(readAdviser('Opus 5.6')).toEqual({ model: 'claude-opus-5-6' })
  expect(readAdviser('opus  5.6 High')).toEqual({ model: 'claude-opus-5-6', effort: 'high' })
  expect(readAdviser('fable 5')).toEqual({ model: 'claude-fable-5' })
  expect(readAdviser('claude-opus-5-6 high')).toEqual({ model: 'claude-opus-5-6', effort: 'high' })
  expect(readAdviser('opus')).toEqual({ model: 'opus' })
  expect(readAdviser('opus 5.6 7')).toBeUndefined()
  expect(modelName('claude-fable-5')).toBe('Fable 5')
  expect(modelName('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001')
  expect(modelName('opus')).toBe('opus')

  const standIn = standInForEngine(on)
  await start($)
  expect(await advice($, 'opus 5.6 high')).toBe('조언 모델: Opus 5.6 · effort high (다음 질문부터)')
  const { result = '' } = await ask($)
  expect(standIn.completions[0]).toMatchObject({ model: 'claude-opus-5-6', effort: 'high' })
  expect(result).toContain('(Opus 5.6 high · 입력')
  expect(adviceLine({ tool: 'mcp__hubblerc__get_advice', input: ASK, isRunning: false, isErrored: false, isInterrupted: false, output: result })).toBe('조언 Opus 5.6 high: A or B?')
})

const CATALOG = (opus: string) => JSON.stringify({ catalog: { config: { provider_alias_targets: { fable: { default: 'claude-fable-5-2' }, opus: { default: opus }, sonnet: { default: 'claude-sonnet-5-6' } } } } })

test('the picker offers the versions the newest catalog gives, then 끄기; the one picked is kept by its version', async ($, on) => {
  const folder = '/home/me/.claude/cache/model-catalog'
  const file = (name: string, mtimeMs: number) => ({ name, kind: 'file' as const, size: 10, mtimeMs, isLink: false })
  mock.env(on, { HOME: '/home/me' })
  on('fs.list', (_, e) => (e.path === folder ? { value: [file('a-cc.json', 1), file('b-cc.json', 2), file('b-cc.badges.json', 3), file('b-ccd.json', 4)] } : { deny: 'no folder' }))
  on('fs.read', (_, e) => (e.path === `${folder}/b-cc.json` ? { value: CATALOG('claude-opus-5-6') as never } : { deny: 'no file' }))
  const asked: string[][] = []
  const labels = ['Opus 5.6', 'high']
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    asked.push((e.questions[0]?.options ?? []).map(option => option.label))

    return { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: labels.shift() ?? '' } } as never }
  })
  const standIn = standInForEngine(on)
  await start($)

  expect(await advice($, '')).toBe('조언 모델: Opus 5.6 · effort high (다음 질문부터)')
  expect(asked[0]).toEqual(['Fable 5.2', 'Opus 5.6', 'Sonnet 5.6', '끄기'])
  await ask($)
  expect(standIn.completions[0]?.model).toBe('claude-opus-5-6')
})

test('a catalog of another shape gives no versions: the aliases stand', () => {
  expect(aliasTargets(CATALOG('claude-opus-5-6'))).toEqual({ fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6' })
  expect(aliasTargets(CATALOG('something else'))).toEqual({ fable: 'claude-fable-5-2', sonnet: 'claude-sonnet-5-6' })
  expect(aliasTargets('{')).toEqual({})
  expect(aliasTargets('{"catalog":[]}')).toEqual({})
})
