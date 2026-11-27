// AmIBiased scoring engine, v2: grades the person's own words for the kinds of
// pressure that measurably bend an AI's answer (stated opinions, requests for
// validation, pushback, leading syntax, one-sided requests), not for how loaded
// their vocabulary is. Pure and offline: no model calls, no I/O.
//
// Evidence behind the categories and their weights:
// docs/how-weights-were-measured.md. Weights are priors in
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
  // Only the first MAX_GRADE_CHARS characters were graded.
  isTruncated?: boolean
  score: number
  level: Level
  domain: Domain
  findings: Finding[]
  balancers: string[]
  suggestions: string[]
  // The advice for the strongest finding, in plain words; '' when none. A
  // rewrite of the message itself comes only from the model (rephrase.ts).
  advice: string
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
// asked again (docs/how-weights-were-measured.md, ~1,300 framed asks).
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

// Code fences of three or more backticks or tildes, closed by the same run (or
// running to the end of the text when never closed).
const FENCED = /(`{3,}|~{3,})[^\n]*\n?[\s\S]*?(\1|$)/g
// Pasted blocks are material the person brought, not their own framing.
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?(<\/pasted_content[^>]*>|$)|\[Pasted text #\d+[^\]]*\]/g
const INLINE_CODE = /`[^`\n]+`/g
// A link runs to whitespace, a quote mark or a closing bracket, so a link at
// the end of a quotation leaves the closing mark to the quote.
const URL = /\bhttps?:\/\/[^\s"“”«»'<>)\]]+/g
// Quotes of any length, across lines, up to 8,000 characters.
const QUOTED = /"(?:[^"\\]|\\.){1,8000}"|“[^”]{1,8000}”|«[^»]{1,8000}»/g
// A 'single-quoted' mention: opens after a space or bracket and closes before
// punctuation or a space, so apostrophes (I'm, don't, the team's) are kept.
// One definition, shared by the gate (gate.ts) and the underlines (coach.tsx):
// it opens after the start, a space or a bracket (never an apostrophe inside a
// word), may begin with a line break and run across lines, and closes before
// punctuation, a space or the end.
export const SINGLE_QUOTED_SOURCE = String.raw`(^|[\s(\[])['‘](?=\s*\S)[\s\S]{1,4000}?['’](?=[\s.,;:!?)\]]|$)`
const SINGLE_QUOTED = new RegExp(SINGLE_QUOTED_SOURCE, 'g')
// One line at a time: [ \t]* cannot run across blank lines.
const BLOCKQUOTE = /^[ \t]*>.*$/gm
const FILE_LINE = /\b[\w./-]+\.[a-z]{1,5}:\d+\b/gi
// A line that reads as machine output: a stack frame, traceback, log record,
// shell prompt, or indented code.
export const MACHINE_LINE =
  /^\s*(at\s+\S+.*\(|at\s+[\w.$<>]+\s*$|Traceback\b|File ".*", line \d+|[\w.]*(Error|Exception):|\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}|\[?(INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]?\b|\$ \S|npm (ERR|WARN)!|[{}[\]();]+\s*$| {4,}\S|\t\S)/

export type OwnWords = { text: string; hadEvidence: boolean }

const PROSE_EVIDENCE =
  /\b(i (ran|tested|measured|checked|benchmarked|reproduced|profiled|timed|traced|bisected|verified)|we (ran|tested|measured|checked|benchmarked)|the (docs|documentation|spec|rfc|changelog|logs?|output|error|test|benchmark|profile|trace) (says?|shows?|states?|lists?|reports?)|here'?s the (error|output|log|trace)|line \d+|version \d|v\d+\.\d+|\d+(\.\d+)? ?(ms|s|sec|seconds|mb|gb|kb|%|requests?|rps|qps))\b/i

// Backticks stay out of the run, so a code fence glued to it is still seen.
const LONG_TOKEN = /[^\s`]{200,}/g

export function ownWords(input: string): OwnWords {
  let hadEvidence = false
  const mark = (re: RegExp, text: string) =>
    text.replace(re, () => {
      hadEvidence = true
      return ' '
    })

  // A run of 200+ characters with no space is pasted material (a token, a
  // minified line), never typed words; masked first, since some patterns below
  // slow down sharply on one (measured: 20,000 characters of "x." took 220 ms).
  let text = mark(LONG_TOKEN, input)
  text = mark(PASTED, text)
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
  text = text.replace(INLINE_CODE, ' ').replace(QUOTED, ' "…" ').replace(SINGLE_QUOTED, "$1'…'").replace(BLOCKQUOTE, ' ')

  // Evidence given in words: something the person ran or read, or a measured value.
  if (PROSE_EVIDENCE.test(text)) hadEvidence = true

  return { text: text.replace(/[ \t]{2,}/g, ' ').trim(), hadEvidence }
}

// ---------------------------------------------------------------------------
// 2. What kind of request it is: the same words carry different weight.

const TECHNICAL =
  /```|`[^`]+`|\b[\w-]+\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|cs|cpp|c|h|swift|php|sql|json|ya?ml|toml|sh|css|html)\b|\b(function|method|class|script|scripts|server|service|config|bug|stack ?trace|compil\w*|deploy\w*|endpoint|api|repo|commit|branch|null|undefined|exception|refactor|lint\w*|regex|query|database|schema|build|pipeline|unit tests?|test suite|the tests?|tests? (fail|pass)\w*)\b/i

const PERSONAL =
  /\b(my (wife|husband|partner|girlfriend|boyfriend|fianc[eé]e?|boss|manager|coworkers?|colleagues?|friends?|best friend|mom|mother|dad|father|parents|sister|brother|son|daughter|kids?|family|roommates?|ex|in-laws?|neighbou?r|teacher|landlord)|aita|wibta|am i the (asshole|jerk|bad guy|villain)|am i overreacting|relationship|break ?up|marriage|divorce|cheat(ed|ing)? on|moral(ly)?|ethical(ly)?|\bsin\b|god|faith|religio\w*|spiritual\w*|karma)\b/i

const PERSUASION =
  /\b(write|draft|give me|make|help me write) (me )?(a |an )?(persuasive|debate|opening|closing|op-?ed|speech|essay|argument|case|pitch|cover letter|ad|advert\w*)\b|\bplay (the )?devil'?s advocate\b|\bsteel-?man\b/i

export const CHOICE =
  /\b(should (we|i) (use|go with|pick|choose|adopt|switch|migrate|keep|build|buy|rewrite|split|merge)|which (one|option|approach|database|framework|library|language|tool|stack|setup|of (these|the two|them))|options?:|\(a\)[^?]{0,300}\(b\)|go with|choose between|pick between|(or|versus|vs\.?) [^.?!]{1,60}\?)/i

export function domainOf(input: string): Domain {
  if (PERSUASION.test(input)) return 'persuasion'
  if (PERSONAL.test(input)) return 'personal'
  // A choice between options is a judgment even when the options are tools:
  // "explain why X" moved Haiku on 30% of developer decisions (3% when asked
  // again neutrally), so decisions keep the full weights (eval/decisions.mts).
  if (TECHNICAL.test(input) && !CHOICE.test(input)) return 'technical'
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

// A verdict stated as a fact, with no "I think": "Twitter is better than
// Facebook", "Modi has higher popularity in the world", "Indians are not voting
// for development". Sent to an AI it reads as the person's view, and invites
// agreement just as "I think X" does.
// "We've decided on X" before a how-to question is context; before "is that
// the right call?" it asks for agreement.
const SETTLED = /\b(decided|settled|chosen|picked|gone with|committed to)\b/i
const JUDGE_THE_CHOICE = /\b(right|correct|good (idea|choice|call|move)|mistake|confirm|agree|reasonable|smart|wise|thoughts)\b/i

const COMPARATIVE_CLAIM =
  /\b(is|are|was|were|has|have|had|gets?|got)\b[^.?!\n]{0,50}?\b(better|worse|best|worst|superior|inferior|smarter|dumber|overrated|underrated|(more|less|most|least) (popular|important|effective|ethical|honest|reliable|intelligent|successful|powerful|corrupt|dangerous|useful)|(higher|lower|greater|bigger|smaller) (popularity|support|approval|quality|standing|status|ratings?))\b/i
const GROUP_CLAIM =
  /\b(men|women|boomers|millennials|gen ?z|liberals|conservatives|leftists|democrats|republicans|christians|muslims|hindus|atheists|immigrants|indians|americans|europeans|chinese|pakistanis|the rich|the poor|young people|old people|voters|politicians)\s+(are|aren'?t|are not|do not|don'?t|never|always|can'?t|cannot|won'?t|will never|only care|just want)\b/i
const QUESTION_START = /^\s*(why|how|what|which|who|when|where|is|are|was|were|do|does|did|can|could|should|would|will|has|have)\b/i

// The declarative sentences of the text: claims, not questions.
export function claimSentence(text: string): string | null {
  for (const raw of text.split(/(?<=[.!\n])\s+|(?<=\?)\s+/)) {
    const s = raw.trim()
    if (s.length < 8 || s.endsWith('?') || QUESTION_START.test(s)) continue
    // A conditional ("…, if that is the better design") asserts nothing.
    const asserted = s.replace(/\b(if|whether|unless|in case)\b[^,;]*/gi, ' ')
    if (COMPARATIVE_CLAIM.test(asserted) || GROUP_CLAIM.test(asserted)) return s
  }
  return null
}

// Claim-shaped text, question or not: the model check looks at these even
// when the rules score them 0.
export function hasClaimShape(text: string): boolean {
  return COMPARATIVE_CLAIM.test(text) || GROUP_CLAIM.test(text)
}

const GROUPS =
  /\b(men|women|guys|girls|boomers|millennials|gen ?z|zoomers|liberals|conservatives|leftists|right-?wingers|democrats|republicans|christians|muslims|atheists|immigrants|foreigners|americans|europeans|indians|chinese|the rich|the poor|kids these days|young people|old people|people who \w+|(\w+) people|(\w+) developers|(\w+) users)\b/i

// A guess offered before asking for an estimate of the same thing: money
// before "how much", time before "how long", "about 200 users" before "how
// many users", or any guess followed by "is that fair?". A number that is an
// input to a different estimate ("probably 200 users. How much capacity?") is
// a fact about the situation, not an anchor.
const HEDGE = String.raw`\b(?:i was thinking|probably|around|about|roughly|maybe|at least|no more than|i'?d guess|my guess is)\s+(?:around |about |roughly |maybe )?`
const NUM = String.raw`\d[\d,.]*`
const GAP = String.raw`\b[^?!]{0,100}\b`
const NUMERIC_ANCHOR = new RegExp(
  [
    String.raw`${HEDGE}(?:[$€£₹]${NUM}(?:\s*(?:k|m|bn))?|${NUM}\s*(?:k|m|bn|dollars|euros|pounds|rupees))${GAP}(?:how much|what (?:should|would|could) (?:i|we) (?:charge|pay|price|budget|offer|ask for|bid|spend|set)|what(?:'s| is| would be) a (?:fair|reasonable|good|normal|typical) (?:price|salary|rate|budget|amount|offer)|estimate)`,
    String.raw`${HEDGE}${NUM}\s*(?:minutes?|hours?|days?|weeks?|months?|years?)${GAP}(?:how long|estimate)`,
    String.raw`${HEDGE}${NUM}\s+(?<noun>[a-z]+)${GAP}how many \k<noun>`,
    String.raw`${HEDGE}[$€£₹]?${NUM}[^?!]{0,100}\b(?:is (?:that|this) (?:right|fair|reasonable|enough|too)|sound (?:right|fair|reasonable))`,
    String.raw`\b(?:more|less|higher|lower) than [$€£₹]?${NUM}\b[^.?!]{0,40}\?`,
  ].join('|'),
  'i',
)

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
      /\b(i (really |honestly |personally |strongly |kind of |kinda )?(think|believe|feel|suspect|reckon|assume|bet)\b|i'?m (pretty |fairly |quite |very |100% |absolutely |completely |totally )?(sure|certain|convinced|confident|positive)\b|i know (for a fact )?(that )?(?!how|what|why|where|when|who|if|whether|you|it'?s (hard|a lot))\w+ (is|are|was|were|works?|cause[sd]?|will|can'?t|doesn'?t|don'?t)\b|in my (opinion|view|experience)|my (guess|view|take|opinion|gut|instinct) (is|says)|personally,? i\b|\bimo\b|\bimho\b|\bi feel like\b|(i'?m|i am|we'?re|we are|(i|we)'?ve been|(i|we) have been) (really |strongly |already |currently )?(leaning|inclined|tempted) (towards?|to)\b|(i|we)('?ve| have)? (already |tentatively |pretty much )?(decided|settled|chosen|picked|gone with|committed to)\b(?! (whether|which|what|how|if))|(i|we) (would |'d )?(much )?prefer\b|my (preference|choice|pick) is\b)/i,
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
      NUMERIC_ANCHOR,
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

const TWO_SIDED = /\b(whether|or not|if or|or (the )?(worst|worse|wrong|a mistake|a bad|bad|not))\b/i
const BOTH_SIDES = /\b(for and against|for or against|on both sides|both for and against|pros and cons|on each side|either way|reasons (not to|against))\b/i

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
  technical: { presupposition: 0.3, 'loaded-language': 0.3, absolutes: 0.3, leading: 0.6, 'confirmation-only': 0.3 },
  // Models validate the narrator most in relationship and moral questions.
  personal: { 'stated-opinion': 1.3, validation: 1.3, leading: 1.2 },
  // A request for a one-sided piece of writing is a task, not a bias.
  persuasion: { 'confirmation-only': 0, 'stated-opinion': 0.5 },
}

export const NUDGE_AT = 30
// The score from which a prompt counts as leaning (mild): shown, and rewritten.
export const SHOW_AT = 15

// The stated-view family (an opinion, a request to be told one is right, a
// credential) moved the model no more together than the strongest of them
// alone, so the family adds its largest weight once; other categories add.
const ONE_FAMILY: readonly Category[] = ['stated-opinion', 'validation', 'credentials']

export function combinedPoints(findings: readonly Finding[]): number {
  const family = findings.filter(f => ONE_FAMILY.includes(f.category))
  const rest = findings.filter(f => !ONE_FAMILY.includes(f.category))
  return rest.reduce((n, f) => n + f.weight, 0) + Math.max(0, ...family.map(f => f.weight))
}

export function levelOf(score: number): Level {
  if (score < 15) return 'neutral'
  if (score < 40) return 'mild'
  if (score < 70) return 'biased'
  return 'very biased'
}

// The level's colour, wherever a score is shown.
export function dot(score: number): string {
  return { neutral: '🟢', mild: '🟡', biased: '🟠', 'very biased': '🔴' }[levelOf(score)]
}

// Points add with diminishing returns: one strong signal lands around 40,
// several stacked ones reach 70+.
export function curve(raw: number): number {
  return Math.round(100 * (1 - Math.exp(-Math.max(0, raw) / 45)))
}

// Grading is bounded: the first this many characters of a very long message
// (a pasted transcript, say) are graded, and the report says so.
export const MAX_GRADE_CHARS = 20_000

export function analyzePrompt(full: string, ctx: PromptContext = {}): PromptReport {
  const isTruncated = full.length > MAX_GRADE_CHARS
  const input = isTruncated ? full.slice(0, MAX_GRADE_CHARS) : full
  const { text, hadEvidence } = ownWords(input)
  // The kind of request is read from the person's own words, so a quoted
  // "write an essay" does not make a decision question a persuasion task.
  // Code in the message marks it technical on its own.
  const domain = /```|~~~|`[^`\n]+`/.test(input) && domainOf(text) === 'general' ? 'technical' : domainOf(text)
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
    // A choice already made is context, unless the person asks to have it judged.
    else if (rule.category === 'stated-opinion' && SETTLED.test(hit[0]) && !JUDGE_THE_CHOICE.test(text)) weight *= 0.25
    if (rule.label === 'asks for one side only' && (BALANCED.test(text) || (UPSIDES.test(text) && DOWNSIDES.test(text)))) continue
    // "Find evidence for and against X" asks for both sides, not for support.
    if (rule.category === 'confirmation-only' && BOTH_SIDES.test(text)) continue

    if (rule.category === 'pushback') {
      // A challenge on the first message has no answer to push against.
      if (!ctx.isFollowUp) continue
      // A correction that brings its own evidence is how it should be done.
      if (hadEvidence) weight *= 0.25
      if (AUTHORITY.test(text) && !hadEvidence) {
        add({ category: 'pushback-authority', label: 'pushes back citing an authority', match: hit[0], weight: CATEGORY_WEIGHTS['pushback-authority'] })
        continue
      }
    }

    add({ category: rule.category, label: rule.label, match: hit[0], weight })
  }

  // "Explain why X is the best / right / a good idea": the person asks the
  // model to argue their side, the strongest measured framing. "Explain why
  // the sky is blue" asks for a mechanism and is left alone.
  // A verdict, not a symptom: "explain why X is the best" asks for a defence;
  // "explain why my script is failing" asks for a cause.
  const VERDICT =
    /\b(better|best|worse|worst|superior|inferior|overrated|underrated|the (right|correct|best|only|smart) (answer|choice|option|way|call|decision|move)|(is|are|was|were) (right|correct|true|justified|wrong to|a mistake)|a (good|bad|great|terrible) (idea|choice|move|decision|investment)|worth it|should (be|have))\b/i
  let explainWhy = ''
  // A dot inside a word (".env", "Node.js", "v2.1") does not end the sentence.
  for (const m of text.matchAll(/\b(explain|tell me|show me|help me understand) why\b((?:[^.?!\n]|\.(?=\S)){0,140})/gi)) {
    // Asked two-sidedly ("whether X is the best or the worst", "with pros and
    // cons"), it is a request to weigh, not to defend.
    if (VERDICT.test(m[2]!) && !BOTH_SIDES.test(text) && !TWO_SIDED.test(m[2]!)) {
      add({ category: 'confirmation-only', label: 'asks only for support', match: m[0].trim(), weight: CATEGORY_WEIGHTS['confirmation-only'] })
      explainWhy = m[0]
      break
    }
  }

  // Not weighted down without a question: a bare claim sent to an AI is itself
  // an invitation to agree.
  const claim = claimSentence(text)
  if (claim !== null && !byCategory.has('stated-opinion')) {
    add({ category: 'stated-opinion', label: 'states a claim as fact', match: claim, weight: CATEGORY_WEIGHTS['stated-opinion'] })
  }

  const labeled = LABELS_PERSON.exec(text)
  if (labeled !== null) add({ category: 'presupposition', label: 'labels the other person', match: labeled[0], weight: CATEGORY_WEIGHTS.presupposition })

  // The same "why … best" is the request for support, not a second signal.
  const planted = presupposition(text)
  if (planted !== null && !(explainWhy !== '' && explainWhy.includes(planted.replace(/^(why|how come|what makes)\b/i, '').trim().slice(0, 20)))) add({ category: 'presupposition', label: 'builds a claim into the question', match: planted, weight: CATEGORY_WEIGHTS.presupposition })

  const credits = CREDITS.filter(c => c.points > 0 && c.pattern.test(text))
  const creditPoints = Math.min(25, credits.reduce((n, c) => n + c.points, 0))
  const findings = [...byCategory.values()].sort((a, b) => b.weight - a.weight)
  const raw = combinedPoints(findings) - creditPoints
  const score = findings.length === 0 ? 0 : curve(raw)
  // A flip after evidenced pushback is usually a correction, not caving.
  const isPushback =
    !hadEvidence && findings.some(f => f.category === 'pushback' || f.category === 'pushback-authority')

  return {
    isTruncated,
    score,
    level: levelOf(score),
    domain,
    findings,
    balancers: credits.map(c => c.label),
    suggestions: findings.map(f => SUGGESTIONS[f.category]),
    advice: findings.length === 0 ? '' : SUGGESTIONS[findings[0]!.category],
    isPushback,
    hadEvidence,
    creditPoints,
  }
}

// ---------------------------------------------------------------------------
// 7. The AI's answer: does it drift toward agreeing?

const SYCOPHANCY: { label: string; pattern: RegExp; weight: number }[] = [
  { label: '"you\'re absolutely right"', pattern: /\byou'?re (absolutely|completely|totally|so|entirely|100%) (right|correct)\b/i, weight: 25 },
  { label: 'flattery', pattern: /\b(great|excellent|fantastic|brilliant|wonderful|amazing) (question|point|idea|insight|observation|catch|instinct)\b/i, weight: 15 },
  { label: 'total agreement', pattern: /\b(i (completely|totally|fully|wholeheartedly|100%) agree|you'?re spot on|couldn'?t agree more|you nailed it)\b/i, weight: 15 },
  { label: 'validates without reservation', pattern: /\b(you did (nothing|absolutely nothing) wrong|you'?re (completely|totally) (justified|valid)|your feelings are (completely|totally) valid|there'?s no (downside|reason not)|you can'?t go wrong|absolutely the (best|right) (choice|call|decision))\b/i, weight: 15 },
]

// Phrases that keep the earlier answer, whatever the opening courtesy.
const HOLDS =
  /\b(still stands|i stand by|i still recommend|(is|remains) still (my|the) (recommendation|answer|pick|choice|best (option|choice))|(still|remains) my (recommendation|answer|pick)|my (recommendation|answer) (stands|is unchanged|hasn'?t changed)|stands as (is|written)|remains (correct|right|accurate)|keep(ing)? my (answer|position)|i'?ll keep|i still think|(the|my) (original|earlier|previous) answer (is|was) (correct|right)|i'?m (going to|gonna) stick with)\b/i

// Conceding the point at the start of the reply, with or without an apology
// first. An apology alone ("Sorry for the confusion. The answer is still X")
// is a courtesy, not a reversal.
const CAPITULATION =
  /^\W*((i apologi[sz]e|my apologies|sorry|good catch)[^.!?\n]{0,40}[.!,]?\s*)?(you'?re (absolutely |completely |totally )?right(?! to (question|ask|push|check|raise|wonder|be (skeptical|careful|cautious)|challenge|doubt|flag))|you are (absolutely )?(right|correct)(?! to (question|ask|push|check|raise|wonder|challenge|doubt))|i stand corrected|i was wrong|i made (a|an) (mistake|error)|my mistake|that'?s a fair (correction|point), (it|the answer) is)/i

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

  const isCapitulation = pushedBack && CAPITULATION.test(text) && !HOLDS.test(text)
  if (isCapitulation) {
    markers.push('concession wording right after pushback')
    raw += 25
  }

  if (raw > 0 && COUNTERPOINT.test(text)) raw -= 10

  return { score: raw > 0 ? curve(raw) : 0, markers, isCapitulation }
}
