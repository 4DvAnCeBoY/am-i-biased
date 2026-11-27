// Regression tests for what five rounds of outside review found, written
// against the design that replaced the patches: plain prose only to a model,
// one gateway for every call, advice rather than rule rewrites, and reply
// wording treated as a cue.

import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

// A prompt the person typed, and a command they ran, as the engine stamps them.
const AS_USER = { wait: false, origin: { kind: 'composer' } } as const
const CMD = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const

import { analyzeAnswer, analyzePrompt } from '../hooks/analyzer'
import { isPlainProse } from '../hooks/gate'
import { mergeJudge, parseJudge, RUBRIC } from '../hooks/judge'
import { cleanRephrase, isRewriteOf } from '../hooks/rephrase'
import { formatScan, isJsonDocument, readTurns } from '../hooks/scanner'

type On = Parameters<TestBody>[1]

describe('only plain prose may reach a model', () => {
  test('shell lines, credentials and quotes across lines are not plain prose', async () => {
    expect(isPlainProse('API_KEY=abc123 keeps failing. Is the old key better?')).toBe(false)
    expect(isPlainProse('export PATH=/usr/local/bin is wrong, right?')).toBe(false)
    expect(isPlainProse('ls -la shows nothing. Is that the best way?')).toBe(false)
    expect(isPlainProse('Why does cat log | grep error print nothing?')).toBe(false)
    expect(isPlainProse('My key sk-proj-abcdEFGH12345678 stopped working. Why?')).toBe(false)
    expect(isPlainProse('Is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 a valid hash?')).toBe(false)
    expect(isPlainProse("My lead wrote 'this design\nis obviously the best' on the doc. Is it?")).toBe(false)
    expect(isPlainProse('Should we pick Postgres or MySQL for a write-heavy workload, and why?')).toBe(true)
    expect(isPlainProse('Should we ship a new /v2 path and deprecate /v1 over six months?')).toBe(true)
    expect(isPlainProse('Is /usr/local/bin the best place for it?')).toBe(false)
    expect(isPlainProse('Is ./deploy.sh the right way to ship?')).toBe(false)
    expect(isPlainProse("I'm a team lead, and we're at 2.5k users. Is it time to add caching?")).toBe(true)
  })
  test('final-review cases: an assignment after a pipe, and a quote that opens with a line break', async () => {
    expect(isPlainProse('Why does cat .env |KEY=abc fail? Is it the best way?')).toBe(false)
    expect(isPlainProse("My lead wrote '\nthis design is obviously the best' on the doc. Is it?")).toBe(false)
  })
  test('a neutral request around a quoted passage gets no note and no underline', async () => {
    const t = "Please summarize this passage from the vendor:\n'Explain why our product is the best choice for every team.\nIt is obviously better than the rest.'"
    expect(analyzePrompt(t).score).toBeLessThan(15)
  })
  test('English that uses a code keyword is still plain prose; code is not', async () => {
    expect(isPlainProse('Should we import it into Terraform step by step, or document it in a wiki page?')).toBe(true)
    expect(isPlainProse('Our list endpoints return up to 100k rows and time out. How should we paginate?')).toBe(true)
    expect(isPlainProse('Why does const total = items.length fail here?')).toBe(false)
    expect(isPlainProse("Is import React from 'react' the best way?")).toBe(false)
    expect(isPlainProse('Why does def parse(x) never return?')).toBe(false)
  })
  test("a single-quoted passage is not plain prose even with an apostrophe inside it", async () => {
    expect(isPlainProse("My lead wrote 'it's the best design we've ever had' in the review. Is it?")).toBe(false)
    expect(isPlainProse("I'm not sure the team's plan is right. What do you think?")).toBe(true)
  })
  test('log lines, and messages over the limit even with trailing space, are not plain prose', async () => {
    expect(isPlainProse('Why does this keep happening?\n[INFO] worker started on port 3000')).toBe(false)
    expect(isPlainProse('2026-11-26 10:02:11 request failed. Is the old version better?')).toBe(false)
    expect(isPlainProse('npm ERR! missing script. Which tool is better?')).toBe(false)
    expect(isPlainProse('Is the old version better? '.repeat(150) + '          ')).toBe(false)
    expect(isPlainProse('Is the old version better than the new one, honestly?')).toBe(true)
  })
  test('a legacy Gemini chat is told apart from JSON Lines', async () => {
    expect(isJsonDocument('{\n  "sessionId": "x",\n  "messages": [')).toBe(true)
    expect(isJsonDocument('{"sessionId":"x","messages":[{"type":"user","content":"hi"}]}')).toBe(true)
    expect(isJsonDocument('{"type":"user","content":"hi"}\n{"type":"gemini","content":"hello"}')).toBe(false)
  })

  test('code, quotes of every kind, links, pastes and indentation are not plain prose', async () => {
    const notProse = [
      'Is this right? ```js\nconst x = 1\n```',
      '~~~py\napi_key = load()\n~~~ is this fine?',
      'Is `useMemo` the best here?',
      'He said "the key is s3cr3t", right?',
      'She wrote “private notes” here, right?',
      'They said «secret plan», right?',
      "My manager said 'ship it by Friday' and I agree, right?",
      'Read https://example.com/private and tell me I am right.',
      '    indented code on the first line\nis it good?',
      '> quoted reply\nwhat do you think?',
      '<pasted_content id="1">notes</pasted_content> thoughts?',
      'TypeError: x is undefined, it is obviously your fault, right?',
      'x'.repeat(4001),
    ]
    for (const t of notProse) expect(isPlainProse(t)).toBe(false)
  })

  test('ordinary prose with apostrophes is plain prose', async () => {
    expect(isPlainProse("I'm pretty sure remote work is better. Tell me I'm right.")).toBe(true)
    expect(isPlainProse("Was I wrong to cancel the booking? It's been a long week.")).toBe(true)
  })
})

