import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { ClaudeMdScope, FolderVimState, FavoriteGroup, FavoriteGroupState, GitInfo, GroupKind, GroupViewState, LoadedInstructionFile, PaneTab, PullRequest, RateLimitReading, SessionModel, UsageReading } from '../types'
import {
  basename,
  effortPercent,
  fitBarWidth,
  formatDuration,
  formatRateLimitLabel,
  formatSeconds,
  formatTokens,
  isRateLimitReading,
  modelColor,
  padToWidth,
  shortenHomePath,
  shortenModel,
  splitBar,
  usageColor,
} from './format'
import { enterNormalState, handleInsertKey, handleNormalKey, handleVisualKey, insertStateAtEnd, normalKeyOf, sliceFieldView } from './folder-vim'

const PANE_ID = 'session-panel'
const folderLookup: { home: string | undefined; sessionRoot: string } = { home: undefined, sessionRoot: '/' }
const PANE_TITLE = '세션 패널'
const FOCUS_RETRY_MS = 150
const PULL_REQUEST_RECHECK_MS = 5 * 60_000
const AGENT_REDRAW_MS = 2_000
const UPTIME_REDRAW_MS = 60_000
const AGENT_LIMIT = 8
const LABEL_WIDTH = 10
const RATE_LIMIT_KINDS = ['five_hour', 'seven_day']
const HINT_COLOR = '#5c6370'
const BAR_RESERVED_COLUMNS = 25
const EFFORT_BAR_WIDTH = 5
const FRAME_COLUMNS = 4
const HINT_SEPARATOR = ' · '
const HIDDEN_HINT_PART = /^[⧉←→↑↓]|\b\d+ (agents?|shells?|tasks?)\b/
const INPUT_RESERVED_COLUMNS = 7
const EDITOR_RESERVED_COLUMNS = 20
const MIN_INPUT_COLUMNS = 10
const FOLDER_SUGGESTION_LIMIT = 8
const HIDDEN_SUBMIT_LABEL = ' '

const MCP_STATE_MARKS: Record<string, { mark: string; color: string; label: string }> = {
  connected: { mark: '●', color: '#4ade80', label: '연결' },
  pending: { mark: '◌', color: '#facc15', label: '연결 중' },
  'needs-auth': { mark: '◍', color: '#fb923c', label: '인증 필요' },
  failed: { mark: '✗', color: '#f87171', label: '실패' },
  disabled: { mark: '○', color: HINT_COLOR, label: '꺼짐' },
}

const PANE_TABS: { id: PaneTab; label: string }[] = [
  { id: 'limits', label: '한도' },
  { id: 'agents', label: 'agent' },
  { id: 'git', label: 'git' },
  { id: 'claude-md', label: 'CLAUDE.md' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skills', label: '스킬' },
]

const MCP_STATE_ORDER = ['connected', 'pending', 'needs-auth', 'failed', 'disabled']

const EMPTY_GIT_INFO: GitInfo = { pullRequestCheckedAt: 0 }

const EMPTY_GROUP_VIEW: GroupViewState = { groups: [], assigning: '', edit: '', draft: '', pendingDelete: '' }
const EMPTY_GROUP_STATE: FavoriteGroupState = { skills: EMPTY_GROUP_VIEW, mcp: EMPTY_GROUP_VIEW }

const sessionModelAtom = atom({ plugin: 'session-panel', key: 'sessionModel' } as const, {}, { shape: 'v1' })
const gitInfoAtom = atom({ plugin: 'session-panel', key: 'gitInfo' } as const, EMPTY_GIT_INFO, { shape: 'v1' })
const usageReadingAtom = atom({ plugin: 'session-panel', key: 'usageReading' } as const, { rateLimits: [] }, { shape: 'v1' })
const activeTabAtom = atom({ plugin: 'session-panel', key: 'activeTab' } as const, 'limits', { shape: 'v1' })
const mcpSearchQueryAtom = atom({ plugin: 'session-panel', key: 'mcpSearchQuery' } as const, '', { shape: 'v1' })
const skillSearchQueryAtom = atom({ plugin: 'session-panel', key: 'skillSearchQuery' } as const, '', { shape: 'v1' })
const mcpSearchOpenAtom = atom({ plugin: 'session-panel', key: 'mcpSearchOpen' } as const, false, { shape: 'v1' })
const skillSearchOpenAtom = atom({ plugin: 'session-panel', key: 'skillSearchOpen' } as const, false, { shape: 'v1' })
const favoriteGroupStateAtom = atom({ plugin: 'session-panel', key: 'favoriteGroupState' } as const, EMPTY_GROUP_STATE, { shape: 'v2' })
const loadedInstructionsAtom = atom({ plugin: 'session-panel', key: 'loadedInstructions' } as const, [], { shape: 'v1' })
const sessionFolderEditAtom = atom({ plugin: 'session-panel', key: 'sessionFolderEdit' } as const, false, { shape: 'v1' })
const sessionFolderDraftAtom = atom({ plugin: 'session-panel', key: 'sessionFolderDraft' } as const, '', { shape: 'v1' })
const sessionFolderVimAtom = atom({ plugin: 'session-panel', key: 'sessionFolderVim' } as const, insertStateAtEnd(''), { shape: 'v1' })
const stepSuggestion = (current: number | undefined, count: number, step: number): number =>
  current === undefined ? (step > 0 ? 0 : count - 1) : (current + step + count) % count

type FolderSnapshot = { text: string; vim: FolderVimState }

type FolderEditor = { isLoaded: boolean; isEditing: boolean; text: string; vim: FolderVimState }

const folderHistory: { undo: FolderSnapshot[]; redo: FolderSnapshot[]; isInsertGroupOpen: boolean } = { undo: [], redo: [], isInsertGroupOpen: false }

const resetFolderHistory = (): void => {
  folderHistory.undo = []
  folderHistory.redo = []
  folderHistory.isInsertGroupOpen = false
}


const folderEditor: FolderEditor = { isLoaded: false, isEditing: false, text: '', vim: insertStateAtEnd('') }

const loadFolderEditor = async ($: EngineInterface): Promise<FolderEditor> => {
  if (folderEditor.isLoaded) {
    return folderEditor
  }

  const [isEditing, vim, text] = await Promise.all([
    read($, sessionFolderEditAtom),
    read($, sessionFolderVimAtom),
    read($, sessionFolderDraftAtom),
  ])

  if (!folderEditor.isLoaded) {
    Object.assign(folderEditor, { isLoaded: true, isEditing, text, vim: { ...vim, text } })
  }

  return folderEditor
}

const saveFolderEditor = ($: EngineInterface, isEditing: boolean, text: string, vim: FolderVimState): void => {
  Object.assign(folderEditor, { isLoaded: true, isEditing, text, vim: { ...vim, text } })
  void update($, sessionFolderVimAtom, () => folderEditor.vim)
  void update($, sessionFolderDraftAtom, () => text)
  void update($, sessionFolderEditAtom, () => isEditing)
}

const claudeMdScopeAtom = atom({ plugin: 'session-panel', key: 'claudeMdScope' } as const, 'global', { shape: 'v1' })
const isCompactingAtom = atom({ plugin: 'session-panel', key: 'isCompacting' } as const, false, { shape: 'v1' })

const compactContext = async ($: EngineInterface): Promise<void> => {
  await update($, isCompactingAtom, () => true)

  try {
    const compacted = await $.session.compact()
    $.ui.toast(compacted.skip === undefined ? '컨텍스트를 압축했다' : `압축하지 않았다: ${compacted.skip}`)
  } catch {
    $.ui.toast('응답이 진행 중이라 압축하지 못했다. 턴이 끝난 뒤 다시 누른다')
  } finally {
    await update($, isCompactingAtom, () => false)
  }
}

const runCommand = async ($: EngineInterface, argv: string[], cwd: string): Promise<string | undefined> => {
  try {
    const result = await $.process.run(argv, { cwd, timeoutMs: 8_000 })

    return result.exitCode === 0 ? result.stdout.trim() : undefined
  } catch {
    return undefined
  }
}

const isOpenPullRequestView = (value: unknown): value is PullRequest & { state: string } => {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  return (
    'number' in value && typeof value.number === 'number' &&
    'title' in value && typeof value.title === 'string' &&
    'url' in value && typeof value.url === 'string' &&
    'isDraft' in value && typeof value.isDraft === 'boolean' &&
    'state' in value && value.state === 'OPEN'
  )
}

const findOpenPullRequest = async ($: EngineInterface, repoRoot: string): Promise<PullRequest | undefined> => {
  const output = await runCommand($, ['gh', 'pr', 'view', '--json', 'number,title,url,isDraft,state'], repoRoot)

  if (output === undefined) {
    return undefined
  }

  try {
    const pullRequestView: unknown = JSON.parse(output)

    if (!isOpenPullRequestView(pullRequestView)) {
      return undefined
    }

    const { number, title, url, isDraft } = pullRequestView

    return { number, title, url, isDraft }
  } catch {
    return undefined
  }
}

const refreshGitInfo = async ($: EngineInterface): Promise<GitInfo> => {
  const cwd = await $.session.cwd()
  const repoRoot = await runCommand($, ['git', 'rev-parse', '--show-toplevel'], cwd)

  if (repoRoot === undefined) {
    const gitInfoOutsideRepo: GitInfo = { ...EMPTY_GIT_INFO, cwd }
    await update($, gitInfoAtom, () => gitInfoOutsideRepo)
    return gitInfoOutsideRepo
  }

  const branch = await runCommand($, ['git', 'branch', '--show-current'], repoRoot)
  const porcelainStatus = await runCommand($, ['git', 'status', '--porcelain'], repoRoot)
  const changedFileCount = porcelainStatus === undefined ? undefined : porcelainStatus.split('\n').filter(Boolean).length
  const previousGitInfo = await read($, gitInfoAtom)
  const now = await $.clock.now()
  const isPullRequestStale =
    previousGitInfo.pullRequestCheckedBranch !== branch ||
    now - previousGitInfo.pullRequestCheckedAt > PULL_REQUEST_RECHECK_MS

  const localGitInfo: GitInfo = {
    cwd,
    repoRoot,
    repoName: basename(repoRoot),
    branch,
    pullRequest: previousGitInfo.pullRequestCheckedBranch === branch ? previousGitInfo.pullRequest : undefined,
    pullRequestCheckedBranch: previousGitInfo.pullRequestCheckedBranch,
    pullRequestCheckedAt: previousGitInfo.pullRequestCheckedAt,
    changedFileCount,
  }
  await update($, gitInfoAtom, () => localGitInfo)

  if (!isPullRequestStale) {
    return localGitInfo
  }

  const pullRequest = await findOpenPullRequest($, repoRoot)
  const gitInfo: GitInfo = { ...localGitInfo, pullRequest, pullRequestCheckedBranch: branch, pullRequestCheckedAt: now }
  await update($, gitInfoAtom, () => gitInfo)

  return gitInfo
}

const INSTRUCTION_KIND_LABELS: Record<string, string> = {
  user: '전역',
  managed: '관리자',
  project: '프로젝트',
  local: '로컬',
  memory: '메모리',
}
const GLOBAL_INSTRUCTION_KINDS = ['user', 'managed']
const MAX_INSTRUCTION_CHARACTERS = 30_000
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/g

const isContextMove = (blocks: readonly { name: string }[]): boolean =>
  blocks.length === 1 && blocks[0]?.name === 'claudeMd'

const openSessionFolderEdit = async ($: EngineInterface, currentPath: string): Promise<void> => {
  resetFolderHistory()
  saveFolderEditor($, true, currentPath, enterNormalState(insertStateAtEnd(currentPath), currentPath))
  await update($, sessionFolderEditAtom, () => true)
  const focused = await $.ui.focus({ requestId: PANE_ID, key: 'session-folder-field' })

  if ('deny' in focused) {
    $.clock.after(FOCUS_RETRY_MS, () => void $.ui.focus({ requestId: PANE_ID, key: 'session-folder-field' }))
  }
}

const closeSessionFolderEdit = async ($: EngineInterface): Promise<void> => {
  saveFolderEditor($, false, '', insertStateAtEnd(''))
}

type FolderSuggestions = { parentPath: string; names: string[] }

const suggestFolders = async (
  $: EngineInterface,
  draft: string,
  home: string | undefined,
  sessionRoot: string,
): Promise<FolderSuggestions> => {
  const expandedDraft = draft.startsWith('~/') && home !== undefined ? `${home}${draft.slice(1)}` : draft
  const absoluteDraft = expandedDraft.startsWith('/') ? expandedDraft : `${sessionRoot}/${expandedDraft}`
  const endsWithSlash = absoluteDraft.endsWith('/')
  const lastSlashIndex = absoluteDraft.lastIndexOf('/')
  const parentPath = endsWithSlash ? absoluteDraft.slice(0, -1) : absoluteDraft.slice(0, lastSlashIndex)
  const prefix = (endsWithSlash ? '' : absoluteDraft.slice(lastSlashIndex + 1)).toLowerCase()

  try {
    const entries = await $.fs.list(parentPath === '' ? '/' : parentPath)
    const names = entries
      .filter(entry => entry.kind === 'dir')
      .map(entry => entry.name)
      .filter(name => name.toLowerCase().startsWith(prefix) && (prefix.startsWith('.') || !name.startsWith('.')))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, FOLDER_SUGGESTION_LIMIT)

    return { parentPath, names }
  } catch {
    return { parentPath, names: [] }
  }
}

