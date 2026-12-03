import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { findCommands, findCommits, shellQuote, withAround } from '../hooks/commit/commit-command'
import { deviceFrom, effortLabel, hasOwnTrailers } from '../hooks/commit/trailers'

const PROFILE = 'Hardware:\n\n    Hardware Overview:\n\n      Model Name: MacBook Pro\n      Model Identifier: Mac15,6\n      Chip: Apple M3 Pro\n'

type Seen = { commands: string[]; gitConfig: string }

/** Stands for the engine beneath the plugin: the session, git's config and the machine, and the Bash tool, which records what it was handed. */
function standIn(on: On, gitConfig = ''): Seen {
  const seen: Seen = { commands: [], gitConfig }
  on('session.id', () => ({ value: 'session-1' }))
  on('clock.now', () => ({ value: 1_000 }))
  on('session.cwd', () => ({ value: '/repo/hubblerc' }))
  on('process.run', (_, e) => {
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[0] === '/usr/sbin/system_profiler') return out(PROFILE)
    if (e.argv.includes('hubblerc.trailers')) return seen.gitConfig === '' ? out('', 1) : out(`${seen.gitConfig}\n`)

    return out('')
  })
  on('tool.call', (_, e) => {
    if (e.tool === 'Bash') seen.commands.push(String((e as { command?: unknown }).command))

    return { result: {} as never }
  })
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: { model: e.model, input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
  })
  on('attribution.text', (_, e) => ({ text: e.text }))

  return seen
}

/** One main-loop request at xhigh, as the engine sends it: the model and effort the next commit is signed with. */
async function request($: Engine): Promise<void> {
  for await (const chunk of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'xhigh', messageCount: 1 })) void chunk
}

async function bash($: Engine, command: string): Promise<void> {
  await $.tool.call({ tool: 'Bash', command, description: '커밋' } as never)
}

const spotsIn = (command: string) => findCommits(command)?.map(spot => command.slice(spot.at, spot.end))

// ── Finding the commits, pure ──────────────────────────────────────

test('a commit is found at the start of a command, after && or ;, in a subshell, after an assignment', () => {
  expect(spotsIn('git commit -m "x"')).toEqual(['commit'])
  expect(spotsIn('git add a.ts && git commit -m x')).toEqual(['commit'])
  expect(spotsIn('git commit -m a; git commit -m b')).toEqual(['commit', 'commit'])
  expect(spotsIn('(cd x && git commit -m y)')).toEqual(['commit'])
  expect(spotsIn('GIT_EDITOR=true git commit --amend')).toEqual(['commit'])
  expect(spotsIn('/usr/bin/git --no-pager commit -m x')).toEqual(['commit'])
})

test('git -C names the folder the commit is made in', () => {
  expect(findCommits('git -C /repo/x commit -m x')?.[0]?.dir).toBe('/repo/x')
  expect(findCommits('git -c user.name=me commit -m x')?.[0]?.dir).toBeUndefined()
})

test('an amend is told apart, by its own words only', () => {
  expect(findCommits('git commit --amend --no-edit')?.[0]?.isAmend).toBe(true)
  expect(findCommits('git commit -m "--amend"')?.[0]?.isAmend).toBe(false)
  expect(findCommits('git commit -m x && git log --amend')?.[0]?.isAmend).toBe(false)
})

test('a message, a here-document, a comment or another git command is no commit', () => {
  const claudeStyle = `git add a.ts && git commit -m "$(cat <<'EOF'\nSubject "quoted"\n\nBody mentions git commit -m\nEOF\n)"`
  expect(spotsIn(claudeStyle)).toEqual(['commit'])
  expect(spotsIn('cd sub && git commit -F - <<EOF\nmsg git commit\nEOF')).toEqual(['commit'])
  expect(spotsIn('echo "git commit"')).toEqual([])
  expect(spotsIn('# git commit\nls')).toEqual([])
  expect(spotsIn('git log --grep commit')).toEqual([])
  expect(spotsIn('git commit-tree abc')).toEqual([])
  expect(spotsIn('git status | grep commit')).toEqual([])
})

test('a command the reader cannot follow is left alone', () => {
  expect(findCommits('git commit -m "x')).toBeUndefined()
  expect(findCommits('git commit -F - <<EOF\nno end')).toBeUndefined()
  expect(findCommits('git commit -m x )')).toBeUndefined()
})

