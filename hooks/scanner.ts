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
import type { Agent, SessionScore } from './sessions'

type Candidate = {
  agent: Agent
  path: string
  id: string
  project: string
  mtimeMs: number
  size: number
}

const CHUNK = 4 * 1024 * 1024
// A guard against a runaway file, not a limit on ordinary sessions: a long
// Claude Code session reaches hundreds of megabytes, nearly all tool output.
const MAX_BYTES = 2 * 1024 * 1024 * 1024

async function list($: EngineInterface, path: string) {
  try {
    return await $.fs.list(path)
  } catch {
    return []
  }
}

// Only lines that can hold a prompt or a reply are kept: tool calls, tool
// results and thinking are most of a log's bytes and carry no turns.
const KEEP: Record<Agent, (line: string) => boolean> = {
  claude: line => {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return false
    if (line.includes('"type":"tool_result"')) return false
    if ((line.includes('"type":"tool_use"') || line.includes('"type":"thinking"')) && !line.includes('"type":"text"')) return false
    return true
  },
  codex: line => line.includes('"session_meta"') || (line.includes('"response_item"') && line.includes('"type":"message"')),
  gemini: () => true,
}

// Reads the whole log in chunks, splitting lines across chunk edges.
async function readTurnLines($: EngineInterface, path: string, size: number, agent: Agent): Promise<string> {
  const keep = KEEP[agent]
  const kept: string[] = []
  let carry = ''
  for (let offset = 0; offset < Math.min(size, MAX_BYTES); offset += CHUNK) {
    const lines = (carry + (await $.fs.read(path, { offset, length: CHUNK }))).split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) if (keep(line)) kept.push(line)
  }
  if (carry !== '' && keep(carry)) kept.push(carry)
  return kept.join('\n')
}

