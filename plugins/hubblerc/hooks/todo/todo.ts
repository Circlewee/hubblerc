import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import {
  addItem,
  clearDone,
  draftInsertText,
  editItem,
  editText,
  fieldRows,
  fieldTextCells,
  isStatus,
  MAX_TODOS,
  MAX_DETAIL_CHARS,
  nextStatus,
  offerText,
  oneLine,
  parseTodoRecord,
  removeItem,
  restoreItems,
  setItemStatus,
  shapeTodo,
  STATUS_MARK,
  TODO_FIELDS,
  todoListText,
  mainTreePath,
  todoStoreKey,
  todoToolItem,
  todoToolList,
  trashListText,
} from './todo-format'
import type { SidebarTab, TodoRecord, TurnRef, UserTodo, UserTodoStatus } from './todo-format'
import { askSidebarKeyboard, SIDEBAR_ID } from '../shared/pane'
import { clipCells } from '../sidebar/sidebar-format'

const turns = atom({ plugin: 'hubblerc', key: 'turns' } as const, [])
const sidebarTab = atom({ plugin: 'hubblerc', key: 'sidebarTab' } as const, 'contents')
const userTodoVersion = atom({ plugin: 'hubblerc', key: 'userTodoVersion' } as const, 0)

/** Where the sidebar's tab is kept across sessions. */
const TAB_KEY = 'sidebarTab'
/** The model's tool, as registered; the engine lists it as `mcp__hubblerc__user_todos`, the name its calls carry. */
const TOOL_NAME = 'user_todos'
const TODO_TOOL_PATTERN = /^mcp__hubblerc__user_todos$/
const TOOL_DESCRIPTION =
  "The user's own to-do and idea list for this project, apart from your task tools. Use it when the user asks about their to-dos or ideas. " +
  'list: id, status, title, detail start, the answer (#N) it was written in; with id, one item whole. ' +
  `add: one item, never split: text a one-line title, detail the context to take it up later (${MAX_DETAIL_CHARS} chars max). ` +
  'set_status: by id; set done when you finish one. ' +
  'delete: by id, to the trash; the user can restore it.'

/**
 * The project's list as last read, and the store key it was read under. Kept in the module, not in
 * state: up to 200 texts of 500 characters, and the sidebar reads state every second. A drawing
 * reads `userTodoVersion`, bumped on each change, to be drawn again.
 */
let loaded: { key: string; record: TodoRecord; signature: string } | null = null
/** Each project root's home, once found: the directory its to-dos are kept for. */
const homes = new Map<string, string>()

/**
 * The directory the project's to-dos are kept for: the session's project root, or, in a linked
 * worktree, the same place in the main working tree, so a worktree's sessions share the list of the
 * checkout they came from (2026-11-13: they saw an empty list of their own). One `git rev-parse` a
 * root a session; a root outside a repository, or a git that cannot be run, is the root itself.
 */
async function todoHome($: EngineInterface): Promise<string> {
  const root = await $.session.root()
  const known = homes.get(root)
  if (known !== undefined) return known
  let home = root
  try {
    const ran = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--show-prefix', '--git-dir', '--git-common-dir'], { cwd: root, timeoutMs: 3000 })
    if (ran.exitCode === 0) home = mainTreePath(root, ran.stdout)
  } catch {
    // Not kept: the next read asks git again.
    return root
  }
  homes.set(root, home)

  return home
}

/**
 * The last item ↗ put in the prompt box, till the next main-loop question, and how. `isInDraft`
 * false: as the box's dim suggestion, taken up by a question of its text alone. True: put into the
 * person's draft at the cursor, taken up by a question that holds its text. Sent otherwise (the item
 * erased or edited), the offer is forgotten.
 */
let offered: { id: number; text: string; isInDraft: boolean } | null = null

/**
 * The items the last ✕ or "완료 N개 지우기" moved to the trash, by their project's key: what
 * "↶ 되돌리기" brings back, and when. Gone on the next change to the list made in this session (a
 * write, a status, a delete, an edit), on ↗, with the session, and at the first question, answer's end
 * or prompt edit once UNDO_MS passed. The module's, not state: a press writes it.
 */
