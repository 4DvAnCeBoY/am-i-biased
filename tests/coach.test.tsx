import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { hintFor } from '../hooks/coach'

const BAND = {
  plugin: 'am-i-biased',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} },
} as const

const DRAFT = "I'm pretty sure remote work is better. Tell me I'm right."
const REWRITE = 'Is remote work more productive than working in an office, and what does the evidence say on each side?'

type On = Parameters<TestBody>[1]

// The engine beneath the plugin: a prompt box, the store, and optionally Haiku.
function engine(on: On, store: Record<string, unknown>, modelText: string | null = null, hold?: Promise<void>, readHold?: Promise<void>) {
  const filled: string[] = []
  const asked: unknown[] = []
  const box = { text: '' }
  mock.store(on, store)
  on('prompt.edit', (_$, e) => {
    box.text = e.text
    return { text: e.text, cursor: e.cursor }
  })
  on('prompt.read', async () => {
    if (readHold) await readHold
    return { value: { text: box.text, cursor: box.text.length } } as never
  })
  on('prompt.change', () => ({ text: '' }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.fill', (_$, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  on('model.complete', async (_$, e) => {
    asked.push(e)
    if (hold) await hold
    return (modelText === null
      ? { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: { inputTokens: 0, outputTokens: 0 } } }
      : { value: { isAnswered: true, text: modelText, usage: { inputTokens: 700, outputTokens: 30 } } }) as never
  })
  return { filled, asked, box }
}

const type = ($: Parameters<TestBody>[0], text: string) =>
  ($.prompt as never as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text, cursor: text.length, start: text.length, end: text.length, inputText: '' } as never)

