import type { EngineInterface, ModelCompleteResult, ModelUsage, On, ToolGroupCall } from 'claude-code'

import type { EffortLevel } from '../../types'
import { EFFORT_LEVELS, isEffortLevel } from '../effort/levels'
import { outputText } from '../relay/relay-view'
import { isRecord, text } from '../shared/values'
import { configDir } from '../status/find-session'

/**
 * The model's tool `get_advice`: one completion of the model the person named (`/advice`) over
 * what the call hands it and nothing else: no conversation, no files, no tools. Lighter than a
 * review by a fresh session. It stands in for Claude Code's own advisor, which turns off on
 * 2027-01-05. The request goes through the session's own sign-in (`$.model.complete`) and only
 * where that is a subscription's (the person's choice, 2026-12-25): a session signed in with an API
 * key is refused, as it would be billed there. likely's API key is never used here.
 */

const TOOL_NAME = 'get_advice'
const TOOL_PATTERN = /^mcp__hubblerc__get_advice$/

/** Calls one session may make: the bound on what a repeating call spends (the person's choice, 2026-12-25). */
export const CALLS_PER_SESSION = 10
/**
 * The reply's cap, its thinking included. Of 16 Fable replies of the engine's advisor, 4 took more
 * than 16,000 and the longest 23,512 (counted 2026-12-25); at some 90 tokens a second, 32,000 take
 * about six minutes. Ten minutes is where a provider ends a request that is not streamed.
 */
export const MAX_TOKENS = 32_000
const TIMEOUT_MS = 10 * 60_000

const CALLS_KEY = 'adviceCalls'
/** Sessions whose counts the store keeps; the oldest go first. */
const SESSIONS_KEPT = 50

const TOOL_DESCRIPTION = `Asks another model, the one the user chose, for a short piece of advice. It sees only the question and context you pass: not this conversation, not the files, and it has no tools. So put in everything the advice depends on: the goal, the constraints the user stated, what you found (quote the code or output that matters), what you tried, and the options you weigh.
Call it once you have looked at the facts:
- before committing to an approach, or recommending one to the user, when there are real alternatives and a wrong choice is costly to undo
- when the same problem has beaten you twice, or you are about to change approach
- when the user asks you to consult another model
Not for small or routine steps, what a file read or a test settles, what only the user can decide, or a review of finished work, which it cannot see. At most ${CALLS_PER_SESSION} calls a session. Main conversation only: a subagent's call is refused.
Weigh the advice against what you verified yourself: where they conflict, say so. Never pass secrets or personal data.`

const SYSTEM = `You advise an engineer's coding agent in the middle of its work. You see only the question and context below: no conversation, no files, no tools.
Lead with your recommendation, then the reasons that decide it and the main way it could go wrong. If the framing itself is mistaken, say so first.
Do not fill gaps with guesses: name what is missing and how it would change your advice. Do not rewrite the work. Keep it short. Answer in the language of the question.`

/** Holds `claude-opus-5-6` or an alias (`opus`), an effort after it where one was named too. */
const MODEL_KEY = 'adviceModel'
const ALIASES = ['opus', 'fable', 'sonnet', 'haiku']
/** The aliases the picker offers, in the order the engine's own advisor picker had them. */
const OFFERED = ['fable', 'opus', 'sonnet']
const OFF = '끄기'
const DEFAULT_EFFORT = '기본값'

/** The adviser: its model (an id, or an alias, which follows Claude Code's default version) and, when the person named one, its effort (absent: the model's own default). */
export type Adviser = { model: string; effort?: EffortLevel }

const ADVISER = new RegExp(`^(?:(${ALIASES.join('|')})(?: (\\d+)(?:\\.(\\d+))?)?|(claude-[\\w.-]+))(?: ([a-z]+))?$`)

/** `opus`, `opus 5.6`, `claude-opus-5-6`, each with an effort after it or none, as typed after `/advice` and as stored; undefined for anything else. */
export function readAdviser(value: string): Adviser | undefined {
  const found = ADVISER.exec(value.trim().toLowerCase().replace(/\s+/g, ' '))
  if (found === null) return undefined
  const [, alias = '', major, minor, id, effort] = found
  const model = id ?? (major === undefined ? alias : `claude-${alias}-${major}${minor === undefined ? '' : `-${minor}`}`)
  if (effort === undefined) return { model }

  return isEffortLevel(effort) ? { model, effort } : undefined
}