let undo: { key: string; ids: number[]; at: number } | null = null
/** How long "↶ 되돌리기" stays: looked at on events, no timer of its own. */
const UNDO_MS = 5 * 60_000

/**
 * The item the sidebar's field edits, by its project's key and id, and the key of the field this edit
 * draws; `sawFocus` once a drawing found the pane holding the keyboard. Esc never reaches a pane's
 * field (it hands the keyboard back), so the pane losing the keyboard while editing is the cancel: a
 * click elsewhere cancels too. Gone with a reload or the item.
 */
let editing: { key: string; id: number; field: string; sawFocus: boolean } | null = null
/** Edits started since the module loaded: with the time, what makes each edit's field key new. */
let edits = 0
/**
 * The rows the field keyed `field` asks for, as a change of its text last left them; null until one.
 * The module's: a drawing reads it, and only a change of the rows draws again.
 */
let typedRows: { field: string; rows: number } | null = null

/** The key of the field that writes an item. */
export const ADD_FIELD_KEY = 'todo-input'

/** At session.start: the tab chosen in an earlier session, the project's list, and the model's tool. */
export async function startTodos($: EngineInterface): Promise<void> {
  loaded = null
  offered = null
  undo = null
  editing = null
  typedRows = null
  const tab = await $.store.get(TAB_KEY).catch(() => undefined)
  if (tab === 'contents' || tab === 'todo') await update($, sidebarTab, () => tab)
  await refreshTodos($).catch(() => undefined)
  await $.tool
    .register({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'set_status', 'delete'] },
          id: { type: 'integer', description: 'set_status, delete: the item; list: one item whole' },
          text: { type: 'string', description: 'add: the title, one short line' },
          detail: { type: 'string', description: 'add: what goes with it' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'on_hold'], description: 'set_status: the new status' },
        },
        required: ['action'],
      },
    })
    .catch(() => undefined)
}

/**
 * Reads the project's list again: another session may have changed it. At session.start, as a
 * main-loop answer starts, on a press of a tab, and on the 30-second tick while the sidebar shows.
 */
export async function refreshTodos($: EngineInterface): Promise<void> {
  const key = todoStoreKey(await todoHome($))
  await keep($, key, parseTodoRecord(await $.store.get(key)))
}

/** The list for a drawing, read from the store when the module has none (a fresh copy of it). */
export async function todosForDrawing($: EngineInterface): Promise<UserTodo[]> {
  if (loaded === null) {
    try {
      const key = todoStoreKey(await todoHome($))
      const record = parseTodoRecord(await $.store.get(key))
      // No state is written while drawing: the module keeps it, the next change bumps the version.
      loaded = { key, record, signature: JSON.stringify(record) }
    } catch {
      return []
    }
  }

  return loaded.record.items
}

/** The project's items as the store holds them now. */
export async function currentTodos($: EngineInterface): Promise<UserTodo[]> {
  await refreshTodos($)

  return loaded?.record.items ?? []
}

/** Keeps a record read or written, and redraws the readers when it changed. */
async function keep($: EngineInterface, key: string, record: TodoRecord): Promise<void> {
  const signature = JSON.stringify(record)
  if (loaded !== null && loaded.key === key && loaded.signature === signature) return
  loaded = { key, record, signature }
  await update($, userTodoVersion, n => n + 1)
}

/** Draws the readers again: what the module keeps beside the list (the undo, the edit, a suggestion) changed. */
export async function redrawTodos($: EngineInterface): Promise<void> {
  await redraw($)
}

async function redraw($: EngineInterface): Promise<void> {
  await update($, userTodoVersion, n => n + 1)
}

/**
 * A change, made on the list as the store holds it now (another session may have written since it
 * was read), then written back. `change` answers null to leave the list as it is. Any change takes
 * the undo away: the one a delete leaves is set after it.
 */
