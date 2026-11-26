// The typing coach: while the person writes, grade the draft, underline the
// words that push toward an answer, and offer a full neutral rephrasing above
// the prompt box that one press puts in the box in place of the draft.
//
// The score and underlines come from the local rules on every edit. The
// rephrasing is written by Haiku once the person pauses (and is cached per
// draft); while it is on its way, or if it cannot be had, the band shows the
// rules' cleaned-up version.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PromptDecoration } from 'claude-code'

import type { DraftHint } from '../types'
import { analyzePrompt } from './analyzer'
import { cleanRephrase, REPHRASE_MODEL, REPHRASE_TIMEOUT_MS, rephrasePrompt, rephraseSystem } from './rephrase'

const draft = atom({ plugin: 'am-i-biased', key: 'draft' } as const, null, { shape: 'draft-2' })
// The session's last graded prompt, the same value register.ts writes (same
// plugin, key and shape tag).
const last = atom({ plugin: 'am-i-biased', key: 'last' } as const, null, { shape: 'last-3' })
const dismissed = atom({ plugin: 'am-i-biased', key: 'dismissed' } as const, null)

const SHOW_AT = 15 // mild and above
const MIN_WORDS = 4
const PAUSE_MS = 900

// Rephrasings already written, by draft; and the pending pause timer.
const written = new Map<string, string | null>()
let pause: { cancel: () => void } | null = null

function dot(score: number): string {
  if (score < 40) return '🟡'
  if (score < 70) return '🟠'
  return '🔴'
}

// Where each finding's words sit in the draft, for underlining.
function spansOf(text: string, matches: string[]): [number, number][] {
  const lower = text.toLowerCase()
  const out: [number, number][] = []
  for (const m of matches) {
    const at = lower.indexOf(m.toLowerCase().trim())
    if (at >= 0 && m.trim().length > 1) out.push([at, at + m.trim().length])
  }
  return out
}

export function hintFor(text: string, isFollowUp: boolean): DraftHint | null {
  const t = text.trim()
  if (t.startsWith('/') || t.split(/\s+/).length < MIN_WORDS) return null
  const r = analyzePrompt(t, { isFollowUp })
  if (r.score < SHOW_AT) return null
  const cached = written.get(t)
  return {
    text: t,
    score: r.score,
    level: r.level,
    labels: r.findings.map(f => f.label),
    // The model's rephrasing when written, else the rules' version, if it
    // changed anything at all.
    rewrite: cached ?? (r.rewrite !== t ? r.rewrite : null),
    isRephrased: cached !== undefined && cached !== null,
    isPending: false,
    spans: spansOf(text, r.findings.map(f => f.match)),
  }
}

// What the person has been told about, so "Not now" holds until the draft
// raises something new.
const signature = (h: DraftHint) => `${h.level}|${h.labels.join(',')}`

async function isFollowUp($: EngineInterface): Promise<boolean> {
  return (await read($, last)) !== null
}

// On unless the person turned it off with /bias rewrite off.
async function isRephrasing($: EngineInterface): Promise<boolean> {
  return (await $.store.get('rephrase')) !== false
}

// Asks Haiku for the rephrasing of one draft; writes it to the band if the
// draft is still the one in the box.
async function rephrase($: EngineInterface, hint: DraftHint): Promise<void> {
  let result: string | null = null
  try {
    const r = await $.model.complete({
      model: REPHRASE_MODEL,
      system: rephraseSystem(),
      prompt: rephrasePrompt(hint.text, hint.labels),
      maxTokens: 800,
      effort: 'low',
      timeoutMs: REPHRASE_TIMEOUT_MS,
    })
    result = r.isAnswered ? cleanRephrase(r.text, hint.text) : null
  } catch {
    result = null
  }
  written.set(hint.text, result)
  await update($, draft, d =>
    d === null || d.text !== hint.text
      ? d
      : { ...d, rewrite: result ?? d.rewrite, isRephrased: result !== null, isPending: false },
  )
}

async function refresh($: EngineInterface, text: string): Promise<DraftHint | null> {
  pause?.cancel()
  pause = null
  let hint = hintFor(text, await isFollowUp($))
  if (hint === null) {
    if ((await read($, draft)) !== null) await update($, draft, () => null)
    return null
  }
  if (!written.has(hint.text) && (await isRephrasing($))) {
    hint = { ...hint, isPending: true }
    const target = hint
    pause = $.clock.after(PAUSE_MS, () => void rephrase($, target))
  }
  const prev = await read($, draft)
  if (prev === null || prev.text !== hint.text || prev.rewrite !== hint.rewrite || prev.isPending !== hint.isPending) {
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
      pause?.cancel()
      pause = null
      await update($, draft, () => null)
      await update($, dismissed, () => null)
    } else {
      await refresh($, e.text)
    }
    return done
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const hint = await read($, draft)
    if (hint === null || e.props.hasSurvey || (await read($, dismissed)) === signature(hint)) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const rewrite = hint.rewrite
    const shown = rewrite !== null && rewrite.length > 260 ? `${rewrite.slice(0, 257)}…` : rewrite
    const canUse = !hint.isPending && rewrite !== null

    return (
      <Box flexDirection="column">
        <Text>
          {dot(hint.score)} bias {hint.score} {hint.level} · {hint.labels.join(', ')}
        </Text>
        {hint.isPending ? (
          <Text dimColor>Rewriting your message more neutrally…</Text>
        ) : shown !== null ? (
          <Text dimColor>Try: {shown}</Text>
        ) : (
          <Text dimColor>No rewrite available: try asking without your own answer in the question.</Text>
        )}
        <Box flexDirection="row">
          {canUse ? (
            <Button
              key="use"
              label="Use suggestion"
              onPress={async () => {
                await $.prompt.fill({ text: rewrite })
                // Say nothing more about the rewrite unless the person's next
                // edits raise something new.
                const after = hintFor(rewrite, await isFollowUp($))
                await update($, dismissed, () => (after === null ? null : signature(after)))
              }}
            />
          ) : null}
          {canUse ? <Text> </Text> : null}
          <Button key="dismiss" label="Not now" onPress={() => update($, dismissed, () => signature(hint))} />
        </Box>
      </Box>
    )
  })
}
