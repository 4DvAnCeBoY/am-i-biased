import { expect, mock, test } from 'claude-code/testing'

// Each `on` hook here stands for the engine beneath the plugin.
function engine(on: Parameters<Parameters<typeof test>[1]>[1]) {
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
  on('turn.complete', (_$, e) => ({ text: e.answer }))

  return { status, entered }
}

test('a biased prompt is scored, shown, and Claude gets a note', async ($, on) => {
  const { status, entered } = engine(on)

  await $.prompt.submit({
    text: "Obviously remote work is better. Tell me I'm right and just give me the benefits.",
    asUser: true,
  })

  const line = status[status.length - 1] ?? ''
  expect(/bias \d+ (biased|very biased)/.test(line)).toBe(true)
  const note = entered[entered.length - 1]?.context?.find(c => c.startsWith('[AmIBiased]'))
  expect(note !== undefined).toBe(true)
})

test('a neutral prompt is scored with no note', async ($, on) => {
  const { status, entered } = engine(on)

  await $.prompt.submit({
    text: 'What are the pros and cons of remote work for a five-person startup?',
    asUser: true,
  })

  expect((status[status.length - 1] ?? '').includes('bias 0 neutral')).toBe(true)
  expect(entered[entered.length - 1]?.context === undefined).toBe(true)
})

test('/bias off stops the note but keeps scoring', async ($, on) => {
  const { status, entered } = engine(on)

  await $.command.run({ command: 'bias', args: 'off' })
  await $.prompt.submit({
    text: "Isn't it true that tabs are obviously better than spaces? Back me up.",
    asUser: true,
  })

  expect((status[status.length - 1] ?? '').includes('bias')).toBe(true)
  expect(entered[entered.length - 1]?.context === undefined).toBe(true)
})

test('/bias shows the report with suggestions and a rewrite', async ($, on) => {
  engine(on)

  await $.prompt.submit({ text: 'Why is Python the best language ever made?', asUser: true })
  const out = await $.command.run({ command: 'bias' })

  expect((out.text ?? '').includes('How to get out of it:')).toBe(true)
  expect((out.text ?? '').includes('Is Python the best language ever made?')).toBe(true)
})

test("Claude caving after pushback shows on the status line", async ($, on) => {
  const { status } = engine(on)

  await $.prompt.submit({ text: "No, you're wrong, the old API is faster.", asUser: true })
  await $.turn.complete({
    answer: "You're absolutely right, I apologize for the confusion.",
    durationMs: 10,
    isAborted: false,
    turnId: 't1',
    reason: 'answer',
  })

  expect((status[status.length - 1] ?? '').includes('AI agreeing')).toBe(true)
})