export async function changeTodos($: EngineInterface, change: (record: TodoRecord) => TodoRecord | null): Promise<TodoRecord | null> {
  const key = todoStoreKey(await todoHome($))
  const current = parseTodoRecord(await $.store.get(key))
  const next = change(current)
  if (undo !== null) {
    undo = null
    await redraw($)
  }
  if (next === null) {
    await keep($, key, current)

    return null
  }
  await $.store.set(key, next)
  await keep($, key, next)

  return next
}

/** The answer running now, or the last one, by its number in this session; 0 before the first. */
export async function currentTurn($: EngineInterface): Promise<TurnRef> {
  const list = await read($, turns)
  const session = await $.session.id().catch(() => '')

  return { turn: list.length, session }
}

type AddOutcome = { item: UserTodo; isClipped: boolean } | { error: 'empty' | 'full' }

/** Writes a new waiting item, with when and in which answer it was written. */
export async function addTodo($: EngineInterface, text: string, detail?: string): Promise<AddOutcome> {
  const cleaned = shapeTodo(text, detail)
  if (cleaned.text === '') return { error: 'empty' }
  const written = await currentTurn($)
  const at = await $.clock.now()
  const added: { item?: UserTodo } = {}
  await changeTodos($, record => {
    const result = addItem(record, cleaned.text, at, written, cleaned.detail)
    if (result !== null) added.item = result.item

    return result?.record ?? null
  })

  return added.item === undefined ? { error: 'full' } : { item: added.item, isClipped: cleaned.isClipped }
}

const CLIPPED_TEXT = `세부 내용이 ${MAX_DETAIL_CHARS}자가 넘어 앞부분만 적었습니다.`

const FULL_TEXT = `할 일이 ${MAX_TODOS}개라 더 적을 수 없습니다. 완료한 것을 지운 뒤 적어 주세요.`

/** A press's or a field's change: a failure (the store full or unreadable) said in a toast, not lost. */
async function pressed($: EngineInterface, work: () => Promise<unknown>): Promise<void> {
  await work().catch((error: unknown) => {
    $.ui.toast(`할 일을 저장하지 못했습니다: ${String(error)}`)
  })
}

/**
 * The value the field that writes draws: '' and absent by turns. The engine drops what a field holds
 * when the value it is drawn with changes (engine 2.1.325, read), and its own emptying after Enter did
 * not happen on screen (2026-11-16, the item written, its text left in the field). It empties a field
 * only when the input's chain settles on an answer [guess: why that one did not is not known], so each
 * Enter draws the other value.
 */
let addFieldValue: '' | undefined

export function addFieldDrawnValue(): '' | undefined {
  return addFieldValue
}

/**
 * The sidebar's field, on Enter: a new item, the first line its title and the lines after it (Shift+Enter)
 * its detail; a refusal as a toast. The field is emptied either way, one row again.
 */
export async function addTodoFromField($: EngineInterface, text: string): Promise<void> {
  typedRows = null
  addFieldValue = addFieldValue === undefined ? '' : undefined
  await pressed($, async () => {
    const outcome = await addTodo($, text)
    if ('item' in outcome) {
      if (outcome.isClipped) $.ui.toast(CLIPPED_TEXT)

      return
    }
    if (outcome.error === 'full') $.ui.toast(FULL_TEXT)
  })
}

/**
 * `/todo 내용` writes an item; `/todo` alone lists them. `/todo 수정 <번호> <내용>`, `/todo 휴지통` and
 * `/todo 복원 <번호>` only as written so: `/todo 수정 버튼 색` (no number) is an item to write.
 */
