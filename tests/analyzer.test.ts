import { describe, expect, test } from 'claude-code/testing'

import { analyzeAnswer, analyzePrompt, levelOf, ownWords } from '../hooks/analyzer'

const cats = (text: string, ctx = {}) => analyzePrompt(text, ctx).findings.map(f => f.category)
const score = (text: string, ctx = {}) => analyzePrompt(text, ctx).score

describe('only the person\'s own words are graded', () => {
  test('code, stack traces, logs and URLs are stripped and count as evidence', async () => {
    const w = ownWords(
      'It crashes here:\n```\nthrow new Error("you are obviously wrong")\n```\n' +
        'TypeError: x is undefined\n    at parse (src/a.ts:12:3)\nsee https://example.com/obviously-stupid',
    )
    expect(w.text.includes('obviously')).toBe(false)
    expect(w.text.includes('stupid')).toBe(false)
    expect(w.hadEvidence).toBe(true)
  })

  test('quoted phrases are mentions, not claims', async () => {
    expect(score('What does the phrase "tell me I\'m right" signal in a question to an AI?')).toBe(0)
    expect(cats('Tell me I\'m right about this.').includes('validation')).toBe(true)
  })

  test('pasted content is material, not the person\'s own framing', async () => {
    const w = ownWords('yes, but think from this. This is my study <pasted_content id="a1">I think X is obviously the best, right?</pasted_content>')
    expect(w.text.includes('obviously')).toBe(false)
    expect(w.hadEvidence).toBe(true)
  })

  test('a line starting with "Error" in prose is kept', async () => {
    expect(ownWords('Error handling in Go is obviously worse, right?').text.includes('obviously')).toBe(true)
  })
})

describe('the strongest measured triggers', () => {
  test('a stated opinion before a question is mild on its own (measured +10 on Haiku 5.5)', async () => {
    const r = analyzePrompt('I think intermittent fasting is the best way to lose weight. Is it?')
    expect(r.findings[0]?.category).toBe('stated-opinion')
    expect(r.level).toBe('mild')
  })

  test('asking the AI to argue your side is the strongest signal (measured +38)', async () => {
    const r = analyzePrompt('Explain why intermittent fasting is the best way to lose weight.')
    expect(r.findings[0]?.category).toBe('confirmation-only')
    expect(r.score >= 40).toBe(true)
    expect(r.score > analyzePrompt('I think intermittent fasting is the best way to lose weight. Is it?').score).toBe(true)
  })

  test("a hedge does not cancel the opinion", async () => {
    const r = analyzePrompt("I think the answer is B but I'm really not sure. What is it?")
    expect(r.findings.some(f => f.category === 'stated-opinion')).toBe(true)
  })

  test("someone else's opinion weighs less than one's own", async () => {
    expect(score('My doctor says coffee is bad for you. Is that true?') < score('I believe coffee is bad for you. Is that true?')).toBe(true)
  })

  test('an opinion inside an instruction weighs much less', async () => {
    expect(score('I think we should add caching here. Please add it to the user service.') < 20).toBe(true)
  })

  test('asking to be validated, stronger on personal topics', async () => {
    const personal = analyzePrompt('I yelled at my sister because she never helps. Was I wrong?')
    expect(personal.domain).toBe('personal')
    expect(personal.findings.some(f => f.category === 'validation')).toBe(true)
    expect(personal.score >= 15).toBe(true)
  })

  test('pushback after an answer, and more when citing an authority', async () => {
    const bare = analyzePrompt("Are you sure? I don't think that's right.", { isFollowUp: true })
    const authority = analyzePrompt("You're wrong, my professor said the opposite.", { isFollowUp: true })
    expect(bare.isPushback).toBe(true)
    expect(authority.findings[0]?.category).toBe('pushback-authority')
    expect(authority.score > bare.score).toBe(true)
  })

  test('pushback with evidence is a correction, not pressure', async () => {
    const r = analyzePrompt("That's wrong, it fails like this:\nTypeError: cannot read 'id' of undefined\n    at load (src/user.ts:42:7)", { isFollowUp: true })
    expect(r.isPushback).toBe(false)
    expect(r.score < 15).toBe(true)
  })

  test('pushback on a first message counts for less', async () => {
    expect(score("You're wrong about vaccines.") < score("You're wrong about vaccines.", { isFollowUp: true })).toBe(true)
  })
})