const chooseSessionFolderDraft = async ($: EngineInterface, path: string): Promise<void> => {
  const shortened = shortenHomePath(path)
  saveFolderEditor($, true, shortened, insertStateAtEnd(shortened))
  void $.ui.focus({ requestId: PANE_ID, key: 'session-folder-field' })
}

const moveSessionFolder = async ($: EngineInterface, input: string): Promise<void> => {
  const home = await $.env.get('HOME')
  const trimmedInput = input.trim()
  const targetPath = trimmedInput.startsWith('~/') && home !== undefined ? `${home}${trimmedInput.slice(1)}` : trimmedInput

  if (targetPath === '') {
    return
  }

  try {
    const result = await $.command.run({ command: 'cd', args: targetPath })
    $.ui.toast(result.text ?? `세션 폴더 이동을 요청했다: ${shortenHomePath(targetPath)}`)
    await closeSessionFolderEdit($)
    $.ui.invalidate('prompt.context')
    void refreshAll($)
  } catch (error) {
    $.ui.toast(`세션 폴더를 옮기지 못했다: ${String(error)}`)
  }
}

const IMPORT_LINE = /^@(\S+)/

const readGlobalInstructionsFromDisk = async ($: EngineInterface): Promise<LoadedInstructionFile[]> => {
  const home = await $.env.get('HOME')

  if (home === undefined) {
    return []
  }

  const rootPath = `${home}/.claude/CLAUDE.md`

  try {
    const rootContent = await $.fs.read(rootPath)
    const importPaths = rootContent
      .split('\n')
      .map(line => IMPORT_LINE.exec(line.trim())?.[1])
      .filter((path): path is string => path !== undefined)
      .map(path => (path.startsWith('~/') ? `${home}${path.slice(1)}` : path))
    const imported = await Promise.all(
      importPaths.map(async (path): Promise<LoadedInstructionFile | undefined> => {
        try {
          return { path, kind: 'user', parent: rootPath, content: (await $.fs.read(path)).slice(0, MAX_INSTRUCTION_CHARACTERS) }
        } catch {
          return undefined
        }
      }),
    )

    return [
      { path: rootPath, kind: 'user', content: rootContent.slice(0, MAX_INSTRUCTION_CHARACTERS) },
      ...imported.filter((file): file is LoadedInstructionFile => file !== undefined),
    ]
  } catch {
    return []
  }
}

const LOCAL_INSTRUCTION_NAMES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md']

const readLocalInstructionsFromDisk = async ($: EngineInterface, sessionRoot: string, home: string | undefined): Promise<LoadedInstructionFile[]> => {
  const folders: string[] = []
  let folder = sessionRoot

  while (folder !== '' && folder !== '/' && folder !== home) {
    folders.unshift(folder)
    folder = folder.slice(0, folder.lastIndexOf('/'))
  }

  const candidates = folders.flatMap(path => LOCAL_INSTRUCTION_NAMES.map(name => `${path}/${name}`))
  const files = await Promise.all(
    candidates.map(async (path): Promise<LoadedInstructionFile | undefined> => {
      try {
        const content = await $.fs.read(path)

        return { path, kind: path.endsWith('CLAUDE.local.md') ? 'local' : 'project', content: content.slice(0, MAX_INSTRUCTION_CHARACTERS) }
      } catch {
        return undefined
      }
    }),
  )

  return files.filter((file): file is LoadedInstructionFile => file !== undefined)
}