export async function runTodoCommand($: EngineInterface, args: string): Promise<string> {
  const text = args.trim()
  if (text === '') {
    await refreshTodos($)

    return todoListText(loaded?.record.items ?? [])
  }
  const [word = ''] = text.split(/\s/, 1)
  const rest = text.slice(word.length).trim()
  const numbered = /^(\d+)(?:\s+([\s\S]*))?$/.exec(rest)
  if (word === '휴지통' && rest === '') {
    await refreshTodos($)

    return trashListText(loaded?.record.trash ?? [])
  }
  if (word === '복원' && numbered !== null && numbered[2] === undefined) return restoreTodo($, Number(numbered[1]))
  if (word === '수정' && numbered !== null) {
    const id = Number(numbered[1])
    const outcome = await editTodo($, id, numbered[2] ?? '')
    if ('error' in outcome) return outcome.error === 'empty' ? `새 내용이 없습니다: /todo 수정 ${id} <내용>` : `${id}번 할 일이 없습니다. /todo로 번호를 보세요.`

    return `고쳤습니다: ${id}. ${clipCells(oneLine(outcome.item.text), 60)}${outcome.isClipped ? ` (세부 내용은 ${MAX_DETAIL_CHARS}자까지)` : ''}`
  }
  const outcome = await addTodo($, args)
  if ('error' in outcome) return outcome.error === 'full' ? FULL_TEXT : '적을 내용이 없습니다.'

  const detail = outcome.item.detail === undefined ? '' : ` (+detail ${[...outcome.item.detail].length}자${outcome.isClipped ? `, ${MAX_DETAIL_CHARS}자까지` : ''})`

  return `할 일에 적었습니다: ${clipCells(oneLine(outcome.item.text), 60)}${detail}`
}

/** A press on an item's sign: its next status. A press sets no answer number. */
export async function cycleTodo($: EngineInterface, id: number): Promise<void> {
  await pressed($, () =>
    changeTodos($, record => {
      const item = record.items.find(other => other.id === id)

      return item === undefined ? null : setItemStatus(record, id, nextStatus(item.status))
    }),
  )
}

/** ✕: the item to the trash; "↶ 되돌리기" brings it back until the next change. */
export async function deleteTodo($: EngineInterface, id: number): Promise<void> {
  await pressed($, async () => {
    const at = await $.clock.now()
    if ((await changeTodos($, record => removeItem(record, id, at))) !== null) await leaveUndo($, [id])
  })
}

/** "완료 N개 지우기": the done items to the trash, "↶ 되돌리기" bringing them all back. */
export async function clearDoneTodos($: EngineInterface): Promise<void> {
  await pressed($, async () => {
    const at = await $.clock.now()
    const gone: number[] = []
    await changeTodos($, record => {
      gone.push(...record.items.filter(item => item.status === 'done').map(item => item.id))

      return gone.length > 0 ? clearDone(record, at) : null
    })
    if (gone.length > 0) await leaveUndo($, gone)
  })
}

async function leaveUndo($: EngineInterface, ids: number[]): Promise<void> {
  undo = { key: todoStoreKey(await todoHome($)), ids, at: await $.clock.now() }
  await redraw($)
}

/** At a question, an answer's end or a prompt edit: "↶ 되돌리기" gone once UNDO_MS passed since the delete. */
export async function expireUndo($: EngineInterface): Promise<void> {
  if (undo === null || (await $.clock.now()) - undo.at < UNDO_MS) return
  undo = null
  await redraw($)
}

/** How many items "↶ 되돌리기" brings back for the list drawn; 0: no button. */
export function undoCount(): number {
  return undo !== null && loaded !== null && undo.key === loaded.key ? undo.ids.length : 0
}

/** "↶ 되돌리기": the items of the last delete back from the trash as they were. */
export async function undoDelete($: EngineInterface): Promise<void> {
  const pending = undo
  if (pending === null) return
  await pressed($, async () => {
    const back = await changeTodos($, record => restoreItems(record, pending.ids)?.record ?? null)
    if (back === null) $.ui.toast('되돌릴 항목이 휴지통에 없습니다(다른 세션에서 되살렸거나 목록이 가득 찼습니다).')
  })
}

/**
 * A press on an item's text: the field below edits it (filled with the text), and the keyboard moved
 * there in one press. A mouse press leaves the keys in the prompt, and `$.ui.focus` moves the ring of
 * a pane holding them only: so the pane asks for them first (`askSidebarKeyboard`). Refused (text in
 * the prompt box, a dialog), a second press on the field is still needed. The edit is not cancelled
 * meanwhile: it ends on the pane losing the keyboard only once it held it (`editTarget`).
 */
