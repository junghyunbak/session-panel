import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register } from 'claude-code'

import type { GitInfo, PaneTab, PullRequest, RateLimitReading, SessionModel, UsageReading } from '../types'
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

const PANE_ID = 'session-panel'
const PANE_TITLE = '세션 패널'
const PULL_REQUEST_RECHECK_MS = 5 * 60_000
const AGENT_REDRAW_MS = 2_000
const UPTIME_REDRAW_MS = 60_000
const AGENT_LIMIT = 8
const LABEL_WIDTH = 10
const RATE_LIMIT_KINDS = ['five_hour', 'seven_day']
const HINT_COLOR = '#5c6370'
const BAR_RESERVED_COLUMNS = 25
const EFFORT_BAR_WIDTH = 5

const MCP_STATE_MARKS: Record<string, { mark: string; color: string; label: string }> = {
  connected: { mark: '●', color: '#4ade80', label: '연결' },
  pending: { mark: '◌', color: '#facc15', label: '연결 중' },
  'needs-auth': { mark: '◍', color: '#fb923c', label: '인증 필요' },
  failed: { mark: '✗', color: '#f87171', label: '실패' },
  disabled: { mark: '○', color: HINT_COLOR, label: '꺼짐' },
}

const PANE_TABS: { id: PaneTab; label: string }[] = [
  { id: 'session', label: '세션' },
  { id: 'shortcuts', label: '바로가기' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skills', label: '스킬' },
]

const MCP_STATE_ORDER = ['connected', 'pending', 'needs-auth', 'failed', 'disabled']

const EMPTY_GIT_INFO: GitInfo = { pullRequestCheckedAt: 0 }

const sessionModelAtom = atom({ plugin: 'session-panel', key: 'sessionModel' } as const, {}, { shape: 'v1' })
const gitInfoAtom = atom({ plugin: 'session-panel', key: 'gitInfo' } as const, EMPTY_GIT_INFO, { shape: 'v1' })
const usageReadingAtom = atom({ plugin: 'session-panel', key: 'usageReading' } as const, { rateLimits: [] }, { shape: 'v1' })
const activeTabAtom = atom({ plugin: 'session-panel', key: 'activeTab' } as const, 'session', { shape: 'v1' })
const mcpSearchQueryAtom = atom({ plugin: 'session-panel', key: 'mcpSearchQuery' } as const, '', { shape: 'v1' })
const favoriteMcpServersAtom = atom({ plugin: 'session-panel', key: 'favoriteMcpServers' } as const, [], { shape: 'v1' })
const skillSearchQueryAtom = atom({ plugin: 'session-panel', key: 'skillSearchQuery' } as const, '', { shape: 'v1' })
const favoriteSkillsAtom = atom({ plugin: 'session-panel', key: 'favoriteSkills' } as const, [], { shape: 'v1' })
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

const formatStatusLine = (gitInfo: GitInfo): string | undefined => {
  if (gitInfo.branch === undefined) {
    return undefined
  }

  const pullRequest = gitInfo.pullRequest

  return pullRequest === undefined ? `⎇ ${gitInfo.branch}` : `⎇ ${gitInfo.branch} · #${pullRequest.number}`
}

const tryOpen = async ($: EngineInterface, argv: string[]): Promise<string | undefined> => {
  try {
    const result = await $.process.run(argv, { cwd: '/', timeoutMs: 8_000 })

    return result.exitCode === 0 ? undefined : `종료 코드 ${result.exitCode} ${result.stderr.trim()}`
  } catch (error) {
    return String(error)
  }
}

const openFileInDefaultApp = async ($: EngineInterface, path: string): Promise<void> => {
  const defaultAppFailure = await tryOpen($, ['open', path])

  if (defaultAppFailure === undefined) {
    return
  }

  const textEditorFailure = await tryOpen($, ['open', '-t', path])

  if (textEditorFailure !== undefined) {
    $.ui.toast(`열지 못했다: ${path} (${defaultAppFailure} / ${textEditorFailure})`)
  }
}

const openGlobalClaudeMd = async ($: EngineInterface): Promise<void> => {
  const home = await $.env.get('HOME')

  if (home === undefined) {
    $.ui.toast('HOME 을 읽지 못해 전역 CLAUDE.md 를 찾지 못했다')
    return
  }

  await openFileInDefaultApp($, `${home}/.claude/CLAUDE.md`)
}

const findLocalFile = async ($: EngineInterface, relativePaths: string[]): Promise<string | undefined> => {
  const gitInfo = await read($, gitInfoAtom)
  const baseFolders = [gitInfo.repoRoot, gitInfo.cwd ?? (await $.session.cwd())].filter(
    (folder): folder is string => folder !== undefined,
  )
  const candidatePaths = baseFolders.flatMap(folder => relativePaths.map(relativePath => `${folder}/${relativePath}`))

  for (const candidatePath of candidatePaths) {
    if (await $.fs.exists(candidatePath)) {
      return candidatePath
    }
  }

  return undefined
}

const openLocalClaudeMd = async ($: EngineInterface): Promise<void> => {
  const localClaudeMdPath = await findLocalFile($, ['CLAUDE.md', '.claude/CLAUDE.md'])

  if (localClaudeMdPath === undefined) {
    $.ui.toast('저장소 루트와 현재 폴더에 CLAUDE.md 가 없다')
    return
  }

  await openFileInDefaultApp($, localClaudeMdPath)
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
  const gitInfo = await refreshGitInfo($)
  $.ui.status(formatStatusLine(gitInfo))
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

const FAVORITE_MCP_SERVERS_KEY = 'favoriteMcpServers'

const seedFavoriteMcpServers = async ($: EngineInterface): Promise<void> => {
  const storedFavorites = await $.store.get(FAVORITE_MCP_SERVERS_KEY)
  const favoriteNames = Array.isArray(storedFavorites)
    ? storedFavorites.filter((name): name is string => typeof name === 'string')
    : []

  await update($, favoriteMcpServersAtom, () => favoriteNames)
}

const FAVORITE_SKILLS_KEY = 'favoriteSkills'

const seedFavoriteSkills = async ($: EngineInterface): Promise<void> => {
  const storedFavorites = await $.store.get(FAVORITE_SKILLS_KEY)
  const favoriteNames = Array.isArray(storedFavorites)
    ? storedFavorites.filter((name): name is string => typeof name === 'string')
    : []

  await update($, favoriteSkillsAtom, () => favoriteNames)
}

const toggleFavoriteSkill = async ($: EngineInterface, skillName: string): Promise<void> => {
  const favoriteNames = await update($, favoriteSkillsAtom, previous =>
    previous.includes(skillName) ? previous.filter(name => name !== skillName) : [...previous, skillName],
  )
  await $.store.set(FAVORITE_SKILLS_KEY, favoriteNames)
}

const toggleFavoriteMcpServer = async ($: EngineInterface, serverName: string): Promise<void> => {
  const favoriteNames = await update($, favoriteMcpServersAtom, previous =>
    previous.includes(serverName) ? previous.filter(name => name !== serverName) : [...previous, serverName],
  )
  await $.store.set(FAVORITE_MCP_SERVERS_KEY, favoriteNames)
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
): Promise<JSX.Element> => {
  const { value: mcpServers } = await $.state.get({ plugin: 'engine', key: 'servers' })
  const mcpSearchQuery = await read($, mcpSearchQueryAtom)
  const normalizedQuery = mcpSearchQuery.trim().toLowerCase()
  const favoriteNames = await read($, favoriteMcpServersAtom)

  if (mcpServers === undefined) {
    return <Text dimColor>이 환경에서는 MCP 서버 목록을 읽을 수 없다</Text>
  }

  const sortedMcpServers = [...mcpServers].sort(
    (left, right) =>
      MCP_STATE_ORDER.indexOf(left.state) - MCP_STATE_ORDER.indexOf(right.state) || left.name.localeCompare(right.name),
  )
  const connectedMcpServerCount = sortedMcpServers.filter(server => server.state === 'connected').length
  const matchedMcpServers = sortedMcpServers.filter(server => server.name.toLowerCase().includes(normalizedQuery))
  const updateQuery = (value: string) => void update($, mcpSearchQueryAtom, () => value)
  const favoriteMcpServers = matchedMcpServers.filter(server => favoriteNames.includes(server.name))
  const otherMcpServers = matchedMcpServers.filter(server => !favoriteNames.includes(server.name))

  const serverRow = (server: (typeof sortedMcpServers)[number]) => {
    const stateMark = MCP_STATE_MARKS[server.state] ?? { mark: '·', color: HINT_COLOR, label: server.state }
    const isFavorite = favoriteNames.includes(server.name)

    return (
      <Box key={`mcp-${server.name}`} flexDirection="row" justifyContent="space-between">
        <Box flexDirection="row" flexShrink={1}>
          <Button
            key={`favorite-${server.name}`}
            plain
            label={isFavorite ? '즐겨찾기 해제' : '즐겨찾기'}
            onPress={() => void toggleFavoriteMcpServer($, server.name)}
          >
            <Text color={isFavorite ? '#facc15' : HINT_COLOR}>{isFavorite ? '★' : '☆'}</Text>
          </Button>
          <Text wrap="truncate-end">
            {' '}<Text color={stateMark.color}>{stateMark.mark}</Text> {server.name}
            <Text dimColor> {server.scope}</Text>
          </Text>
        </Box>
        <Text color={stateMark.color}>{stateMark.label}</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Box flexGrow={1} flexShrink={1}>
          <Input key="mcp-search" label="검색" placeholder="서버 이름" value={mcpSearchQuery} onInput={updateQuery} onSubmit={ignoreSubmit} />
        </Box>
        {mcpSearchQuery !== '' && (
          <Button key="mcp-search-clear" plain label="검색어 지우기" onPress={() => updateQuery('')}>
            <Text color="#f87171">{' ✕ '}</Text>
          </Button>
        )}
      </Box>
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>
          {normalizedQuery === ''
            ? `연결 ${connectedMcpServerCount} / ${sortedMcpServers.length}`
            : `일치 ${matchedMcpServers.length} / ${sortedMcpServers.length} · 연결 ${connectedMcpServerCount}`}
        </Text>
        <Button key="reload-plugins" plain label="새로고침" onPress={() => void reloadPlugins($)}>
          <Text color="#4ade80">↻ 새로고침</Text>
        </Button>
      </Box>
      {favoriteMcpServers.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>즐겨찾기</Text>
          {favoriteMcpServers.map(serverRow)}
        </Box>
      )}
      {otherMcpServers.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {favoriteMcpServers.length > 0 && <Text bold>나머지</Text>}
          {otherMcpServers.map(serverRow)}
        </Box>
      )}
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
): Promise<JSX.Element> => {
  const installedSkills = (await $.command.list())
    .filter(command => INSTALLED_SKILL_SOURCES.includes(command.source))
    .sort((left, right) => left.name.localeCompare(right.name))
  const skillSearchQuery = await read($, skillSearchQueryAtom)
  const normalizedQuery = skillSearchQuery.trim().toLowerCase()
  const favoriteNames = await read($, favoriteSkillsAtom)
  const matchedSkills = installedSkills.filter(
    skill => skill.name.toLowerCase().includes(normalizedQuery) || skill.description.toLowerCase().includes(normalizedQuery),
  )
  const favoriteSkills = matchedSkills.filter(skill => favoriteNames.includes(skill.name))
  const otherSkills = matchedSkills.filter(skill => !favoriteNames.includes(skill.name))
  const updateQuery = (value: string) => void update($, skillSearchQueryAtom, () => value)

  const skillRow = (skill: (typeof installedSkills)[number]) => {
    const isFavorite = favoriteNames.includes(skill.name)

    return (
      <Box key={`skill-${skill.name}`} flexDirection="column">
        <Box flexDirection="row">
          <Button
            key={`favorite-skill-${skill.name}`}
            plain
            label={isFavorite ? '즐겨찾기 해제' : '즐겨찾기'}
            onPress={() => void toggleFavoriteSkill($, skill.name)}
          >
            <Text color={isFavorite ? '#facc15' : HINT_COLOR}>{isFavorite ? '★' : '☆'}</Text>
          </Button>
          <Text wrap="truncate-end">
            {' '}<Text color="#93c5fd">/{skill.name}</Text>
            <Text dimColor> {skill.source === 'user' ? 'user' : skill.plugin ?? 'plugin'}</Text>
          </Text>
        </Box>
        {skill.description !== '' && (
          <Box paddingLeft={2}>
            <Text dimColor wrap="truncate-end">{skill.description}</Text>
          </Box>
        )}
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Box flexGrow={1} flexShrink={1}>
          <Input key="skill-search" label="검색" placeholder="이름 · 설명" value={skillSearchQuery} onInput={updateQuery} onSubmit={ignoreSubmit} />
        </Box>
        {skillSearchQuery !== '' && (
          <Button key="skill-search-clear" plain label="검색어 지우기" onPress={() => updateQuery('')}>
            <Text color="#f87171">{' ✕ '}</Text>
          </Button>
        )}
      </Box>
      <Text dimColor>
        {normalizedQuery === '' ? `${installedSkills.length}개` : `일치 ${matchedSkills.length} / ${installedSkills.length}`}
      </Text>
      {favoriteSkills.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>즐겨찾기</Text>
          {favoriteSkills.map(skillRow)}
        </Box>
      )}
      {otherSkills.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {favoriteSkills.length > 0 && <Text bold>나머지</Text>}
          {otherSkills.map(skillRow)}
        </Box>
      )}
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
    await seedFavoriteMcpServers($)
    await seedFavoriteSkills($)
    await $.command.register({ name: 'session-panel', description: '세션 패널을 연다' })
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

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    startTimersOnce($)
    void refreshAll($)

    return completed
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    startTimersOnce($)
    const { Box, Text, Button, Link, Input } = $.ui.resolve(e)
    const bodyColumns = e.props.bodyColumns
    const activeTab = await read($, activeTabAtom)
    const home = await $.env.get('HOME')
    const existingPathOrUndefined = async (path: string | undefined) =>
      path !== undefined && (await $.fs.exists(path)) ? path : undefined
    const globalSettingsPath = await existingPathOrUndefined(home === undefined ? undefined : `${home}/.claude/settings.json`)
    const globalClaudeMdPath = await existingPathOrUndefined(home === undefined ? undefined : `${home}/.claude/CLAUDE.md`)
    const localClaudeMdPath = await findLocalFile($, ['CLAUDE.md', '.claude/CLAUDE.md'])
    const localSettingsPath = await findLocalFile($, ['.claude/settings.json', '.claude/settings.local.json'])

    const tabBar = (
      <Box flexDirection="row" columnGap={1} marginBottom={1}>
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
    )

    if (activeTab === 'shortcuts') {
      return (
        <Box flexDirection="column">
          {tabBar}
          <Box flexDirection="column">
        <Box flexDirection="row" columnGap={3} flexWrap="wrap">
          {globalClaudeMdPath === undefined ? (
            <Text color={HINT_COLOR} dimColor>◆ 전역 CLAUDE.md</Text>
          ) : (
            <Button key="open-global-claude-md" plain label="전역 CLAUDE.md" onPress={() => void openGlobalClaudeMd($)}>
              <Text color="#c084fc">◆ 전역 CLAUDE.md</Text>
            </Button>
          )}
          {localClaudeMdPath === undefined ? (
            <Text color={HINT_COLOR} dimColor>◇ 로컬 CLAUDE.md</Text>
          ) : (
            <Button key="open-local-claude-md" plain label="로컬 CLAUDE.md" onPress={() => void openLocalClaudeMd($)}>
              <Text color="#22d3ee">◇ 로컬 CLAUDE.md</Text>
            </Button>
          )}
        </Box>
        <Box flexDirection="row" columnGap={3} flexWrap="wrap">
          {globalSettingsPath === undefined ? (
            <Text color={HINT_COLOR} dimColor>⚙ 전역 settings.json</Text>
          ) : (
            <Link href={`file://${encodeURI(globalSettingsPath)}`}>
              <Text color="#c084fc">⚙ 전역 settings.json</Text>
            </Link>
          )}
          {localSettingsPath === undefined ? (
            <Text color={HINT_COLOR} dimColor>⚙ 로컬 settings.json</Text>
          ) : (
            <Link href={`file://${encodeURI(localSettingsPath)}`}>
              <Text color="#22d3ee">⚙ 로컬 settings.json</Text>
            </Link>
          )}
        </Box>
          </Box>
        </Box>
      )
    }

    if (activeTab === 'skills') {
      return (
        <Box flexDirection="column">
          {tabBar}
          {await renderSkills($, Box, Text, Input, Button)}
        </Box>
      )
    }

    if (activeTab === 'mcp') {
      return (
        <Box flexDirection="column">
          {tabBar}
          <Box flexDirection="column">
            {await renderMcpServers($, Box, Text, Input, Button)}
          </Box>
        </Box>
      )
    }
    const barWidth = fitBarWidth(bodyColumns, BAR_RESERVED_COLUMNS)
    const isCompacting = await read($, isCompactingAtom)
    const sessionModel = await read($, sessionModelAtom)
    const gitInfo = await read($, gitInfoAtom)
    const usageReading = await read($, usageReadingAtom)
    const agents = sortAgentsNewestFirst(await $.agent.list())
    const now = await $.clock.now()
    const { startedAt } = await $.session.usage()
    const sessionRoot = await $.session.root()

    const sectionHeader = (title: string, aside?: string, isFirstSection = false) => (
      <Box flexDirection="column">
        {!isFirstSection && (
          <Box marginTop={1} marginBottom={1}>
            <Text dimColor wrap="clip">{'─'.repeat(bodyColumns)}</Text>
          </Box>
        )}
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>{title}</Text>
          {aside !== undefined && <Text dimColor>{aside}</Text>}
        </Box>
      </Box>
    )

    const pathRow = (label: string, path: string) => (
      <Box flexDirection="row">
        <Box width={LABEL_WIDTH} flexShrink={0}>
          <Text dimColor>{label}</Text>
        </Box>
        <Box flexShrink={1}>
          <Text color="#93c5fd" wrap="wrap">▸ {shortenHomePath(path)}</Text>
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

    const usageBar = (percent: number) => {
      const { filled, empty } = splitBar(percent, barWidth)

      return (
        <Text>
          <Text color={usageColor(percent)}>{filled}</Text>
          <Text dimColor>{empty}</Text>
          <Text color={usageColor(percent)}> {`${percent}%`.padStart(4)}</Text>
        </Text>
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

    return (
      <Box flexDirection="column">
        {tabBar}
        <Box flexDirection="column">
        {sectionHeader('세션', undefined, true)}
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
          <Text>
            <Text dimColor>{padToWidth('컨텍스트', LABEL_WIDTH)}</Text>
            {usageReading.contextPercent === undefined ? '' : usageBar(usageReading.contextPercent)}
          </Text>
          {isCompacting ? (
            <Text color="#facc15">압축 중…</Text>
          ) : (
            <Button key="compact" plain label="컨텍스트 압축" onPress={() => void compactContext($)}>
              <Text color="#4ade80" bold>{' ⇥⇤ '}</Text>
            </Button>
          )}
        </Box>
        {labeledRow('가동 시간', <Text color="#93c5fd">◷ {formatDuration(now - startedAt)}</Text>)}
        {pathRow('세션 폴더', sessionRoot)}
        {pathRow('현재 폴더', gitInfo.cwd ?? sessionRoot)}

        {sectionHeader('사용 한도', '초기화까지')}
        {RATE_LIMIT_KINDS.map(kind => {
          const rateLimit = usageReading.rateLimits.find(reading => reading.kind === kind)

          return labeledRow(
            formatRateLimitLabel(kind),
            rateLimit === undefined ? '' : usageBar(rateLimit.percentUsed),
            rateLimit?.resetsAt === undefined ? '' : formatDuration(Date.parse(rateLimit.resetsAt) - now),
          )
        })}

        {sectionHeader('에이전트')}
        <Text dimColor>{`실행 ${runningAgents.length} · 완료 ${completedAgentCount} · 실패 ${failedAgentCount}`}</Text>
        {runningAgents.map((agent, index) => (
          <Box flexDirection="column" marginTop={index === 0 ? 0 : 1}>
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
                : usageBar(Math.round((agent.tokenCount / agent.contextWindowSize) * 100)),
              <Text dimColor>{formatTokens(agent.tokenCount)} 토큰</Text>,
            )}
            {labeledRow('경과 시간', <Text color="#93c5fd">◷ {formatSeconds(now - agent.startTime)}</Text>)}
          </Box>
        ))}

        {runningAgents.length > 0 && finishedAgents.length > 0 && <Box marginTop={1} />}
        {finishedAgents.map(agent => (
          <Box flexDirection="column">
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

        {sectionHeader('git')}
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
        </Box>
      </Box>
    )
  })
}
