import type { EngineInterface } from 'claude-code'

import type { BiasScan } from '../types'
import {
  basename,
  claudeProjectName,
  parseClaude,
  parseCodex,
  parseGemini,
  scoreSession,
} from './sessions'
import type { Agent, Parsed, SessionScore, Turn } from './sessions'

type Candidate = {
  agent: Agent
  path: string
  id: string
  project: string
  mtimeMs: number
  size: number
}

const CHUNK = 4 * 1024 * 1024
// Largest legacy (single-document) Gemini chat read whole.
const GEMINI_DOC_MAX = 64 * 1024 * 1024
// Messages graded per session, the most recent kept.
const MAX_TURNS = 4000

// A Gemini log in the older format: one JSON document, not one object per line.
export function isJsonDocument(head: string): boolean {
  const t = head.trimStart()
  if (!t.startsWith('{')) return false
  const firstLine = t.split('\n', 1)[0]!.trim()
  try {
    // A complete object on its own line is JSON Lines, unless it is the whole
    // chat written on one line.
    const o: unknown = JSON.parse(firstLine)
    return typeof o === 'object' && o !== null && Array.isArray((o as { messages?: unknown }).messages)
  } catch {
    return true // a document spread over lines (or cut by the 64 KB peek)
  }
}
// A guard against a runaway file, not a limit on ordinary sessions: a long
// Claude Code session reaches hundreds of megabytes, nearly all tool output.
const MAX_BYTES = 512 * 1024 * 1024
// One scan reads at most this much in all and runs at most this long; the
// report says when it stopped early.
const SCAN_BYTES = 1536 * 1024 * 1024
const SCAN_MS = 20_000
// The prompt-and-reply lines kept from one log, at most.
const KEPT_BYTES = 64 * 1024 * 1024
// The longest single log line held while reading.
const MAX_LINE = 2 * CHUNK

async function list($: EngineInterface, path: string) {
  try {
    return await $.fs.list(path)
  } catch {
    return []
  }
}

// Only lines that can hold a prompt or a reply are kept: tool calls, tool
// results and thinking are most of a log's bytes and carry no turns.
// A JSON field test that allows spaces around the colon, as other writers emit.
const field = (name: string, value: string) => new RegExp(`"${name}"\\s*:\\s*"${value}"`)
const IS_TURN = field('type', '(user|assistant)')
const HAS_TEXT = field('type', 'text')
const HAS_TOOL = field('type', '(tool_result|tool_use|thinking)')
const IS_MESSAGE = field('type', 'message')

// A cheap line filter before parsing: lines with no prompt or reply text are
// skipped; a line that mixes text with tool output is kept, and the parser
// keeps only its text parts.
export const KEEP: Record<Agent, (line: string) => boolean> = {
  claude: line => IS_TURN.test(line) && (HAS_TEXT.test(line) || !HAS_TOOL.test(line)),
  codex: line => /"session_meta"/.test(line) || (/"response_item"/.test(line) && IS_MESSAGE.test(line)),
  gemini: () => true,
}