test('the trailers go right after commit, the replace setting right before it', () => {
  const command = 'git add a && git commit -m x'
  const spots = findCommits(command) ?? []
  expect(withAround(command, spots, '', ` --trailer ${shellQuote('Agent: claude')}`)).toBe("git add a && git commit --trailer 'Agent: claude' -m x")
  expect(shellQuote("it's")).toBe(`'it'\\''s'`)
})

test('the machine is its model and chip, never the computer name', () => {
  expect(deviceFrom(PROFILE)).toBe('MacBook Pro (M3 Pro)')
  expect(deviceFrom('      Model Name: MacBook Pro\n      Processor Name: Quad-Core Intel Core i7\n')).toBe('MacBook Pro (Quad-Core Intel Core i7)')
  expect(deviceFrom('      Model Name: Mac mini\n')).toBe('Mac mini')
  expect(deviceFrom('nothing here')).toBeUndefined()
})

// ── The hook ──────────────────────────────────────────────

test('a commit Claude runs is signed with the session, the model and effort its request went out at, and the machine', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, 'git add a.ts && git commit -m "Fix the box"')

  expect(seen.commands).toEqual([
    "git add a.ts && git commit --trailer 'Agent: claude' --trailer 'Session: session-1' --trailer 'Model: claude-opus-5-5' --trailer 'Effort: xhigh' --trailer 'Device: MacBook Pro (M3 Pro)' -m \"Fix the box\"",
  ])
})

test('an effort auto picked reads "auto · <level>"', () => {
  expect(effortLabel('medium', true)).toBe('auto · medium')
  expect(effortLabel('xhigh', false)).toBe('xhigh')
})

test('a repository with hubblerc.trailers false gets none; a command with no commit is untouched', async ($, on) => {
  const seen = standIn(on, 'false')
  await request($)
  await bash($, 'git commit -m x')
  await bash($, 'echo "git commit"')

  expect(seen.commands).toEqual(['git commit -m x', 'echo "git commit"'])
})

test('an amend keeps the trailers it has; the command still starts "git commit" for a permission rule', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, 'git commit --amend --no-edit')
  await bash($, 'git commit -m x')

  expect(seen.commands[0]).toBe('git commit --amend --no-edit')
  expect(seen.commands[1]?.startsWith("git commit --trailer 'Agent: claude'")).toBe(true)
})

test("Claude Code's own attribution lines are dropped from commits and pull requests; its other texts pass", async ($, on) => {
  standIn(on)

  expect((await $.attribution.text({ kind: 'commit', text: 'Co-Authored-By: Claude <noreply@anthropic.com>' })).text).toBe('')
  expect((await $.attribution.text({ kind: 'pr', text: '🤖 Generated with [Claude Code](https://claude.com/claude-code)' })).text).toBe('')
  expect((await $.attribution.text({ kind: 'exemption', text: 'an engine sentence' })).text).toBe('an engine sentence')
})

test('the Bash tool says, once, that commits get trailers and a re-issue asked for needs no question; other tools are untouched', async ($, on) => {
  on('tool.describe', (_, e) => ({ description: e.description }))
  const provider = { plugin: 'engine', tier: 'core' } as const

  const bash = await $.tool.describe({ tool: 'Bash', description: 'Executes a bash command.', provider })
  expect(bash.description.startsWith('Executes a bash command.')).toBe(true)
  expect(bash.description.split('without asking the user').length).toBe(2)

  const read = await $.tool.describe({ tool: 'Read', description: 'Reads a file.', provider })
  expect(read.description).toBe('Reads a file.')
})