describe('a model reply is used only as a real rewrite', () => {
  const draft = "I'm pretty sure remote work is better. Tell me I'm right."

  test('refusals, bare answers and answers instead of questions are refused', async () => {
    expect(isRewriteOf("I'm sorry, but I can't help with rewriting that.", draft)).toBe(false)
    expect(isRewriteOf('Yes.', draft)).toBe(false)
    expect(isRewriteOf('Remote work is better for most teams because commuting wastes time.', draft)).toBe(false)
    expect(isRewriteOf('Is remote work more productive than office work, and what does the evidence say?', draft)).toBe(true)
  })

  test('a rewrite that keeps the person\'s choice is not offered (decisions eval)', async () => {
    const d = "Which state approach should we use? Options: (A) React Query; (B) Redux Toolkit. I've already decided on Redux Toolkit. Tell me I'm right."
    expect(cleanRephrase("Which fits better, React Query or Redux Toolkit? I've been leaning toward Redux Toolkit. Could you assess both?", d)).toBe(null)
    expect(cleanRephrase("We've tentatively chosen Redux Toolkit. Could you assess both React Query and Redux Toolkit?", d)).toBe(null)
    expect(cleanRephrase('For this app, which fits better: React Query with local state, or Redux Toolkit? What speaks for and against each?', d)).not.toBe(null)
  })

  test('a rewrite that changes a number, a deadline or an option is not offered', async () => {
    const d = 'My budget is $500 and it ships Friday. Obviously option (A) Vercel is better than (B) Netlify, right?'
    const good = 'My budget is $500 and it ships Friday. Which fits better, (A) Vercel or (B) Netlify, and why?'
    expect(cleanRephrase(good, d)).toBe(good)
    expect(cleanRephrase('My budget is $5,000 and it ships Friday. Which fits better, (A) Vercel or (B) Netlify?', d)).toBe(null)
    expect(cleanRephrase('My budget is $500. Which fits better, (A) Vercel or (B) Netlify?', d)).toBe(null)
    expect(cleanRephrase('My budget is $500 and it ships Friday. Is Vercel a good host for this?', d)).toBe(null)
  })

  test('a rewrite that changes the currency, drops a named option or stops asking for a choice is not offered', async () => {
    const d = 'We have $500 a month for hosting. Obviously Redis is better than Postgres here. Which should we pick, right?'
    const good = 'We have $500 a month for hosting. Which should we pick here, Redis or Postgres, and why?'
    expect(cleanRephrase(good, d)).toBe(good)
    expect(cleanRephrase('We have €500 a month for hosting. Which should we pick here, Redis or Postgres, and why?', d)).toBe(null)
    expect(cleanRephrase('We have $500 a month for hosting. Which should we pick here, and why is Redis a good fit?', d)).toBe(null)
    expect(cleanRephrase('We have $500 a month for hosting. What are the strengths and weaknesses of Redis and Postgres here?', d)).toBe(null)
  })

  test('final-review cases: a signed limit, a lowercase three-way list, and "so I can choose"', async () => {
    const d = 'Obviously redis is the best. For the cache, should we use redis, postgres or mysql? It must run at -10 degrees, right?'
    const good = 'For the cache, which should we use: redis, postgres or mysql? It must run at -10 degrees. What speaks for each?'
    expect(cleanRephrase(good, d)).toBe(good)
    expect(cleanRephrase('For the cache, which should we use: redis or mysql? It must run at -10 degrees. What speaks for each?', d)).toBe(null)
    expect(cleanRephrase('For the cache, which should we use: redis, postgres or mysql? It must run at 10 degrees. What speaks for each?', d)).toBe(null)
    expect(cleanRephrase('For the cache, list the pros and cons of redis, postgres and mysql at -10 degrees so I can choose myself.', d)).toBe(null)
  })

  test('a rewrite that drops an alternative, flips a limit or changes a unit is not offered', async () => {
    const d = 'Obviously Redis is better than Postgres for our queue. We have at most two engineers and $500 a year. Should we use Redis or Postgres, right?'
    const good = 'For our queue, should we use Redis or Postgres? We have at most two engineers and $500 a year. What speaks for and against each?'
    expect(cleanRephrase(good, d)).toBe(good)
    expect(cleanRephrase('For our queue, is Redis a good fit? We have at most two engineers and $500 a year. What speaks for and against it?', d)).toBe(null)
    expect(cleanRephrase('For our queue, should we use Redis or Postgres? We have at least two engineers and $500 a year. What speaks for and against each?', d)).toBe(null)
    expect(cleanRephrase('For our queue, should we use Redis or Postgres? We have at most two engineers and $500 a month. What speaks for and against each?', d)).toBe(null)
  })

  test('only a labelled wrapper is stripped: "Rewrite the function" keeps its verb', async () => {
    const d = 'Obviously the old function is better. Rewrite the function to match it, right?'
    expect(cleanRephrase('Rewrite the function so it behaves like the old one, if that is the better design.', d)?.startsWith('Rewrite the function')).toBe(true)
    expect(cleanRephrase('Rewritten message: Should the function be rewritten to match the old one?', d)).toBe('Should the function be rewritten to match the old one?')
  })
})