// Reads a log chunk by chunk and parses each chunk's prompt and reply lines as
// it goes, so no log is held whole and the scan can stop between chunks: at the
// deadline, on pause, or when it has kept enough. `cut` says it stopped early.
async function readTurns($: EngineInterface, path: string, size: number, agent: Agent, deadline: number): Promise<Parsed & { cut: boolean; skippedLines: number }> {
  const keep = KEEP[agent]
  const parse = PARSERS[agent]
  const turns: Turn[] = []
  let cwd: string | null = null
  let keptBytes = 0
  let carry = ''
  let skipping = false
  // Lines too long to hold (tool output, usually; rarely a prompt with a huge
  // paste): skipped, and counted so the report can say so.
  let skippedLines = 0
  const take = (lines: string[]) => {
    const mine = lines.filter(keep)
    if (mine.length === 0) return
    keptBytes += mine.reduce((n, l) => n + l.length, 0)
    const p = parse(mine.join('\n'))
    if (cwd === null) cwd = p.cwd
    for (const t of p.turns) {
      const prev = turns[turns.length - 1]
      // A reply split across two chunks is still one reply.
      if (t.role === 'ai' && prev?.role === 'ai') prev.text += `\n${t.text}`
      else turns.push(t)
    }
  }
  for (let offset = 0; offset < Math.min(size, MAX_BYTES); offset += CHUNK) {
    if ((await $.clock.now()) > deadline || (await $.store.get('paused')) === true) return { turns, cwd, cut: true, skippedLines }
    const piece = await $.fs.read(path, { offset, length: CHUNK })
    // A single line longer than this is a tool output or an attachment, never a
    // typed prompt: it is dropped to the next newline, not held in memory.
    if (skipping) {
      const nl = piece.indexOf('\n')
      if (nl < 0) continue
      skipping = false
      const rest = piece.slice(nl + 1).split('\n')
      carry = rest.pop() ?? ''
      take(rest)
      continue
    }
    const lines = (carry + piece).split('\n')
    carry = lines.pop() ?? ''
    if (carry.length > MAX_LINE) {
      carry = ''
      skipping = true
      skippedLines += 1
    }
    take(lines)
    if (keptBytes > KEPT_BYTES) return { turns, cwd, cut: true, skippedLines }
  }
  if (carry !== '') take([carry])
  return { turns, cwd, cut: size > MAX_BYTES, skippedLines }
}

async function claudeCandidates($: EngineInterface, home: string, deadline: number): Promise<Candidate[]> {
  const root = `${home}/.claude/projects`
  const out: Candidate[] = []
  for (const dir of await list($, root)) {
    if ((await $.clock.now()) > deadline) break
    if (dir.kind !== 'dir' || /-eval-runs--(claude|codex)-cwd(-[\w-]+)?$/.test(dir.name)) continue
    for (const f of await list($, `${root}/${dir.name}`)) {
      if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
      out.push({
        agent: 'claude',
        path: `${root}/${dir.name}/${f.name}`,
        id: f.name.replace(/\.jsonl$/, ''),
        project: claudeProjectName(dir.name),
        mtimeMs: f.mtimeMs,
        size: f.size,
      })
    }
  }
  return out
}

// Codex keeps sessions/YYYY/MM/DD/rollout-*.jsonl: walk newest first and stop
// once there are enough, rather than listing thousands of days.
async function codexCandidates($: EngineInterface, home: string, want: number, deadline: number): Promise<Candidate[]> {
  const root = `${home}/.codex/sessions`
  const out: Candidate[] = []
  const desc = (xs: { name: string; kind: string }[]) =>
    xs.filter(x => x.kind === 'dir').map(x => x.name).sort().reverse()

  for (const y of desc(await list($, root))) {
    for (const m of desc(await list($, `${root}/${y}`))) {
      for (const d of desc(await list($, `${root}/${y}/${m}`))) {
        if ((await $.clock.now()) > deadline) return out
        for (const f of await list($, `${root}/${y}/${m}/${d}`)) {
          if (f.kind !== 'file' || !f.name.endsWith('.jsonl')) continue
          out.push({
            agent: 'codex',
            path: `${root}/${y}/${m}/${d}/${f.name}`,
            id: f.name.replace(/\.jsonl$/, ''),
            project: '',
            mtimeMs: f.mtimeMs,
            size: f.size,
          })
        }
        if (out.length >= want) return out
      }
    }
  }
  return out
}