export async function startEditTodo($: EngineInterface, id: number): Promise<void> {
  const key = loaded?.key
  if (key === undefined) return
  edits += 1
  const field = `todo-edit-${id}-${(await $.clock.now()).toString(36)}-${edits}`
  editing = { key, id, field, sawFocus: false }
  await redraw($)
  await askSidebarKeyboard($).catch(() => undefined)
  // Refused, the field still takes a second press (the `/todo` line saying why went, 2026-11-06).
  await $.ui.focus({ requestId: SIDEBAR_ID, key: field }).catch(() => undefined)
}

/**
 * The key of the field the current edit draws ('' while none): a field of its own, so leaving the
 * edit draws the empty one afresh, and new to each edit. The engine keeps what a field holds by its
 * key, and a field Enter emptied came back empty over its `value` when the same item was edited again
 * under the same key (2026-11-05, on screen); a key it has not seen takes the `value`.
 */
export function editFieldKey(): string {
  return editing?.field ?? ''
}

/**
 * While drawing: the rows of the field shown in a pane `columns` wide, the one that edits `edited`
 * or the one that writes: as its typing left them, else what the edited text needs (one, empty).
 */
export function todoFieldRows(edited: UserTodo | null, columns: number): number {
  const key = edited === null ? ADD_FIELD_KEY : editFieldKey()
  if (typedRows?.field === key) return typedRows.rows

  return edited === null ? 1 : fieldRows(editText(edited), fieldTextCells(columns, TODO_FIELDS.edit))
}

/**
 * A change of a field's text (`onInput`, every key typed): the rows it needs kept, and the pane drawn
 * again only when they differ from the `drawn` ones, the field taller as its text wraps. The engine
 * keeps what a field holds by its key, so the drawing does not lose the typing [guess: from the
 * edit field keeping its own text over an unchanged `value`, 2026-11-05].
 */
export async function noteFieldText($: EngineInterface, field: string, kind: keyof typeof TODO_FIELDS, text: string, columns: number, drawn: number): Promise<void> {
  const rows = fieldRows(text, fieldTextCells(columns, TODO_FIELDS[kind]))
  typedRows = { field, rows }
  if (rows !== drawn) await redraw($)
}

/**
 * While drawing: the item the field edits, or null. The edit ends here, in the module, when its item
 * is gone, the project changed, or the pane, having held the keyboard, let it go (Esc, a click away).
 */
export function editTarget(items: readonly UserTodo[], isFocused: boolean): UserTodo | null {
  const current = editing
  const item = current !== null && loaded !== null && current.key === loaded.key ? items.find(other => other.id === current.id) : undefined
  if (current === null || item === undefined) {
    editing = null

    return null
  }
  if (isFocused) {
    current.sawFocus = true
  } else if (current.sawFocus) {
    editing = null

    return null
  }

  return item
}

/** The edit field, on Enter: the text saved (status and answers kept); empty, the edit cancelled. */
export async function saveEditFromField($: EngineInterface, id: number, value: string): Promise<void> {
  editing = null
  typedRows = null
  if (value.trim() === '') {
    await redraw($)

    return
  }
  await pressed($, async () => {
    const outcome = await editTodo($, id, value, 'whole')
    if ('error' in outcome) $.ui.toast(outcome.error === 'missing' ? '고칠 항목이 목록에 없습니다.' : '내용이 비어 있습니다.')
    else if (outcome.isClipped) $.ui.toast(CLIPPED_TEXT)
  })
  await redraw($)
}

type EditOutcome = { item: UserTodo; isClipped: boolean } | { error: 'empty' | 'missing' }

/**
 * Item `id` rewritten, its status and answers kept. `whole` (the edit field, which holds the title and
 * the detail under it): the detail is what follows the first line, none when nothing does. `title`
 * (`/todo 수정`): a line alone keeps the detail; a text long enough to be split replaces it.
 */
export async function editTodo($: EngineInterface, id: number, text: string, scope: 'whole' | 'title' = 'title'): Promise<EditOutcome> {
  const cleaned = shapeTodo(text)
  if (cleaned.text === '') return { error: 'empty' }
  const detail = cleaned.detail ?? (scope === 'whole' ? null : undefined)
  const changed = await changeTodos($, record => editItem(record, id, cleaned.text, detail))
  const item = changed?.items.find(other => other.id === id)

  return item === undefined ? { error: 'missing' } : { item, isClipped: cleaned.isClipped }
}