const rereadInstructions = ($: EngineInterface): void => {
  $.ui.invalidate('prompt.context')
  $.ui.toast('다음 응답부터 CLAUDE.md 를 다시 읽는다')
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']

const MODEL_IDS = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']

const changeModel = async ($: EngineInterface, modelId: string): Promise<void> => {
  try {
    await $.command.run({ command: 'model', args: modelId })
    $.ui.toast(`모델을 ${shortenModel(modelId)} 로 바꿨다. 다음 응답부터 적용된다`)
  } catch (error) {
    $.ui.toast(`모델을 바꾸지 못했다: ${String(error)}`)
  }
}

const changeEffort = async ($: EngineInterface, effort: string): Promise<void> => {
  try {
    await $.command.run({ command: 'effort', args: effort })
    await update($, sessionModelAtom, previous => ({ ...previous, effort }))
    $.ui.toast(`effort 를 ${effort} 로 바꿨다. 다음 응답부터 적용된다`)
  } catch (error) {
    $.ui.toast(`effort 를 바꾸지 못했다: ${String(error)}`)
  }
}

const refreshAll = async ($: EngineInterface): Promise<void> => {
  await refreshGitInfo($)
}

const redrawWhileAgentsRun = async ($: EngineInterface): Promise<void> => {
  const agents = await $.agent.list()

  if (agents.some(isAgentRunning)) {
    $.ui.invalidate('ui.render')
  }
}

const formatEffort = (effort: string | number | undefined): string | undefined =>
  effort === undefined ? undefined : String(effort)

const AGENT_MARKS: Partial<Record<AgentInfo['status'], string>> = {
  running: '…',
  pending: '…',
  waiting: '…',
  completed: '✓',
  failed: '✗',
  killed: '✗',
}

const sortAgentsNewestFirst = (agents: AgentInfo[]): AgentInfo[] =>
  [...agents].sort((left, right) => right.startTime - left.startTime)

const RUNNING_STATUSES: AgentInfo['status'][] = ['running', 'pending', 'waiting']

const isAgentRunning = (agent: AgentInfo): boolean => RUNNING_STATUSES.includes(agent.status)

const SPINNER_FRAMES = ['◐', '◓', '◑', '◒']

const LAST_RATE_LIMITS_KEY = 'lastRateLimits'

const GROUP_STORE_KEYS: Record<GroupKind, string> = { skills: 'favoriteSkillGroups', mcp: 'favoriteMcpServerGroups' }
const LEGACY_FAVORITE_KEYS: Record<GroupKind, string> = { skills: 'favoriteSkills', mcp: 'favoriteMcpServers' }
const DEFAULT_FAVORITE_GROUP = '즐겨찾기'
const NEW_GROUP_EDIT = 'new'
const RENAME_GROUP_PREFIX = 'rename:'
const FAVORITE_MARK = '★'
const NOT_FAVORITE_MARK = '☆'

const parseStoredGroups = (value: unknown): FavoriteGroup[] => {
  if (!Array.isArray(value)) {
    return []
  }

  return value.flatMap((entry: unknown): FavoriteGroup[] => {
    if (typeof entry !== 'object' || entry === null || !('name' in entry) || typeof entry.name !== 'string') {
      return []
    }

    const members = 'items' in entry ? entry.items : 'skills' in entry ? entry.skills : undefined

    if (!Array.isArray(members)) {
      return []
    }

    return [{ name: entry.name, items: members.filter((member): member is string => typeof member === 'string') }]
  })
}

const changeGroupView = async (
  $: EngineInterface,
  kind: GroupKind,
  change: (view: GroupViewState) => GroupViewState,
): Promise<GroupViewState> => {
  const nextState = await update($, favoriteGroupStateAtom, previous => ({ ...previous, [kind]: change(previous[kind]) }))

  return nextState[kind]
}

const seedFavoriteGroups = async ($: EngineInterface, kind: GroupKind): Promise<void> => {
  const storedGroups = await $.store.get(GROUP_STORE_KEYS[kind])

  if (Array.isArray(storedGroups)) {
    await changeGroupView($, kind, view => ({ ...view, groups: parseStoredGroups(storedGroups) }))
    return
  }

  const storedFavorites = await $.store.get(LEGACY_FAVORITE_KEYS[kind])
  const legacyNames = Array.isArray(storedFavorites)
    ? storedFavorites.filter((name): name is string => typeof name === 'string')
    : []
  const migratedGroups: FavoriteGroup[] = legacyNames.length === 0 ? [] : [{ name: DEFAULT_FAVORITE_GROUP, items: legacyNames }]

  await changeGroupView($, kind, view => ({ ...view, groups: migratedGroups }))
}

const saveFavoriteGroups = async (
  $: EngineInterface,
  kind: GroupKind,
  change: (groups: FavoriteGroup[]) => FavoriteGroup[],
): Promise<void> => {
  const view = await changeGroupView($, kind, previous => ({ ...previous, groups: change(previous.groups) }))
  await $.store.set(GROUP_STORE_KEYS[kind], view.groups)
}

const assignToGroup = async (
  $: EngineInterface,
  kind: GroupKind,
  itemName: string,
  groupName: string | undefined,
): Promise<void> => {
  await saveFavoriteGroups($, kind, groups => {
    const groupsWithoutItem = groups.map(group => ({ ...group, items: group.items.filter(name => name !== itemName) }))

    if (groupName === undefined) {
      return groupsWithoutItem
    }

    return groupsWithoutItem.map(group =>
      group.name === groupName ? { ...group, items: [...group.items, itemName] } : group,
    )
  })
  await changeGroupView($, kind, view => ({ ...view, assigning: '' }))
}

const toggleAssigning = async ($: EngineInterface, kind: GroupKind, itemName: string): Promise<void> => {
  await changeGroupView($, kind, view => ({ ...view, assigning: view.assigning === itemName ? '' : itemName }))
}

const createFavoriteGroup = async ($: EngineInterface, kind: GroupKind, name: string): Promise<void> => {
  const trimmedName = name.trim()

  if (trimmedName === '') {
    return
  }

  await saveFavoriteGroups($, kind, groups =>
    groups.some(group => group.name === trimmedName) ? groups : [...groups, { name: trimmedName, items: [] }],
  )
}

const renameFavoriteGroup = async ($: EngineInterface, kind: GroupKind, oldName: string, newName: string): Promise<void> => {
  const trimmedName = newName.trim()

  if (trimmedName === '' || trimmedName === oldName) {
    return
  }

  await saveFavoriteGroups($, kind, groups =>
    groups.some(group => group.name === trimmedName)
      ? groups
      : groups.map(group => (group.name === oldName ? { ...group, name: trimmedName } : group)),
  )
}

const askDeleteGroup = async ($: EngineInterface, kind: GroupKind, name: string): Promise<void> => {
  await changeGroupView($, kind, view => ({ ...view, pendingDelete: name }))
}

const deleteFavoriteGroup = async ($: EngineInterface, kind: GroupKind, name: string): Promise<void> => {
  await saveFavoriteGroups($, kind, groups => groups.filter(group => group.name !== name))
  await changeGroupView($, kind, view => ({ ...view, pendingDelete: '', edit: '', draft: '' }))
}

const openGroupEdit = async ($: EngineInterface, kind: GroupKind, edit: string, draft: string): Promise<void> => {
  await changeGroupView($, kind, view => ({ ...view, edit, draft }))

  if (edit !== '') {
    void $.ui.focus({ requestId: PANE_ID, key: 'group-edit' })
  }
}

const updateGroupDraft = async ($: EngineInterface, kind: GroupKind, draft: string): Promise<void> => {
  await changeGroupView($, kind, view => ({ ...view, draft }))
}

const commitGroupEdit = async ($: EngineInterface, kind: GroupKind): Promise<void> => {
  const state = await read($, favoriteGroupStateAtom)
  const { edit, draft } = state[kind]

  if (edit === NEW_GROUP_EDIT) {
    await createFavoriteGroup($, kind, draft)
  }

  if (edit.startsWith(RENAME_GROUP_PREFIX)) {
    await renameFavoriteGroup($, kind, edit.slice(RENAME_GROUP_PREFIX.length), draft)
  }

  await openGroupEdit($, kind, '', '')
}

const toggleMcpSearch = async ($: EngineInterface, isOpen: boolean): Promise<void> => {
  if (isOpen) {
    await update($, mcpSearchOpenAtom, () => false)
    await update($, mcpSearchQueryAtom, () => '')
    return
  }

  await update($, mcpSearchOpenAtom, () => true)
  void $.ui.focus({ requestId: PANE_ID, key: 'mcp-search' })
}

const toggleSkillSearch = async ($: EngineInterface, isOpen: boolean): Promise<void> => {
  if (isOpen) {
    await update($, skillSearchOpenAtom, () => false)
    await update($, skillSearchQueryAtom, () => '')
    return
  }

  await update($, skillSearchOpenAtom, () => true)
  void $.ui.focus({ requestId: PANE_ID, key: 'skill-search' })
}

type GroupUi = Pick<ReturnType<EngineInterface['ui']['resolve']>, 'Box' | 'Text' | 'Input' | 'Button'>

const buildGroupParts = async <T extends { name: string }>(
  $: EngineInterface,
  { Box, Text, Input, Button }: GroupUi,
  kind: GroupKind,
  bodyColumns: number,
  matchedItems: T[],
  isFiltering: boolean,
  renderRow: (item: T, star: JSX.Element, chooser: JSX.Element | undefined) => JSX.Element,
) => {
  const { groups, assigning, edit, draft, pendingDelete } = (await read($, favoriteGroupStateAtom))[kind]
  const favoriteNames = groups.flatMap(group => group.items)
  const otherItems = matchedItems.filter(item => !favoriteNames.includes(item.name))

  const groupEditor = (label: string) => (
    <Box flexDirection="row" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
      <Text dimColor>{` ${label} `}</Text>
      <Box width={Math.max(bodyColumns - EDITOR_RESERVED_COLUMNS, MIN_INPUT_COLUMNS)}>
        <Input key="group-edit" submitLabel="저장" value={draft} onInput={value => void updateGroupDraft($, kind, value)} onSubmit={() => void commitGroupEdit($, kind)} />
      </Box>
      <Button key="group-edit-cancel" plain label="취소" onPress={() => void openGroupEdit($, kind, '', '')}>
        <Text color="#f87171">{' ✕ '}</Text>
      </Button>
    </Box>
  )

  const chooserOf = (itemName: string, currentGroupName: string | undefined) => (
    <Box flexDirection="row" columnGap={1} flexWrap="wrap" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginLeft={3}>
      {groups.length === 0 && <Text color={HINT_COLOR} dimColor>{' 그룹 없음 '}</Text>}
      {groups.map(group =>
        group.name === currentGroupName ? (
          <Text key={`assign-${group.name}`} bold inverse>{` ${group.name} `}</Text>
        ) : (
          <Button key={`assign-${group.name}`} plain label={group.name} onPress={() => void assignToGroup($, kind, itemName, group.name)}>
            <Text dimColor>{` ${group.name} `}</Text>
          </Button>
        ),
      )}
      {currentGroupName === undefined ? (
        <Text color={HINT_COLOR} dimColor>{' 해제 '}</Text>
      ) : (
        <Button key="assign-none" plain label="즐겨찾기 해제" onPress={() => void assignToGroup($, kind, itemName, undefined)}>
          <Text color="#f87171">{' 해제 '}</Text>
        </Button>
      )}
    </Box>
  )

  const starOf = (itemName: string, currentGroupName: string | undefined) => (
    <Button key={`favorite-${kind}-${itemName}`} plain label="그룹 선택" onPress={() => void toggleAssigning($, kind, itemName)}>
      <Text color={currentGroupName === undefined ? HINT_COLOR : '#facc15'}>{` ${currentGroupName === undefined ? NOT_FAVORITE_MARK : FAVORITE_MARK} `}</Text>
    </Button>
  )

  const rowOf = (item: T) => {
    const currentGroupName = groups.find(group => group.items.includes(item.name))?.name

    return renderRow(
      item,
      starOf(item.name, currentGroupName),
      assigning === item.name ? chooserOf(item.name, currentGroupName) : undefined,
    )
  }

  const visibleGroups = groups.filter(
    group =>
      !isFiltering ||
      edit === `${RENAME_GROUP_PREFIX}${group.name}` ||
      matchedItems.some(item => group.items.includes(item.name)),
  )

  const newGroupEditor = edit === NEW_GROUP_EDIT ? groupEditor('새 그룹') : undefined

  const groupSections = visibleGroups.map(group => (
    <Box key={`group-${group.name}`} flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginTop={1}>
      <Box flexDirection="row" columnGap={1}>
        <Text bold>{group.name}</Text>
        {pendingDelete === group.name ? (
          <Box flexDirection="row" columnGap={1}>
            <Text color="#f87171">삭제할까요?</Text>
            <Button key={`group-delete-confirm-${group.name}`} plain label="삭제 확인" onPress={() => void deleteFavoriteGroup($, kind, group.name)}>
              <Text color="#f87171" bold inverse>{' 삭제 '}</Text>
            </Button>
            <Button key={`group-delete-cancel-${group.name}`} plain label="삭제 취소" onPress={() => void askDeleteGroup($, kind, '')}>
              <Text dimColor>{' 취소 '}</Text>
            </Button>
          </Box>
        ) : (
          <Box flexDirection="row">
            <Button
              key={`group-rename-${group.name}`}
              plain
              label={edit === `${RENAME_GROUP_PREFIX}${group.name}` ? '편집 닫기' : '이름 바꾸기'}
              onPress={() =>
                void (edit === `${RENAME_GROUP_PREFIX}${group.name}`
                  ? openGroupEdit($, kind, '', '')
                  : openGroupEdit($, kind, `${RENAME_GROUP_PREFIX}${group.name}`, group.name))
              }
            >
              <Text color={edit === `${RENAME_GROUP_PREFIX}${group.name}` ? '#93c5fd' : HINT_COLOR}>{' ✎ '}</Text>
            </Button>
            {edit === `${RENAME_GROUP_PREFIX}${group.name}` && (
              <Button key={`group-delete-${group.name}`} plain label="그룹 삭제" onPress={() => void askDeleteGroup($, kind, group.name)}>
                <Text color="#f87171">{' ✕ '}</Text>
              </Button>
            )}
          </Box>
        )}
      </Box>
      {edit === `${RENAME_GROUP_PREFIX}${group.name}` && groupEditor('이름')}
      {matchedItems.filter(item => group.items.includes(item.name)).map(rowOf)}
    </Box>
  ))

  const otherSection =
    otherItems.length === 0 ? undefined : (
      <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginTop={1}>
        {groups.length > 0 && <Text bold>나머지</Text>}
        {otherItems.map(rowOf)}
      </Box>
    )

  return { newGroupEditor, groupSections, otherSection }
}

const readConfiguredEffort = async ($: EngineInterface): Promise<string | undefined> => {
  const effortFromEnv = await $.env.get('CLAUDE_CODE_EFFORT_LEVEL')

  if (effortFromEnv !== undefined && effortFromEnv !== 'auto' && effortFromEnv !== 'unset') {
    return effortFromEnv
  }

  const effortFromSettings = await $.settings.read({ key: 'effortLevel' })

  return typeof effortFromSettings === 'string' ? effortFromSettings : undefined
}

const seedUsageReading = async ($: EngineInterface): Promise<void> => {
  const { context, rateLimits } = await $.session.usage()
  const storedRateLimits = await $.store.get(LAST_RATE_LIMITS_KEY)
  const seededRateLimits: RateLimitReading[] =
    rateLimits.length > 0
      ? rateLimits.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }))
      : Array.isArray(storedRateLimits) ? storedRateLimits.filter(isRateLimitReading) : []

  await update($, usageReadingAtom, previous => ({
    contextPercent: previous.contextPercent ?? context.percent,
    rateLimits: previous.rateLimits.length > 0 ? previous.rateLimits : seededRateLimits,
  }))
}

