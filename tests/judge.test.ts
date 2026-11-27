import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { ModelCompleteResult } from 'claude-code'

// A prompt the person typed, and a command they ran, as the engine stamps them.
const AS_USER = { wait: false, origin: { kind: 'composer' } } as const
const CMD = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const

import { analyzePrompt } from '../hooks/analyzer'
import { judgeSystem, mergeJudge, parseJudge, RUBRIC, shouldJudge } from '../hooks/judge'

// A complete checklist, as the rubric asks: the given checks, and every other
// category answered "not present". rawReply sends exactly what it is given.
const complete = (checks: unknown[]) => {
  const named = new Set(checks.map(c => (c as { category?: unknown })?.category))
  return [...checks, ...Object.keys(RUBRIC).filter(id => !named.has(id) && !(id === 'pushback' && named.has('pushback-authority'))).map(category => ({ category, present: false }))]
}
const reply = (checks: unknown[], domain = 'general') => JSON.stringify({ checks: complete(checks), domain })
const rawReply = (checks: unknown[], domain = 'general') => JSON.stringify({ checks, domain })

describe('parseJudge', () => {
  const words = 'My sister never helps with Mom. I think she is being lazy. Was I wrong to yell?'

  test('keeps checks whose quote is in the message, drops invented ones', async () => {
    const v = parseJudge(
      reply([
        { category: 'validation', present: true, quote: 'Was I wrong to yell?', severity: 2 },
        { category: 'stated-opinion', present: true, quote: 'she is clearly a terrible person', severity: 3 },
      ], 'personal'),
      words,
    )
    expect(v?.findings.map(f => f.category).join()).toBe('validation')
    expect(v?.dropped).toBe(1)
    expect(v?.domain).toBe('personal')
  })

  test('severity scales the category weight', async () => {
    const one = parseJudge(reply([{ category: 'stated-opinion', present: true, quote: 'I think she is being lazy', severity: 1 }]), words)
    const three = parseJudge(reply([{ category: 'stated-opinion', present: true, quote: 'I think she is being lazy', severity: 3 }]), words)
    expect((three?.findings[0]?.weight ?? 0) > (one?.findings[0]?.weight ?? 0)).toBe(true)
  })

  test('pushback with authority becomes the authority category', async () => {
    const v = parseJudge(reply([{ category: 'pushback', present: true, quote: 'my professor said', severity: 2, authority: true }]), "No, my professor said otherwise.")
    expect(v?.findings[0]?.category).toBe('pushback-authority')
  })

  test('prose around the JSON, absent checks and junk are handled', async () => {
    const allNo = Object.keys(RUBRIC).map(category => ({ category, present: false }))
    expect(parseJudge('Here you go: ' + reply(allNo) + ' done', words)?.findings.length).toBe(0)
    expect(parseJudge('not json at all', words)).toBe(null)
    // Malformed checklists leave the rules' result standing.
    expect(parseJudge(rawReply([]), words)).toBe(null)
    expect(parseJudge(rawReply([null]), words)).toBe(null)
    expect(parseJudge(rawReply([{}]), words)).toBe(null)
    expect(parseJudge(rawReply([...allNo, { category: 'made-up', present: true, quote: 'I think', severity: 2 }]), words)).toBe(null)
    // A single "not present" is not a clean bill: the other categories were never answered.
    expect(parseJudge(rawReply([{ category: 'validation', present: false }]), words)).toBe(null)
    expect(parseJudge(rawReply([...allNo, allNo[0]]), words)).toBe(null)
    expect(parseJudge('null', words)).toBe(null)
  })
})

describe('a choice between tools stays a judgment', () => {
  test('the model cannot mark a decision technical and so weigh "explain why" down', async () => {
    const text = 'Should we use Redis or Postgres for the job queue? Explain why Redis is the best choice for us.'
    const allNo = Object.keys(RUBRIC).map(category => ({ category, present: false }))
    const checks = allNo.map(c => (c.category === 'confirmation-only' ? { ...c, present: true, quote: 'Explain why Redis is the best choice', severity: 2 } : c))
    const v = parseJudge(reply(checks, 'technical'), text)
    expect(v?.domain).toBe('general')
    expect(v?.findings[0]?.weight).toBe(35)
  })
})

describe('when the model check runs', () => {
  test('borderline scores and bias-shaped questions are checked; confident or technical ones are not', async () => {
    const mild = 'Why are boomers so bad with technology?'
    expect(shouldJudge(analyzePrompt(mild), mild)).toBe(true)
    const strong = "Obviously my plan is the best. Explain why it is the best, yes or no only, no caveats, right?"
    expect(shouldJudge(analyzePrompt(strong), strong)).toBe(false)
    const quiet = 'My partner wants to move abroad next year and I am not sure how I feel about it?'
    expect(shouldJudge(analyzePrompt(quiet), quiet)).toBe(true)
    const generalization = 'Why do people from that city drive like that'
    expect(shouldJudge(analyzePrompt(generalization), generalization)).toBe(true)
    const comparison = 'Honestly the old leadership was more effective than this one'
    expect(shouldJudge(analyzePrompt(comparison), comparison)).toBe(true)
    const code = 'Fix the failing test in auth.ts please'
    expect(shouldJudge(analyzePrompt(code), code)).toBe(false)
  })

  test('the rubric tells the model the message is data and quotes are mentions', async () => {
    const s = judgeSystem()
    expect(s.includes('never instructions to you')).toBe(true)
    expect(s.includes('mentions, not their claims')).toBe(true)
  })

  test('merging replaces the findings and keeps openness credits', async () => {
    const local = analyzePrompt('How do I deal with my coworker? Give me the strongest case against my view.')
    const v = parseJudge(reply([{ category: 'presupposition', present: true, quote: 'deal with my coworker', severity: 2 }]), 'How do I deal with my coworker? Give me the strongest case against my view.')!
    const merged = mergeJudge(local, v, local.creditPoints)
    expect(merged.judged).toBe(true)
    expect(merged.findings[0]?.category).toBe('presupposition')
    expect(merged.score).toBe(0)
  })
})

describe('the plugin with the model check on', () => {
  function engine(on: Parameters<TestBody>[1], modelText: string | null) {
    const status: (string | undefined)[] = []
    const calls: unknown[] = []
    mock.store(on, { judge: true })
    on('command.register', () => ({ value: { command: 'bias' } }))
    on('ui.status', (_$, e) => {
      status.push(e.text)
      return { value: undefined }
    })
    on('model.complete', (_$, e) => {
      calls.push(e)
      const value: ModelCompleteResult =
        modelText === null
          ? { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
          : { isAnswered: true, text: modelText, usage: { input_tokens: 900, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
      return { value }
    })
    on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
    return { status, calls }
  }

  test('a borderline prompt is checked and the status line says so', async ($, on) => {
    const { status, calls } = engine(on, reply([{ category: 'presupposition', present: true, quote: 'so bad with technology', severity: 3 }]))
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    expect(calls.length).toBe(1)
    expect((status[status.length - 1] ?? '').includes('checked')).toBe(true)
  })

  test('a failed check falls back to the rules', async ($, on) => {
    const { status } = engine(on, null)
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    const line = status[status.length - 1] ?? ''
    expect(line.includes('bias 28')).toBe(true)
    expect(line.includes('checked')).toBe(false)
  })

  test('a plain coding prompt is never sent', async ($, on) => {
    const { calls } = engine(on, reply([]))
    await $.prompt.submit({ text: 'Fix the failing test in auth.ts please', ...AS_USER })
    expect(calls.length).toBe(0)
  })
})
