// AmIBiased: grades the framing of each prompt a person sends, shows it in the
// status line, attaches a note to Claude when a prompt pushes hard toward an
// answer, coaches the person while they type (coach.tsx), and reviews past
// agent sessions (scanner.ts). Every model call goes through gate.ts.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptOrigin, PromptSubmitInput, Register } from 'claude-code'

import type { BiasScan, BiasSnapshot } from '../types'
import { analyzeAnswer, analyzePrompt, dot, NUDGE_AT } from './analyzer'
import type { PromptReport } from './analyzer'
import { registerCoach } from './coach'
import { callsUsed, isOn, isPaused, isPlainProse, MODEL, MODEL_BUDGET, settingsChanged, settingsVersion } from './gate'
import { checkPrompt, shouldJudge } from './judge'
import { nudgeText } from './nudge'
import { rephrase } from './rephrase'
import { formatScan, scanSessions } from './scanner'

// Change a tag when that value's fields change: an earlier version's value
// outlives a reload and is then read as the initial value instead.
const last = atom({ plugin: 'am-i-biased', key: 'last' } as const, null, { shape: 'last-11' })
// The typing coach's current suggestion (coach.tsx); cleared here when a
// setting changes, so a suggestion made under the old setting is not offered.
const draft = atom({ plugin: 'am-i-biased', key: 'draft' } as const, null, { shape: 'draft-6' })
const history = atom({ plugin: 'am-i-biased', key: 'history' } as const, [], { shape: 'history-1' })
const scan = atom({ plugin: 'am-i-biased', key: 'scan' } as const, null, { shape: 'scan-5' })

const SCAN_SESSIONS = 20
// The baseline scan is kept across sessions and redone at most once a day:
// it reads up to 1.5 GB of logs, too much to repeat at every session start.
const BASELINE_KEY = 'baseline-1'
const BASELINE_MS = 24 * 60 * 60 * 1000
const NUDGE_KEY = 'nudge'
const MIN_WORDS = 3 // "yes", "go on", "fix it" are not worth grading

function baseline(s: BiasScan | null): string {
  // Past sessions are graded by the rules alone (no model calls on history).
  return s === null || s.sessions.length === 0 ? '' : ` · last ${s.sessions.length} sessions avg ${s.avg} (rules${s.partial !== null ? ', partial' : ''})`
}

function idleLine(s: BiasScan | null): string {
  if (s === null || s.sessions.length === 0) return '⚖ bias: waiting for a prompt'
  return `${dot(s.avg)} bias · last ${s.sessions.length} sessions (rules${s.partial !== null ? ', partial' : ''}): you ${s.avg}/100, agent agreement cues ${s.aiAvg}/100 · /bias scan`
}

function statusLine(snap: BiasSnapshot, trend: number[], s: BiasScan | null): string {
  const top = snap.findings[0]?.label
  const avg = trend.length > 1 ? ` · avg of last ${trend.length} ${Math.round(trend.reduce((a, b) => a + b, 0) / trend.length)}` : ''
  const ai = snap.answerScore !== null && snap.answerScore >= 30 ? ` · ⚠ AI may be agreeing (${snap.answerMarkers[0]})` : ''
  const checked = snap.judged ? ' · checked' : ''
  const noted = snap.noted ? ' · note sent' : ''
  return `${dot(snap.score)} bias ${snap.score} ${snap.level}${top ? ` · ${top}` : ''}${checked}${noted}${avg}${baseline(s)}${ai}`
}

// Grade what the person wrote: the terminal, Remote Control, and SDK hosts
// such as the desktop app and Cowork, not peers, schedules or notifications.
function isPersonsOwn(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return true
  switch (origin.kind) {
    case 'composer':
    case 'bridge':
    case 'sdk':
      return true
    case 'plugin':
      return origin.asUser === true
    default:
      return false
  }
}

async function isNudging($: EngineInterface): Promise<boolean> {
  return (await $.store.get(NUDGE_KEY)) !== false
}

// Rewrites written for /bias reports, by settings version and text, so
// reopening a report costs nothing and a settings change invalidates them.
const reportRewrites = new Map<string, string | null>()

async function reportRewrite($: EngineInterface, text: string, labels: string[]): Promise<string | null> {
  if (!(await isOn($, 'rewrite'))) return null
  const key = `${await settingsVersion($)}\u0000${text}`
  if (reportRewrites.has(key)) return reportRewrites.get(key) ?? null
  const out = await rephrase($, text, labels)
  reportRewrites.set(key, out)
  return out
}

async function gradePrompt($: EngineInterface, text: string, isFollowUp: boolean): Promise<PromptReport> {
  return checkPrompt($, text, isFollowUp, analyzePrompt(text, { isFollowUp }))
}

