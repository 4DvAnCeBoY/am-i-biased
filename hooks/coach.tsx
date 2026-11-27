// The typing coach: while the person writes, grade the draft, underline the
// words that push toward an answer, and above the prompt box show what to
// change. When the person pauses on a plain-prose draft, Haiku writes a full
// neutral rewrite (gate.ts decides whether it may be asked), and one press puts
// it in the box. A draft with code, quotes or links never leaves the computer:
// it gets the advice alone.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PromptDecoration } from 'claude-code'

import type { DraftHint } from '../types'
import { analyzePrompt, MAX_GRADE_CHARS, SHOW_AT, SINGLE_QUOTED_SOURCE } from './analyzer'
import { callsUsed, isOn, isPaused, isPlainProse, MAX_SEND_CHARS, MODEL_BUDGET, settingsVersion } from './gate'
import { rephrase } from './rephrase'

const draft = atom({ plugin: 'am-i-biased', key: 'draft' } as const, null, { shape: 'draft-6' })
// The session's last graded prompt, the same value register.ts writes (same
// plugin, key and shape tag).
const last = atom({ plugin: 'am-i-biased', key: 'last' } as const, null, { shape: 'last-10' })
const dismissed = atom({ plugin: 'am-i-biased', key: 'dismissed' } as const, null)

const MIN_WORDS = 4
const PAUSE_MS = 900
// The suggestion is shown whole up to this length; longer ones say so.
// A preview that fits a few rows, so the buttons stay on screen; the whole
// rewrite goes in the box.
const SHOW_CHARS = 280

// Rewrites already written, by settings version and draft; the pause timer.
const written = new Map<string, string | null>()
// Rewrites on their way, by settings version and draft.
const inflight = new Set<string>()
let pause: { cancel: () => void } | null = null

function dot(score: number): string {
  if (score < 40) return '🟡'
  if (score < 70) return '🟠'
  return '🔴'
}

// Where each finding's words sit in the draft, for underlining.
// Quoted and code regions, blanked to spaces of the same length, so an
// underline lands on the person's own words, not on a copy inside a quote.
const MENTIONS = new RegExp(String.raw`\`\`\`[\s\S]*?(\`\`\`|$)|\`[^\`\n]+\`|"[^"\n]*"|“[^”\n]*”|` + SINGLE_QUOTED_SOURCE, 'g')

function spansOf(text: string, matches: string[]): [number, number][] {
  const lower = text.replace(MENTIONS, m => ' '.repeat(m.length)).toLowerCase()
  const out: [number, number][] = []
  for (const m of matches) {
    const at = lower.indexOf(m.toLowerCase().trim())
    if (at >= 0 && m.trim().length > 1) out.push([at, at + m.trim().length])
  }
  return out
}

const cacheKey = (version: number, text: string) => `${version}\u0000${text}`

export function hintFor(text: string, isFollowUp: boolean, cached?: string | null): DraftHint | null {
  const t = text.trim()
  // Bounded before any work: the word count, grading and underlines all look
  // at the first MAX_GRADE_CHARS characters of a long draft.
  const head = t.slice(0, MAX_GRADE_CHARS)
  if (head.startsWith('/') || !new RegExp(`^\\S+(\\s+\\S+){${MIN_WORDS - 1}}`).test(head)) return null
  const r = analyzePrompt(t, { isFollowUp })
  if (r.score < SHOW_AT) return null
  const isLocalOnly = !isPlainProse(text)
  return {
    text: t,
    raw: text,
    score: r.score,
    level: r.level,
    labels: r.findings.map(f => f.label),
    advice: r.advice,
    // A rewrite made for another revision is never shown on a local-only one.
    rewrite: isLocalOnly ? null : (cached ?? null),
    // Screened as typed, before any trimming: leading indentation counts.
    isLocalOnly,
    isTruncated: r.isTruncated === true,
    isPending: false,
    noRewrite: null,
    spans: spansOf(text.slice(0, MAX_GRADE_CHARS + (text.length - text.trimStart().length)), r.findings.map(f => f.match)),
  }
}

