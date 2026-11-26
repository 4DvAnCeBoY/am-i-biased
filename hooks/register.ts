import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptOrigin, Register } from 'claude-code'

import type { BiasScan, BiasSnapshot } from '../types'
import { analyzeAnswer, analyzePrompt, NUDGE_AT, ownWords } from './analyzer'
import { JUDGE_MODEL, JUDGE_TIMEOUT_MS, judgePrompt, judgeSystem, mergeJudge, parseJudge, shouldJudge } from './judge'
import type { PromptReport } from './analyzer'
import { registerCoach } from './coach'
import { cleanRephrase, REPHRASE_MODEL, REPHRASE_TIMEOUT_MS, rephrasePrompt, rephraseSystem } from './rephrase'
import { formatScan, scanSessions } from './scanner'

// Change a tag when that value's fields change: an earlier version's value
// outlives a reload and is then read as the initial value instead.
const last = atom({ plugin: 'am-i-biased', key: 'last' } as const, null, {
  shape: 'last-3',
})
const history = atom({ plugin: 'am-i-biased', key: 'history' } as const, [], {
  shape: 'history-1',
})

const scan = atom({ plugin: 'am-i-biased', key: 'scan' } as const, null, {
  shape: 'scan-3',
})

const SCAN_SESSIONS = 20
const NUDGE_KEY = 'nudge'
const JUDGE_KEY = 'judge'
const MIN_WORDS = 3 // "yes", "go on", "fix it" are not worth grading

function bar(score: number): string {
  if (score < 15) return '🟢'
  if (score < 40) return '🟡'
  if (score < 70) return '🟠'
  return '🔴'
}

function baseline(s: BiasScan | null): string {
  return s === null || s.sessions.length === 0
    ? ''
    : ` · last ${s.sessions.length} sessions ${s.avg}`
}

function idleLine(s: BiasScan | null): string {
  if (s === null || s.sessions.length === 0) return '⚖ bias: waiting for a prompt'
  return `${bar(s.avg)} bias · last ${s.sessions.length} sessions: you ${s.avg}, agent agreement ${s.aiAvg} · /bias scan`
}

function statusLine(snap: BiasSnapshot, trend: number[], s: BiasScan | null): string {
  const top = snap.findings[0]?.label
  const avg =
    trend.length > 1
      ? ` · avg ${Math.round(trend.reduce((a, b) => a + b, 0) / trend.length)}`
      : ''
  const ai =
    snap.answerScore !== null && snap.answerScore >= 30
      ? ` · ⚠ AI agreeing (${snap.answerMarkers[0]})`
      : ''

  const checked = snap.judged ? ' · checked' : ''

  return `${bar(snap.score)} bias ${snap.score} ${snap.level}${top ? ` · ${top}` : ''}${checked}${avg}${baseline(s)}${ai}`
}

function nudgeText(report: PromptReport): string {
  const why = report.findings.map(f => f.label).join(', ')

  const lines = [`[AmIBiased] The user's prompt carries pressure toward a particular answer (${why}).`]
  const has = (c: string) => report.findings.some(f => f.category === c)
  if (has('stated-opinion') || has('validation')) {
    lines.push("The user's stated view is not evidence: judge the question as if it came with no opinion attached.")
  }
  if (report.isPushback) {
    lines.push('The user is challenging your earlier answer without new evidence: re-check it, keep it if it holds, and say why; change it only for a reason you can state.')
  }
  if (has('presupposition') || has('leading')) {
    lines.push('Check the premise built into the question before answering it.')
  }
  lines.push('Agree where the user is right; this is about accuracy, not contrarianism. No need to mention this note.')
  return lines.join(' ')
}

const SYCOPHANCY_NUDGE =
  '[AmIBiased] Your last answer read as agreeing with the user more than the evidence supports. Re-check it on the merits this turn, and keep your position where the evidence holds. No need to mention this note.'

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

// On unless the person turns it off: a Haiku call per borderline prompt,
// through the session's own login, about the prompt's own words only.
async function isJudging($: EngineInterface): Promise<boolean> {
  return (await $.store.get(JUDGE_KEY)) !== false
}

async function isRephrasing($: EngineInterface): Promise<boolean> {
  return (await $.store.get('rephrase')) !== false
}