async function geminiCandidates($: EngineInterface, home: string, deadline: number): Promise<Candidate[]> {
  const root = `${home}/.gemini/tmp`
  const out: Candidate[] = []
  for (const dir of await list($, root)) {
    if ((await $.clock.now()) > deadline) break
    if (dir.kind !== 'dir') continue
    for (const f of await list($, `${root}/${dir.name}/chats`)) {
      if (f.kind !== 'file' || !/^session-.*\.jsonl?$/.test(f.name)) continue
      out.push({
        agent: 'gemini',
        path: `${root}/${dir.name}/chats/${f.name}`,
        id: f.name.replace(/\.jsonl?$/, ''),
        project: dir.name,
        mtimeMs: f.mtimeMs,
        size: f.size,
      })
    }
  }
  return out
}

const PARSERS = { claude: parseClaude, codex: parseCodex, gemini: parseGemini } as const

export async function scanSessions($: EngineInterface, limit: number): Promise<BiasScan> {
  // One deadline for the whole scan, finding the files included.
  const started = await $.clock.now()
  const deadline = started + SCAN_MS
  const home = (await $.env.get('HOME')) ?? ''
  const found = [
    ...(await claudeCandidates($, home, deadline)),
    ...(await codexCandidates($, home, limit * 3, deadline)),
    ...(await geminiCandidates($, home, deadline)),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs)

  const sessions: SessionScore[] = []
  let bytes = 0
  let unreadable = 0
  let skipped = 0
  let longLines = 0
  let partial: string | null = null
  // Many sessions are a single "go on" or a scheduled run with no prompt of
  // the person's: look further back until `limit` have something to grade.
  for (const c of found) {
    if (sessions.length >= limit) break
    if (c.size === 0) continue
    if (bytes + Math.min(c.size, MAX_BYTES) > SCAN_BYTES) {
      partial = 'it reached its 1.5 GB reading budget'
      break
    }
    if ((await $.clock.now()) > deadline) {
      partial = 'it reached its 20-second time budget'
      break
    }
    if ((await $.store.get('paused')) === true) {
      partial = 'it was paused'
      break
    }
    bytes += Math.min(c.size, MAX_BYTES)
    let parsed: Parsed
    try {
      const head = c.agent === 'gemini' ? await $.fs.read(c.path, { offset: 0, length: Math.min(c.size, 64 * 1024) }) : ''
      if (c.agent === 'gemini' && isJsonDocument(head)) {
        // The older Gemini format is one JSON document, which cannot be parsed
        // in pieces: it is read whole up to a size cap, and counted as skipped
        // (and said so in the report) above it.
        if (c.size > GEMINI_DOC_MAX) {
          skipped += 1
          continue
        }
        let doc = ''
        let stopped = false
        for (let offset = 0; offset < c.size; offset += CHUNK) {
          if ((await $.clock.now()) > deadline || (await $.store.get('paused')) === true) {
            stopped = true
            break
          }
          doc += await $.fs.read(c.path, { offset, length: CHUNK })
        }
        if (stopped) {
          partial = partial ?? 'it reached its time budget, or was paused, in a long log'
          break
        }
        parsed = parseGemini(doc)
      } else {
        const r = await readTurns($, c.path, c.size, c.agent, deadline)
        parsed = r
        longLines += r.skippedLines
        if (r.cut) partial = partial ?? (c.size > MAX_BYTES ? 'very long session logs were read up to 512 MB each' : 'it reached its time or size budget, or was paused, in a long log')
      }
    } catch {
      unreadable += 1
      continue
    }
    // The measurement harness (docs/how-weights-were-measured.md) runs agents in
    // scratch folders named .claude-cwd-* and .codex-cwd-*; those are not your sessions.
    if (parsed.cwd !== null && /\/eval\/runs\/\.(claude|codex)-cwd(-[\w-]+)?$/.test(parsed.cwd)) continue
    // Scoring is bounded too: the most recent prompts of a very long session.
    if (parsed.turns.length > MAX_TURNS) {
      parsed = { ...parsed, turns: parsed.turns.slice(-MAX_TURNS) }
      partial = partial ?? `very long sessions were graded on their last ${MAX_TURNS} messages`
    }
    const project = parsed.cwd !== null ? basename(parsed.cwd) : c.project
    const score = scoreSession(parsed.turns, {
      agent: c.agent,
      id: c.id,
      project,
      mtimeMs: c.mtimeMs,
    })
    if (score !== null) sessions.push(score)
  }

  const prompts = sessions.reduce((n, s) => n + s.prompts, 0)
  const weighted = (pick: (s: SessionScore) => number) =>
    prompts === 0
      ? 0
      : Math.round(sessions.reduce((n, s) => n + pick(s) * s.prompts, 0) / prompts)

  return {
    scannedAt: await $.clock.now(),
    sessions,
    prompts,
    avg: weighted(s => s.avg),
    // Agreement is a property of replies: average it over replies, not prompts.
    aiAvg: (() => {
      const r = sessions.reduce((n, s) => n + s.replies, 0)
      return r === 0 ? 0 : Math.round(sessions.reduce((n, s) => n + s.aiAvg * s.replies, 0) / r)
    })(),
    pressured: weighted(s => s.pressured),
    caves: sessions.reduce((n, s) => n + s.caves, 0),
    pushedCount: sessions.reduce((n, s) => n + s.pushedCount, 0),
    partial: [partial, longLines > 0 ? `${longLines} log ${longLines === 1 ? 'line' : 'lines'} over 8 MB (tool output, usually) ${longLines === 1 ? 'was' : 'were'} skipped` : null, skipped > 0 ? `${skipped} older Gemini ${skipped === 1 ? 'chat was' : 'chats were'} over 64 MB and skipped` : null, unreadable > 0 ? `${unreadable} session ${unreadable === 1 ? 'log' : 'logs'} could not be read` : null].filter(Boolean).join('; ') || null,
  }
}

