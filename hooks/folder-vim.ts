import type { FolderVimState } from '../types'

type Edit = { draft: string; state: FolderVimState }

const WORD_CLASS_SPACE = 0
const WORD_CLASS_WORD = 1
const WORD_CLASS_PUNCTUATION = 2

export const insertStateAtEnd = (text: string): FolderVimState => ({ mode: 'insert', cursor: text.length, pending: '', text })

export const enterNormalState = (state: FolderVimState, text: string): FolderVimState => ({
  mode: 'normal',
  cursor: Math.min(Math.max(state.cursor - 1, 0), Math.max(text.length - 1, 0)),
  pending: '',
})

const classOf = (character: string | undefined): number => {
  if (character === undefined || /\s/.test(character)) {
    return WORD_CLASS_SPACE
  }

  return /[\p{L}\p{N}_]/u.test(character) ? WORD_CLASS_WORD : WORD_CLASS_PUNCTUATION
}

const nextWordStart = (text: string, index: number): number => {
  let cursor = index
  const startClass = classOf(text[cursor])

  while (cursor < text.length && startClass !== WORD_CLASS_SPACE && classOf(text[cursor]) === startClass) {
    cursor += 1
  }

  while (cursor < text.length && classOf(text[cursor]) === WORD_CLASS_SPACE) {
    cursor += 1
  }

  return cursor
}

const previousWordStart = (text: string, index: number): number => {
  let cursor = index

  while (cursor > 0 && classOf(text[cursor - 1]) === WORD_CLASS_SPACE) {
    cursor -= 1
  }

  const startClass = classOf(text[cursor - 1])

  while (cursor > 0 && classOf(text[cursor - 1]) === startClass) {
    cursor -= 1
  }

  return cursor
}

const wordEnd = (text: string, index: number): number => {
  let cursor = index + 1

  while (cursor < text.length && classOf(text[cursor]) === WORD_CLASS_SPACE) {
    cursor += 1
  }

  const endClass = classOf(text[cursor])

  while (cursor + 1 < text.length && classOf(text[cursor + 1]) === endClass) {
    cursor += 1
  }

  return Math.min(cursor, text.length - 1)
}

type Motion = { target: number; isInclusive: boolean }

const motionOf = (key: string, text: string, cursor: number): Motion | undefined => {
  const lastIndex = Math.max(text.length - 1, 0)

  switch (key) {
    case 'h':
      return { target: Math.max(cursor - 1, 0), isInclusive: false }
    case 'l':
      return { target: Math.min(cursor + 1, lastIndex), isInclusive: false }
    case '0':
    case '^':
      return { target: 0, isInclusive: false }
    case '$':
      return { target: lastIndex, isInclusive: true }
    case 'w':
      return { target: nextWordStart(text, cursor), isInclusive: false }
    case 'b':
      return { target: previousWordStart(text, cursor), isInclusive: false }
    case 'e':
      return { target: wordEnd(text, cursor), isInclusive: true }
    default:
      return undefined
  }
}

const normalAt = (cursor: number, text: string): FolderVimState => ({
  mode: 'normal',
  cursor: Math.min(Math.max(cursor, 0), Math.max(text.length - 1, 0)),
  pending: '',
})

const insertAt = (cursor: number, text: string): FolderVimState => ({
  mode: 'insert',
  cursor: Math.min(Math.max(cursor, 0), text.length),
  pending: '',
})

const removeRange = (text: string, start: number, end: number): string => text.slice(0, start) + text.slice(end)

const applyOperator = (operator: string, key: string, draft: string, cursor: number): Edit => {
  if (key === operator) {
    return { draft: '', state: operator === 'c' ? insertAt(0, '') : normalAt(0, '') }
  }

  const motion = motionOf(key, draft, cursor)

  if (motion === undefined || draft === '') {
    return { draft, state: normalAt(cursor, draft) }
  }

  const start = Math.min(cursor, motion.target)
  const end = motion.target >= cursor ? motion.target + (motion.isInclusive ? 1 : 0) : cursor
  const nextDraft = removeRange(draft, start, end)

  return { draft: nextDraft, state: operator === 'c' ? insertAt(start, nextDraft) : normalAt(start, nextDraft) }
}