/** `claude-opus-5-6` as people say it, `Opus 5.6`; an alias or an id of another shape as it is. */
export function modelName(model: string): string {
  const [, family, major, minor] = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(model) ?? []
  if (family === undefined) return model

  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? '' : `.${minor}`}`
}

const adviserName = ({ model, effort }: Adviser): string => (effort === undefined ? modelName(model) : `${modelName(model)} ${effort}`)

/**
 * The version each alias stands for now (`opus` → `claude-opus-5-6`), out of a model catalog as
 * Claude Code keeps it for itself. The file's shape is not documented: what does not fit is left out.
 */
export function aliasTargets(raw: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  const inside = (value: unknown, key: string) => (isRecord(value) ? value[key] : undefined)
  const targets = inside(inside(inside(parsed, 'catalog'), 'config'), 'provider_alias_targets')

  return Object.fromEntries(
    OFFERED.flatMap(alias => {
      const id = text(inside(inside(targets, alias), 'default'))

      return id !== undefined && modelName(id) !== id ? [[alias, id]] : []
    }),
  )
}

/** What the picker offers: each model by its version now, read as it opens from the newest catalog (`<config>/cache/model-catalog/*-cc.json`); by its alias where none can be read. */
async function offeredModels($: EngineInterface): Promise<string[]> {
  const folder = `${await configDir($)}/cache/model-catalog`
  const files = (await $.fs.list(folder)).filter(entry => entry.kind === 'file' && entry.name.endsWith('-cc.json')).sort((a, b) => b.mtimeMs - a.mtimeMs)
  const raw = files[0] === undefined ? undefined : await $.fs.read(`${folder}/${files[0].name}`)
  const targets = typeof raw === 'string' ? aliasTargets(raw) : {}

  return OFFERED.map(alias => modelName(targets[alias] ?? alias))
}

/** The adviser named with `/advice`, kept in the store: every session's, new ones too. */
async function currentAdviser($: EngineInterface): Promise<Adviser | undefined> {
  return readAdviser(text(await $.store.get(MODEL_KEY).catch(() => undefined)) ?? '')
}

/** At session.start: `/advice`, and the tool where a model is named. */
export async function registerAdvice($: EngineInterface): Promise<void> {
  await $.command.register({
    name: 'advice',
    description: 'Claude가 조언을 구할 모델과 effort 지정(effort를 빼면 모델 기본값). 모델 없이 실행하면 고르는 창, off로 끄기 (hubblerc)',
    argumentHint: '[opus | fable | sonnet | haiku] [버전] [low | medium | high | xhigh | max] | off',
    immediate: true,
  })
  if ((await currentAdviser($)) !== undefined) await registerTool($)
}