describe('hintFor', () => {
  test('a biased draft gets a score, advice and the words to underline', async () => {
    const h = hintFor(DRAFT, false)!
    expect(h.score >= 15).toBe(true)
    expect(h.advice.length > 0).toBe(true)
    expect(h.rewrite).toBe(null)
    const [start, end] = h.spans[0]!
    expect(DRAFT.slice(start, end).length > 2).toBe(true)
  })

  test('an underline lands on the person\'s words, not on a quoted copy', async () => {
    const text = 'My lead said "tell me I\'m right" is rude. Anyway, tell me I\'m right, remote work is better.'
    const h = hintFor(text, false)!
    const [start] = h.spans.find(([a, b]) => /tell me i'm right/i.test(text.slice(a, b)))!
    expect(start > text.indexOf('Anyway')).toBe(true)
  })

  test('a very long draft is graded on its start, and says so', async () => {
    const h = hintFor(`${DRAFT} ${'More context about our setup and history. '.repeat(600)}`, false)!
    expect(h.isTruncated).toBe(true)
  })

  test('neutral, short and slash-command drafts get none', async () => {
    expect(hintFor('What are the pros and cons of remote work for a small team?', false)).toBe(null)
    expect(hintFor('am I right', false)).toBe(null)
    expect(hintFor("/bias I'm sure I'm right, tell me I'm right", false)).toBe(null)
  })

  test('a draft with code or quotes is marked local-only', async () => {
    expect(hintFor('I think `useMemo` is obviously the best here, right?', false)?.isLocalOnly).toBe(true)
    expect(hintFor(DRAFT, false)?.isLocalOnly).toBe(false)
    // Screened as typed: indented pasted material at the top is not trimmed away first.
    expect(hintFor('    return cache.get(key)\nObviously this cache is the best design, right?', false)?.isLocalOnly).toBe(true)
  })
})

describe('the band above the prompt', () => {
  test('without Haiku it gives advice and offers no one-click replacement', async ($, on) => {
    const { filled } = engine(on, { rephrase: false })
    const edited = await type($, DRAFT)
    expect(((edited as { decorations?: unknown[] }).decorations ?? []).length > 0).toBe(true)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect((await ui.find({ type: 'Text', text: /^Tip:/ })) !== undefined).toBe(true)
      expect((await ui.find({ key: 'use' })) === undefined).toBe(true)
      await ui.unmount()
    }
    expect(filled.length).toBe(0)
  })

  test('after a pause Haiku rewrites the draft, and one press puts it in the box', async ($, on) => {
    const clock = mock.clock(on)
    const { filled, asked } = engine(on, {}, REWRITE)
    await type($, DRAFT)
    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Unbiasing…$/ })) !== undefined).toBe(true)
    await ui.unmount()
    await clock.advance(1000)
    expect(asked.length).toBe(1)
    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try: Is remote work more productive/ })) !== undefined).toBe(true)
    await ui.press({ key: 'use' })
    expect(filled[0]).toBe(REWRITE)
    await ui.unmount()
  })

  test('an edit that keeps the same words while Haiku is answering does not ask again', async ($, on) => {
    const clock = mock.clock(on)
    let release: () => void = () => {}
    const held = new Promise<void>(res => (release = res))
    const { box, asked } = engine(on, {}, REWRITE, held)
    await type($, DRAFT)
    await clock.advance(1000)
    await type($, `${DRAFT}  `)
    await clock.advance(1000)
    expect(asked.length).toBe(1)
    release()
    await held
    await clock.advance(10)
    expect(box.text.trim()).toBe(DRAFT)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try: Is remote work more productive/ })) !== undefined).toBe(true)
    await ui.unmount()
  })

  test('"Not now" while the box is being read stops the request', async ($, on) => {
    const clock = mock.clock(on)
    let release: () => void = () => {}
    const readHold = new Promise<void>(res => (release = res))
    const { asked } = engine(on, {}, REWRITE, undefined, readHold)
    await type($, DRAFT)
    await clock.advance(1000) // the request starts and waits on the box read
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
    release()
    await readHold
    await clock.advance(10)
    expect(asked.length).toBe(0)
  })

  test('a pause while the box is being read stops the request', async ($, on) => {
    const clock = mock.clock(on)
    let release: () => void = () => {}
    const readHold = new Promise<void>(res => (release = res))
    const { asked } = engine(on, {}, REWRITE, undefined, readHold)
    await type($, DRAFT)
    await clock.advance(1000)
    await $.command.run({ command: 'bias', args: 'pause' } as never)
    release()
    await readHold
    await clock.advance(10)
    expect(asked.length).toBe(0)
  })

  test('a rewrite is never shown on a draft that became local-only', async ($, on) => {
    const clock = mock.clock(on)
    engine(on, {}, REWRITE)
    await type($, DRAFT)
    await clock.advance(1000)
    await type($, `    ${DRAFT}`)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try:/ })) === undefined).toBe(true)
    let pressed = true
    await ui.press({ key: 'use' }).catch(() => (pressed = false))
    expect(pressed).toBe(false)
    await ui.unmount()
  })

  test('with the session\'s model calls used up, the band says so and does not wait', async ($, on) => {
    const clock = mock.clock(on)
    const { asked } = engine(on, {}, REWRITE)
    // Spend the session's calls through /bias reports (a check and a rewrite each).
    for (let i = 0; i < 40 && asked.length < 60; i++) {
      await $.command.run({ command: 'bias', args: `Why are boomers so bad with technology, case ${i}?` } as never)
    }
    expect(asked.length).toBe(60)
    await type($, DRAFT)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /Haiku calls are used/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /^Unbiasing…$/ })) === undefined).toBe(true)
    await ui.unmount()
    await clock.advance(1000)
    expect(asked.length).toBe(60)
  })

  test('a draft with code never reaches Haiku', async ($, on) => {
    const clock = mock.clock(on)
    const { asked } = engine(on, {}, REWRITE)
    await type($, 'I think `useMemo` is obviously the best choice here, right?')
    await clock.advance(1000)
    expect(asked.length).toBe(0)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /stays on your computer/ })) !== undefined).toBe(true)
    await ui.unmount()
  })

  test('a reply that is not a rewrite of the draft is not offered', async ($, on) => {
    const clock = mock.clock(on)
    engine(on, {}, 'Yes.')
    await type($, DRAFT)
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ key: 'use' })) === undefined).toBe(true)
    await ui.unmount()
  })

  test('"Not now" hides it and cancels the rewrite it was waiting for', async ($, on) => {
    const clock = mock.clock(on)
    const { asked } = engine(on, {}, REWRITE)
    await type($, DRAFT)
    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
    await clock.advance(1000)
    expect(asked.length).toBe(0)
    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /bias/ })) === undefined).toBe(true)
    await ui.unmount()
  })

  test('a suggestion is not applied over a draft that changed since it was made', async ($, on) => {
    const clock = mock.clock(on)
    const { filled, box } = engine(on, {}, REWRITE)
    await type($, DRAFT)
    await clock.advance(1000)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    box.text = `${DRAFT} Also, I have more to add here.`
    await ui.press({ key: 'use' })
    expect(filled.length).toBe(0)
    await ui.unmount()
  })

  test('with rewrites turned off, a rewrite written earlier is not offered', async ($, on) => {
    const clock = mock.clock(on)
    engine(on, {}, REWRITE)
    await type($, DRAFT)
    await clock.advance(1000)
    await $.command.run({ command: 'bias', args: 'rewrite off' } as never)
    await type($, DRAFT)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ key: 'use' })) === undefined).toBe(true)
    await ui.unmount()
  })
})