export const handleNormalKey = (draft: string, state: FolderVimState, key: string): Edit => {
  if (state.pending !== '') {
    return applyOperator(state.pending, key, draft, state.cursor)
  }

  const motion = motionOf(key, draft, state.cursor)

  if (motion !== undefined) {
    return { draft, state: normalAt(motion.target, draft) }
  }

  const removedAtCursor = removeRange(draft, state.cursor, state.cursor + 1)
  const removedBeforeCursor = removeRange(draft, Math.max(state.cursor - 1, 0), state.cursor)
  const removedFromCursor = draft.slice(0, state.cursor)

  switch (key) {
    case 'v':
      return { draft, state: { mode: 'visual', cursor: state.cursor, anchor: state.cursor, pending: '' } }
    case 'd':
    case 'c':
      return { draft, state: { ...state, pending: key } }
    case 'x':
      return { draft: removedAtCursor, state: normalAt(state.cursor, removedAtCursor) }
    case 'X':
      return { draft: removedBeforeCursor, state: normalAt(state.cursor - 1, removedBeforeCursor) }
    case 'D':
      return { draft: removedFromCursor, state: normalAt(state.cursor - 1, removedFromCursor) }
    case 'C':
      return { draft: removedFromCursor, state: insertAt(state.cursor, removedFromCursor) }
    case 's':
      return { draft: removedAtCursor, state: insertAt(state.cursor, removedAtCursor) }
    case 'S':
      return { draft: '', state: insertAt(0, '') }
    case 'i':
      return { draft, state: insertAt(state.cursor, draft) }
    case 'a':
      return { draft, state: insertAt(state.cursor + 1, draft) }
    case 'I':
      return { draft, state: insertAt(0, draft) }
    case 'A':
      return { draft, state: insertAt(draft.length, draft) }
    default:
      return { draft, state }
  }
}

export const handleInsertKey = (draft: string, state: FolderVimState, key: string): Edit | undefined => {
  const { cursor } = state
  const at = (nextCursor: number): FolderVimState => insertAt(nextCursor, draft)

  switch (key) {
    case 'backspace': {
      const nextDraft = removeRange(draft, Math.max(cursor - 1, 0), cursor)

      return { draft: nextDraft, state: insertAt(cursor - 1, nextDraft) }
    }
    case 'delete':
      return { draft: removeRange(draft, cursor, cursor + 1), state: at(cursor) }
    case 'left':
      return { draft, state: at(cursor - 1) }
    case 'right':
      return { draft, state: at(cursor + 1) }
    case 'home':
      return { draft, state: at(0) }
    case 'end':
      return { draft, state: at(draft.length) }
    case 'space': {
      const nextDraft = `${draft.slice(0, cursor)} ${draft.slice(cursor)}`

      return { draft: nextDraft, state: insertAt(cursor + 1, nextDraft) }
    }
    default:
      if (key.length !== 1) {
        return undefined
      }

      const nextDraft = `${draft.slice(0, cursor)}${key}${draft.slice(cursor)}`

      return { draft: nextDraft, state: insertAt(cursor + 1, nextDraft) }
  }
}

const NORMAL_KEY_ALIASES: Record<string, string> = { left: 'h', right: 'l', backspace: 'h', home: '0', end: '$', space: 'l' }

export const normalKeyOf = (key: string): string => NORMAL_KEY_ALIASES[key] ?? key

export const handleVisualKey = (draft: string, state: FolderVimState, key: string): Edit => {
  const anchor = state.anchor ?? state.cursor
  const start = Math.min(anchor, state.cursor)
  const end = Math.max(anchor, state.cursor) + 1
  const removed = removeRange(draft, start, end)
  const motion = motionOf(key, draft, state.cursor)

  if (motion !== undefined) {
    return { draft, state: { ...state, cursor: motion.target, anchor } }
  }

  switch (key) {
    case 'o':
      return { draft, state: { ...state, cursor: anchor, anchor: state.cursor } }
    case 'd':
    case 'x':
      return { draft: removed, state: normalAt(start, removed) }
    case 'c':
    case 's':
      return { draft: removed, state: insertAt(start, removed) }
    case 'v':
      return { draft, state: normalAt(state.cursor, draft) }
    default:
      return { draft, state }
  }
}

type FieldView = { text: string; cursor: number; selectionStart: number; selectionEnd: number }

export const sliceFieldView = ({
  text,
  cursor,
  selectionStart,
  selectionEnd,
  columns,
}: FieldView & { columns: number }): FieldView => {
  if (text.length + 1 <= columns) {
    return { text, cursor, selectionStart, selectionEnd }
  }

  const start = Math.min(Math.max(cursor - columns + 2, 0), text.length + 1 - columns)
  const visible = text.slice(start, start + columns)
  const shown = start > 0 ? `…${visible.slice(1)}` : visible
  const shift = (index: number): number => Math.min(Math.max(index - start, 0), shown.length)

  return { text: shown, cursor: shift(cursor), selectionStart: shift(selectionStart), selectionEnd: shift(selectionEnd) }
}