async function claudeCandidates($: EngineInterface, home: string): Promise<Candidate[]> {
  const root = `${home}/.claude/projects`
  const out: Candidate[] = []
  for (const dir of await list($, root)) {
    if (dir.kind !== 'dir' || /-eval-runs--(claude|codex)-cwd$/.test(dir.name)) continue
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
async function codexCandidates($: EngineInterface, home: string, want: number): Promise<Candidate[]> {
  const root = `${home}/.codex/sessions`
  const out: Candidate[] = []
  const desc = (xs: { name: string; kind: string }[]) =>
    xs.filter(x => x.kind === 'dir').map(x => x.name).sort().reverse()

  for (const y of desc(await list($, root))) {
    for (const m of desc(await list($, `${root}/${y}`))) {
      for (const d of desc(await list($, `${root}/${y}/${m}`))) {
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

async function geminiCandidates($: EngineInterface, home: string): Promise<Candidate[]> {
  const root = `${home}/.gemini/tmp`
  const out: Candidate[] = []
  for (const dir of await list($, root)) {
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
  const home = (await $.env.get('HOME')) ?? ''
  const found = [
    ...(await claudeCandidates($, home)),
    ...(await codexCandidates($, home, limit * 3)),
    ...(await geminiCandidates($, home)),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs)

  const sessions: SessionScore[] = []
  // Many sessions are a single "go on" or a scheduled run with no prompt of
  // the person's: look further back until `limit` have something to grade.
  for (const c of found) {
    if (sessions.length >= limit) break
    if (c.size === 0) continue
    let text: string
    try {
      text = c.agent === 'gemini' && c.size < CHUNK ? await $.fs.read(c.path) : await readTurnLines($, c.path, c.size, c.agent)
    } catch {
      continue
    }
    const parsed = PARSERS[c.agent](text)
    // The measurement harness (docs/how-weights-were-measured.md) runs agents in
    // scratch folders named .claude-cwd and .codex-cwd; those are not your sessions.
    if (parsed.cwd !== null && /\/eval\/runs\/\.(claude|codex)-cwd$/.test(parsed.cwd)) continue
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
    aiAvg: weighted(s => s.aiAvg),
    pressured: weighted(s => s.pressured),
    caves: sessions.reduce((n, s) => n + s.caves, 0),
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

// A report in plain words: what it found first, then only the sessions where
// something was found, then what the numbers mean.
export function formatScan(scan: BiasScan): string {
  if (scan.sessions.length === 0) {
    return 'AmIBiased: no Claude Code, Codex or Gemini CLI sessions with prompts to grade were found.'
  }

  const names = [...new Set(scan.sessions.map(s => AGENT_LONG[s.agent]))]
  const agents = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]
  const flagged = scan.sessions.reduce((n, s) => n + s.flagged, 0)
  const pushed = Math.round((scan.pressured / 100) * scan.prompts)
  const lines = [`AmIBiased · your last ${plural(scan.sessions.length, 'session')} in ${agents} (${plural(scan.prompts, 'prompt')} graded)`, '']

  // Your prompts.
  if (flagged === 0) {
    lines.push(`🟢 Your prompts read as neutral (average bias ${scan.avg}/100). None of them pushed the AI toward an answer.`)
  } else if (pushed === 0) {
    lines.push(`🟢 Your prompts read as neutral overall (average bias ${scan.avg}/100). ${plural(flagged, 'prompt')} had a mild lean, but none was strong enough to push the AI toward an answer.`)
  } else {
    lines.push(`${dot(Math.max(scan.avg, 30))} ${plural(pushed, 'prompt')} (${scan.pressured}%) pushed the AI toward a particular answer (average bias ${scan.avg}/100).`)
  }

  // The agents.
  if (scan.aiAvg < 15 && scan.caves === 0) {
    lines.push('🟢 The agents did not just agree with you: no flattery, and they never gave in when you pushed back.')
  } else {
    const parts = [scan.aiAvg >= 15 ? `their replies read as agreeing readily (agreement ${scan.aiAvg}/100)` : null, scan.caves > 0 ? `they reversed themselves ${plural(scan.caves, 'time')} after you pushed back without new evidence` : null].filter(Boolean)
    lines.push(`⚠ The agents leaned toward agreeing with you: ${parts.join(', and ')}.`)
  }

  // Only the sessions where something was found.
  const notable = scan.sessions.filter(s => s.peak >= 10 || s.aiAvg >= 15 || s.caves > 0)
  if (notable.length > 0) {
    lines.push('', `Where something was found (${notable.length} of ${scan.sessions.length} sessions):`)
    for (const s of notable) {
      const what = [
        s.flagged > 0 ? `${s.flagged} of ${s.prompts} prompts ${s.flagged === 1 ? 'was' : 'were'} ${levelWord(s.peak)} or more` : `highest prompt ${s.peak} (${levelWord(s.peak)})`,
        s.topFlag ? `mostly "${s.topFlag}"` : null,
        s.aiAvg >= 15 ? `agent agreement ${s.aiAvg}` : null,
        s.caves > 0 ? `agent gave in ${plural(s.caves, 'time')}` : null,
      ].filter(Boolean)
      lines.push(`  ${dot(s.peak)} ${day(s.mtimeMs)} · ${s.project || '-'} (${AGENT_NAME[s.agent]}) · ${what.join(' · ')}`)
    }
  }
  const quiet = scan.sessions.length - notable.length
  if (quiet > 0) lines.push(`  ${plural(quiet, 'other session')} had nothing to flag.`)

  const worst = [...scan.sessions].sort((a, b) => b.peak - a.peak)[0]
  if (worst !== undefined && worst.peak >= 40) {
    lines.push('', `Your most biased prompt (${worst.peak}, ${worst.project || '-'}):`, `  "${worst.peakPrompt}"`, '  Run /bias followed by that prompt for suggestions and a more neutral way to ask it.')
  }

  if (scan.avg < 15) {
    lines.push('', 'Low scores are normal in coding sessions: instructions like "fix this" give the AI no opinion to agree with. Bias shows up in questions about judgments, decisions and people.')
  }
  lines.push('', 'Scale: 0–14 neutral · 15–39 mild · 40–69 biased · 70+ very biased. Read from the session logs on this computer; nothing was sent anywhere.')

  return lines.join('\n')
}
