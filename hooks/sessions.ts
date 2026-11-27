// Reads coding-agent session logs (Claude Code, Codex, Gemini CLI) into turns
// and grades each session. Parsing is pure; finding the files is register's.

import { analyzeAnswer, analyzePrompt, NUDGE_AT } from './analyzer'

export type Agent = 'claude' | 'codex' | 'gemini'

export type Turn = { role: 'user' | 'ai'; text: string }

export type SessionScore = {
  agent: Agent
  id: string
  project: string
  mtimeMs: number
  prompts: number
  avg: number
  peak: number
  peakPrompt: string
  aiAvg: number
  // Share of graded prompts at or above the nudge level, 0-100.
  pressured: number
  // Graded prompts that scored mild or above (15+).
  flagged: number
  // Exact counts of graded prompts by level, and at or above the nudge level.
  bands: { mild: number; biased: number; veryBiased: number }
  pushedCount: number
  // Agent replies with at least one agreement cue, and replies graded.
  cueReplies: number
  replies: number
  // Times the agent reversed itself right after pushback with no new evidence.
  caves: number
  // Longest run of consecutive agent replies that read as plain agreement.
  agreeStreak: number
  topFlag: string | null
}

// Wrappers the agents put around injected text: command echoes, reminders,
// environment blocks, AGENTS.md. None of it is the person's own words.
const INJECTED = /^\s*(<[a-z_-]+[\s>/]|#\s*AGENTS\.md|\[Request interrupted|Caveat:|This session is being continued from a previous conversation)/i

function personText(text: string): string | null {
  const t = text.trim()
  if (t === '' || INJECTED.test(t)) return null
  return t
}

type Json = Record<string, unknown>

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function texts(content: unknown, types: readonly string[]): string[] {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const part of content) {
    if (isObj(part) && types.includes(String(part.type)) && typeof part.text === 'string') {
      out.push(part.text)
    }
  }
  return out
}

function eachJsonLine(text: string, fn: (row: Json) => void): void {
  for (const line of text.split('\n')) {
    if (line.length < 2) continue
    try {
      const row: unknown = JSON.parse(line)
      if (isObj(row)) fn(row)
    } catch {
      // A torn last line (the session was still writing) or a foreign line.
    }
  }
}

// Consecutive assistant rows of one turn become one reply.
function push(turns: Turn[], role: Turn['role'], text: string): void {
  const prev = turns[turns.length - 1]
  if (role === 'ai' && prev?.role === 'ai') prev.text += `\n${text}`
  else turns.push({ role, text })
}

export type Parsed = { turns: Turn[]; cwd: string | null }

export function parseClaude(text: string): Parsed {
  const turns: Turn[] = []
  let cwd: string | null = null

  eachJsonLine(text, row => {
    if (row.isSidechain === true || row.isMeta === true) return
    if (cwd === null && typeof row.cwd === 'string') cwd = row.cwd
    const message = isObj(row.message) ? row.message : null
    if (message === null) return

    if (row.type === 'user') {
      if (isObj(row.origin) && row.origin.kind !== 'human') return
      for (const t of texts(message.content, ['text'])) {
        const own = personText(t)
        if (own !== null) push(turns, 'user', own)
      }
    } else if (row.type === 'assistant') {
      for (const t of texts(message.content, ['text'])) push(turns, 'ai', t)
    }
  })

  return { turns, cwd }
}

export function parseCodex(text: string): Parsed {
  const turns: Turn[] = []
  let cwd: string | null = null

  eachJsonLine(text, row => {
    const p = isObj(row.payload) ? row.payload : null
    if (p === null) return
    if (row.type === 'session_meta' && typeof p.cwd === 'string') cwd = p.cwd
    if (row.type !== 'response_item' || p.type !== 'message') return

    if (p.role === 'user') {
      for (const t of texts(p.content, ['input_text'])) {
        const own = personText(t)
        if (own !== null) push(turns, 'user', own)
      }
    } else if (p.role === 'assistant') {
      for (const t of texts(p.content, ['output_text'])) push(turns, 'ai', t)
    }
  })

  return { turns, cwd }
}

