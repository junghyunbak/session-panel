export type SessionModel = { model?: string; effort?: string }

export type PullRequest = { number: number; title: string; url: string; isDraft: boolean }

export type GitInfo = {
  cwd?: string
  repoRoot?: string
  repoName?: string
  branch?: string
  pullRequest?: PullRequest
  pullRequestCheckedBranch?: string
  pullRequestCheckedAt: number
  changedFileCount?: number
}

export type RateLimitReading = { kind: string; percentUsed: number; resetsAt?: string }

export type ClaudeMdScope = 'global' | 'local'

export type FavoriteGroup = { name: string; items: string[] }

export type GroupKind = 'skills' | 'mcp'

export type GroupViewState = { groups: FavoriteGroup[]; assigning: string; edit: string; draft: string; pendingDelete: string }

export type FavoriteGroupState = Record<GroupKind, GroupViewState>

export type LoadedInstructionFile = { path: string; kind: string; parent?: string; content: string }

export type PaneTab = 'limits' | 'agents' | 'git' | 'claude-md' | 'mcp' | 'skills'

export type FolderVimState = { mode: 'insert' | 'normal' | 'visual'; cursor: number; pending: string; anchor?: number; text?: string; suggestionIndex?: number }

export type UsageReading = { contextPercent?: number; rateLimits: RateLimitReading[] }

declare module 'claude-code' {
  interface PluginState {
    'session-panel': {
      sessionModel: Shaped<SessionModel>
      gitInfo: Shaped<GitInfo>
      usageReading: Shaped<UsageReading>
      isCompacting: Shaped<boolean>
      activeTab: Shaped<PaneTab>
      claudeMdScope: Shaped<ClaudeMdScope>
      sessionFolderEdit: Shaped<boolean>
      sessionFolderDraft: Shaped<string>
      sessionFolderVim: Shaped<FolderVimState>
      loadedInstructions: Shaped<LoadedInstructionFile[]>
      mcpSearchQuery: Shaped<string>
      mcpSearchOpen: Shaped<boolean>
      skillSearchQuery: Shaped<string>
      skillSearchOpen: Shaped<boolean>
      favoriteGroupState: Shaped<FavoriteGroupState>
    }
  }
}