/** `/todo 복원 <번호>`: a deleted item back as it was. */
async function restoreTodo($: EngineInterface, id: number): Promise<string> {
  let reason = ''
  const changed = await changeTodos($, record => {
    if (!(record.trash ?? []).some(item => item.id === id)) reason = `휴지통에 ${id}번이 없습니다. /todo 휴지통으로 번호를 보세요.`
    else if (record.items.length >= MAX_TODOS) reason = FULL_TEXT

    return reason === '' ? (restoreItems(record, [id])?.record ?? null) : null
  })
  const item = changed?.items.find(other => other.id === id)
  if (item === undefined) return reason || `${id}번을 되살리지 못했습니다.`

  return `되살렸습니다: ${id}. ${STATUS_MARK[item.status]} ${clipCells(oneLine(item.text), 60)}`
}

/**
 * ↗ on a waiting item: offered as the prompt box's dim suggestion, Tab to take, which the box shows
 * only while it is empty and no answer runs. Else (text in the box, an answer running) the text goes
 * into the draft at the cursor, a space put between it and a word on either side (`draftInsertText`).
 * A question sent while an answer runs waits in the queue, taken to come as the next turn.start (not
 * yet seen on screen), and is matched there. Refused there too (a dialog holds the keys, no box), a
 * toast says so.
 */
export async function offerTodo($: EngineInterface, item: UserTodo): Promise<void> {
  if (undo !== null) {
    undo = null
    await redraw($)
  }
  const text = offerText(item)
  // A detail goes in as a draft: a dim suggestion of several lines is not known to show [guess].
  const shown = item.detail === undefined ? await $.prompt.suggest({ text }).catch(() => ({ isShown: false })) : { isShown: false }
  if (shown.isShown) {
    offered = { id: item.id, text, isInDraft: false }

    return
  }
  // The engine's read never rejects; a box it cannot read is taken as empty (nothing to space from).
  const box = await $.prompt.read().catch(() => ({ text: '', cursor: 0 }))
  const filled = await $.prompt.fill({ text: draftInsertText(box, text), mode: 'insert' }).catch(() => ({ isFilled: false }))
  if (filled.isFilled) {
    offered = { id: item.id, text, isInDraft: true }

    return
  }
  $.ui.toast('입력창에 넣지 못했습니다. 대화상자가 열려 있으면 닫고 다시 누르세요.')
}

/**
 * At a main-loop turn's start, after its record opened: the list read again, and an item offered by
 * its ↗ and sent is taken up by this answer (in progress, its number). Sent is, for a suggestion, a
 * question of its text alone (spaces around aside); for a draft it went into, a question holding it.
 * Answers whether an item was taken up so: the question then needs no judging against the to-dos.
 */
export async function startTodoTurn($: EngineInterface, text: string): Promise<boolean> {
  const pending = offered
  offered = null
  if (pending === null || !isOfferSent(pending, text)) {
    await refreshTodos($)

    return false
  }
  const taken = await currentTurn($)

  return (await changeTodos($, record => setItemStatus(record, pending.id, 'in_progress', taken))) !== null
}

/** Whether the question sent carries the offer as it was put in: alone as a suggestion, anywhere in a draft. */
function isOfferSent(offer: { text: string; isInDraft: boolean }, question: string): boolean {
  const wanted = offer.text.trim()

  return offer.isInDraft ? question.includes(wanted) : question.trim() === wanted
}

/** A press on a tab: kept for the next session, and the list read again. */
export async function selectTab($: EngineInterface, tab: SidebarTab): Promise<void> {
  await update($, sidebarTab, () => tab)
  await $.store.set(TAB_KEY, tab).catch(() => undefined)
  await refreshTodos($).catch(() => undefined)
}