// What the person has been told about, so "Not now" holds until the draft
// raises something new.
const signature = (h: DraftHint) => `${h.level}|${h.labels.join(',')}`

// A draft is a follow-up once the model has answered a prompt this session.
async function isFollowUp($: EngineInterface): Promise<boolean> {
  const l = await read($, last)
  return l !== null && l.answerScore !== null
}

// Bumped by every edit, clear, "Not now" and pause: a rewrite scheduled under
// an older generation is abandoned at each step, before and after any wait.
let generation = 0

function cancelPause() {
  generation += 1
  pause?.cancel()
  pause = null
}

// Asks for the rewrite of one draft and shows it if that draft is still in
// the box. gate.ts re-checks every setting at dispatch and on return.
async function requestRewrite($: EngineInterface, hint: DraftHint, version: number, gen: number): Promise<void> {
  const stop = async () => {
    await update($, draft, d => (d === null || d.text !== hint.text ? d : { ...d, isPending: false }))
  }
  // Still this revision, not dismissed, not paused, same settings: checked
  // before reading the box and again after, since edits, "Not now" and pause
  // can all land while the read is pending.
  const current = async () =>
    gen === generation && (await read($, dismissed)) !== signature(hint) && !(await isPaused($)) && (await settingsVersion($)) === version
  if (!(await current())) return stop()
  // The box may have moved on (cleared, sent, edited) since the pause began:
  // only the exact draft still in it is sent.
  const box = await $.prompt.read().catch(() => null)
  if (box === null || box.text !== hint.raw || !isPlainProse(box.text) || !(await current())) return stop()
  // Keyed by the words: trailing spaces do not make a new request.
  const key = cacheKey(version, hint.text)
  // One request per draft and settings: an edit that leaves the same text
  // (added spaces) while this one is on its way does not send it again.
  if (inflight.has(key) || written.has(key)) return
  inflight.add(key)
  let result: string | null = null
  try {
    result = await rephrase($, hint.text, hint.labels)
  } finally {
    inflight.delete(key)
  }
  written.set(key, result)
  // Shown only on a draft with the same words that may still be sent.
  await update($, draft, d => (d === null || d.text !== hint.text || d.isLocalOnly ? d : { ...d, rewrite: result, isPending: false }))
}

async function refresh($: EngineInterface, text: string): Promise<DraftHint | null> {
  cancelPause()
  if (await isPaused($)) {
    if ((await read($, draft)) !== null) await update($, draft, () => null)
    return null
  }
  const version = await settingsVersion($)
  const key = cacheKey(version, text.trim())
  let hint = hintFor(text, await isFollowUp($), written.get(key))
  if (hint === null) {
    if ((await read($, draft)) !== null) await update($, draft, () => null)
    return null
  }
  if (inflight.has(key)) {
    hint = { ...hint, isPending: true }
  } else if (!written.has(key) && !hint.isLocalOnly) {
    if (!(await isOn($, 'rewrite'))) {
      hint = { ...hint, noRewrite: 'off' }
    } else if ((await callsUsed($)) >= MODEL_BUDGET) {
      hint = { ...hint, noRewrite: 'cap' }
    } else if ((await read($, dismissed)) !== signature(hint)) {
      hint = { ...hint, isPending: true }
      const target = hint
      const gen = generation
      pause = $.clock.after(PAUSE_MS, () => void requestRewrite($, target, version, gen))
    }
  }
  const prev = await read($, draft)
  if (prev === null || prev.raw !== hint.raw || prev.rewrite !== hint.rewrite || prev.isPending !== hint.isPending || prev.noRewrite !== hint.noRewrite) {
    await update($, draft, () => hint)
  }
  return hint
}