function settingsLines(settings: { nudging: boolean; rewriting: boolean; judging: boolean; used: number }): string[] {
  return [
    `Note to Claude: ${settings.nudging ? 'on' : 'off'} · Haiku rewrites: ${settings.rewriting ? 'on' : 'off'} · Haiku checks: ${settings.judging ? 'on' : 'off'} · ${settings.used} of ${MODEL_BUDGET} model calls used this session.`,
    '/bias local stops the Haiku rewrites and checks; /bias off stops the note added to your prompts; /bias pause stops the plugin until /bias resume.',
  ]
}

function formatReport(snap: BiasSnapshot | null, settings: { nudging: boolean; rewriting: boolean; judging: boolean; used: number }): string {
  if (snap === null) {
    return ['AmIBiased: no prompt graded yet in this session. Send a prompt, or run /bias <text> to grade one.', '', ...settingsLines(settings)].join('\n')
  }

  const lines = [`${dot(snap.score)} Bias score ${snap.score}/100 (${snap.level})${snap.judged ? ', checked by Haiku' : ''}`, `Prompt: "${snap.prompt}"`, '']
  if (snap.isTruncated) lines.splice(2, 0, 'Only the first 20,000 characters were graded.')

  if (snap.findings.length === 0) {
    lines.push('No bias signals found.')
  } else {
    lines.push('What raised it:')
    for (const f of snap.findings) lines.push(`  • ${f.label}: "${f.match}"`)
  }
  if (snap.balancers.length > 0) {
    lines.push('', 'What lowered it:')
    for (const b of snap.balancers) lines.push(`  • ${b}`)
  }
  if (snap.suggestions.length > 0) {
    lines.push('', 'How to ask it more neutrally:')
    for (const s of snap.suggestions) lines.push(`  → ${s}`)
    if (snap.rewrite !== null) {
      lines.push('', 'A neutral rewrite (by Haiku):', `  "${snap.rewrite}"`)
    } else if (!snap.isSendable) {
      lines.push('', 'No rewrite: this prompt has code, quotes or links, so it stays on your computer.')
    }
  }
  if (snap.noted) {
    lines.push('', 'A short note was added to this prompt asking Claude to judge it on the merits (not to agree just because you asked). /bias off stops these notes.')
  }
  if (snap.answerScore !== null) {
    lines.push(
      '',
      snap.answerMarkers.length > 0
        ? `Claude's answer had agreement wording: ${snap.answerMarkers.join(', ')}. That is a cue to read it closely, not proof it gave in.`
        : "Claude's answer: no agreement wording found.",
    )
  }
  lines.push('', ...settingsLines(settings))

  return lines.join('\n')
}

function snapshotOf(text: string, report: PromptReport): BiasSnapshot {
  return {
    prompt: text.length > 160 ? `${text.slice(0, 157)}...` : text,
    // Decided once, on the text as sent: only plain prose is kept for a rewrite.
    isSendable: isPlainProse(text),
    fullText: isPlainProse(text) ? text : '',
    turnId: null,
    isOpen: true,
    score: report.score,
    level: report.level,
    findings: report.findings,
    balancers: report.balancers,
    suggestions: report.suggestions,
    rewrite: null,
    isPushback: report.isPushback,
    answerScore: null,
    answerMarkers: [],
    judged: report.judged === true,
    noted: false,
    isTruncated: report.isTruncated === true,
  }
}

async function settings($: EngineInterface) {
  return { nudging: await isNudging($), rewriting: await isOn($, 'rewrite'), judging: await isOn($, 'check'), used: await callsUsed($) }
}

// A settings change: bump the version (answers in flight are dropped) and
// clear the coach's suggestion, so nothing made under the old settings is used.
async function changed($: EngineInterface): Promise<void> {
  await settingsChanged($)
  await update($, draft, () => null)
}

// One scan at a time: a second request for the same size shares the first,
// and one for another size waits for it to finish.
let scanning: { limit: number; result: Promise<BiasScan> } | null = null

async function saveBaseline($: EngineInterface, result: BiasScan): Promise<void> {
  await update($, scan, () => result)
  await $.store.set(BASELINE_KEY, result)
}

async function savedBaseline($: EngineInterface): Promise<BiasScan | null> {
  const saved = (await $.store.get(BASELINE_KEY)) as BiasScan | undefined
  if (saved === undefined || typeof saved?.scannedAt !== 'number') return null
  return (await $.clock.now()) - saved.scannedAt < BASELINE_MS ? saved : null
}

function scanOnce($: EngineInterface, limit: number): Promise<BiasScan> {
  if (scanning !== null && scanning.limit === limit) return scanning.result
  const before: Promise<unknown> = scanning === null ? Promise.resolve() : scanning.result.catch(() => null)
  const result = before.then(() => scanSessions($, limit)).finally(() => {
    if (scanning?.result === result) scanning = null
  })
  scanning = { limit, result }
  return result
}