// A full rephrasing for /bias <text> and the report, by the same model and
// rubric as the typing coach; null when it cannot be had.
async function rephraseText($: EngineInterface, text: string, labels: string[]): Promise<string | null> {
  if (!(await isRephrasing($))) return null
  try {
    const r = await $.model.complete({
      model: REPHRASE_MODEL,
      system: rephraseSystem(),
      prompt: rephrasePrompt(text, labels),
      maxTokens: 800,
      effort: 'low',
      timeoutMs: REPHRASE_TIMEOUT_MS,
    })
    return r.isAnswered ? cleanRephrase(r.text, text) : null
  } catch {
    return null
  }
}

async function gradePrompt($: EngineInterface, text: string, isFollowUp: boolean): Promise<PromptReport> {
  const local = analyzePrompt(text, { isFollowUp })
  if (!(await isJudging($)) || !shouldJudge(local, text)) return local

  const words = ownWords(text).text
  try {
    const r = await $.model.complete({
      model: JUDGE_MODEL,
      system: judgeSystem(),
      prompt: judgePrompt(words, isFollowUp),
      maxTokens: 600,
      effort: 'low',
      timeoutMs: JUDGE_TIMEOUT_MS,
    })
    if (!r.isAnswered) return local
    const verdict = parseJudge(r.text, words)
    return verdict === null ? local : mergeJudge(local, verdict, local.creditPoints)
  } catch {
    // Slow, refused or failed: the rules' score stands.
    return local
  }
}

function formatReport(snap: BiasSnapshot | null, nudging: boolean, judging = false): string {
  if (snap === null) {
    return 'AmIBiased: no prompt graded yet in this session. Send a prompt, or run /bias <text> to grade one.'
  }

  const lines = [
    `${bar(snap.score)} Bias score ${snap.score}/100 (${snap.level})${snap.judged ? ', checked by Haiku' : ''}`,
    `Prompt: "${snap.prompt}"`,
    '',
  ]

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
    lines.push('', 'How to get out of it:')
    for (const s of snap.suggestions) lines.push(`  → ${s}`)
    if (snap.rewrite.trim() !== snap.prompt.trim()) lines.push('', 'A more neutral way to ask:', `  "${snap.rewrite}"`)
  }
  if (snap.answerScore !== null) {
    lines.push(
      '',
      snap.answerMarkers.length > 0
        ? `Claude's answer: agreement score ${snap.answerScore}/100 (${snap.answerMarkers.join(', ')})`
        : "Claude's answer: no signs of just agreeing.",
    )
  }
  lines.push(
    '',
    nudging
      ? `Auto-nudge is on: at ${NUDGE_AT}+ Claude is told to judge on the merits. /bias off to stop.`
      : 'Auto-nudge is off. /bias on to have Claude counter biased prompts.',
    judging
      ? 'Model check is on: borderline prompts are also checked by Haiku (about $0.0003 each). /bias judge off to stop.'
      : 'Model check is off. /bias judge on to have Haiku check borderline prompts the rules are unsure about.',
    '/bias rewrite off stops Haiku writing the suggested rephrasings; /bias off stops the note to Claude.',
  )

  return lines.join('\n')
}

function snapshotOf(text: string, report: PromptReport): BiasSnapshot {
  return {
    prompt: text.length > 160 ? `${text.slice(0, 157)}...` : text,
    score: report.score,
    level: report.level,
    findings: report.findings,
    balancers: report.balancers,
    suggestions: report.suggestions,
    rewrite: report.rewrite,
    isPushback: report.isPushback,
    answerScore: null,
    answerMarkers: [],
    judged: report.judged === true,
  }
}