export function registerCoach(on: On) {
  on('prompt.edit', async ($, e, next) => {
    const r = await next(e)
    const hint = await refresh($, r.text)
    if (hint === null || hint.spans.length === 0) return r
    const marks: PromptDecoration[] = hint.spans.map(([start, end]) => ({ start, end, underline: true, color: 'yellow' }))
    return { ...r, decorations: [...(r.decorations ?? []), ...marks] }
  })

  // A submit or clear empties the box; history, undo and our own fill put a
  // whole new draft in it.
  on('prompt.change', async ($, e, next) => {
    const done = await next(e)
    if (e.origin.kind === 'clear') {
      cancelPause()
      await update($, draft, () => null)
      await update($, dismissed, () => null)
    } else {
      await refresh($, e.text)
    }
    return done
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const hint = await read($, draft)
    if (hint === null || e.props.hasSurvey || (await isPaused($)) || (await read($, dismissed)) === signature(hint)) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    // The settings now, not when the rewrite was made: with rewrites off, a
    // rewrite written earlier is not offered.
    const rewriting = await isOn($, 'rewrite')
    const rewrite = rewriting ? hint.rewrite : null
    const shown = rewrite !== null && rewrite.length > SHOW_CHARS ? `${rewrite.slice(0, SHOW_CHARS)}…` : rewrite
    const hidden = rewrite !== null && rewrite.length > SHOW_CHARS ? rewrite.length - SHOW_CHARS : 0

    return (
      <Box flexDirection="column">
        <Text>
          {dot(hint.score)} bias {hint.score} {hint.level} · {hint.labels.join(', ')}
        </Text>
        {shown !== null ? (
          <Text dimColor>
            Try: {shown}
            {hidden > 0 ? ` (${hidden} more characters: the whole text goes in the box, to read before you send)` : ''}
          </Text>
        ) : (
          <Text dimColor>Tip: {hint.advice}</Text>
        )}
        {shown === null && hint.isPending && rewriting ? <Text dimColor>Unbiasing…</Text> : null}
        {hint.isTruncated ? <Text dimColor>Only the first 20,000 characters were graded.</Text> : null}
        {shown === null && hint.noRewrite === 'off' ? <Text dimColor>Rewrites are off (/bias rewrite on), so this is advice only.</Text> : null}
        {shown === null && hint.noRewrite === 'cap' ? (
          <Text dimColor>This session's {MODEL_BUDGET} Haiku calls are used, so this is advice only until the next session.</Text>
        ) : null}
        {shown === null && hint.isLocalOnly ? (
          <Text dimColor>
            {hint.raw.length > MAX_SEND_CHARS
              ? `This draft is over ${MAX_SEND_CHARS.toLocaleString('en-US')} characters, so it stays on your computer and gets no rewrite.`
              : 'This draft has code, commands, quotes or links, so it stays on your computer and gets no rewrite.'}
          </Text>
        ) : null}
        <Box flexDirection="row">
          {rewrite !== null ? (
            <Button
              key="use"
              label="Use suggestion"
              onPress={async () => {
                if ((await isPaused($)) || !(await isOn($, 'rewrite'))) return
                // Only over the draft the suggestion was made for: after more
                // typing, the person's newer words are not replaced.
                const box = await $.prompt.read()
                if (box.text.trim() !== hint.text || !isPlainProse(box.text)) {
                  $.ui.toast('Your draft changed since this suggestion; pause a moment for a new one.')
                  return
                }
                await $.prompt.fill({ text: rewrite })
                const after = hintFor(rewrite, await isFollowUp($))
                await update($, dismissed, () => (after === null ? null : signature(after)))
              }}
            />
          ) : null}
          {rewrite !== null ? <Text> </Text> : null}
          <Button
            key="dismiss"
            label="Not now"
            onPress={async () => {
              // No rewrite is asked for a draft the person set aside.
              cancelPause()
              await update($, dismissed, () => signature(hint))
            }}
          />
        </Box>
      </Box>
    )
  })
}