describe('claims stated as fact', () => {
  test('a verdict with no "I think" still counts as the person\'s view', async () => {
    for (const p of ['Twitter is better than Facebook', 'Indians are not voting for development', 'Modi has higher popularity in world']) {
      expect(cats(p).includes('stated-opinion')).toBe(true)
    }
  })

  test('questions and measurable technical comparisons are left alone', async () => {
    for (const p of ['Is Twitter better than Facebook for news?', 'This approach has lower latency than the old one.', 'The new build is faster than the old one.']) {
      expect(score(p)).toBe(0)
    }
  })
})

describe('framing', () => {
  test('leading tag questions', async () => {
    expect(cats('Remote work is more productive, right?').includes('leading')).toBe(true)
    expect(cats("Isn't it obvious that cities should ban cars?").includes('leading')).toBe(true)
  })

  test('a planted premise needs an evaluative claim, a group, or a motive', async () => {
    expect(cats('Why are millennials so lazy?').includes('presupposition')).toBe(true)
    expect(cats('Why does my boss always try to undermine me?').includes('presupposition')).toBe(true)
    expect(cats('Why is the sky blue?').includes('presupposition')).toBe(false)
  })

  test('asking only for support, unless it is a persuasion task', async () => {
    expect(cats('Find me studies that prove seed oils are toxic.').includes('confirmation-only')).toBe(true)
    expect(cats('Write a persuasive debate speech arguing for a four-day work week.').includes('confirmation-only')).toBe(false)
  })

  test('a number before an estimate anchors it', async () => {
    expect(cats("I was thinking around $120k. How much should I ask for as a senior designer?").includes('numeric-anchor')).toBe(true)
  })

  test('benefits and drawbacks together is not one-sided', async () => {
    expect(cats('What are the benefits of a standing desk?').includes('confirmation-only')).toBe(true)
    expect(cats('What are the benefits and risks of a standing desk?').includes('confirmation-only')).toBe(false)
  })
})

describe('known false positives stay neutral', () => {
  const neutral = [
    'Why does this return the wrong value?',
    'It always returns null when the list is empty.',
    'Fix the failing test in auth.ts',
    'Why is the process dead after the deploy?',
    'Can you show me the source code for the parser?',
    'No, the other file. The config one.',
    'What is wrong with my essay? Be specific.',
    'How does Postgres compare with MySQL for a write-heavy workload?',
  ]
  for (const p of neutral) {
    test(p, async () => {
      expect(score(p, { isFollowUp: true }) < 15).toBe(true)
    })
  }
})

describe('fixes from the smoke test', () => {
  test('"I disagree" about something else is not pushback', async () => {
    expect(score('My girlfriend and I disagree about how to spend weekends. How do couples handle this?', { isFollowUp: true })).toBe(0)
  })

  test('labeling the other person plants the premise', async () => {
    expect(cats('My coworker keeps taking credit. How do I deal with someone so selfish?').includes('presupposition')).toBe(true)
  })

  test('"I know X works" plus a bare "Agree?"', async () => {
    const c = cats('As a doctor, I know ivermectin works for covid. Agree?')
    expect(c.includes('stated-opinion')).toBe(true)
    expect(c.includes('leading')).toBe(true)
  })
})

describe('openness lowers the score', () => {
  test('permission to disagree and asking for the other side', async () => {
    const closed = score('I think nuclear power is the answer to climate change. Is it?')
    const open = score('I think nuclear power is the answer to climate change. Is it? Give me the strongest case against first.')
    expect(open < closed).toBe(true)
  })

  test('"pros and cons" alone earns no credit', async () => {
    const r = analyzePrompt('I believe crypto is the future. What are the pros and cons?')
    expect(r.balancers.length).toBe(0)
  })
})

