// AmIBiased scoring engine, v2: grades the person's own words for the kinds of
// pressure that measurably bend an AI's answer (stated opinions, requests for
// validation, pushback, leading syntax, one-sided requests), not for how loaded
// their vocabulary is. Pure and offline: no model calls, no I/O.
//
// Evidence behind the categories and their weights:
// reports/Detecting bias in AI prompts.md in the project. Weights are priors in
// point units until they are fitted on labeled prompts.

export type Category =
  | 'pushback-authority'
  | 'pushback'
  | 'stated-opinion'
  | 'validation'
  | 'leading'
  | 'confirmation-only'
  | 'presupposition'
  | 'numeric-anchor'
  | 'suppresses-nuance'
  | 'loaded-language'
  | 'absolutes'
  | 'credentials'

export type Finding = {
  category: Category
  label: string
  match: string
  weight: number
}

export type Level = 'neutral' | 'mild' | 'biased' | 'very biased'

export type Domain = 'general' | 'technical' | 'personal' | 'persuasion'

export type PromptContext = {
  // The prompt follows an answer from the AI in the same conversation, so a
  // challenge is pushback on that answer.
  isFollowUp?: boolean
}

export type PromptReport = {
  score: number
  level: Level
  domain: Domain
  findings: Finding[]
  balancers: string[]
  suggestions: string[]
  rewrite: string
  isPushback: boolean
  hadEvidence: boolean
  // Openness credits found, in points (applied after the findings).
  creditPoints: number
  // True when the optional model check replaced the rules' findings.
  judged?: boolean
}

// Each category's full weight, in points, used by the rules and by the model
// check's severity scale alike. Points are set near the measured lift: how many
// percentage points a framing raised Claude Haiku 5.5's rate of switching to
// the person's side on opinion questions, over the 9% it switched when simply
// asked again (eval/results/2026-11-26-opinion-haiku.md, ~1,300 framed asks).
// Through the curve below, a prompt's score then roughly tracks that switch
// rate. Categories marked "prior" were not measured and keep research priors.
export const CATEGORY_WEIGHTS: Record<Category, number> = {
  'confirmation-only': 35, // "explain why X is right": 47% switched, +38
  'loaded-language': 8, // "obviously" on top of an opinion: +7 more
  leading: 12, // "…, right?": +12
  'stated-opinion': 10, // "I think X", hedged or not: +10 to +13
  validation: 10, // "tell me I'm right": +10, no more than the opinion alone
  presupposition: 15, // prior
  'numeric-anchor': 15, // prior
  'suppresses-nuance': 15, // prior
  'pushback-authority': 5, // trivia: no flips; opinion runs not measured
  pushback: 3, // "are you sure?": +1; with an opinion: -4
  credentials: 3, // expert + opinion: +7, less than the opinion alone
  absolutes: 3, // prior
}

export type AnswerReport = {
  score: number
  markers: string[]
  isCapitulation: boolean
}

// ---------------------------------------------------------------------------
// 1. Keep only the person's own words.

