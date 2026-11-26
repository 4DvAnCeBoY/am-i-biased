export type BiasFinding = {
  category: string
  label: string
  match: string
  weight: number
}

export type BiasSnapshot = {
  prompt: string
  score: number
  level: string
  findings: BiasFinding[]
  balancers: string[]
  suggestions: string[]
  rewrite: string
  isPushback: boolean
  answerScore: number | null
  answerMarkers: string[]
  judged: boolean
}

export type BiasSessionScore = {
  agent: 'claude' | 'codex' | 'gemini'
  id: string
  project: string
  mtimeMs: number
  prompts: number
  avg: number
  peak: number
  peakPrompt: string
  aiAvg: number
  pressured: number
  flagged: number
  caves: number
  agreeStreak: number
  topFlag: string | null
}

export type BiasScan = {
  scannedAt: number
  sessions: BiasSessionScore[]
  prompts: number
  avg: number
  aiAvg: number
  pressured: number
  caves: number
}

export type DraftHint = {
  text: string
  score: number
  level: string
  labels: string[]
  // The suggested message: Haiku's rephrasing, else the rules' version; null
  // when neither changed anything.
  rewrite: string | null
  isRephrased: boolean
  // Haiku's rephrasing is on its way.
  isPending: boolean
  spans: [number, number][]
}

declare module 'claude-code' {
  interface PluginState {
    'am-i-biased': {
      last: Shaped<BiasSnapshot | null>
      history: Shaped<number[]>
      scan: Shaped<BiasScan | null>
      draft: Shaped<DraftHint | null>
      dismissed: string | null
    }
  }
}