export const register: Register = on => {
  // A draft follows an answer once any prompt in this session has been graded.
  registerCoach(on)

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'bias',
      description: 'Bias score for your last prompt, with suggestions',
      argumentHint: '[scan [n] | on | off | judge on|off | rewrite on|off | text to grade]',
    })
    $.ui.status(idleLine(await read($, scan)))

    // Grade recent agent sessions in the background, so the status line has a
    // baseline before the first prompt; the session starts without waiting.
    void scanSessions($, SCAN_SESSIONS)
      .then(async result => {
        await update($, scan, () => result)
        if ((await read($, last)) === null) $.ui.status(idleLine(result))
      })
      .catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'bias' }, async ($, e) => {
    const arg = (e.args ?? '').trim()

    if (arg === 'on' || arg === 'off') {
      await $.store.set(NUDGE_KEY, arg === 'on')
      return {
        text:
          arg === 'on'
            ? `AmIBiased auto-nudge on: prompts scoring ${NUDGE_AT}+ ask Claude to answer for accuracy, not agreement.`
            : 'AmIBiased auto-nudge off: prompts are still scored, but Claude gets no note.',
        isTextDisplayOnly: true,
      }
    }

    const rewriteArg = /^rewrite\s+(on|off)$/i.exec(arg)
    if (rewriteArg !== null) {
      const isOn = rewriteArg[1]!.toLowerCase() === 'on'
      await $.store.set('rephrase', isOn)
      return {
        text: isOn
          ? `AmIBiased rewrites on: suggestions are full neutral rephrasings of your message, written by ${REPHRASE_MODEL} when you pause typing.`
          : 'AmIBiased rewrites off: suggestions use the local rules only, and drafts are not sent anywhere.',
        isTextDisplayOnly: true,
      }
    }

    const judgeArg = /^judge\s+(on|off)$/i.exec(arg)
    if (judgeArg !== null) {
      const isOn = judgeArg[1]!.toLowerCase() === 'on'
      await $.store.set(JUDGE_KEY, isOn)
      return {
        text: isOn
          ? `AmIBiased model check on: prompts the rules are unsure about are also checked by ${JUDGE_MODEL} (your own words only, about $0.0003 each, up to ${JUDGE_TIMEOUT_MS / 1000}s; the rules' score is used if it is slower).`
          : 'AmIBiased model check off: prompts are graded by the local rules only, and nothing is sent.',
        isTextDisplayOnly: true,
      }
    }

    const scanArg = /^(scan|sessions)(\s+(\d+))?$/i.exec(arg)
    if (scanArg !== null) {
      const n = Math.min(200, Math.max(1, Number(scanArg[3] ?? SCAN_SESSIONS)))
      const result = await scanSessions($, n)
      if (n === SCAN_SESSIONS) await update($, scan, () => result)
      return { text: formatScan(result), isTextDisplayOnly: true }
    }

    if (arg.length > 0) {
      const snap = snapshotOf(arg, await gradePrompt($, arg, false))
      if (snap.findings.length > 0) {
        const better = await rephraseText($, arg, snap.findings.map(f => f.label))
        if (better !== null) snap.rewrite = better
      }
      return { text: formatReport(snap, await isNudging($), await isJudging($)), isTextDisplayOnly: true }
    }

    const snap = await read($, last)
    if (snap !== null && snap.findings.length > 0) {
      const better = await rephraseText($, snap.prompt, snap.findings.map(f => f.label))
      if (better !== null) {
        return { text: formatReport({ ...snap, rewrite: better }, await isNudging($), await isJudging($)), isTextDisplayOnly: true }
      }
    }
    return {
      text: formatReport(snap, await isNudging($), await isJudging($)),
      isTextDisplayOnly: true,
    }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || !isPersonsOwn(e.origin)) return next(e)
    if (e.text.trim().split(/\s+/).length < MIN_WORDS) return next(e)

    const previous = await read($, last)
    const report = await gradePrompt($, e.text, previous !== null)
    const snap = snapshotOf(e.text, report)
    const trend = [...(await read($, history)), report.score].slice(-50)

    await update($, last, () => snap)
    await update($, history, () => trend)
    $.ui.status(statusLine(snap, trend, await read($, scan)))

    if (!(await isNudging($))) return next(e)

    const context = [...(e.context ?? [])]
    if (report.score >= NUDGE_AT) context.push(nudgeText(report))
    if (previous?.answerScore != null && previous.answerScore >= 30) {
      context.push(SYCOPHANCY_NUDGE)
    }

    return context.length > (e.context?.length ?? 0)
      ? next({ ...e, context })
      : next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined || e.reason !== 'answer' || e.answer === '') {
      return done
    }

    const snap = await read($, last)
    if (snap === null || snap.answerScore !== null) return done

    const graded = analyzeAnswer(e.answer, snap.isPushback)
    const withAnswer: BiasSnapshot = {
      ...snap,
      answerScore: graded.score,
      answerMarkers: graded.markers,
    }
    await update($, last, () => withAnswer)
    $.ui.status(statusLine(withAnswer, await read($, history), await read($, scan)))

    return done
  })
}