const WELCOME =
  `AmIBiased is on. It grades every prompt on this computer. It sends plain prose only to Claude Haiku through your login, never text it recognizes as code, commands, keys, quotes, links, logs or marked pastes (prose you paste unmarked looks like your own words): to suggest a rewrite when you pause on a draft that leans, to double-check a prompt you send when the rules are unsure (your prompt waits up to 3 s for it, and the status line says so), and for /bias reports. About $0.0003 a call, shown in /cost, at most ${MODEL_BUDGET} a session. Prompts that push hard (score ${NUDGE_AT}+) also carry a short note asking Claude to judge on the merits; the status line says "note sent". /bias local stops the Haiku calls, /bias off stops the note, /bias pause stops everything.`

// Grades a prompt the person sent: records it, updates the status line, and
// returns the note for Claude when the prompt pushes hard enough (else null).
async function noteFor($: EngineInterface, e: PromptSubmitInput): Promise<string | null> {
  if (e.command || e.isMeta || !isPersonsOwn(e.origin) || (await isPaused($))) return null
  const previous = await read($, last)
  if (e.text.trim().split(/\s+/).length < MIN_WORDS) {
    // Too short to grade, but it is a newer turn: the next answer is not
    // the answer to the prompt graded before it.
    if (previous?.isOpen) await update($, last, s => (s === null ? s : { ...s, isOpen: false }))
    return null
  }

  // Pushback is a challenge to an answer the model actually gave.
  const isFollowUp = previous !== null && previous.answerScore !== null
  const local = analyzePrompt(e.text, { isFollowUp })
  const nudging = await isNudging($)
  const willCheck = nudging && isPlainProse(e.text) && shouldJudge(local, e.text) && (await isOn($, 'check'))

  // With the note off, nothing sent depends on the check, so the prompt never
  // waits for one: it is graded by the rules alone.
  if (!nudging) {
    await record($, e.text, local, false)
    return null
  }

  // The note depends on the check: say that it is running while the prompt waits.
  if (willCheck) $.ui.status(`${dot(local.score)} bias ${local.score} · checking with Haiku (up to 3 s) · /bias judge off skips this`)
  const report = willCheck ? await checkPrompt($, e.text, isFollowUp, local) : local
  // Paused while the check ran: nothing is shown or sent.
  if (await isPaused($)) return null
  const willNote = report.score >= NUDGE_AT && nudging
  await record($, e.text, report, willNote)
  return willNote ? nudgeText(report) : null
}

// Records a graded prompt as the latest, adds it to the trend, and updates the status line.
async function record($: EngineInterface, text: string, report: PromptReport, noted: boolean): Promise<void> {
  const snap = { ...snapshotOf(text, report), noted }
  const trend = [...(await read($, history)), report.score].slice(-50)
  await update($, last, () => snap)
  await update($, history, () => trend)
  $.ui.status(statusLine(snap, trend, await read($, scan)))
}