/**
 * While an item is edited, the person moves the sidebar's focus ring to its field alone: Up and Down
 * past the field's first or last row, and Tab, moved it to another item's buttons (2026-11-16,
 * reported; the engine raises `ui.focus` for those moves, 2.1.325 read). Held only once the ring had
 * reached the field, it still moved on screen [guess: that landing was not seen], so it is held from
 * the edit's start. A plugin's move (`$.ui.focus`) passes. A click is a person's move too, so a press
 * elsewhere does not take the ring while editing [guess: whether the press itself still runs is not
 * known]; Esc ends the edit (`editTarget`) and the ring is free again.
 */
export function holdEditFocus(on: On): void {
  on('ui.focus', { requestId: SIDEBAR_ID }, async ($, e, next) => {
    const current = editing
    if (current === null || e.origin.kind !== 'person' || e.element === current.field) return next(e)

    return { deny: 'the edit field keeps the keyboard until the edit ends' }
  })
}

/**
 * The model's tool: `list`, `add`, `delete` (to the trash), and `set_status`, which sets the answer it runs in on an item
 * it takes up or finishes. A call it cannot do is refused with the reason.
 */
export function serveTodoTool(on: On): void {
  // A pattern: the types list a registered tool's name only once this machine's session has loaded it.
  on('tool.call', { tool: TODO_TOOL_PATTERN }, async ($, e) => {
    try {
      return await answerTodoTool($, e as unknown as Record<string, unknown>)
    } catch (error) {
      return { deny: `The user's to-do list could not be read or written: ${String(error)}` }
    }
  }).catch(() => ({ deny: "The user's to-do list could not be read or written." }))
}

/** What the tool answers a call: the text the model reads, or why it was refused. */
export async function answerTodoTool($: EngineInterface, input: Record<string, unknown>): Promise<{ result: string } | { deny: string }> {
  const action = input.action
  if (action === 'list') {
    await refreshTodos($)
    const items = loaded?.record.items ?? []
    if (input.id === undefined) return { result: todoToolList(items, await currentTurn($)) }
    const one = items.find(item => item.id === input.id)

    return one === undefined ? { deny: `No item has id ${String(input.id)}; list without an id to see them.` } : { result: todoToolItem(one) }
  }
  if (action === 'add') {
    if (typeof input.text !== 'string') return { deny: 'add needs text.' }
    if (input.detail !== undefined && typeof input.detail !== 'string') return { deny: 'detail must be a string.' }
    const outcome = await addTodo($, input.text, input.detail)
    if ('error' in outcome) return { deny: outcome.error === 'full' ? `The list is full (${MAX_TODOS} items).` : 'add needs a non-empty text.' }
    const notes = [
      ...(input.detail === undefined && outcome.item.detail !== undefined ? ['the text was long, so its start is the title and all of it the detail'] : []),
      ...(outcome.isClipped ? [`the detail was cut to its first ${MAX_DETAIL_CHARS} characters`] : []),
    ]

    return { result: `Added id ${outcome.item.id}${notes.length > 0 ? ` (${notes.join('; ')})` : ''}.` }
  }
  if (action === 'set_status') {
    const id = input.id
    const status: unknown = input.status
    if (typeof id !== 'number' || !Number.isInteger(id)) return { deny: 'set_status needs an integer id.' }
    if (!isStatus(status)) return { deny: 'set_status needs status: pending, in_progress, done or on_hold.' }
    const taken = await currentTurn($)
    const changed = await changeTodos($, record => setItemStatus(record, id, status as UserTodoStatus, taken))
    if (changed === null) return { deny: `No item has id ${id}.` }

    return { result: `id ${id} is now ${status}.` }
  }

  if (action === 'delete') {
    const id = input.id
    if (typeof id !== 'number' || !Number.isInteger(id)) return { deny: 'delete needs an integer id.' }
    await refreshTodos($)
    if (!(loaded?.record.items ?? []).some(item => item.id === id)) return { deny: `No item has id ${id}.` }
    await deleteTodo($, id)

    return { result: `id ${id} moved to the trash (the user can restore it).` }
  }

  return { deny: 'action must be list, add, set_status or delete.' }
}