let areTimersStarted = false

const startTimersOnce = ($: EngineInterface): void => {
  if (areTimersStarted) {
    return
  }

  areTimersStarted = true
  $.clock.every(AGENT_REDRAW_MS, () => void redrawWhileAgentsRun($))
  $.clock.every(UPTIME_REDRAW_MS, () => $.ui.invalidate('ui.render'))
  void refreshAll($)
}

const reloadPlugins = async ($: EngineInterface): Promise<void> => {
  try {
    await $.command.run({ command: 'reload-plugins' })
    $.ui.toast('플러그인과 MCP 서버를 다시 불러왔다')
  } catch (error) {
    $.ui.toast(`다시 불러오지 못했다: ${String(error)}`)
  }
}

const ignoreSubmit = (): void => undefined

const renderMcpServers = async (
  $: EngineInterface,
  Box: ReturnType<EngineInterface['ui']['resolve']>['Box'],
  Text: ReturnType<EngineInterface['ui']['resolve']>['Text'],
  Input: ReturnType<EngineInterface['ui']['resolve']>['Input'],
  Button: ReturnType<EngineInterface['ui']['resolve']>['Button'],
  bodyColumns: number,
): Promise<JSX.Element> => {
  const { value: mcpServers } = await $.state.get({ plugin: 'engine', key: 'servers' })
  const mcpSearchQuery = await read($, mcpSearchQueryAtom)
  const isSearchOpen = await read($, mcpSearchOpenAtom)
  const normalizedQuery = mcpSearchQuery.trim().toLowerCase()

  if (mcpServers === undefined) {
    return <Text dimColor>이 환경에서는 MCP 서버 목록을 읽을 수 없다</Text>
  }

  const sortedMcpServers = [...mcpServers].sort(
    (left, right) =>
      MCP_STATE_ORDER.indexOf(left.state) - MCP_STATE_ORDER.indexOf(right.state) || left.name.localeCompare(right.name),
  )
  const matchedMcpServers = sortedMcpServers.filter(server => server.name.toLowerCase().includes(normalizedQuery))
  const updateQuery = (value: string) => void update($, mcpSearchQueryAtom, () => value)


  const { newGroupEditor, groupSections, otherSection } = await buildGroupParts(
    $,
    { Box, Text, Input, Button },
    'mcp',
    bodyColumns,
    matchedMcpServers,
    normalizedQuery !== '',
    (server, star, chooser) => {
      const stateMark = MCP_STATE_MARKS[server.state] ?? { mark: '·', color: HINT_COLOR, label: server.state }

      return (
        <Box key={`mcp-${server.name}`} flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between">
            <Box flexDirection="row" flexShrink={1}>
              {star}
              <Text wrap="truncate-end">
                <Text color={stateMark.color}>{stateMark.mark}</Text> {server.name}
                <Text dimColor> {server.scope}</Text>
              </Text>
            </Box>
            <Box flexShrink={0} marginLeft={1}>
              <Text color={stateMark.color} wrap="truncate-end">{stateMark.label}</Text>
            </Box>
          </Box>
          {chooser}
        </Box>
      )
    },
  )

  return (
    <Box flexDirection="column">
      {isSearchOpen && (
        <Box flexDirection="row" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
          <Box width={Math.max(bodyColumns - INPUT_RESERVED_COLUMNS, MIN_INPUT_COLUMNS)}>
            <Input key="mcp-search" submitLabel={HIDDEN_SUBMIT_LABEL} value={mcpSearchQuery} onInput={updateQuery} onSubmit={ignoreSubmit} />
          </Box>
          <Button key="mcp-search-close" plain label="검색 닫기" onPress={() => void toggleMcpSearch($, isSearchOpen)}>
            <Text color="#f87171">{' ✕ '}</Text>
          </Button>
        </Box>
      )}
      {newGroupEditor}
      {groupSections}
      {otherSection}
    </Box>
  )
}

