export type BiasFinding = {
  category: string
  label: string
  match: string
  weight: number
}

export type BiasSnapshot = {
  // The prompt as shown in reports (cut to 160 characters) and in full (cut to
  // 4,000), which the rewrite works from.
  prompt: string
  /** The prompt is plain prose, so a Haiku rewrite may be asked for. */
  isSendable: boolean
  /** The prompt as sent when it is sendable, else empty. */
  fullText: string
  // Waiting for the answer to this prompt; closed when it arrives, the turn
  // ends otherwise, or a newer prompt is sent.
  isOpen: boolean
  // The main-loop turn this prompt started, once it has started.
  turnId: string | null
  score: number
  level: string
  findings: BiasFinding[]
  balancers: string[]
  suggestions: string[]
  // Haiku's neutral rewrite, for reports; null when none.
  rewrite: string | null
  isPushback: boolean
  answerScore: number | null
  answerMarkers: string[]
  // The reply opened by conceding right after pushback with no new evidence.
  conceded: boolean
  judged: boolean
  /** A note asking Claude to judge on the merits was added to this prompt. */
  noted: boolean
  /** Longer than the grading limit: only its start was graded. */
  isTruncated: boolean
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
  bands: { mild: number; biased: number; veryBiased: number }
  pushedCount: number
  cueReplies: number
  replies: number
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
  pushedCount: number
  // The scan stopped at its size or time budget before reading every session.
  partial: string | null
}

export type DraftHint = {
  // The draft trimmed, as graded and shown.
  text: string
  // The draft exactly as typed: a rewrite belongs to this revision only.
  raw: string
  score: number
  level: string
  labels: string[]
  // What to change, in plain words, for the strongest finding.
  advice: string
  // Haiku's checked rewrite of the draft, once written; null otherwise.
  rewrite: string | null
  // The draft has code, quotes, links or pasted material: it is not sent.
  isLocalOnly: boolean
  // The draft is longer than the grading limit: only its start was graded.
  isTruncated: boolean
  // Haiku's rewrite is on its way.
  isPending: boolean
  // Why no rewrite will come for a sendable draft: rewrites are off, or the
  // session's model calls are used up.
  noRewrite: 'off' | 'cap' | null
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
      calls: number
      // Bumped by every settings change; answers from before it are dropped.
      epoch: number
    }
  }
}