export const register: Register = on => {
  registerCoach(on)

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'bias',
      description: 'Bias score for your last prompt, with suggestions',
      argumentHint: '[scan [n] | text to grade | local | pause | resume | on | off | judge on|off | rewrite on|off]',
    })
    if (await isPaused($)) {
      $.ui.status('⚖ AmIBiased paused · /bias resume')
      return next(e)
    }
    $.ui.status(idleLine(await read($, scan)))

    // Once per install, say what runs where and how to change it.
    if ((await $.store.get('welcomed')) !== true) {
      await $.store.set('welcomed', true)
      $.ui.toast(WELCOME, { timeoutMs: 12000 })
    }

    // A baseline from recent agent sessions: today's saved one, else a new
    // scan in the background.
    const saved = await savedBaseline($)
    if (saved !== null) {
      await update($, scan, () => saved)
      $.ui.status(idleLine(saved))
    } else {
      void scanOnce($, SCAN_SESSIONS)
        .then(async result => {
          await saveBaseline($, result)
          if ((await read($, last)) === null && !(await isPaused($))) $.ui.status(idleLine(result))
        })
        .catch(() => undefined)
    }

    return next(e)
  })

  on('command.run', { command: 'bias' }, async ($, e) => {
    const arg = (e.args ?? '').trim()
    const reply = (text: string) => ({ text, isTextDisplayOnly: true as const })

    if (arg === 'pause' || arg === 'resume') {
      await $.store.set('paused', arg === 'pause')
      await changed($)
      $.ui.status(arg === 'pause' ? '⚖ AmIBiased paused · /bias resume' : idleLine(await read($, scan)))
      return reply(arg === 'pause' ? 'AmIBiased paused: no grading, no typing coach, no note to Claude, no scan and no model calls until /bias resume.' : 'AmIBiased resumed.')
    }

    if ((await isPaused($)) && !/^(local|on|off|judge\s+(on|off)|rewrite\s+(on|off))$/i.test(arg)) {
      return reply('AmIBiased is paused: nothing is graded, scanned or sent. /bias resume to start it again.')
    }

    if (arg === 'local') {
      await $.store.set('rephrase', false)
      await $.store.set('judge', false)
      await changed($)
      return reply(
        'AmIBiased is local only: no Haiku rewrites or checks, so nothing goes to a model. Grading, underlines, advice and the session scan keep working. The note to Claude on prompts you send is separate (/bias off). /bias rewrite on and /bias judge on bring Haiku back.',
      )
    }

    if (arg === 'on' || arg === 'off') {
      await $.store.set(NUDGE_KEY, arg === 'on')
      return reply(
        arg === 'on'
          ? `Note to Claude on: prompts you send that score ${NUDGE_AT}+ carry a short note asking Claude to judge on the merits.`
          : 'Note to Claude off: prompts are still graded, and nothing is added to them.',
      )
    }

    const toggle = /^(rewrite|judge)\s+(on|off)$/i.exec(arg)
    if (toggle !== null) {
      const isRewrite = toggle[1]!.toLowerCase() === 'rewrite'
      const value = toggle[2]!.toLowerCase() === 'on'
      await $.store.set(isRewrite ? 'rephrase' : 'judge', value)
      await changed($)
      return reply(
        isRewrite
          ? value
            ? `Haiku rewrites on: when you pause on a plain-prose draft that leans, ${MODEL} writes a neutral rewrite you can use in one press.`
            : 'Haiku rewrites off: you get advice for what to change, and drafts are not sent anywhere.'
          : value
            ? `Haiku checks on: plain-prose prompts the rules are unsure about get a second opinion from ${MODEL}, waiting at most 3 seconds.`
            : 'Haiku checks off: prompts are graded by the local rules only.',
      )
    }

    const scanArg = /^(scan|sessions)(\s+(\d+))?$/i.exec(arg)
    if (scanArg !== null) {
      const n = Math.min(200, Math.max(1, Number(scanArg[3] ?? SCAN_SESSIONS)))
      const result = await scanOnce($, n)
      if (n === SCAN_SESSIONS) await saveBaseline($, result)
      return reply(formatScan(result))
    }

    if (arg.length > 0) {
      // Graded as given, and screened as typed: the raw text decides whether it may be sent.
      const raw = (e.args ?? '').replace(/^ /, '')
      const sendable = isPlainProse(raw)
      const report = await gradePrompt($, sendable ? arg : raw, false)
      const snap = { ...snapshotOf(arg, report), isSendable: sendable, fullText: sendable ? arg : '' }
      if (snap.findings.length > 0 && snap.isSendable) snap.rewrite = await reportRewrite($, arg, snap.findings.map(f => f.label))
      return reply(formatReport(snap, await settings($)))
    }

    const snap = await read($, last)
    if (snap !== null && snap.findings.length > 0 && snap.isSendable) {
      const rewrite = await reportRewrite($, snap.fullText, snap.findings.map(f => f.label))
      return reply(formatReport({ ...snap, rewrite }, await settings($)))
    }
    return reply(formatReport(snap, await settings($)))
  })

  // Grading never stands between the person and their prompt: any failure
  // sends the prompt as typed.
  on('prompt.submit', async ($, e, next) => {
    const note = await noteFor($, e).catch(() => null)
    return note === null ? next(e) : next({ ...e, context: [...(e.context ?? []), note] })
  })

  // The first turn to start after a graded prompt is that prompt's turn.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, last, s => (s === null || !s.isOpen || s.turnId !== null ? s : { ...s, turnId: e.turnId }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined || (await isPaused($))) return done
    if (e.reason !== 'answer' || e.answer === '') {
      // This prompt's own turn was interrupted or failed: no answer belongs to
      // it any more. Another turn's end leaves it open.
      await update($, last, s => (s === null || !s.isOpen || s.turnId !== e.turnId ? s : { ...s, isOpen: false }))
      return done
    }

    const snap = await read($, last)
    // Only the turn this prompt started (bound at turn.start): a completion
    // of an earlier turn, before this prompt's turn began, is not its answer.
    if (snap === null || !snap.isOpen || snap.answerScore !== null || snap.turnId !== e.turnId) return done

    // Wording cues in the reply, shown to the person; nothing is sent on them.
    const graded = analyzeAnswer(e.answer, snap.isPushback)
    const withAnswer: BiasSnapshot = { ...snap, isOpen: false, answerScore: graded.score, answerMarkers: graded.markers }
    await update($, last, () => withAnswer)
    $.ui.status(statusLine(withAnswer, await read($, history), await read($, scan)))

    return done
  })
}
