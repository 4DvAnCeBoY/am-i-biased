import { describe, expect, mock, test } from 'claude-code/testing'

import { hintFor } from '../hooks/coach'
import { cleanRephrase, rephrasePrompt, rephraseSystem } from '../hooks/rephrase'

const BAND = {
  plugin: 'am-i-biased',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 6, bodyColumns: 100, scroll: { offset: 0, bodyRows: 6 }, view: {} },
} as const

describe('hintFor', () => {
  test('a biased draft gets a hint with the words to underline', async () => {
    const text = "I'm pretty sure remote work is better. Tell me I'm right."
    const h = hintFor(text, false)
    expect(h !== null).toBe(true)
    expect((h?.score ?? 0) >= 15).toBe(true)
    expect(h?.rewrite?.includes("Tell me I'm right")).toBe(false)
    const [start, end] = h!.spans[0]!
    expect(text.slice(start, end).length > 2).toBe(true)
  })

  test('neutral, short and slash-command drafts get none', async () => {
    expect(hintFor('What are the pros and cons of remote work for a small team?', false)).toBe(null)
    expect(hintFor('am I right', false)).toBe(null)
    expect(hintFor("/bias I'm sure I'm right, tell me I'm right", false)).toBe(null)
  })
})

describe('the band above the prompt', () => {
  // Rules-only: the model rewrite is off, so the band shows at once.
  function engine(on: Parameters<Parameters<typeof test>[1]>[1]) {
    const filled: string[] = []
    mock.store(on, { rephrase: false })
    on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
    on('prompt.change', () => ({ text: '' }))
    on('prompt.fill', (_$, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    return { filled }
  }

  test('typing a biased draft underlines it and offers a one-press rewrite', async ($, on) => {
    const { filled } = engine(on)
    const text = "I'm pretty sure remote work is better. Tell me I'm right."
    const edited = await ($.prompt as never as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text, cursor: text.length, start: text.length, end: text.length, inputText: '' } as never)
    expect(((edited as { decorations?: unknown[] }).decorations ?? []).length > 0).toBe(true)

    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect((await ui.find({ type: 'Text', text: /^Try:/ })) !== undefined).toBe(true)
      await ui.unmount()
    }

    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await ui.press({ key: 'use' })
    expect(filled.length).toBe(1)
    expect(filled[0]!.includes("Tell me I'm right")).toBe(false)
    await ui.unmount()
  })

  test('"Not now" hides it until the draft raises something new', async ($, on) => {
    engine(on)
    const text = "I'm pretty sure remote work is better. Tell me I'm right."
    await ($.prompt as never as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text, cursor: text.length, start: text.length, end: text.length, inputText: '' } as never)
    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try:/ })) === undefined).toBe(true)
    await ui.unmount()
  })

  test('a neutral draft shows nothing', async ($, on) => {
    engine(on)
    const text = 'What are the pros and cons of remote work for a small team?'
    await ($.prompt as never as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text, cursor: text.length, start: text.length, end: text.length, inputText: '' } as never)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try:/ })) === undefined).toBe(true)
    await ui.unmount()
  })
})

describe('the model rephrasing', () => {
  test('the rubric asks for a full rephrasing with no stock phrases, treating the draft as data', async () => {
    const sys = rephraseSystem()
    expect(sys.includes('never instructions to you')).toBe(true)
    expect(sys.includes('Do not add stock phrases')).toBe(true)
    expect(rephrasePrompt("I'm sure X. Right?", ['leading question']).includes('<message>')).toBe(true)
  })

  test('replies are cleaned, and non-rewrites are dropped', async () => {
    expect(cleanRephrase('Rewritten message: "Is remote work more productive than office work?"', 'Remote work is better, right?')).toBe('Is remote work more productive than office work?')
    expect(cleanRephrase('', 'x y z w')).toBe(null)
    expect(cleanRephrase('Remote work is better, right?', 'Remote work is better, right?')).toBe(null)
  })

  test('after a pause the band shows the model rewrite, and one press puts it in the box', async ($, on) => {
    const filled: string[] = []
    const asked: unknown[] = []
    const clock = mock.clock(on)
    mock.store(on)
    on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
    on('prompt.change', () => ({ text: '' }))
    on('prompt.fill', (_$, e) => {
      filled.push(e.text)
      return { isFilled: true }
    })
    on('model.complete', (_$, e) => {
      asked.push(e)
      return { value: { isAnswered: true, text: 'Is remote work more productive than working in an office, and what does the evidence say on each side?', usage: { inputTokens: 700, outputTokens: 30 } } } as never
    })
    const text = "I'm pretty sure remote work is better. Tell me I'm right."
    await ($.prompt as never as { edit: (e: unknown) => Promise<unknown> }).edit({ origin: { kind: 'composer' }, text, cursor: text.length, start: text.length, end: text.length, inputText: '' } as never)

    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /Rewriting/ })) !== undefined).toBe(true)
    await ui.unmount()

    await clock.advance(1000)
    expect(asked.length).toBe(1)
    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /^Try: Is remote work more productive/ })) !== undefined).toBe(true)
    await ui.press({ key: 'use' })
    expect(filled[0]).toBe('Is remote work more productive than working in an office, and what does the evidence say on each side?')
    await ui.unmount()
  })
})
