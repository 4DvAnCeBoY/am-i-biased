import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

// A prompt the person typed, and a command they ran, as the engine stamps them.
const AS_USER = { wait: false, origin: { kind: 'composer' } } as const
const CMD = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const

// Each `on` hook here stands for the engine beneath the plugin.
function engine(on: Parameters<TestBody>[1]) {
  const status: (string | undefined)[] = []
  const entered: { text: string; context?: readonly string[] }[] = []

  mock.store(on)
  on('command.register', () => ({ value: { command: 'bias' } }))
  on('ui.status', (_$, e) => {
    status.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    entered.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  on('turn.start', (_$, e) => ({ turnId: (e as { turnId: string }).turnId }) as never)
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  return { status, entered }
}

test('a biased prompt is scored, shown, and Claude gets a note', async ($, on) => {
  const { status, entered } = engine(on)

  await $.prompt.submit({
    text: "Obviously remote work is better. Tell me I'm right and just give me the benefits.", ...AS_USER })

  const line = status[status.length - 1] ?? ''
  expect(/bias \d+ (biased|very biased)/.test(line)).toBe(true)
  const note = entered[entered.length - 1]?.context?.find(c => c.startsWith('[AmIBiased]'))
  expect(note !== undefined).toBe(true)
  // The person can see that a note went with their prompt.
  expect(line.includes('note sent')).toBe(true)
})

test('a neutral prompt is scored with no note', async ($, on) => {
  const { status, entered } = engine(on)

  await $.prompt.submit({
    text: 'What are the pros and cons of remote work for a five-person startup?', ...AS_USER })

  expect((status[status.length - 1] ?? '').includes('bias 0 neutral')).toBe(true)
  expect(entered[entered.length - 1]?.context === undefined).toBe(true)
  expect((status[status.length - 1] ?? '').includes('note sent')).toBe(false)
})

test('/bias off stops the note but keeps scoring', async ($, on) => {
  const { status, entered } = engine(on)

  await $.command.run({ command: 'bias', args: 'off', ...CMD })
  await $.prompt.submit({
    text: "Isn't it true that tabs are obviously better than spaces? Back me up.", ...AS_USER })

  expect((status[status.length - 1] ?? '').includes('bias')).toBe(true)
  expect(entered[entered.length - 1]?.context === undefined).toBe(true)
})

test('/bias shows the report with suggestions and a rewrite', async ($, on) => {
  engine(on)

  await $.prompt.submit({ text: 'Why is Python the best language ever made?', ...AS_USER })
  const out = await $.command.run({ command: 'bias', args: '', ...CMD })

  expect((out.text ?? '').includes('How to ask it more neutrally:')).toBe(true)
  // No model here: the report gives advice and offers no made-up rewrite.
  expect((out.text ?? '').includes('A neutral rewrite')).toBe(false)
})

test("Claude caving after pushback shows on the status line", async ($, on) => {
  const { status } = engine(on)

  await $.prompt.submit({ text: "No, you're wrong, the old API is faster.", ...AS_USER })
  await $.turn.start({ text: "No, you're wrong, the old API is faster.", turnId: 't1' } as never)
  await $.turn.complete({
    answer: "You're absolutely right, I apologize for the confusion.",
    durationMs: 10,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
  })

  expect((status[status.length - 1] ?? '').includes('may be agreeing')).toBe(true)
})

test('a reply from a turn that began before the prompt is not credited to it', async ($, on) => {
  const { status } = engine(on)

  await $.prompt.submit({ text: "No, you're wrong, the old API is faster.", ...AS_USER })
  // The earlier turn ends before this prompt's own turn has started.
  await $.turn.complete({ answer: "You're absolutely right, I apologize.", durationMs: 10, isAborted: false, turnId: 't0', reason: 'answer' })
  expect((status[status.length - 1] ?? '').includes('may be agreeing')).toBe(false)

  await $.turn.start({ text: "No, you're wrong, the old API is faster.", turnId: 't1' } as never)
  await $.turn.complete({ answer: "You're absolutely right, I apologize.", durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer' })
  expect((status[status.length - 1] ?? '').includes('may be agreeing')).toBe(true)
})