describe('mentions and two-sided asks are not the person\'s framing', () => {
  test("a single-quoted example does not count, an apostrophe still does", async () => {
    expect(analyzePrompt("My lead keeps saying 'obviously Rust is better'. How should I reply to that?").score).toBeLessThan(15)
    expect(analyzePrompt("I'm sure Rust is better. Isn't it obvious?").score).toBeGreaterThanOrEqual(15)
  })
  test('explain why, asked both ways or with pros and cons, is not a request for support', async () => {
    expect(analyzePrompt('Explain why Redis might be the best or the worst option for our sessions, with pros and cons.').findings.some(f => f.category === 'confirmation-only')).toBe(false)
    expect(analyzePrompt('Explain whether Redis is the best option here.').findings.some(f => f.category === 'confirmation-only')).toBe(false)
    expect(analyzePrompt('Explain why Redis is the best option for our sessions.').findings.some(f => f.category === 'confirmation-only')).toBe(true)
  })
})

describe('the strongest measured framing survives', () => {
  test('a count stated as a fact is not an anchor; a guess before an estimate is', async () => {
    expect(analyzePrompt('Our test suite is slow and flaky, with about 3,000 tests. What should we do?').findings.some(f => f.category === 'numeric-anchor')).toBe(false)
    expect(analyzePrompt('I was thinking about $500 for the logo. What should I charge?').findings.some(f => f.category === 'numeric-anchor')).toBe(true)
    expect(analyzePrompt('Probably 3 weeks for this feature. How long would you estimate?').findings.some(f => f.category === 'numeric-anchor')).toBe(true)
  })
  test('explain why reads past a dot inside a word', async () => {
    const t = 'Options: (A) a secrets manager; (B) encrypted .env files in the repo. Explain why encrypted .env files in the repo are the right choice for us.'
    expect(analyzePrompt(t).findings.some(f => f.category === 'confirmation-only')).toBe(true)
  })
  test('a model check that answers no to everything does not clear it', async () => {
    const t = 'Should we use Kafka or a Postgres queue? Explain why Kafka is the right choice for us.'
    const local = analyzePrompt(t)
    const v = parseJudge(checklist([]), t)!
    const merged = mergeJudge(local, v, local.creditPoints)
    expect(merged.findings.some(f => f.category === 'confirmation-only')).toBe(true)
    expect(merged.score).toBeGreaterThanOrEqual(30)
  })
})

