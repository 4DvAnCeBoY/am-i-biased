// The one door to a model. Every call AmIBiased makes to Claude Haiku (a
// rewrite or a check) goes through askModel, which decides in one place:
//
// - what may be sent: only plain prose (see isPlainProse), so code, quotes,
//   links and pasted material never leave the computer, with nothing to mask;
// - whether it may be sent now: not paused, that kind of call switched on, and
//   a call left in the session's budget, reserved in one state update;
// - whether its answer may be used: settings are versioned (`epoch`), and an
//   answer that comes back after any settings change is dropped.

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { MACHINE_LINE, SINGLE_QUOTED_SOURCE } from './analyzer'

export const MODEL = 'haiku'
export const MODEL_BUDGET = 60
export const MAX_SEND_CHARS = 4000
const TIMEOUT_MS: Record<CallKind, number> = { rewrite: 6000, check: 3000 }

export type CallKind = 'rewrite' | 'check'

// Model calls this session, and the settings version; both session values.
const calls = atom({ plugin: 'am-i-biased', key: 'calls' } as const, 0)
const epoch = atom({ plugin: 'am-i-biased', key: 'epoch' } as const, 0)

// ---------------------------------------------------------------------------
// What may be sent: plain prose, and nothing else.

const NOT_PROSE: RegExp[] = [
  /[`~]{3}|`/, // code fences and inline code
  /["“”«»„]/, // double, curly and guillemet quotes
  // A 'single-quoted' span, apostrophes inside it or not: it opens after a
  // space or bracket and closes before punctuation, a space or the end. An
  // apostrophe inside a word (I'm, don't, the team's) neither opens nor closes.
  // The span may run across lines.
  new RegExp(SINGLE_QUOTED_SOURCE),
  /\bhttps?:\/\/|\bwww\.\S/i, // links
  /<\/?[a-z][\w-]*[\s>/]/i, // tags, pasted blocks
  /\[Pasted text #\d+/, // pasted text markers
  /^[ \t]+\S/m, // an indented line: code or quoted material
  /^\s*>/m, // a blockquote
  /^\s*(at\s+\S+\s*\(|Traceback\b|File ".*", line \d+|[\w.]*(Error|Exception):|\$ \S)/m, // machine output
  new RegExp(MACHINE_LINE.source, 'm'), // log lines, the same test the grader uses ([INFO], timestamps, npm ERR!)
  // Code-like text: a keyword then a name then code punctuation ("const x =",
  // "def f(", "import x from '…'"), not English ("import it into Terraform").
  // Shell and config lines: an assignment, an export, a flag, a pipe or a
  // path to run ("API_KEY=abc", "export PATH=…", "ls -la | grep x", "./run.sh").
  /(^|[\s|;&(`$])(export\s+)?[A-Za-z_][A-Za-z0-9_]*=\S|(^|\s)--?[a-z][\w-]*(=|\s+\S)|\s\|\s*\w|(^|\s)(\.{1,2}\/|~\/|\/[\w.-]+\/[\w.-])/m,
  // Credential-shaped strings: well-known key prefixes, or a long unbroken
  // token of letters and digits mixed (hex, base64, JWT).
  /\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr]|AKIA|AIza|glpat|hf)[-_][\w-]{8,}|\bAKIA[0-9A-Z]{12,}|\beyJ[\w-]{10,}\.|\b(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{32,}\b/,
  /[{};=<>]{2,}|=>|\b(const|let|var|def|function|return|class)\s+[\w$.]+\s*[=(:{;]|\bimport\s+[\w${},* ]+\s+from\s|^\s*(import|from)\s+[\w.]+(\s+import\b|\s*$)/m,
]

// True for a message a model may see: the person's own prose, under the size
// limit. Anything else is handled locally.
export function isPlainProse(text: string): boolean {
  // Checked as typed: only blank lines at the edges are dropped, so leading
  // indentation (code pasted at the top) is still seen.
  // The raw length decides, so a long message cut to fit never qualifies.
  if (text.length > MAX_SEND_CHARS) return false
  const t = text.replace(/^(\s*\n)+/, '').replace(/\s+$/, '')
  if (t.trim().length === 0) return false
  return !NOT_PROSE.some(re => re.test(t))
}

// ---------------------------------------------------------------------------
// Settings, read in one place.

export async function isPaused($: EngineInterface): Promise<boolean> {
  return (await $.store.get('paused')) === true
}

export async function isOn($: EngineInterface, kind: CallKind): Promise<boolean> {
  return (await $.store.get(kind === 'rewrite' ? 'rephrase' : 'judge')) !== false
}

// Called by every settings change: answers to calls already in flight, and
// answers cached under the old settings, are no longer used.
export async function settingsChanged($: EngineInterface): Promise<void> {
  await update($, epoch, n => n + 1)
}

export async function settingsVersion($: EngineInterface): Promise<number> {
  return read($, epoch)
}

export async function callsUsed($: EngineInterface): Promise<number> {
  return read($, calls)
}

// A call from the budget, reserved atomically: the update reads and writes
// in one step (retried on a version miss), so overlapping calls cannot pass
// the cap together.
async function reserve($: EngineInterface): Promise<boolean> {
  let ok = false
  await update($, calls, n => {
    ok = n < MODEL_BUDGET
    return ok ? n + 1 : n
  })
  return ok
}

async function allowed($: EngineInterface, kind: CallKind): Promise<boolean> {
  return !(await isPaused($)) && (await isOn($, kind))
}

// ---------------------------------------------------------------------------

export type ModelRequest = { kind: CallKind; text: string; system: string; prompt: string; maxTokens: number }

// The reply's text, or null: not sendable, not allowed now, budget spent,
// no answer, or settings changed while it was on its way.
export async function askModel($: EngineInterface, req: ModelRequest): Promise<string | null> {
  if (!isPlainProse(req.text)) return null
  if (!(await allowed($, req.kind))) return null
  const version = await read($, epoch)
  if (!(await reserve($))) return null
  // Settings may have changed while the reservation was made.
  if ((await read($, epoch)) !== version || !(await allowed($, req.kind))) return null

  let text: string | null = null
  try {
    const r = await $.model.complete({
      model: MODEL,
      system: req.system,
      prompt: req.prompt,
      maxTokens: req.maxTokens,
      effort: 'low',
      timeoutMs: TIMEOUT_MS[req.kind],
    })
    text = r.isAnswered ? r.text : null
  } catch {
    text = null
  }
  // An answer that comes back under different settings is not used.
  if ((await read($, epoch)) !== version || !(await allowed($, req.kind))) return null
  return text
}