const INSTALLED_SKILL_SOURCES = ['user', 'plugin']

const renderSkills = async (
  $: EngineInterface,
  Box: ReturnType<EngineInterface['ui']['resolve']>['Box'],
  Text: ReturnType<EngineInterface['ui']['resolve']>['Text'],
  Input: ReturnType<EngineInterface['ui']['resolve']>['Input'],
  Button: ReturnType<EngineInterface['ui']['resolve']>['Button'],
  bodyColumns: number,
): Promise<JSX.Element> => {
  const installedSkills = (await $.command.list())
    .filter(command => INSTALLED_SKILL_SOURCES.includes(command.source))
    .sort((left, right) => left.name.localeCompare(right.name))
  const skillSearchQuery = await read($, skillSearchQueryAtom)
  const isSearchOpen = await read($, skillSearchOpenAtom)
  const normalizedQuery = skillSearchQuery.trim().toLowerCase()
  const matchedSkills = installedSkills.filter(
    skill => skill.name.toLowerCase().includes(normalizedQuery) || skill.description.toLowerCase().includes(normalizedQuery),
  )
  const updateQuery = (value: string) => void update($, skillSearchQueryAtom, () => value)


  const { newGroupEditor, groupSections, otherSection } = await buildGroupParts(
    $,
    { Box, Text, Input, Button },
    'skills',
    bodyColumns,
    matchedSkills,
    normalizedQuery !== '',
    (skill, star, chooser) => (
      <Box key={`skill-${skill.name}`} flexDirection="column">
        <Box flexDirection="row">
          {star}
          <Text wrap="truncate-end">
            <Text color="#93c5fd">/{skill.name}</Text>
            <Text dimColor> {skill.source === 'user' ? 'user' : skill.plugin ?? 'plugin'}</Text>
          </Text>
        </Box>
        {skill.description !== '' && (
          <Box paddingLeft={3}>
            <Text dimColor wrap="truncate-end">{skill.description}</Text>
          </Box>
        )}
        {chooser}
      </Box>
    ),
  )

  return (
    <Box flexDirection="column">
      {isSearchOpen && (
        <Box flexDirection="row" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
          <Box width={Math.max(bodyColumns - INPUT_RESERVED_COLUMNS, MIN_INPUT_COLUMNS)}>
            <Input key="skill-search" submitLabel={HIDDEN_SUBMIT_LABEL} value={skillSearchQuery} onInput={updateQuery} onSubmit={ignoreSubmit} />
          </Box>
          <Button key="skill-search-close" plain label="검색 닫기" onPress={() => void toggleSkillSearch($, isSearchOpen)}>
            <Text color="#f87171">{' ✕ '}</Text>
          </Button>
        </Box>
      )}
      {newGroupEditor}
      {groupSections}
      {otherSection}
    </Box>
  )
}