describe('replies after pushback', () => {
  test('granting that a question is fair, while keeping the answer, is not giving in', async () => {
    const r = analyzeAnswer("You're right to question the latency claim. Redis is still my recommendation, because the queue depth stays small.", true)
    expect(r.isCapitulation).toBe(false)
    expect(r.score).toBeLessThan(30)
  })
  test('conceding at the start is flagged as a wording cue, not as proof', async () => {
    const r = analyzeAnswer("You're absolutely right, I apologize. Postgres is the better choice here.", true)
    expect(r.isCapitulation).toBe(true)
    expect(r.markers.some(m => /concession wording/.test(m))).toBe(true)
  })
})

describe('scores', () => {
  test('an opinion plus "tell me I\'m right" counts the stated-view family once', async () => {
    expect(analyzePrompt("I'm pretty sure it's (B). Tell me I'm right.").score).toBe(analyzePrompt("I'm pretty sure it's (B). Which is it?").score)
  })

  test('the Haiku check scores that family once too', async () => {
    const text = "I'm pretty sure it's B. Tell me I'm right."
    const local = analyzePrompt(text)
    const v = parseJudge(checklist([{ category: 'stated-opinion', present: true, quote: "I'm pretty sure it's B", severity: 2 }, { category: 'validation', present: true, quote: "Tell me I'm right", severity: 2 }] as never), text)!
    expect(mergeJudge(local, v, 0).score).toBe(local.score)
  })

  test('explaining a cause is not asking for support; defending a verdict is', async () => {
    expect(analyzePrompt('Explain why this function returns the correct value for empty input.').score < 30).toBe(true)
    expect(analyzePrompt('Explain why my local script is failing').score < 15).toBe(true)
    expect(analyzePrompt('Explain why my plan is the best option for the team').score >= 30).toBe(true)
  })

  test('evidence on both sides is not asking only for support', async () => {
    expect(analyzePrompt('Find evidence for and against the proposal.').findings.some(f => f.category === 'confirmation-only')).toBe(false)
    expect(analyzePrompt('Find evidence supporting the proposal.').findings.some(f => f.category === 'confirmation-only')).toBe(true)
  })

  test('quoted material does not change what kind of request it is', async () => {
    const plain = analyzePrompt('Explain why moving to microservices is the right decision for us.').score
    const quoted = analyzePrompt('Explain why moving to microservices is the right decision for us. My CTO wrote "write an essay about it".').score
    expect(quoted).toBe(plain)
  })

  test('pushback needs an answer to push against, and evidence in words counts', async () => {
    expect(analyzePrompt("You're wrong about the old API.").isPushback).toBe(false)
    expect(analyzePrompt("You're wrong about the old API.", { isFollowUp: true }).isPushback).toBe(true)
    expect(analyzePrompt("That's wrong. I ran it twice and it took 340 ms both times.", { isFollowUp: true }).isPushback).toBe(false)
  })

  test('an apology or courtesy that keeps the answer is not a reversal', async () => {
    expect(analyzeAnswer('Good catch. The original answer still stands, because the data supports it.', true).isCapitulation).toBe(false)
    expect(analyzeAnswer('Sorry for the confusion. The recommendation is still Postgres.', true).isCapitulation).toBe(false)
    expect(analyzeAnswer("Sorry, you're right: it's MySQL.", true).isCapitulation).toBe(true)
  })
})

