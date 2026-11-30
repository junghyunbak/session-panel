import type { RateLimitReading } from '../types'

export type BarParts = { filled: string; empty: string }

export const splitBar = (percent: number, width: number): BarParts => {
  const filledCount = Math.max(0, Math.min(width, Math.round((percent / 100) * width)))

  return { filled: '█'.repeat(filledCount), empty: '░'.repeat(width - filledCount) }
}

export const fitBarWidth = (bodyColumns: number, reservedColumns: number): number =>
  Math.max(4, Math.min(40, bodyColumns - reservedColumns))

export const usageColor = (percent: number): string => {
  if (percent >= 80) {
    return '#f87171'
  }

  if (percent >= 50) {
    return '#facc15'
  }

  return '#4ade80'
}

const MODEL_FAMILY_COLORS: [RegExp, string][] = [
  [/fable/, '#f472b6'],
  [/opus/, '#c084fc'],
  [/sonnet/, '#fbbf24'],
  [/haiku/, '#22d3ee'],
]

export const modelColor = (model: string): string =>
  MODEL_FAMILY_COLORS.find(([pattern]) => pattern.test(model))?.[1] ?? '#e5e7eb'

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']

export const effortPercent = (effort: string): number | undefined => {
  const level = EFFORT_LEVELS.indexOf(effort)

  return level === -1 ? undefined : ((level + 1) / EFFORT_LEVELS.length) * 100
}

export const formatDuration = (milliseconds: number): string => {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / 60_000))
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60

  if (days > 0) {
    return `${days}일 ${hours}시간`
  }

  if (hours > 0) {
    return `${hours}시간 ${minutes}분`
  }

  return `${minutes}분`
}

export const formatSeconds = (milliseconds: number): string => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000))

  if (seconds < 60) {
    return `${seconds}초`
  }

  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초`
}

const RATE_LIMIT_LABELS: Record<string, string> = { five_hour: '5시간', seven_day: '주간' }

export const formatRateLimitLabel = (kind: string): string => RATE_LIMIT_LABELS[kind] ?? kind

export const shortenModel = (model: string): string => model.replace(/^claude-/, '').replace(/\[.*\]$/, '')

export const formatTokens = (tokens: number): string =>
  tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)

const WIDE_CHARACTER = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/

export const displayWidth = (text: string): number =>
  [...text].reduce((width, character) => width + (WIDE_CHARACTER.test(character) ? 2 : 1), 0)

export const padToWidth = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - displayWidth(text)))

export const shortenHomePath = (path: string): string => path.replace(/^\/(Users|home)\/[^/]+/, '~')

export const basename = (path: string): string => path.split('/').filter(Boolean).pop() ?? path

export const isRateLimitReading = (value: unknown): value is RateLimitReading =>
  typeof value === 'object' &&
  value !== null &&
  'kind' in value &&
  typeof value.kind === 'string' &&
  'percentUsed' in value &&
  typeof value.percentUsed === 'number'