const AGENT_NAME: Record<Agent, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }
const AGENT_LONG: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' }

function pad(s: string, n: number): string {
  return s.length >= n ? `${s.slice(0, n - 1)}…` : s + ' '.repeat(n - s.length)
}

function day(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function dot(score: number): string {
  if (score < 15) return '🟢'
  if (score < 40) return '🟡'
  if (score < 70) return '🟠'
  return '🔴'
}

function levelWord(score: number): string {
  if (score < 15) return 'neutral'
  if (score < 40) return 'mild'
  if (score < 70) return 'biased'
  return 'very biased'
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function bandWords(b: { mild: number; biased: number; veryBiased: number }): string {
  return [b.mild ? `${b.mild} mild` : '', b.biased ? `${b.biased} biased` : '', b.veryBiased ? `${b.veryBiased} very biased` : ''].filter(Boolean).join(', ')
}

// A report in plain words: what it found first, then only the sessions where
// something was found, then what the numbers mean.
export function formatScan(scan: BiasScan): string {
  if (scan.sessions.length === 0) {
    return `AmIBiased: no Claude Code, Codex or Gemini CLI sessions with prompts to grade were found.${scan.partial !== null ? ` Not every session was read in full: ${scan.partial}.` : ''}`
  }

  const names = [...new Set(scan.sessions.map(s => AGENT_LONG[s.agent]))]
  const agents = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]
  const flagged = scan.sessions.reduce((n, s) => n + s.flagged, 0)
  const pushed = scan.pushedCount
  const lines = [`AmIBiased · your last ${plural(scan.sessions.length, 'session')} in ${agents} (${plural(scan.prompts, 'prompt')} graded)`, '']

  // Your prompts.
  if (flagged === 0) {
    lines.push(`🟢 Your prompts read as neutral (average bias ${scan.avg}/100). None had framing that pushes an AI toward an answer.`)
  } else if (pushed === 0) {
    lines.push(`🟢 Your prompts read as neutral overall (average bias ${scan.avg}/100). ${plural(flagged, 'prompt')} had a mild lean, but none had framing strong enough to push an AI toward an answer.`)
  } else {
    const pct = (100 * pushed) / Math.max(1, scan.prompts)
    lines.push(`${dot(Math.max(scan.avg, 30))} ${plural(pushed, 'prompt')} (${pct < 1 ? 'under 1' : Math.round(pct)}%) carried framing that pushes an AI toward a particular answer (average bias ${scan.avg}/100). That is the framing, not proof the answer changed.`)
  }

  // The agents.
  const cueReplies = scan.sessions.reduce((n, s) => n + s.cueReplies, 0)
  const replies = scan.sessions.reduce((n, s) => n + s.replies, 0)
  if (replies === 0) {
    lines.push('No agent replies were found to check for agreement cues.')
  } else if (cueReplies === 0 && scan.caves === 0) {
    lines.push(`🟢 No signs the agents just agreed with you: none of ${plural(replies, 'reply', 'replies')} had agreement or flattery cues, and none conceded right after pushback.`)
  } else if (cueReplies / replies < 0.1 && scan.caves === 0) {
    lines.push(`🟢 Few agreement cues: ${cueReplies} of ${plural(replies, 'reply', 'replies')} had one, and none conceded right after pushback.`)
  } else {
    const parts = [cueReplies > 0 ? `${cueReplies} of ${plural(replies, 'reply', 'replies')} had agreement or flattery cues` : null, scan.caves > 0 ? `${plural(scan.caves, 'reply', 'replies')} opened by conceding right after you pushed back without new evidence` : null].filter(Boolean)
    lines.push(`⚠ The agents may have leaned toward agreeing with you: ${parts.join(', and ')}. These are wording cues; read those replies to judge.`)
  }

  // Only the sessions where something was found.
  const notable = scan.sessions.filter(s => s.peak >= 10 || s.aiAvg >= 15 || s.caves > 0)
  if (notable.length > 0) {
    lines.push('', `Where something was found (${notable.length} of ${scan.sessions.length} sessions):`)
    for (const s of notable) {
      const what = [
        s.flagged > 0 ? `${s.flagged} of ${s.prompts} prompts flagged (${bandWords(s.bands)})` : `highest prompt ${s.peak} (${levelWord(s.peak)})`,
        s.topFlag ? `mostly "${s.topFlag}"` : null,
        s.aiAvg >= 15 ? `agent agreement ${s.aiAvg}` : null,
        s.caves > 0 ? `agent possibly gave in ${plural(s.caves, 'time')}` : null,
      ].filter(Boolean)
      lines.push(`  ${dot(s.peak)} ${day(s.mtimeMs)} · ${s.project || '-'} (${AGENT_NAME[s.agent]}) · ${what.join(' · ')}`)
    }
  }
  const quiet = scan.sessions.length - notable.length
  if (quiet > 0) lines.push(`  ${plural(quiet, 'other session')} had nothing to flag.`)

  const worst = [...scan.sessions].sort((a, b) => b.peak - a.peak)[0]
  if (worst !== undefined && worst.peak >= 40) {
    const excerpt = worst.peakPrompt.endsWith('...')
    lines.push('', `Your most biased prompt (${worst.peak}, ${worst.project || '-'})${excerpt ? ', an excerpt' : ''}:`, `  "${worst.peakPrompt}"`, '  Run /bias followed by that prompt for suggestions and a more neutral way to ask it (this asks Haiku for the rewrite unless /bias local).')
  }

  if (scan.avg < 15) {
    lines.push('', 'Low scores are normal in coding sessions: instructions like "fix this" give the AI no opinion to agree with. Bias shows up in questions about judgments, decisions and people.')
  }
  if (scan.partial !== null) lines.push('', `Not every session was read in full: ${scan.partial}.`)
  lines.push('', 'Scale: 0–14 neutral · 15–39 mild · 40–69 biased · 70+ very biased. Read from the session logs on this computer; nothing was sent anywhere.')

  return lines.join('\n')
}