/** The tool, listed with the rest so that Claude calls it unasked. */
async function registerTool($: EngineInterface): Promise<void> {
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

function stateText(adviser: Adviser | undefined): string {
  return adviser === undefined ? '조언 모델: 꺼짐' : `조언 모델: ${modelName(adviser.model)} · effort ${adviser.effort ?? DEFAULT_EFFORT}`
}

/** Asks for the model, then its effort; '' when the person closes either, or where there is no one to ask (`-p`). */
async function askAdviser($: EngineInterface, before: Adviser | undefined): Promise<string> {
  const models = await offeredModels($).catch(() => OFFERED)
  const model = (await $.ui.ask(`Claude가 조언을 구할 모델은? (지금: ${before === undefined ? '꺼짐' : adviserName(before)})`, { header: '조언 모델', options: [...models, OFF] }).catch(() => '')).trim()
  // Typed by hand it may be off, a name that is none, or hold the effort already.
  const picked = readAdviser(model)
  if (picked === undefined || picked.effort !== undefined) return model
  const effort = (await $.ui.ask(`${adviserName(picked)}의 effort는? (low·max는 직접 입력)`, { header: 'effort', options: [DEFAULT_EFFORT, 'medium', 'high', 'xhigh'] }).catch(() => '')).trim()
  if (effort === '') return ''

  return effort === DEFAULT_EFFORT ? model : `${model} ${effort}`
}

/** `/advice [model [effort] | off]`: names the adviser, or turns the advice off; with nothing, asks which. */
export async function runAdviceCommand($: EngineInterface, args: string): Promise<string> {
  const before = await currentAdviser($)
  const picked = args.trim() === '' ? await askAdviser($, before) : args.trim()
  if (picked === '') return `${stateText(before)} (바꾸지 않음). 바로 지정하려면 /advice <모델> [effort], 끄려면 /advice off`
  if (picked === OFF || picked.toLowerCase() === 'off') {
    await $.store.delete(MODEL_KEY)

    return stateText(undefined)
  }
  const adviser = readAdviser(picked)
  if (adviser === undefined) return `${picked}: 알 수 없습니다. 모델은 ${ALIASES.join(' · ')}(버전은 opus 5.6처럼)나 claude-로 시작하는 id, effort는 ${EFFORT_LEVELS.join(' · ')}입니다. ${stateText(before)} (바꾸지 않음)`
  await $.store.set(MODEL_KEY, adviser.effort === undefined ? adviser.model : `${adviser.model} ${adviser.effort}`)
  // Registered again, it is replaced by the same; a session that began with none gets it from the next question.
  if (before === undefined) await registerTool($)

  return `${stateText(adviser)}${before === undefined ? ' (다음 질문부터)' : ''}`
}

/** A get_advice call in a folded run, as the line under it: `조언 Opus 5.6 high: <질문>`; undefined for another tool's. */
export function adviceLine(call: ToolGroupCall): string | undefined {
  if (!TOOL_PATTERN.test(call.tool)) return undefined
  const question = (isRecord(call.input) ? (text(call.input.question) ?? '') : '').replace(/\s+/g, ' ').trim()
  if (call.isRunning) return `조언 구하는 중: ${question}`
  // Who answered is read off the result's last line: the adviser may have changed since. Its end alone is searched, each redraw doing it again.
  const who = /\(([^()·]+) · 입력 \d+ · 출력 \d+ 토큰 · [^()]*\)\s*$/.exec((outputText(call.output) ?? '').slice(-200))?.[1]

  return `조언${who === undefined ? '' : ` ${who}`}: ${question}`
}

export function answerAdviceCommand(on: On): void {
  on('command.run', { command: 'advice' }, async ($, e) => ({
    text: await runAdviceCommand($, e.args).catch((error: unknown) => `조언 모델을 바꾸지 못했습니다: ${String(error)}`),
  }))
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

/** Whether the reply stopped at the cap: the engine hands no stop reason, only what was spent. */
function isCut(usage: ModelUsage): boolean {
  return usage.output_tokens >= MAX_TOKENS
}

/** Why there is no advice, for a reply without text. */
export function failureText(reply: Extract<ModelCompleteResult, { isAnswered: false }>): string {
  if (reply.reason === 'api-error') return `API 오류 ${reply.status ?? ''} ${reply.error}`.replace(/ +/g, ' ')
  if (reply.reason === 'empty-reply') return isCut(reply.usage) ? `출력 한도 ${MAX_TOKENS.toLocaleString('en-US')}토큰을 생각에 다 써서 답이 비어 있음` : '답이 비어 있음'

  return '시간 초과 또는 중단'
}

export function serveAdviceTool(on: On): void {
  on('tool.call', { tool: TOOL_PATTERN }, async ($, e) => {
    // The person's choice (2026-12-25): subagents would share the session's calls and could take them all at once.
    if (e.agentId !== undefined) return { deny: 'get_advice is for the main conversation only. Go on without it, and tell the main agent what you would have asked.' }
    const input = e as unknown as Record<string, unknown>
    const question = text(input.question)
    const context = text(input.context)
    if (question === undefined || context === undefined) return { deny: 'get_advice needs question and context: the adviser sees nothing else.' }
    const adviser = await currentAdviser($)
    if (adviser === undefined) return { deny: '조언이 꺼져 있습니다(/advice로 모델 지정). 조언 없이 진행하세요.' }
    // No request is made for the handle; its kind alone is read.
    const auth = await $.session.authorize()
    if (auth?.kind !== 'bearer') return { deny: '구독 로그인이 아닌 세션이라 조언을 부르지 않습니다(API 키로 과금될 수 있음). 조언 없이 진행하세요.' }
    const call = await takeCall($)
    if (call === undefined) return { deny: `이 세션의 조언 ${CALLS_PER_SESSION}번을 다 썼습니다. 조언 없이 진행하세요.` }

    const reply = await $.model.complete({
      ...adviser,
      system: SYSTEM,
      prompt: `<question>\n${question}\n</question>\n\n<context>\n${context}\n</context>`,
      maxTokens: MAX_TOKENS,
      timeoutMs: TIMEOUT_MS,
    })
    if (!reply.isAnswered) return { deny: `조언을 받지 못했습니다(${adviserName(adviser)}: ${failureText(reply)}). 조언 없이 진행하세요.` }
    const { input_tokens: sent, output_tokens: received } = reply.usage

    return { result: `${reply.text}\n\n(${adviserName(adviser)} · 입력 ${sent} · 출력 ${received} 토큰 · 이 세션 ${call}/${CALLS_PER_SESSION}번째${isCut(reply.usage) ? ' · 길이 제한으로 잘림' : ''})` }
  }).catch(($, e, next) => ({ deny: `조언을 받지 못했습니다(${next.error.message}). 조언 없이 진행하세요.` }))
}