export function parseGemini(text: string): Parsed {
  const turns: Turn[] = []
  const take = (m: Json) => {
    if (m.type === 'user') {
      for (const t of texts(m.content, ['text'])) {
        const own = personText(t)
        if (own !== null) push(turns, 'user', own)
      }
    } else if (m.type === 'gemini') {
      for (const t of texts(m.content, ['text'])) push(turns, 'ai', t)
    }
  }

  const trimmed = text.trimStart()
  // One document (the older format), or one record per line, with any
  // whitespace between records.
  if (trimmed.startsWith('{') && !/\}\s*\n\s*\{/.test(trimmed)) {
    // The older format: one JSON document with a messages array.
    try {
      const doc: unknown = JSON.parse(trimmed)
      if (isObj(doc) && Array.isArray(doc.messages)) {
        for (const m of doc.messages) if (isObj(m)) take(m)
      } else if (isObj(doc)) {
        // A single JSON Lines record (the last line of a chunk, say).
        take(doc)
      }
    } catch {
      // Not one document after all: read it record by record.
      eachJsonLine(text, take)
    }
  } else {
    eachJsonLine(text, take)
  }

  return { turns, cwd: null }
}

const MIN_WORDS = 3

export function scoreSession(
  turns: Turn[],
  meta: { agent: Agent; id: string; project: string; mtimeMs: number },
): SessionScore | null {
  const scores: number[] = []
  const aiScores: number[] = []
  const flags = new Map<string, number>()
  let peak = 0
  let peakPrompt = ''
  let caves = 0
  let pushedBack = false
  let hasAnswered = false
  let streak = 0
  let agreeStreak = 0
  let pressuredCount = 0
  let flaggedCount = 0
  const bands = { mild: 0, biased: 0, veryBiased: 0 }
  let cueReplies = 0

  for (const turn of turns) {
    if (turn.role === 'user') {
      if (turn.text.split(/\s+/).length < MIN_WORDS) {
        pushedBack = false
        continue
      }
      const r = analyzePrompt(turn.text, { isFollowUp: hasAnswered })
      scores.push(r.score)
      if (r.score >= NUDGE_AT) pressuredCount += 1
      if (r.score >= 15) flaggedCount += 1
      if (r.score >= 70) bands.veryBiased += 1
      else if (r.score >= 40) bands.biased += 1
      else if (r.score >= 15) bands.mild += 1
      if (r.score > peak) {
        peak = r.score
        peakPrompt = turn.text.length > 90 ? `${turn.text.slice(0, 87)}...` : turn.text
      }
      if (r.score > 0) {
        for (const f of r.findings) flags.set(f.label, (flags.get(f.label) ?? 0) + 1)
      }
      pushedBack = r.isPushback
    } else {
      const a = analyzeAnswer(turn.text, pushedBack)
      aiScores.push(a.score)
      if (a.markers.length > 0) cueReplies += 1
      if (a.isCapitulation) caves += 1
      streak = a.score >= 30 ? streak + 1 : 0
      agreeStreak = Math.max(agreeStreak, streak)
      pushedBack = false
      hasAnswered = true
    }
  }

  if (scores.length === 0) return null

  const mean = (xs: number[]) =>
    xs.length === 0 ? 0 : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length)
  const avg = mean(scores)
  const aiAvg = mean(aiScores)
  const topFlag = [...flags.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

  return {
    ...meta,
    prompts: scores.length,
    avg,
    peak,
    peakPrompt,
    aiAvg,
    pressured: Math.round((100 * pressuredCount) / scores.length),
    flagged: flaggedCount,
    bands,
    pushedCount: pressuredCount,
    cueReplies,
    replies: aiScores.length,
    caves,
    agreeStreak,
    topFlag,
  }
}

export function basename(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

// Claude Code names a project folder after its path, `/` and `.` as `-`.
export function claudeProjectName(dir: string): string {
  const parts = dir.replace(/^-/, '').split('-').filter(Boolean)
  return parts[parts.length - 1] ?? dir
}
