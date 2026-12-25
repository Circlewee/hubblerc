import type { EngineInterface, ModelCompleteResult, On, PluginOptions } from 'claude-code'

import { isRecord, text } from '../shared/values'

/**
 * The model's tool `get_advice`: one completion of the model the person named (`adviceModel`) over
 * what the call hands it and nothing else: no conversation, no files, no tools. Lighter than a
 * review by a fresh session. It stands in for Claude Code's own advisor, which turns off on
 * 2027-01-05. The request goes through the session's own sign-in (`$.model.complete`), so on a
 * subscription it is the subscription's; likely's API key is never used here.
 */

const TOOL_NAME = 'get_advice'
const TOOL_PATTERN = /^mcp__hubblerc__get_advice$/

/** Calls one session may make: the bound on what a repeating call spends (the person's choice, 2026-12-25). */
export const CALLS_PER_SESSION = 10
/** The reply's cap, its thinking included. */
const MAX_TOKENS = 16_000
const TIMEOUT_MS = 5 * 60_000

const CALLS_KEY = 'adviceCalls'
/** Sessions whose counts the store keeps; the oldest go first. */
const SESSIONS_KEPT = 50

const TOOL_DESCRIPTION = `Asks another model, the one the user chose, for a short piece of advice. It sees only the question and context you pass: not this conversation, not the files, and it has no tools. So put in everything the advice depends on: the goal, the constraints the user stated, what you found (quote the code or output that matters), what you tried, and the options you weigh.
Call it before committing to an approach that is costly to change, when the same problem has beaten you twice, or before calling a large piece of work done; also whenever the user asks for advice or a second opinion. Not for small or routine steps, or for what a file read or a test settles. At most ${CALLS_PER_SESSION} calls a session.
Weigh the advice against what you verified yourself: where they conflict, say so. Never pass secrets or personal data.`

const SYSTEM = `You advise an engineer's coding agent in the middle of its work. You see only the question and context below: no conversation, no files, no tools.
Lead with your recommendation, then the reasons that decide it and the main way it could go wrong. If the framing itself is mistaken, say so first.
Do not fill gaps with guesses: name what is missing and how it would change your advice. Do not rewrite the work. Keep it short. Answer in the language of the question.`

let model = ''

/** At load (`register`): the options a change in `/config` reloads the module with. */
export function configureAdvice(options: PluginOptions): void {
  model = typeof options.adviceModel === 'string' ? options.adviceModel.trim() : ''
}

/** At session.start: the tool, listed with the rest so that Claude calls it unasked; none until a model is named. */
export async function registerAdviceTool($: EngineInterface): Promise<void> {
  if (model === '') return
  await $.tool.register({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'What to advise on, as one clear question' },
        context: { type: 'string', description: 'Everything the advice depends on, written for a reader who knows nothing of this work' },
      },
      required: ['question', 'context'],
    },
    isDeferred: false,
  })
}

/** The store's counts by session id, the oldest first; anything else in them is dropped. */
export function readCalls(stored: unknown): [string, number][] {
  if (!isRecord(stored)) return []

  return Object.entries(stored).filter((entry): entry is [string, number] => typeof entry[1] === 'number')
}

/** This process's counts: they hold where the store fails or another session wrote over it. */
const counted = new Map<string, number>()
let queue: Promise<unknown> = Promise.resolve()

/** Takes one of the session's calls: which one it is, or undefined when none is left. One at a time, so calls made together are each counted. */
function takeCall($: EngineInterface): Promise<number | undefined> {
  const taken = queue.then(async () => {
    const id = await $.session.id()
    // Kept in the store too: a session resumed or restarted goes on from its count.
    const calls = readCalls(await $.store.get(CALLS_KEY).catch(() => undefined))
    const used = Math.max(counted.get(id) ?? 0, calls.find(([key]) => key === id)?.[1] ?? 0)
    if (used >= CALLS_PER_SESSION) return undefined
    counted.set(id, used + 1)
    const kept = [...calls.filter(([key]) => key !== id), [id, used + 1] as [string, number]].slice(-SESSIONS_KEPT)
    await $.store.set(CALLS_KEY, Object.fromEntries(kept)).catch(() => undefined)

    return used + 1
  })
  queue = taken.catch(() => undefined)

  return taken
}

/** Why there is no advice, for a reply without text. */
export function failureText(reply: Extract<ModelCompleteResult, { isAnswered: false }>): string {
  if (reply.reason === 'api-error') return `API 오류 ${reply.status ?? ''} ${reply.error}`.replace(/ +/g, ' ')
  if (reply.reason === 'empty-reply') return '답이 비어 있음'

  return '시간 초과 또는 중단'
}

export function serveAdviceTool(on: On): void {
  on('tool.call', { tool: TOOL_PATTERN }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const question = text(input.question)
    const context = text(input.context)
    if (question === undefined || context === undefined) return { deny: 'get_advice needs question and context: the adviser sees nothing else.' }
    if (model === '') return { deny: '조언 모델이 지정되지 않았습니다(플러그인 설정 adviceModel). 조언 없이 진행하세요.' }
    const call = await takeCall($)
    if (call === undefined) return { deny: `이 세션의 조언 ${CALLS_PER_SESSION}번을 다 썼습니다. 조언 없이 진행하세요.` }

    const reply = await $.model.complete({
      model,
      system: SYSTEM,
      prompt: `<question>\n${question}\n</question>\n\n<context>\n${context}\n</context>`,
      maxTokens: MAX_TOKENS,
      timeoutMs: TIMEOUT_MS,
    })
    if (!reply.isAnswered) return { deny: `조언을 받지 못했습니다(${model}: ${failureText(reply)}). 조언 없이 진행하세요.` }
    const { input_tokens: sent, output_tokens: received } = reply.usage

    return { result: `${reply.text}\n\n(${model} · 입력 ${sent} · 출력 ${received} 토큰 · 이 세션 ${call}/${CALLS_PER_SESSION}번째)` }
  }).catch(($, e, next) => ({ deny: `조언을 받지 못했습니다(${model}: ${next.error.message}). 조언 없이 진행하세요.` }))
}