test('a commit that names Agent or Session itself is left as written; Task and Run alone are not a signature', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, "git commit -m x --trailer 'Task: B-r1' --trailer 'Agent: codex' --trailer 'Session: abc'")
  await bash($, "git commit --trailer='Session: abc' -m x")
  await bash($, 'git commit -m x --trailer "Agent=codex"')
  await bash($, "git commit -m x --trailer 'Task: B-r1' --trailer 'Run: 2026-11-09-demo'")

  expect(seen.commands[0]).toBe("git commit -m x --trailer 'Task: B-r1' --trailer 'Agent: codex' --trailer 'Session: abc'")
  expect(seen.commands[1]).toBe("git commit --trailer='Session: abc' -m x")
  expect(seen.commands[2]).toBe('git commit -m x --trailer "Agent=codex"')
  expect(seen.commands[3]).toBe("git commit --trailer 'Agent: claude' --trailer 'Session: session-1' --trailer 'Model: claude-opus-5-5' --trailer 'Effort: xhigh' --trailer 'Device: MacBook Pro (M3 Pro)' -m x --trailer 'Task: B-r1' --trailer 'Run: 2026-11-09-demo'")
})

test('in a command with two commits, only the one without its own Agent or Session trailer is signed', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, "git commit -m a --trailer 'Agent: codex' && git commit -m b")

  expect(seen.commands[0]?.startsWith("git commit -m a --trailer 'Agent: codex' && git commit --trailer 'Agent: claude'")).toBe(true)
  expect(seen.commands[0]?.match(/Agent:/g)).toHaveLength(2)
  const argsOf = (command: string) => findCommits(command)?.[0]?.args ?? []
  expect(hasOwnTrailers(argsOf("git commit -m a --trailer 'Agent: codex'"))).toBe(true)
  expect(hasOwnTrailers(argsOf("git commit -m 'Agent: in a message' --trailer 'Task: A-r1'"))).toBe(false)
  expect(hasOwnTrailers(argsOf('git commit -m a'))).toBe(false)
})

test('V1-12: a trailer named in a message or in a command after the commit is no trailer of the commit', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, 'git commit -m "Document --trailer Agent: usage"')
  await bash($, 'git commit -m fix; echo "--trailer Agent: codex"')
  await bash($, 'git commit -m "--trailer Agent: x"')
  await bash($, 'git commit -m fix && echo --trailer "Session: x"')
  await bash($, "git commit -m x -- 'doc.md' ; git log --format='--trailer Agent: y'")

  expect(seen.commands).toHaveLength(5)
  for (const command of seen.commands) expect(command.startsWith("git commit --trailer 'Agent: claude' --trailer 'Session: session-1'")).toBe(true)
})

test('V1-12: the commit\'s own --trailer words count, whatever surrounds them; a message that holds the words does not', async ($, on) => {
  const seen = standIn(on)
  await request($)
  await bash($, "git commit -m 'a --trailer b' --trailer 'Agent: codex'")
  await bash($, "git add x && git commit --trailer=Session=abc -m x && echo done")
  await bash($, "git commit -m x --trailer 'Task: A-r1' && git commit -m y --trailer 'Agent: codex'")

  expect(seen.commands[0]).toBe("git commit -m 'a --trailer b' --trailer 'Agent: codex'")
  expect(seen.commands[1]).toBe('git add x && git commit --trailer=Session=abc -m x && echo done')
  // Two commits: the first has only a Task trailer and is signed, the second names its Agent and is not.
  expect(seen.commands[2]?.startsWith("git commit --trailer 'Agent: claude'")).toBe(true)
  expect(seen.commands[2]?.match(/Agent: claude/g)).toHaveLength(1)
  expect(seen.commands[2]?.endsWith("git commit -m y --trailer 'Agent: codex'")).toBe(true)
})

test('V1-10: the scanner gives the words of each command and leaves out what a message, a here-document or a comment holds', () => {
  const words = (command: string) => findCommands(command)?.map(command => command.map(word => word.text))
  expect(words("orca a b; ls -l | grep 'x y' > out.txt 2>&1")).toEqual([['orca', 'a', 'b'], ['ls', '-l'], ['grep', 'x y']])
  expect(words("cat <<'EOF'\norca orchestration worker-start\nEOF\nls")).toEqual([['cat'], ['ls']])
  expect(words('FOO=1 BAR="a b" git commit -m "a \\"b\\""')).toEqual([['git', 'commit', '-m', 'a "b"']])
  expect(words('# note\necho a # not a word\nls')).toEqual([['echo', 'a'], ['ls']])
  expect(words('echo $(date +%s) done')).toEqual([['echo', '$(…)', 'done'], ['date', '+%s']])
  expect(words('echo "unclosed')).toBeUndefined()
})