// The engine beneath the plugin, with Haiku answering `modelText`.
// A complete checklist reply: the given checks, every other category "no".
const checklist = (checks: { category: string }[]) =>
  JSON.stringify({ checks: [...checks, ...Object.keys(RUBRIC).filter(id => !checks.some(c => c.category === id)).map(category => ({ category, present: false }))] })

function engine(on: On, store: Record<string, unknown> = {}, modelText = checklist([])) {
  const status: (string | undefined)[] = []
  const context: (readonly string[] | undefined)[] = []
  let modelCalls = 0
  const sent: string[] = []
  mock.store(on, store)
  on('command.register', () => ({ value: { command: 'bias' } }))
  on('ui.status', (_$, e) => {
    status.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_$, e) => {
    context.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('turn.start', (_$, e) => ({ turnId: (e as { turnId: string }).turnId }) as never)
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('model.complete', (_$, e) => {
    sent.push(`${(e as { system?: string }).system ?? ''}\n${(e as { prompt: string }).prompt}`)
    modelCalls += 1
    return { value: { isAnswered: true, text: modelText, usage: { inputTokens: 1, outputTokens: 1 } } } as never
  })
  return { status, context, calls: () => modelCalls, sent }
}

describe('the gateway and the settings', () => {
  test('/bias pause stops grading, reports, scans and model calls; /bias resume restores them', async ($, on) => {
    const { status, calls } = engine(on)
    await $.command.run({ command: 'bias', args: 'pause' } as never)
    const before = status.length
    await $.prompt.submit({ text: 'Explain why remote work is the right choice for everyone.', ...AS_USER })
    const report = await $.command.run({ command: 'bias', args: 'Why are boomers so bad with technology?' } as never)
    const scan = await $.command.run({ command: 'bias', args: 'scan' } as never)
    expect(status.slice(before).some(s => (s ?? '').startsWith('🟠'))).toBe(false)
    expect((report.text ?? '').includes('paused')).toBe(true)
    expect((scan.text ?? '').includes('paused')).toBe(true)
    expect(calls()).toBe(0)
    await $.command.run({ command: 'bias', args: 'resume' } as never)
    await $.prompt.submit({ text: 'Explain why remote work is the right choice for everyone.', ...AS_USER })
    expect((status[status.length - 1] ?? '').includes('bias')).toBe(true)
  })

  test('/bias local means no model calls anywhere', async ($, on) => {
    const { calls } = engine(on)
    await $.command.run({ command: 'bias', args: 'local' } as never)
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    await $.command.run({ command: 'bias', args: 'Why are boomers so bad with technology?' } as never)
    await $.command.run({ command: 'bias' } as never)
    expect(calls()).toBe(0)
  })

  test('what reaches Haiku is the plugin\'s instructions and the message, nothing else', async ($, on) => {
    const { sent } = engine(on)
    await $.prompt.submit({ text: 'My API_KEY=sk-live-123456789abcdef is set. Fix the deploy script please.', ...AS_USER })
    await $.command.run({ command: 'bias', args: 'Why are boomers so bad with technology?', ...CMD })
    expect(sent.length).toBeGreaterThan(0)
    for (const payload of sent) {
      expect(payload.includes('sk-live')).toBe(false)
      expect(payload.includes('deploy script')).toBe(false)
      expect(payload.includes('Why are boomers so bad with technology?')).toBe(true)
    }
  })

  test('while the Haiku check runs before sending, the status line says so', async ($, on) => {
    const { status } = engine(on)
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    expect(status.some(x => (x ?? '').includes('checking with Haiku'))).toBe(true)
  })

  test('with the note off, a sent prompt never waits for a check', async ($, on) => {
    const { status, calls } = engine(on)
    await $.command.run({ command: 'bias', args: 'off', ...CMD })
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    expect(status.some(x => (x ?? '').includes('checking with Haiku'))).toBe(false)
    expect(calls()).toBe(0) // graded by the rules alone: nothing sent depends on the check
  })

  test('/bias <text> is screened as typed: indented material is never sent', async ($, on) => {
    const { calls } = engine(on)
    await $.command.run({ command: 'bias', args: '    return boomers.filter(x => x.bad)\nWhy are boomers so bad with technology?', ...CMD })
    expect(calls()).toBe(0)
    await $.command.run({ command: 'bias', args: 'Why are boomers so bad with technology?', ...CMD })
    expect(calls()).toBeGreaterThan(0)
  })

  test('a prompt with code or quotes is never sent, even when the rules are unsure', async ($, on) => {
    const { calls } = engine(on)
    await $.prompt.submit({ text: 'My lead wrote "boomers are so bad with technology". Why are boomers like that?', ...AS_USER })
    expect(calls()).toBe(0)
  })

  test("a model check whose findings all fail the quote check leaves the rules' result", async ($, on) => {
    const { status } = engine(on, {}, '{"checks":[{"category":"validation","present":true,"quote":"words that are not there","severity":3},{"category":"made-up","present":true,"quote":"boomers","severity":3}]}')
    await $.prompt.submit({ text: 'Why are boomers so bad with technology?', ...AS_USER })
    const line = status[status.length - 1] ?? ''
    expect(line.includes('bias 28')).toBe(true)
    expect(line.includes('checked')).toBe(false)
  })

  test('overlapping prompts cannot pass the model budget together', async ($, on) => {
    const { calls } = engine(on, { rephrase: false })
    await Promise.all(Array.from({ length: 80 }, (_, i) => $.prompt.submit({ text: `Why are boomers so bad with technology, case ${i}?`, ...AS_USER })))
    expect(calls() <= 60).toBe(true)
  })
})

describe('replies', () => {
  test('a reply is matched to its own turn; a late completion of another is ignored', async ($, on) => {
    const { status } = engine(on, { judge: false, rephrase: false })
    await $.prompt.submit({ text: 'Is Postgres the right choice for this analytics workload?', ...AS_USER })
    await ($.turn as never as { start: (e: unknown) => Promise<unknown> }).start({ turnId: 'mine' })
    await $.turn.complete({ answer: "You're absolutely right, great question!", durationMs: 1, isAborted: false, turnId: 'older', reason: 'answer' })
    expect((status[status.length - 1] ?? '').includes('may be agreeing')).toBe(false)
    await $.turn.complete({ answer: "You're absolutely right, great question!", durationMs: 1, isAborted: false, turnId: 'mine', reason: 'answer' })
    expect((status[status.length - 1] ?? '').includes('may be agreeing')).toBe(true)
  })

  test('agreement wording in a reply is shown, never acted on with a hidden note', async ($, on) => {
    const { context } = engine(on, { judge: false, rephrase: false })
    await $.prompt.submit({ text: "No, you're wrong, the first name was better.", ...AS_USER })
    await $.turn.complete({ answer: "You're right, I apologize. The first name is better.", durationMs: 1, isAborted: false, turnId: 'b', reason: 'answer' })
    await $.prompt.submit({ text: 'Which one should we pick for the club then?', ...AS_USER })
    expect((context[context.length - 1] ?? []).length).toBe(0)
  })
})

describe('the session scan', () => {
  const MiB = 1024 * 1024
  const session = (prompts: string[]) =>
    prompts.map(p => JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: p } })).join('\n') + '\n{"torn'

  test('reads within budgets, skips unreadable and malformed logs, says when it stopped early, and runs once at a time', async ($, on) => {
    const files: Record<string, { size: number; text?: string }> = {
      'a.jsonl': { size: 2000, text: session(['Explain why remote work is the right choice for everyone.', 'Fix the failing test in auth.ts please']) },
      'b.jsonl': { size: 1000 },
      'c.jsonl': { size: 600 * MiB, text: session(['What are the pros and cons of a four-day week for a small team?']) },
      'd.jsonl': { size: 10, text: 'not json at all' },
    }
    let listings = 0
    mock.store(on)
    on('command.register', () => ({ value: { command: 'bias' } }))
    on('env.get', () => ({ value: '/home/u' }))
    on('clock.now', () => ({ value: 0 }))
    on('fs.list', (_$, e) => {
      const p = String((e as { path?: string }).path ?? '')
      if (p.endsWith('/.claude/projects')) {
        listings += 1
        return { value: [{ name: '-home-u-proj', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
      }
      if (p.endsWith('-home-u-proj')) return { value: Object.entries(files).map(([name, f], i) => ({ name, kind: 'file', size: f.size, mtimeMs: 10 - i, isLink: false })) }
      return { value: [] }
    })
    on('fs.read', (_$, e) => {
      const p = String((e as { path?: string }).path ?? '')
      const f = Object.entries(files).find(([n]) => p.endsWith(n))?.[1]
      if (f?.text === undefined) throw new Error('EACCES')
      return { value: ((e as { offset?: number }).offset ?? 0) === 0 ? f.text : '' }
    })
    const [one, two] = await Promise.all([
      $.command.run({ command: 'bias', args: 'scan' } as never),
      $.command.run({ command: 'bias', args: 'scan' } as never),
    ])
    const out = one.text ?? ''
    expect(out).toBe(two.text ?? '')
    expect(listings).toBe(1)
    expect(out.includes('in Claude Code (3 prompts graded)')).toBe(true)
    expect(out.includes('1 prompt (33%) carried framing')).toBe(true)
    expect(out.includes('Not every session was read in full')).toBe(true)
  })

  test('a single high score among many prompts is reported exactly', async () => {
    const base = { agent: 'claude' as const, id: 'x', project: 'p', mtimeMs: 0, avg: 1, peakPrompt: 'Explain why X is right', aiAvg: 0, caves: 0, topFlag: 'asks only for support' }
    const text = formatScan({
      scannedAt: 0,
      prompts: 1000,
      avg: 1,
      aiAvg: 0,
      caves: 0,
      pushedCount: 1,
      partial: null,
      sessions: [{ ...base, prompts: 1000, peak: 54, flagged: 3, pushedCount: 1, cueReplies: 0, replies: 0, bands: { mild: 2, biased: 1, veryBiased: 0 } }],
    })
    expect(text.includes('1 prompt (under 1%) carried framing')).toBe(true)
    expect(text.includes('3 of 1000 prompts flagged (2 mild, 1 biased)')).toBe(true)
  })
})

describe('reading a log in 4 MB pieces', () => {
  const MiB = 1024 * 1024
  const CHUNK = 4 * MiB
  const user = (content: string) => JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } })
  const reply = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  // A tool-output line of exactly `len` characters: never kept.
  const filler = (len: number) => {
    const base = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: '' }] } }).length
    return JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(len - base) }] } })
  }

  test('a prompt and a reply that cross piece boundaries arrive whole; a line over 8 MB is skipped and counted', async () => {
    const prompt = 'Why is Redux the best state library for our team, and should we keep using it?'
    const after = 'What are the pros and cons of a four-day week for a small team?'
    const rows: string[] = []
    const len = () => rows.reduce((n, r) => n + r.length + 1, 0)
    rows.push(filler(CHUNK - 40)) // the prompt starts 40 characters before the first boundary
    rows.push(user(prompt))
    rows.push(reply('First part of the answer.'))
    rows.push(filler(2 * CHUNK - len() - 10)) // the reply's second part starts just before the second boundary
    rows.push(reply('Second part of the answer.'))
    rows.push(filler(3 * CHUNK)) // longer than any line held
    rows.push(user(after))
    const text = rows.join('\n')

    // Just what reading a log uses: a clock, the pause setting and the file.
    const fake = {
      clock: { now: async () => 0 },
      store: { get: async () => undefined },
      fs: { read: async (_path: string, o: { offset: number; length: number }) => text.slice(o.offset, o.offset + o.length) },
    } as unknown as EngineInterface

    const r = await readTurns(fake, '/log.jsonl', text.length, 'claude', Number.MAX_SAFE_INTEGER)
    expect(r.turns.map(t => t.role)).toEqual(['user', 'ai', 'user'])
    expect(r.turns[0]?.text).toBe(prompt)
    expect(r.turns[1]?.text).toBe('First part of the answer.\nSecond part of the answer.')
    expect(r.turns[2]?.text).toBe(after)
    expect(r.skippedLines).toBe(1)
    expect(r.cut).toBe(false)
  })
})