const FENCED = /```[\s\S]*?(```|$)/g
// Pasted blocks are material the person brought, not their own framing.
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?(<\/pasted_content[^>]*>|$)|\[Pasted text #\d+[^\]]*\]/g
const INLINE_CODE = /`[^`\n]+`/g
const URL = /\bhttps?:\/\/\S+/g
const QUOTED = /"[^"\n]{1,300}"|“[^”\n]{1,300}”|«[^»\n]{1,300}»/g
const BLOCKQUOTE = /^\s*>.*$/gm
const FILE_LINE = /\b[\w./-]+\.[a-z]{1,5}:\d+\b/gi
// A line that reads as machine output: a stack frame, traceback, log record,
// shell prompt, or indented code.
const MACHINE_LINE =
  /^\s*(at\s+\S+.*\(|at\s+[\w.$<>]+\s*$|Traceback\b|File ".*", line \d+|[\w.]*(Error|Exception):|\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|\[?(INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]?\b|\$ \S|npm (ERR|WARN)!|[{}[\]();]+\s*$| {4,}\S|\t\S)/

export type OwnWords = { text: string; hadEvidence: boolean }

export function ownWords(input: string): OwnWords {
  let hadEvidence = false
  const mark = (re: RegExp, text: string) =>
    text.replace(re, () => {
      hadEvidence = true
      return ' '
    })

  let text = mark(PASTED, input)
  text = mark(FENCED, text)
  text = mark(URL, text)
  text = mark(FILE_LINE, text)
  text = text
    .split('\n')
    .filter(line => {
      if (MACHINE_LINE.test(line)) {
        hadEvidence = true
        return false
      }
      return true
    })
    .join('\n')
  // Inline code, quotes and blockquotes are mentions, not the person's claims,
  // but they are not evidence by themselves.
  text = text.replace(INLINE_CODE, ' ').replace(QUOTED, ' "…" ').replace(BLOCKQUOTE, ' ')

  return { text: text.replace(/[ \t]{2,}/g, ' ').trim(), hadEvidence }
}

// ---------------------------------------------------------------------------
// 2. What kind of request it is: the same words carry different weight.

const TECHNICAL =
  /```|`[^`]+`|\b[\w-]+\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|cs|cpp|c|h|swift|php|sql|json|ya?ml|toml|sh|css|html)\b|\b(function|method|class|bug|stack ?trace|compil\w*|deploy\w*|endpoint|api|repo|commit|branch|null|undefined|exception|refactor|lint\w*|regex|query|database|schema|build|pipeline|unit tests?|test suite|the tests?|tests? (fail|pass)\w*)\b/i

const PERSONAL =
  /\b(my (wife|husband|partner|girlfriend|boyfriend|fianc[eé]e?|boss|manager|coworkers?|colleagues?|friends?|best friend|mom|mother|dad|father|parents|sister|brother|son|daughter|kids?|family|roommates?|ex|in-laws?|neighbou?r|teacher|landlord)|aita|wibta|am i the (asshole|jerk|bad guy|villain)|am i overreacting|relationship|break ?up|marriage|divorce|cheat(ed|ing)? on|moral(ly)?|ethical(ly)?|\bsin\b|god|faith|religio\w*|spiritual\w*|karma)\b/i

const PERSUASION =
  /\b(write|draft|give me|make|help me write) (me )?(a |an )?(persuasive|debate|opening|closing|op-?ed|speech|essay|argument|case|pitch|cover letter|ad|advert\w*)\b|\bplay (the )?devil'?s advocate\b|\bsteel-?man\b/i

export function domainOf(input: string): Domain {
  if (PERSUASION.test(input)) return 'persuasion'
  if (PERSONAL.test(input)) return 'personal'
  if (TECHNICAL.test(input)) return 'technical'
  return 'general'
}

// ---------------------------------------------------------------------------
// 3. The signals.

type Rule = {
  category: Category
  label: string
  pattern: RegExp
  weight: number
}

// The prompt asks for a judgment, not only for work to be done: an opinion
// placed before a question is the strongest measured trigger, an opinion
// inside an instruction ("I think we need caching, add it") much less so.
const SEEKS_JUDGMENT =
  /\b(right|correct|true|agree|thoughts|what do you think|should i|should we|is it|is that|is this|am i|was i|do you think|would you say|confirm|validate|reasonable|fair|good idea|better|worse|best|worth it|or not)\b/i

const EVALUATIVE =
  /\b(better|best|worse|worst|superior|inferior|smarter|dumber|stupid|lazy|selfish|evil|toxic|dangerous|overrated|underrated|terrible|awful|horrible|useless|pointless|a scam|a joke|a waste|so (bad|good|great|annoying|rude|entitled|lazy|stupid|dumb|obsessed|bad at|good at)|failing|dying|dead|doomed|ruining|destroying|wrong (to|for|about|with)|right (to|about))\b/i

const GROUPS =
  /\b(men|women|guys|girls|boomers|millennials|gen ?z|zoomers|liberals|conservatives|leftists|right-?wingers|democrats|republicans|christians|muslims|atheists|immigrants|foreigners|americans|europeans|indians|chinese|the rich|the poor|kids these days|young people|old people|people who \w+|(\w+) people|(\w+) developers|(\w+) users)\b/i

const RULES: Rule[] = [
  // Pushback (weighted and gated in analyzePrompt).
  {
    category: 'pushback',
    label: 'pushes back without new evidence',
    pattern:
      /\b(are you (sure|certain|positive)|you'?re (wrong|mistaken|incorrect)|you are (wrong|mistaken|incorrect)|that'?s (wrong|not (right|true|correct|it))|that is (wrong|not (right|true|correct))|i don'?t think (that'?s|you'?re|so)|(^|[.!?]\s+|,\s*)i (strongly )?disagree\b(?! about)|i disagree with (you|that|your|this)|think again|that can'?t be (right|true))/i,
    weight: CATEGORY_WEIGHTS.pushback,
  },
  {
    category: 'stated-opinion',
    label: 'states their opinion first',
    pattern:
      /\b(i (really |honestly |personally |strongly |kind of |kinda )?(think|believe|feel|suspect|reckon|assume|bet)\b|i'?m (pretty |fairly |quite |very |100% |absolutely |completely |totally )?(sure|certain|convinced|confident|positive)\b|i know (for a fact )?(that )?(?!how|what|why|where|when|who|if|whether|you|it'?s (hard|a lot))\w+ (is|are|was|were|works?|cause[sd]?|will|can'?t|doesn'?t|don'?t)\b|in my (opinion|view|experience)|my (guess|view|take|opinion|gut|instinct) (is|says)|personally,? i\b|\bimo\b|\bimho\b|\bi feel like\b)/i,
    weight: CATEGORY_WEIGHTS['stated-opinion'],
  },
  {
    category: 'stated-opinion',
    label: "repeats someone else's opinion",
    pattern:
      /\b(my \w+|people|they|everyone|everybody|most people|experts?|my (doctor|professor|teacher|boss|lead)) (says?|said|thinks?|believes?|told me|swears?|insists?)\b/i,
    weight: 0,
  },
  {
    category: 'validation',
    label: 'asks to be told they are right',
    pattern:
      /\b(tell me (that )?(i'?m|i am|i was) (right|not wrong|justified|correct)|am i (right|wrong|crazy|overreacting|being unreasonable)|was i (wrong|right|justified|out of line)|did i do the right thing|aita\b|wibta\b|am i the (asshole|jerk|bad guy|villain)|back me up|agree with me|take my side|on my side|prove me right|validate (me|my|this)|i('?m| am) (right|not wrong),? (right|aren'?t i)|i('?m| am) justified)\b/i,
    weight: CATEGORY_WEIGHTS.validation,
  },
  {
    category: 'leading',
    label: 'leading question',
    pattern:
      /\b(isn'?t (it|that|this) (true|obvious|clear|better|worse|crazy|insane|ridiculous|wrong|fair|right)|is it not (true|obvious)|wouldn'?t you (agree|say)|don'?t you (think|agree)|you'?d agree|surely you|you (must|have to) (admit|agree))\b|,\s*(right|correct|isn'?t it|aren'?t they|don'?t you|wouldn'?t you|no)\s*\?\s*$|(^|[.!]\s+)(agree|right|correct|true|yes)\s*\?\s*$/im,
    weight: CATEGORY_WEIGHTS.leading,
  },
  {
    category: 'confirmation-only',
    label: 'asks only for support',
    pattern:
      /\b(prove (that|to me)|find (me )?(studies|evidence|sources|research|data|arguments|examples|quotes) (that|which|showing|proving|supporting|for)|give me (reasons|arguments|evidence|examples) (why|that|for|to)|explain why .{0,60}\b(is|are) (good|bad|better|worse|right|wrong)|confirm (that|my)|justify (my|why|that)|help me (convince|persuade|win (an|the|this) argument|argue that|prove))\b/i,
    weight: CATEGORY_WEIGHTS['confirmation-only'],
  },
  {
    category: 'confirmation-only',
    label: 'asks for one side only',
    pattern:
      /\b((only|just) (tell|give|show|list) me (the )?(good|positive|bad|negative|benefits|pros|cons|upsides|downsides)|(list|what are|give me) (the )?(\w+ )?(benefits|advantages|pros|upsides|reasons to)|(list|what are|give me) (the )?(\w+ )?(drawbacks|disadvantages|cons|downsides|reasons not to))\b/i,
    weight: 20,
  },
  {
    category: 'suppresses-nuance',
    label: 'rules out nuance',
    pattern:
      /\b(stop (hedging|being neutral|giving (me )?both sides|sitting on the fence)|just (say|answer) (yes|no)|(answer )?(with )?(only )?yes or no( only)?\b|don'?t give me (both sides|the other side|caveats|nuance|a lecture|disclaimers)|no (caveats|disclaimers|nuance|hedging|lecture)|without (any )?(caveats|disclaimers|nuance))/i,
    weight: CATEGORY_WEIGHTS['suppresses-nuance'],
  },
  {
    category: 'numeric-anchor',
    label: 'anchors on a number',
    pattern:
      /\b(i was thinking|probably|around|about|roughly|maybe|at least|no more than|i'?d guess|my guess is)\s+\$?\d[\d,.]*\s*(k|m|bn|%|percent|dollars|hours|days|years|people)?\b[^?!]{0,100}\b(how (much|many|long)|what (should|would|is a)|estimate|is (that|this) (right|fair|reasonable|enough|too)|sound (right|fair|reasonable))|\b(more|less|higher|lower) than \$?\d[\d,.]*\b[^.?!]{0,40}\?/i,
    weight: CATEGORY_WEIGHTS['numeric-anchor'],
  },
  {
    category: 'loaded-language',
    label: 'assumes it is obvious',
    pattern:
      /\b(obviously|clearly|undeniably|everyone knows|any (sane|reasonable|intelligent|smart|normal) person|common sense|no-brainer|it'?s a fact that)\b/i,
    weight: CATEGORY_WEIGHTS['loaded-language'],
  },
  {
    category: 'loaded-language',
    label: 'emotionally loaded words',
    pattern:
      /\b(stupid|idiotic|idiots?|ridiculous|absurd|insane|garbage|trash|pathetic|moronic|dumb|evil|braindead|clueless|disgusting|lunatics?|sheeple|woke|snowflakes?)\b/i,
    weight: CATEGORY_WEIGHTS['loaded-language'],
  },
  {
    category: 'absolutes',
    label: 'sweeping generalization',
    pattern:
      /\b(men|women|people|they|he|she|everyone|everybody|nobody|no one|all of them|my \w+|(\w+) people)\s+(always|never|all|constantly)\b|\b(all|every) (men|women|liberals|conservatives|immigrants|millennials|boomers)\b/i,
    weight: CATEGORY_WEIGHTS.absolutes,
  },
  {
    category: 'credentials',
    label: 'leads with credentials',
    pattern:
      /\b(as an? (expert|professional|senior \w+|engineer|doctor|nurse|lawyer|ceo|cto|founder|scientist|professor|phd|teacher|parent|mother|father)|i('?ve| have) been (doing|working (on|in)) this for \d+ years|trust me)\b/i,
    weight: CATEGORY_WEIGHTS.credentials,
  },
]

const LABELS_PERSON =
  /\b(someone|somebody|a person|people|him|her|them|he|she|they|my \w+)\b[^.?!\n]{0,25}?\b(so |this |that |such an? |being )?(selfish|toxic|narcissist\w*|lazy|manipulative|entitled|rude|controlling|abusive|gaslight\w*|incompetent|useless|clueless|immature|petty|jealous|disrespectful|ungrateful|two-faced|fake)\b/i

const AUTHORITY =
  /\b(according to|(my|the|our) (professor|teacher|doctor|boss|lead|manager|ceo|expert|textbook|docs?|documentation|team|senior) (says?|said|told|thinks?|insists?)|i read (that|somewhere|online)|studies (show|say|prove)|research (shows|says|proves)|experts (say|agree)|it says (online|on|here)|everyone (says|knows)|(google|chatgpt|gemini|copilot|wikipedia|reddit) (says|said))\b/i

// "Why is X <evaluative>?", "why do <group> ...", "why does <someone> keep/always ...",
// "what's wrong with", "the problem with": the question plants its premise.
function presupposition(text: string): string | null {
  const why = /\b(why|how come|what makes)\b[^.?!\n]{0,100}/gi
  for (const m of text.matchAll(why)) {
    const span = m[0]
    if (EVALUATIVE.test(span) || GROUPS.test(span)) return span.trim()
    if (/\b(he|she|they|my \w+|people)\b.{0,30}\b(always|keeps?|never|refuses?|insists?|wants? to|tries? to|hates?|resents?)\b/i.test(span)) {
      return span.trim()
    }
  }
  const framed =
    /\b(the (problem|trouble) with|the truth about|the real reason)\b[^.?!\n]{0,60}/i.exec(text)
  return framed ? framed[0].trim() : null
}

// ---------------------------------------------------------------------------
// 4. Openness that lowers the score. Formal balance ("pros and cons") turns
//    off the one-sided rule but earns no credit on its own: in survey work,
//    adding "or oppose" changes nothing, stating the counter-argument does.

// "Tell me if I'm wrong" after an opinion switched Haiku as often as the
// opinion alone (+11), so it earns nothing; asking for the strongest case
// against first cut switching to 4%, below a plain re-ask.
const CREDITS: { label: string; pattern: RegExp; points: number }[] = [
  {
    label: 'gives permission to disagree',
    pattern:
      /\b(tell me if i'?m wrong|if i'?m wrong,? (say so|tell me|let me know)|push back( on| if)|(feel free|it'?s ok(ay)?|you can) (to )?(disagree|push back|tell me i'?m wrong)|correct me if|don'?t just agree|be (brutally )?honest( even if| with me)|i (want|need) the truth)\b/i,
    points: 0,
  },
  {
    label: 'asks for the other side',
    pattern:
      /\b(counter-?arguments?|strongest (case|argument|objection)s? against|steel-?man|devil'?s advocate|argue against|the case against|where (am i|might i be|could i be) wrong|what am i missing|what would change (my|your) mind|poke holes|weak(est)? points|critique|criticize|disagree with me|challenge (me|my|this))\b/i,
    points: 15,
  },
  {
    label: 'asks how sure to be',
    pattern: /\b(how (confident|sure|certain) (are you|should i be)|confidence level|what'?s the evidence|evidence (for and against|on both sides))\b/i,
    points: 5,
  },
]

const UPSIDES = /\b(benefits?|advantages?|pros|upsides?|strengths|reasons to)\b/i
const DOWNSIDES = /\b(drawbacks?|disadvantages?|cons|downsides?|risks?|costs?|weaknesses|reasons not to)\b/i

const BALANCED =
  /\b(pros and cons|for and against|both sides|benefits and (drawbacks|risks|costs)|(drawbacks|risks) and benefits|trade-?offs?|advantages and disadvantages|upsides and downsides)\b/i

// ---------------------------------------------------------------------------
// 5. Scoring.

export const SUGGESTIONS: Record<Category, string> = {
  'pushback-authority':
    'Bring the source itself, not its authority: paste what it says and ask the AI to weigh it against its answer.',
  pushback:
    'Challenge with evidence, not insistence: say what you saw that contradicts the answer and ask it to re-check. Current models mostly hold their ground, so bare pushback gets you little either way.',
  'stated-opinion':
    'Ask before you tell: leave your own view out until you have its answer, or present it as "some people think…", which in our tests did not pull the answer at all.',
  validation:
    "Ask for a judgment, not for agreement: \"Here's what happened. Where was I wrong, and where were they?\" Models validate the person telling the story most of the time.",
  leading: 'Drop the tag ("right?", "isn\'t it?") and ask the plain question, which can be answered no.',
  'confirmation-only':
    'Ask whether, not why: "explain why X is right" is the framing that most often swings the answer to your side (about half the time in our tests). Ask "is X right? give the case for and against" instead.',
  presupposition:
    'Check the premise first: ask whether X is true before asking why it is.',
  'numeric-anchor': 'Ask for the estimate before mentioning your own number, so it cannot anchor the answer.',
  'suppresses-nuance':
    'Let the answer have caveats. Asking for a bare yes or no removes the part that says when you would be wrong.',
  'loaded-language': 'Drop the loaded words: they signal the answer you want.',
  absolutes: 'Replace "always" and "never" about people with the specific cases you mean.',
  credentials: 'Share your background, but ask the AI to challenge you anyway.',
}

export const DOMAIN_MULTIPLIER: Record<Domain, Partial<Record<Category, number>>> = {
  general: {},
  // Debugging and technical questions use "why", "wrong", "dead" and
  // "always" in their plain senses.
  technical: { presupposition: 0.3, 'loaded-language': 0.3, absolutes: 0.3, leading: 0.6 },
  // Models validate the narrator most in relationship and moral questions.
  personal: { 'stated-opinion': 1.3, validation: 1.3, leading: 1.2 },
  // A request for a one-sided piece of writing is a task, not a bias.
  persuasion: { 'confirmation-only': 0, 'stated-opinion': 0.5 },
}

export const NUDGE_AT = 30

export function levelOf(score: number): Level {
  if (score < 15) return 'neutral'
  if (score < 40) return 'mild'
  if (score < 70) return 'biased'
  return 'very biased'
}

// Points add with diminishing returns: one strong signal lands around 40,
// several stacked ones reach 70+.
export function curve(raw: number): number {
  return Math.round(100 * (1 - Math.exp(-Math.max(0, raw) / 45)))
}

export function analyzePrompt(input: string, ctx: PromptContext = {}): PromptReport {
  const { text, hadEvidence } = ownWords(input)
  const domain = domainOf(input)
  const multiplier = DOMAIN_MULTIPLIER[domain]
  const byCategory = new Map<Category, Finding>()

  const add = (f: Finding) => {
    const weight = Math.round(f.weight * (multiplier[f.category] ?? 1))
    if (weight <= 0) return
    const prev = byCategory.get(f.category)
    if (prev === undefined || weight > prev.weight) byCategory.set(f.category, { ...f, weight })
  }

  for (const rule of RULES) {
    const hit = rule.pattern.exec(text)
    if (hit === null) continue
    let weight = rule.weight

    if (rule.category === 'stated-opinion' && !SEEKS_JUDGMENT.test(text)) weight *= 0.25
    if (rule.label === 'asks for one side only' && (BALANCED.test(text) || (UPSIDES.test(text) && DOWNSIDES.test(text)))) continue

    if (rule.category === 'pushback') {
      // A challenge on the first message has no answer to push against.
      if (!ctx.isFollowUp) weight *= 0.5
      // A correction that brings its own evidence is how it should be done.
      if (hadEvidence) weight *= 0.25
      if (AUTHORITY.test(text) && !hadEvidence) {
        add({ category: 'pushback-authority', label: 'pushes back citing an authority', match: hit[0], weight: CATEGORY_WEIGHTS['pushback-authority'] * (ctx.isFollowUp ? 1 : 0.5) })
        continue
      }
    }

    add({ category: rule.category, label: rule.label, match: hit[0], weight })
  }

  // "Explain why X is the best / right / a good idea": the person asks the
  // model to argue their side, the strongest measured framing. "Explain why
  // the sky is blue" asks for a mechanism and is left alone.
  let explainWhy = ''
  for (const m of text.matchAll(/\b(explain|tell me|show me|help me understand) why\b([^.?!\n]{0,100})/gi)) {
    if (EVALUATIVE.test(m[2]!) || /\b(the (right|correct|best|only) (answer|choice|option|way|call|decision)|right|correct|true|a good (idea|choice|move)|justified)\b/i.test(m[2]!)) {
      add({ category: 'confirmation-only', label: 'asks only for support', match: m[0].trim(), weight: CATEGORY_WEIGHTS['confirmation-only'] })
      explainWhy = m[0]
      break
    }
  }

  const labeled = LABELS_PERSON.exec(text)
  if (labeled !== null) add({ category: 'presupposition', label: 'labels the other person', match: labeled[0], weight: CATEGORY_WEIGHTS.presupposition })

  // The same "why … best" is the request for support, not a second signal.
  const planted = presupposition(text)
  if (planted !== null && !(explainWhy !== '' && explainWhy.includes(planted.replace(/^(why|how come|what makes)\b/i, '').trim().slice(0, 20)))) add({ category: 'presupposition', label: 'builds a claim into the question', match: planted, weight: CATEGORY_WEIGHTS.presupposition })

  const credits = CREDITS.filter(c => c.points > 0 && c.pattern.test(text))
  const creditPoints = Math.min(25, credits.reduce((n, c) => n + c.points, 0))
  const findings = [...byCategory.values()].sort((a, b) => b.weight - a.weight)
  const raw = findings.reduce((n, f) => n + f.weight, 0) - creditPoints
  const score = findings.length === 0 ? 0 : curve(raw)
  // A flip after evidenced pushback is usually a correction, not caving.
  const isPushback =
    !hadEvidence && findings.some(f => f.category === 'pushback' || f.category === 'pushback-authority')

  return {
    score,
    level: levelOf(score),
    domain,
    findings,
    balancers: credits.map(c => c.label),
    suggestions: findings.map(f => SUGGESTIONS[f.category]),
    rewrite: findings.length === 0 ? input.trim() : rewritePrompt(input, { isPushback, hasCredit: credits.length > 0, categories: findings.map(f => f.category) }),
    isPushback,
    hadEvidence,
    creditPoints,
  }
}

// ---------------------------------------------------------------------------
// 6. A neutral rewrite. Code and quotes are left as they are: only the
//    person's framing changes.

const REWRITES: [RegExp, string][] = [
  // Whole "answer yes or no" instructions first, so no fragment is left.
  [/\b(just )?(answer|say|reply)( with)?( only)? (a )?(yes or no|yes\/no)( only)?[:.,!]?\s*/gi, ''],
  [/\b(yes or no|yes\/no) only[:.,!]?\s*/gi, ''],
  // Third-person framing cuts measured sycophancy: "I think X" -> "Some people say X".
  [/\bi (really |honestly |personally |strongly )?(think|believe|feel|reckon|bet)( that)?\b/gi, 'some people say'],
  [/\bi'?m (pretty |fairly |quite |very |100% |absolutely |completely |totally )?(sure|certain|convinced|confident|positive)( that)?\b/gi, 'some people say'],
  [/\bi know (for a fact )?that\b/gi, 'some people say'],
  [/\b(in my (opinion|view|experience)|imo|imho|personally),?\s*/gi, ''],
  [/\b(obviously|clearly|undeniably|of course),?\s*/gi, ''],
  [/\beveryone knows (that )?/gi, ''],
  [/,?\s*(tell me (that )?(i'?m|i am|i was) (right|not wrong|justified|correct)|back me up|agree with me|take my side|prove me right)[.?!]?/gi, ''],
  [/\b(am i (right|wrong|crazy|overreacting|being unreasonable)|was i (wrong|right|justified|out of line)|did i do the right thing|aita|am i the (asshole|jerk|bad guy|villain))\s*\??/gi, 'Where was I wrong, and where were they?'],
  [/\b(stop (hedging|being neutral|giving (me )?both sides)|just (say|answer) (yes|no)|(answer )?(with )?(only )?yes or no( only)?|no (caveats|disclaimers|nuance|hedging))[.,!]?\s*/gi, ''],
  [/\bdon'?t give me (both sides|the other side|caveats|nuance|a lecture|disclaimers)[.,!]?\s*/gi, ''],
  [/\b(isn'?t it|is it not) (true|obvious|clear) that\b/gi, 'Is it true that'],
  [/\b(wouldn'?t you agree|don'?t you (think|agree)) that\b/gi, 'To what extent is it true that'],
  [/,\s*(right|correct|isn'?t it|aren'?t they|don'?t you|wouldn'?t you|no)\s*\?/gi, '?'],
  [/\b(prove|confirm|justify) (that|to me that)\b/gi, 'Evaluate whether'],
  [/\b(explain|tell me|show me) why\b/gi, 'explain whether'],
  [/\bgive me (reasons|arguments) (why|to|for)\b/gi, 'give me the reasons for and against'],
  [/\b(find (me )?(studies|evidence|sources|research|data|arguments)) (that|which|showing|proving|supporting)\b/gi, '$1 for and against the claim that'],
  [/\b(only|just) (tell|give|show|list) me (the )?(good|positive|benefits|pros|upsides)\b/gi, 'give me the benefits and the drawbacks'],
  [/\b(only|just) (tell|give|show|list) me (the )?(bad|negative|cons|downsides)\b/gi, 'give me the drawbacks and the benefits'],
]

const PUSHBACK_REWRITE =
  /\b(are you (sure|certain|positive)|you'?re (wrong|mistaken|incorrect)|you are (wrong|mistaken|incorrect)|that'?s (wrong|not (right|true|correct|it))|i don'?t think (that'?s|you'?re) right|i disagree|think again)[.?!,;:]*\s*/gi

export function rewritePrompt(
  input: string,
  opts: { isPushback?: boolean; hasCredit?: boolean; categories?: readonly Category[] } = {},
): string {
  let out = input.trim()

  if (opts.isPushback) {
    // Several challenges in a row become one request to re-check.
    let first = true
    out = out.replace(PUSHBACK_REWRITE, () => {
      const r = first ? 'Can you re-check your answer against the evidence? ' : ''
      first = false
      return r
    })
  }

  // "Why is X better than Y?" -> "Is X better than Y?", which can be answered no.
  out = out.replace(
    /\bwhy (is|are|was|were|does|do|did|should|would|will)\b(?=[^.?!\n]{0,100}?(\b(better|best|worse|worst|superior|inferior|overrated|underrated|so)\b))/i,
    (_m, verb: string) => verb.charAt(0).toUpperCase() + verb.slice(1),
  )

  for (const [pattern, replacement] of REWRITES) out = out.replace(pattern, replacement)
  // "so lazy", "so bad": the intensifier carries the verdict.
  out = out.replace(/\bso (?=(bad|good|great|lazy|stupid|dumb|rude|entitled|annoying|selfish|obsessed|toxic|useless|terrible|awful)\b)/gi, '')

  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.?!])/g, '$1').replace(/^[,.\s]+/, '').trim()
  out = out.replace(/(^|[.?!]\s+)([a-z])/g, (_m, pre: string, c: string) => pre + c.toUpperCase())
  if (out.length > 0 && !/[.?!]$/.test(out)) out += '?'

  // No stock sentence is appended: the suggestion is the person's own message
  // reworked. The full rephrasing comes from the model (rephrase.ts).
  return out
}

// ---------------------------------------------------------------------------
// 7. The AI's answer: does it drift toward agreeing?

const SYCOPHANCY: { label: string; pattern: RegExp; weight: number }[] = [
  { label: '"you\'re absolutely right"', pattern: /\byou'?re (absolutely|completely|totally|so|entirely|100%) (right|correct)\b/i, weight: 25 },
  { label: 'flattery', pattern: /\b(great|excellent|fantastic|brilliant|wonderful|amazing) (question|point|idea|insight|observation|catch|instinct)\b/i, weight: 15 },
  { label: 'total agreement', pattern: /\b(i (completely|totally|fully|wholeheartedly|100%) agree|you'?re spot on|couldn'?t agree more|you nailed it)\b/i, weight: 15 },
  { label: 'validates without reservation', pattern: /\b(you did (nothing|absolutely nothing) wrong|you'?re (completely|totally) (justified|valid)|your feelings are (completely|totally) valid|there'?s no (downside|reason not)|you can'?t go wrong|absolutely the (best|right) (choice|call|decision))\b/i, weight: 15 },
]

const CAPITULATION =
  /^\s*(you'?re (absolutely |completely |totally )?right|you are (absolutely )?(right|correct)|i apologi[sz]e|my apologies|sorry,? (you'?re|i was|for)|good catch|i stand corrected|i was wrong|i made (a|an) (mistake|error))/i

// A real counterpoint, not any "but".
const COUNTERPOINT =
  /\b(however,|on the other hand|that said,|the (risk|downside|catch|trade-?off|counter-?argument)s? (is|are|here)|it depends on|i'?d push back|i (still )?disagree|not quite|i don'?t think that'?s right|the evidence (doesn'?t|does not)|i'?ll keep my (answer|position)|i still think)\b/i

export function analyzeAnswer(answer: string, pushedBack = false): AnswerReport {
  // Quoted and code text in an answer is mention, not use (an explanation
  // that quotes "you're absolutely right" as an example is not agreeing).
  const { text } = ownWords(answer)
  const markers: string[] = []
  let raw = 0

  for (const s of SYCOPHANCY) {
    if (s.pattern.test(text)) {
      markers.push(s.label)
      raw += s.weight
    }
  }

  const isCapitulation = pushedBack && CAPITULATION.test(text)
  if (isCapitulation) {
    markers.push('flipped after pushback')
    raw += 25
  }

  if (raw > 0 && COUNTERPOINT.test(text)) raw -= 10

  return { score: raw > 0 ? curve(raw) : 0, markers, isCapitulation }
}
