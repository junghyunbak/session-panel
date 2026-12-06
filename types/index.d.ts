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

export type PaneTab = 'session' | 'shortcuts' | 'mcp' | 'skills'

export type UsageReading = { contextPercent?: number; rateLimits: RateLimitReading[] }

declare module 'claude-code' {
  interface PluginState {
    'session-panel': {
      sessionModel: Shaped<SessionModel>
      gitInfo: Shaped<GitInfo>
      usageReading: Shaped<UsageReading>
      isCompacting: Shaped<boolean>
      activeTab: Shaped<PaneTab>
      mcpSearchQuery: Shaped<string>
      favoriteMcpServers: Shaped<string[]>
      skillSearchQuery: Shaped<string>
      favoriteSkills: Shaped<string[]>
    }
  }
}