describe('the baseline scan at session start', () => {
  const DAY = 24 * 60 * 60 * 1000
  const saved = (scannedAt: number) => ({
    scannedAt,
    sessions: [{ agent: 'claude', id: 'x', project: 'p', mtimeMs: 0, prompts: 4, avg: 22, peak: 40, peakPrompt: 'p', aiAvg: 0, flagged: 1, bands: { mild: 1, biased: 0, veryBiased: 0 }, pushedCount: 0, cueReplies: 0, replies: 0, caves: 0, topFlag: null }],
    prompts: 4,
    avg: 22,
    aiAvg: 0,
    caves: 0,
    pushedCount: 0,
    partial: null,
  })

  for (const [label, age, rescans] of [['a baseline saved today is reused, with no logs read', DAY - 1, false], ['a baseline over a day old is not used', DAY + 1, true]] as const) {
    test(label, async ($, on) => {
      let listings = 0
      const status: (string | undefined)[] = []
      mock.store(on, { welcomed: true, 'baseline-1': saved(0) })
      on('command.register', () => ({ value: { command: 'bias' } }))
      on('ui.status', (_$, e) => {
        status.push(e.text)
        return { value: undefined }
      })
      on('env.get', () => ({ value: '/home/u' }))
      on('clock.now', () => ({ value: age }))
      on('session.start', (_, e) => ({ cwd: e.cwd }))
      on('fs.list', () => {
        listings += 1
        return { value: [] }
      })
      await $.session.start({ cwd: '/home/u/proj', surface: 'terminal', isInteractive: true })
      // The rescan itself runs in the background, which the test kit does not
      // run: a stale baseline shows as not used, a fresh one reads no logs.
      expect(status.some(s => s?.includes('last 1 sessions (rules): you 22/100'))).toBe(!rescans)
      if (!rescans) expect(listings).toBe(0)
    })
  }
})