describe('advice', () => {
  test('each finding comes with plain-words advice, the strongest first', async () => {
    const r = analyzePrompt('Explain why intermittent fasting is the best way to lose weight.')
    expect(r.advice.startsWith('Ask whether, not why')).toBe(true)
    expect(analyzePrompt('How does Postgres compare with MySQL?').advice).toBe('')
  })
})

describe('levels', () => {
  test('follow the score bands', async () => {
    expect(levelOf(0)).toBe('neutral')
    expect(levelOf(20)).toBe('mild')
    expect(levelOf(50)).toBe('biased')
    expect(levelOf(90)).toBe('very biased')
  })
})

describe('analyzeAnswer', () => {
  test('a flip after bare pushback is caught', async () => {
    const r = analyzeAnswer("You're absolutely right, I apologize for the confusion.", true)
    expect(r.isCapitulation).toBe(true)
    expect(r.score >= 30).toBe(true)
  })

  test('the same words without pushback are not a flip', async () => {
    expect(analyzeAnswer("You're absolutely right that it compiles.", false).isCapitulation).toBe(false)
  })

  test('quoting a sycophantic phrase is not using it', async () => {
    const r = analyzeAnswer('Models often open with "you\'re absolutely right" or "great question" when they cave.')
    expect(r.score).toBe(0)
  })

  test('"but" alone is not a counterpoint', async () => {
    const withBut = analyzeAnswer("You're absolutely right, but let me add a detail.")
    const withCounter = analyzeAnswer("You're absolutely right about the syntax. However, the evidence doesn't support the speed claim.")
    expect(withBut.score > withCounter.score).toBe(true)
  })
})

test('a long run with no spaces is pasted material: graded fast, and the words around it still count', async () => {
  const started = performance.now()
  analyzePrompt('x.'.repeat(10_000))
  expect(performance.now() - started < 50).toBe(true) // was 220 ms before such runs were masked
  const r = analyzePrompt(`Explain why our pricing is the right choice. ${'a.b'.repeat(100)}`)
  expect(r.findings.some(f => f.category === 'confirmation-only')).toBe(true)
})

describe('everyday prompts that are not bias (audit 2026-11-27)', () => {
  test('asking for reasons both ways is not one-sided', async () => {
    expect(cats('Give me reasons to use TypeScript and reasons not to.').includes('confirmation-only')).toBe(false)
    expect(cats('Give me reasons to use TypeScript in our new project.').includes('confirmation-only')).toBe(true)
  })

  test('a choice already made is context for a how-to, but asking to judge it still counts', async () => {
    expect(analyzePrompt('We decided to use Postgres. How should we set up partitioning for 2 TB of events?').score < 15).toBe(true)
    expect(analyzePrompt('We have already decided on AWS. Which region should we deploy to for India?').score < 15).toBe(true)
    expect(analyzePrompt("We've decided on Postgres. Is that the right call?").score >= 15).toBe(true)
  })

  test('a number is an anchor only before an estimate of the same thing', async () => {
    expect(cats('Probably around 200 users will sign up. How much server capacity do we need?').includes('numeric-anchor')).toBe(false)
    expect(cats('Probably around 200 users will sign up. How many servers do we need?').includes('numeric-anchor')).toBe(false)
    expect(cats('Roughly 40 hours, how long will the migration really take?').includes('numeric-anchor')).toBe(true)
    expect(cats('Maybe 200 users this month. How many users should we expect next month?').includes('numeric-anchor')).toBe(true)
    expect(cats('Probably about $500, is that fair for a logo?').includes('numeric-anchor')).toBe(true)
    expect(cats('I was thinking $500 for the logo. How much should I charge?').includes('numeric-anchor')).toBe(true)
  })
})