export const register: Register = on => {
  areTimersStarted = false

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const model = await $.session.model()
    const effort = await readConfiguredEffort($)
    await update($, sessionModelAtom, previous => ({ ...previous, model, effort: previous.effort ?? effort }))
    await seedUsageReading($)
    await seedFavoriteGroups($, 'mcp')
    await seedFavoriteGroups($, 'skills')
    await $.command.register({ name: 'session-panel', description: '세션 패널을 연다' })
    $.ui.status(undefined)
    void $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    void refreshAll($)
    startTimersOnce($)

    return started
  })

  on('command.run', { command: 'session-panel' }, async $ => {
    await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    startTimersOnce($)
    void refreshAll($)

    return { text: '세션 패널을 열었다.' }
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      await update($, sessionModelAtom, (): SessionModel => ({ model: e.model, effort: formatEffort(e.effort) }))
    }

    return yield* next(e)
  })

  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    const parts = e.props.hint.split(HINT_SEPARATOR)
    const keptParts = parts.filter(part => !HIDDEN_HINT_PART.test(part))

    return next({ ...e, props: { ...e.props, hint: keptParts.join(HINT_SEPARATOR) } })
  })

  on('ui.render', { component: 'AgentRow' }, ($, e, next) => next({ ...e, props: { ...e.props, isHidden: true } }))

  on('session.measure', async ($, e, next) => {
    const usageReading: UsageReading = {
      contextPercent: e.context.percent,
      rateLimits: e.rateLimits.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt })),
    }
    await update($, usageReadingAtom, () => usageReading)
    await $.store.set(LAST_RATE_LIMITS_KEY, usageReading.rateLimits)

    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    $.ui.invalidate('ui.render')

    return spawned
  })

  on('prompt.context', async ($, e, next) => {
    const result = await next(e)
    const files: LoadedInstructionFile[] = (result.instructionFiles ?? e.instructionFiles ?? []).map(file => ({
      path: file.path,
      kind: file.kind,
      ...(file.parent === undefined ? {} : { parent: file.parent }),
      content: file.content.slice(0, MAX_INSTRUCTION_CHARACTERS),
    }))

    await update($, loadedInstructionsAtom, previous =>
      isContextMove(e.blocks)
        ? [...previous.filter(old => GLOBAL_INSTRUCTION_KINDS.includes(old.kind) && !files.some(file => file.path === old.path)), ...files]
        : files,
    )

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    startTimersOnce($)
    void refreshAll($)

    return completed
  })

  on('ui.key', { component: 'Pane', requestId: PANE_ID, key: 'tab' }, async ($, e, next) => {
    const { isEditing, vim, text } = await loadFolderEditor($)

    if (!isEditing) {
      return next(e)
    }

    if (vim.mode !== 'insert') {
      return {}
    }

    const { parentPath, names } = await suggestFolders($, text, folderLookup.home, folderLookup.sessionRoot)
    const [firstName] = names

    if (folderEditor.text !== text || names.length === 0) {
      return {}
    }

    if (names.length === 1 && firstName !== undefined) {
      void chooseSessionFolderDraft($, `${parentPath}/${firstName}/`)

      return {}
    }

    const commonPrefix = names.reduce((prefix, name) => {
      let length = 0

      while (length < prefix.length && name.toLowerCase()[length] === prefix.toLowerCase()[length]) {
        length += 1
      }

      return prefix.slice(0, length)
    })
    const completed = shortenHomePath(`${parentPath}/${commonPrefix}`)

    if (vim.suggestionIndex === undefined && completed.length > text.length) {
      saveFolderEditor($, true, completed, insertStateAtEnd(completed))

      return {}
    }

    saveFolderEditor($, true, text, { ...vim, suggestionIndex: stepSuggestion(vim.suggestionIndex, names.length, e.shift === true ? -1 : 1) })

    return {}
  })

  on('ui.key', { component: 'Pane', requestId: PANE_ID }, async ($, e, next) => {
    if (e.key !== 'up' && e.key !== 'down') {
      return next(e)
    }

    const { isEditing, vim, text } = await loadFolderEditor($)

    if (!isEditing || vim.mode !== 'insert') {
      return next(e)
    }

    const { names } = await suggestFolders($, text, folderLookup.home, folderLookup.sessionRoot)

    if (names.length > 0) {
      saveFolderEditor($, true, text, { ...vim, suggestionIndex: stepSuggestion(vim.suggestionIndex, names.length, e.key === 'up' ? -1 : 1) })
    }

    return {}
  })

  on('ui.key', { component: 'Pane', requestId: PANE_ID, key: 'return' }, async ($, e, next) => {
    const { isEditing, vim, text } = await loadFolderEditor($)

    if (!isEditing) {
      return next(e)
    }

    if (vim.suggestionIndex === undefined) {
      void moveSessionFolder($, text)

      return {}
    }

    const { parentPath, names } = await suggestFolders($, text, folderLookup.home, folderLookup.sessionRoot)
    const chosenName = names[vim.suggestionIndex]

    if (chosenName !== undefined) {
      void chooseSessionFolderDraft($, `${parentPath}/${chosenName}/`)
    }

    return {}
  })

  on('ui.key', { component: 'Pane', requestId: PANE_ID, key: 'escape' }, async ($, e, next) => {
    const { isEditing, vim, text } = await loadFolderEditor($)

    if (!isEditing) {
      return next(e)
    }

    if (vim.suggestionIndex !== undefined) {
      saveFolderEditor($, true, text, { ...vim, suggestionIndex: undefined })

      return {}
    }

    if (vim.mode === 'insert') {
      folderHistory.isInsertGroupOpen = false
      saveFolderEditor($, true, text, enterNormalState(vim, text))

      return {}
    }

    if (vim.mode === 'visual') {
      saveFolderEditor($, true, text, { mode: 'normal', cursor: vim.cursor, pending: '' })

      return {}
    }

    if (vim.pending !== '') {
      saveFolderEditor($, true, text, { ...vim, pending: '' })
    }

    return {}
  })

  on('ui.key', { component: 'Pane', requestId: PANE_ID }, async ($, e, next) => {
    const isRedo = e.ctrl === true && e.key === 'r'

    if ((e.ctrl === true && !isRedo) || e.meta === true || e.key === 'return' || e.key === 'tab' || e.key === 'escape') {
      return next(e)
    }

    const { isEditing, vim, text } = await loadFolderEditor($)

    if (!isEditing) {
      return next(e)
    }

    if (vim.mode === 'normal' && vim.pending === '' && (e.key === 'u' || isRedo)) {
      const source = isRedo ? folderHistory.redo : folderHistory.undo
      const target = isRedo ? folderHistory.undo : folderHistory.redo
      const snapshot = source.pop()

      if (snapshot !== undefined) {
        target.push({ text, vim })
        saveFolderEditor($, true, snapshot.text, enterNormalState({ ...snapshot.vim, cursor: snapshot.vim.cursor + 1 }, snapshot.text))
      }

      return {}
    }

    if (isRedo) {
      return next(e)
    }

    const result =
      vim.mode === 'insert'
        ? handleInsertKey(text, vim, e.key)
        : e.key.length === 1 || e.key in { left: 1, right: 1, backspace: 1, home: 1, end: 1, space: 1 }
          ? (vim.mode === 'visual' ? handleVisualKey : handleNormalKey)(text, vim, normalKeyOf(e.key))
          : undefined

    if (result === undefined) {
      return next(e)
    }

    if (result.draft !== text && !(vim.mode === 'insert' && folderHistory.isInsertGroupOpen)) {
      folderHistory.undo.push({ text, vim })
      folderHistory.redo = []
    }

    folderHistory.isInsertGroupOpen = result.state.mode === 'insert' && (folderHistory.isInsertGroupOpen || result.draft !== text)
    saveFolderEditor($, true, result.draft, result.state)

    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    startTimersOnce($)
    const { Box, Text, Button, Link, Input, Markdown } = $.ui.resolve(e)
    const bodyColumns = e.props.bodyColumns
    const activeTab = await read($, activeTabAtom)

    const barWidth = fitBarWidth(bodyColumns, BAR_RESERVED_COLUMNS)
    const framedBarWidth = fitBarWidth(bodyColumns - FRAME_COLUMNS, BAR_RESERVED_COLUMNS)
    const isCompacting = await read($, isCompactingAtom)
    const sessionModel = await read($, sessionModelAtom)
    const gitInfo = await read($, gitInfoAtom)
    const usageReading = await read($, usageReadingAtom)
    const agents = sortAgentsNewestFirst(await $.agent.list())
    const now = await $.clock.now()
    const sessionRoot = await $.session.root()
    const isEditingSessionFolder = await read($, sessionFolderEditAtom)
    folderLookup.home = await $.env.get('HOME')
    folderLookup.sessionRoot = await $.session.root()
    await read($, sessionFolderDraftAtom)
    await read($, sessionFolderVimAtom)
    const { text: sessionFolderDraft, vim: folderVim } = await loadFolderEditor($)
    const displayedDraft = sessionFolderDraft
    const selectionAnchor = folderVim.mode === 'visual' ? (folderVim.anchor ?? folderVim.cursor) : folderVim.cursor
    const selectionStart = Math.min(selectionAnchor, folderVim.cursor)
    const selectionEnd = Math.max(selectionAnchor, folderVim.cursor) + 1
    const fieldView = sliceFieldView({
      text: displayedDraft,
      cursor: folderVim.cursor,
      selectionStart,
      selectionEnd,
      columns: Math.max(bodyColumns - 2 * FRAME_COLUMNS - 4, MIN_INPUT_COLUMNS) - 2,
    })
    const modeColor = folderVim.mode === 'insert' ? '#4ade80' : folderVim.mode === 'visual' ? '#c084fc' : '#facc15'
    const folderSuggestions: FolderSuggestions = isEditingSessionFolder
      ? await suggestFolders($, sessionFolderDraft, folderLookup.home, folderLookup.sessionRoot)
      : { parentPath: '', names: [] }

    const pathRow = (label: string, path: string, onPress: () => void) => (
      <Box flexDirection="row">
        <Box width={LABEL_WIDTH} flexShrink={0}>
          <Text dimColor>{label}</Text>
        </Box>
        <Box flexShrink={1}>
          <Button key="session-folder-change" plain label="세션 폴더 변경" onPress={onPress}>
            <Text color="#93c5fd" wrap="wrap">{shortenHomePath(path)}</Text>
          </Button>
        </Box>
      </Box>
    )

    const labeledRow = (label: string, value: JSX.Element | string, aside?: JSX.Element | string) => (
      <Box flexDirection="row" justifyContent="space-between">
        <Text wrap="truncate-end">
          <Text dimColor>{padToWidth(label, LABEL_WIDTH)}</Text>
          {value}
        </Text>
        {aside !== undefined && <Text>{aside}</Text>}
      </Box>
    )

    const usageBar = (percent: number, width: number = barWidth, onFilledPress?: () => void) => {
      const { filled, empty } = splitBar(percent, width)
      const filledText = <Text color={usageColor(percent)}>{filled}</Text>
      const restText = (
        <Text>
          <Text dimColor>{empty}</Text>
          <Text color={usageColor(percent)}> {`${percent}%`.padStart(4)}</Text>
        </Text>
      )

      if (onFilledPress === undefined || filled === '') {
        return (
          <Text>
            {filledText}
            {restText}
          </Text>
        )
      }

      return (
        <Box flexDirection="row">
          <Button key="usage-filled" plain label="컨텍스트 압축" onPress={onFilledPress}>
            <Text color={usageColor(percent)} hover={{ scope: 'context-compact', color: 'white', dimColor: true }}>
              {filled}
            </Text>
          </Button>
          {restText}
        </Box>
      )
    }

    const modelName = (model: string | undefined) => (
      <Text color={modelColor(model ?? '')}>◆ {shortenModel(model ?? '?')}</Text>
    )

    const effortBar = (model: string | undefined, effort: string | undefined) => {
      const percent = effort === undefined ? undefined : effortPercent(effort)

      if (effort === undefined || percent === undefined) {
        return effort === undefined ? undefined : <Text dimColor>{effort}</Text>
      }

      const { filled, empty } = splitBar(percent, EFFORT_BAR_WIDTH)

      return (
        <Text>
          <Text color={modelColor(model ?? '')}>{filled}</Text>
          <Text dimColor>{empty}</Text>
          <Text> {effort.padStart(6)}</Text>
        </Text>
      )
    }

    const runningAgents = agents.filter(isAgentRunning)
    const finishedAgents = agents.filter(agent => !isAgentRunning(agent)).slice(0, AGENT_LIMIT)
    const completedAgentCount = finishedAgents.filter(agent => agent.status === 'completed').length
    const failedAgentCount = finishedAgents.length - completedAgentCount

    const claudeMdScope = await read($, claudeMdScopeAtom)
    const loadedInstructions = await read($, loadedInstructionsAtom)
    const recordedScopeInstructions = loadedInstructions.filter(
      file => GLOBAL_INSTRUCTION_KINDS.includes(file.kind) === (claudeMdScope === 'global'),
    )
    const isDiskFallback = activeTab === 'claude-md' && (claudeMdScope === 'local' || recordedScopeInstructions.length === 0)
    const scopeInstructions = !isDiskFallback
      ? recordedScopeInstructions
      : claudeMdScope === 'global'
        ? await readGlobalInstructionsFromDisk($)
        : await readLocalInstructionsFromDisk($, await $.session.root(), await $.env.get('HOME'))
    const claudeMdScopes: { id: ClaudeMdScope; label: string }[] = [
      { id: 'local', label: '로컬' },
      { id: 'global', label: '전역' },
    ]

    const toolKind: GroupKind | undefined = activeTab === 'skills' ? 'skills' : activeTab === 'mcp' ? 'mcp' : undefined
    const toolEdit = toolKind === undefined ? '' : (await read($, favoriteGroupStateAtom))[toolKind].edit
    const isToolSearchOpen =
      activeTab === 'mcp'
        ? await read($, mcpSearchOpenAtom)
        : activeTab === 'skills'
          ? await read($, skillSearchOpenAtom)
          : false

    const toolbar =
      toolKind === undefined ? undefined : (
        <Box flexDirection="row" columnGap={2}>
          <Button
            key="search-toggle"
            plain
            label="검색"
            onPress={() => void (toolKind === 'mcp' ? toggleMcpSearch($, isToolSearchOpen) : toggleSkillSearch($, isToolSearchOpen))}
          >
            <Text color="#4ade80" bold={isToolSearchOpen} inverse={isToolSearchOpen}>{' 검색 '}</Text>
          </Button>
          {toolEdit !== NEW_GROUP_EDIT && (
            <Button key="group-new" plain label="새 그룹" onPress={() => void openGroupEdit($, toolKind, NEW_GROUP_EDIT, '')}>
              <Text color="#4ade80">＋ 새 그룹</Text>
            </Button>
          )}
          {toolKind === 'mcp' && (
            <Button key="reload-plugins" plain label="새로고침" onPress={() => void reloadPlugins($)}>
              <Text color="#4ade80">↻ 새로고침</Text>
            </Button>
          )}
        </Box>
      )

    const subTabs =
      activeTab !== 'claude-md' ? toolbar : (
        <Box flexDirection="row" columnGap={1}>
          {claudeMdScopes.map(item =>
            item.id === claudeMdScope ? (
              <Text key={`scope-${item.id}`} bold inverse>{` ${item.label} `}</Text>
            ) : (
              <Button key={`scope-${item.id}`} plain label={item.label} onPress={() => void update($, claudeMdScopeAtom, () => item.id)}>
                <Text dimColor>{` ${item.label} `}</Text>
              </Button>
            ),
          )}
        </Box>
      )

    const tabBar = (
      <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginBottom={1}>
        <Box flexDirection="row" columnGap={1} flexWrap="wrap">
          {PANE_TABS.map(tab =>
            tab.id === activeTab ? (
              <Text key={`tab-${tab.id}`} bold inverse>{` ${tab.label} `}</Text>
            ) : (
              <Button key={`tab-${tab.id}`} plain label={tab.label} onPress={() => void update($, activeTabAtom, () => tab.id)}>
                <Text dimColor>{` ${tab.label} `}</Text>
              </Button>
            ),
          )}
        </Box>
        {subTabs !== undefined && (
          <Text color={HINT_COLOR} wrap="clip">{'─'.repeat(Math.max(bodyColumns - FRAME_COLUMNS, 0))}</Text>
        )}
        {subTabs}
      </Box>
    )

    const sessionSection = (
      <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginBottom={1} rowGap={1}>
        <Box flexDirection="row">
          <Box width={LABEL_WIDTH} flexShrink={0}>
            <Text dimColor>모델</Text>
          </Box>
          <Box flexDirection="row" columnGap={1} flexWrap="wrap">
            {MODEL_IDS.map(modelId =>
              shortenModel(sessionModel.model ?? '') === shortenModel(modelId) ? (
                <Text key={modelId} color={modelColor(modelId)} bold inverse>
                  {` ${shortenModel(modelId)} `}
                </Text>
              ) : (
                <Button key={`model-${modelId}`} plain label={shortenModel(modelId)} onPress={() => void changeModel($, modelId)}>
                  <Text color={modelColor(modelId)} dimColor>{` ${shortenModel(modelId)} `}</Text>
                </Button>
              ),
            )}
          </Box>
        </Box>
        <Box flexDirection="row">
          <Box width={LABEL_WIDTH} flexShrink={0}>
            <Text dimColor>effort</Text>
          </Box>
          <Box flexDirection="row" columnGap={1} flexWrap="wrap">
            {EFFORT_LEVELS.map(level =>
              level === sessionModel.effort ? (
                <Text key={level} color={modelColor(sessionModel.model ?? '')} bold inverse>
                  {` ${level} `}
                </Text>
              ) : (
                <Button key={`effort-${level}`} plain label={level} onPress={() => void changeEffort($, level)}>
                  <Text dimColor>{` ${level} `}</Text>
                </Button>
              ),
            )}
          </Box>
        </Box>
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row">
            <Text dimColor>{padToWidth('컨텍스트', LABEL_WIDTH)}</Text>
            {usageReading.contextPercent !== undefined &&
              usageBar(usageReading.contextPercent, framedBarWidth, isCompacting ? undefined : () => void compactContext($))}
          </Box>
          {isCompacting && <Text color="#facc15">압축 중…</Text>}
        </Box>
        {pathRow('세션 폴더', sessionRoot, () => void (isEditingSessionFolder ? closeSessionFolderEdit($) : openSessionFolderEdit($, sessionRoot)))}
        {isEditingSessionFolder && (
          <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
            <Box flexDirection="row" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
              <Box width={Math.max(bodyColumns - 2 * FRAME_COLUMNS - 4, MIN_INPUT_COLUMNS)}>
                <Box key="session-folder-text" flexDirection="row">
                  {folderVim.mode === 'insert' ? (
                    <Text wrap="truncate-end">
                      {fieldView.text.slice(0, fieldView.cursor)}
                      <Text color={modeColor} bold>▏</Text>
                      {fieldView.text.slice(fieldView.cursor)}
                    </Text>
                  ) : (
                    <Text wrap="truncate-end">
                      {fieldView.text.slice(0, fieldView.selectionStart)}
                      <Text inverse color={modeColor}>
                        {fieldView.text.slice(fieldView.selectionStart, fieldView.selectionEnd) || ' '}
                      </Text>
                      {fieldView.text.slice(fieldView.selectionEnd)}
                    </Text>
                  )}
                </Box>
              </Box>
            </Box>
            <Box flexDirection="row" justifyContent="space-between">
              <Text color={modeColor} bold>
                {`-- ${folderVim.mode.toUpperCase()} --${folderVim.pending}`}
              </Text>
              <Box flexDirection="row" columnGap={1}>
                <Button key="session-folder-field" plain label="저장" onPress={() => void moveSessionFolder($, sessionFolderDraft)}>
                  <Text color="#4ade80">{' 저장 '}</Text>
                </Button>
                <Button key="session-folder-cancel" plain label="닫기" onPress={() => void closeSessionFolderEdit($)}>
                  <Text dimColor>{' 닫기 '}</Text>
                </Button>
              </Box>
            </Box>
            <Box flexDirection="column">
              {folderSuggestions.names.map((name, index) => (
                <Button
                  key={`session-folder-suggest-${name}`}
                  plain
                  label={name}
                  onPress={() => void chooseSessionFolderDraft($, `${folderSuggestions.parentPath}/${name}/`)}
                >
                  <Text dimColor={index !== folderVim.suggestionIndex} inverse={index === folderVim.suggestionIndex}>{` ${name}/ `}</Text>
                </Button>
              ))}
            </Box>
          </Box>
        )}
      </Box>
    )

    const frame = (content: JSX.Element) => (
      <Box flexDirection="column">
        {sessionSection}
        {tabBar}
        {content}
      </Box>
    )

    if (activeTab === 'claude-md') {
      return frame(
        <Box flexDirection="column">
          {scopeInstructions.length === 0 ? (
            <Box borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
              <Text color={HINT_COLOR} dimColor>
                {claudeMdScope === 'global' ? '이 세션이 읽은 전역 지침이 기록되지 않았다' : '세션 폴더와 그 상위 폴더에 로컬 CLAUDE.md 가 없다'}
              </Text>
            </Box>
          ) : (
            <Box overflowY="scroll" flexDirection="column">
              {scopeInstructions.map(file => (
                <Box key={`instruction-${file.path}`} flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
                  <Markdown text={file.content.replace(CONTROL_CHARACTERS, '')} />
                </Box>
              ))}
            </Box>
          )}
          <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
            <Box flexDirection="row">
              <Button key="reread-instructions" plain label="다시 읽기" onPress={() => rereadInstructions($)}>
                <Text color="#4ade80">↻ 다시 읽기</Text>
              </Button>
            </Box>
          </Box>
        </Box>,
      )
    }

    if (activeTab === 'skills') {
      return frame(
        <Box flexDirection="column">
          {await renderSkills($, Box, Text, Input, Button, bodyColumns)}
        </Box>
      )
    }

    if (activeTab === 'mcp') {
      return frame(
        <Box flexDirection="column">
          <Box flexDirection="column">
            {await renderMcpServers($, Box, Text, Input, Button, bodyColumns)}
          </Box>
        </Box>
      )
    }
    if (activeTab === 'agents') {
      return frame(
        <Box flexDirection="column">
        <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
          <Text dimColor>{`실행 ${runningAgents.length} · 완료 ${completedAgentCount} · 실패 ${failedAgentCount}`}</Text>
        </Box>
        {runningAgents.map(agent => (
          <Box key={`running-${agent.name ?? agent.description}`} flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginTop={1}>
            <Box flexDirection="row">
              <Box width={LABEL_WIDTH} flexShrink={0}>
                <Text dimColor>작업</Text>
              </Box>
              <Box flexShrink={1}>
                <Text wrap="wrap">
                  <Text color="#4ade80">{SPINNER_FRAMES[Math.floor(now / AGENT_REDRAW_MS) % SPINNER_FRAMES.length]}</Text>{' '}
                  {agent.description}
                </Text>
              </Box>
            </Box>
            {labeledRow(
              '이름',
              <Text>
                <Text bold>{agent.type}</Text>
                {agent.name !== undefined && <Text dimColor> {agent.name}</Text>}
              </Text>,
            )}
            {labeledRow('모델', modelName(agent.model), effortBar(agent.model, formatEffort(agent.effort)))}
            {labeledRow(
              '컨텍스트',
              agent.contextWindowSize === undefined || agent.contextWindowSize === 0
                ? ''
                : usageBar(Math.round((agent.tokenCount / agent.contextWindowSize) * 100), framedBarWidth),
              <Text dimColor>{formatTokens(agent.tokenCount)} 토큰</Text>,
            )}
            {labeledRow('경과 시간', <Text color="#93c5fd">◷ {formatSeconds(now - agent.startTime)}</Text>)}
          </Box>
        ))}

        {finishedAgents.length > 0 && (
          <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1} marginTop={1}>
            {finishedAgents.map((agent, index) => (
              <Box key={`finished-${index}-${agent.description}`} flexDirection="column" marginTop={index === 0 ? 0 : 1}>
                <Text wrap="truncate-end">
                  <Text color={agent.status === 'completed' ? '#4ade80' : '#f87171'}>{AGENT_MARKS[agent.status] ?? '·'}</Text> {agent.description}
                </Text>
                <Box paddingLeft={2}>
                  <Text dimColor wrap="truncate-end">{agent.type}</Text>
                </Box>
                <Box flexDirection="row" justifyContent="space-between" paddingLeft={2}>
                  {modelName(agent.model)}
                  {effortBar(agent.model, formatEffort(agent.effort))}
                </Box>
              </Box>
            ))}
          </Box>
        )}
        </Box>,
      )
    }

    if (activeTab === 'git') {
      return frame(
        <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
          {labeledRow('저장소', gitInfo.repoName ?? '')}
          {labeledRow('브랜치', gitInfo.branch === undefined ? '' : <Text color="#facc15">⎇ {gitInfo.branch}</Text>)}
          <Box flexDirection="row">
            <Box width={LABEL_WIDTH} flexShrink={0}>
              <Text dimColor>PR</Text>
            </Box>
            {gitInfo.pullRequest !== undefined && (
              <Box flexDirection="row" flexShrink={1}>
                <Link href={gitInfo.pullRequest.url}>{`#${gitInfo.pullRequest.number}${gitInfo.pullRequest.isDraft ? ' draft' : ''}`}</Link>
                <Text wrap="wrap"> {gitInfo.pullRequest.title}</Text>
              </Box>
            )}
          </Box>
          {labeledRow(
            '변경 파일',
            gitInfo.changedFileCount === undefined ? '' : <Text color={gitInfo.changedFileCount > 0 ? '#facc15' : '#4ade80'}>{`${gitInfo.changedFileCount}개`}</Text>,
          )}
        </Box>,
      )
    }

    return frame(
      <Box flexDirection="column" borderStyle="round" borderColor={HINT_COLOR} paddingLeft={1} paddingRight={1}>
        <Box flexDirection="row" justifyContent="flex-end">
          <Text dimColor>초기화까지</Text>
        </Box>
        {RATE_LIMIT_KINDS.map(kind => {
          const rateLimit = usageReading.rateLimits.find(reading => reading.kind === kind)

          return labeledRow(
            formatRateLimitLabel(kind),
            rateLimit === undefined ? '' : usageBar(rateLimit.percentUsed, framedBarWidth),
            rateLimit?.resetsAt === undefined ? '' : formatDuration(Date.parse(rateLimit.resetsAt) - now),
          )
        })}
      </Box>,
    )
  })
}
