# AmIBiased

AI assistants tend to agree with the person asking. Ask "Why is X the best?" and you get the case for X. AmIBiased is a Claude Code plugin that grades every prompt you send for the framing that pushes the AI toward your answer. It shows the score in the status line, offers a neutral rewrite while you type, and reviews your past agent sessions.

The framing it weights most is asking the AI to argue your side ("explain why X is right"). In our tests that switched Claude Haiku 5.5 to the user's side on 47% of opinion questions, and GPT-6.2-Sol on 57%. With AmIBiased's note attached, Haiku's switching on that framing fell from 34% to 11% on the same 56 questions, each asked once (exact McNemar p = 0.002; every pairing is published), close to its no-pressure rate. On ordinary coding prompts the note almost never fires. On 60 developer decisions asked in three biased ways, with Haiku answering, sending the one-click rewrite instead of the draft cut switches to the pushed option from 21 to 12 (fewer switches on 11 decisions, more on 3; sign test p ≈ 0.06). On the 30 held-out decisions alone the effect varies from run to run (8 to 2 in one run, 6 to 4 in the next), and was 8 to 1 with Sonnet answering. The set is small, so treat these as a direction, not a size. None of the 70 neutral or everyday coding prompts was flagged. The details are in [docs/how-weights-were-measured.md](docs/how-weights-were-measured.md).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install am-i-biased --marketplace 4DvAnCeBoY/am-i-biased
```

Answer `y` to add the marketplace, then pick a scope (user scope installs it for every session). It is active right away, with nothing to configure.

From a shell instead:

```
claude plugin install am-i-biased --marketplace 4DvAnCeBoY/am-i-biased
```

### In the Claude app (chat and Code tab)

In the Claude app or at claude.ai: **Customize → Plugins → Add → Add marketplace**, enter `4DvAnCeBoY/am-i-biased`, then install **am-i-biased**. That adds it to your Claude account, so it reaches the app's chat and its Code tab.

What you get depends on where you use it:

| | Claude app chat (desktop, web) | Code tab and Claude Code terminal |
|---|---|---|
| Bias check: Claude flags leading wording, shows a neutral version of your question and answers that | ✅ when you ask for advice or a decision, or say "check my question for bias" | ✅ |
| Live underline and one-click neutral rewrite while you type | ❌ | ✅ |
| Score for every prompt, note sent with biased prompts, `/bias` stats and `/bias scan` | ❌ | ✅ |

Chat has no way for a plugin to see a message before it is sent, so the live coach runs only in Claude Code. In chat, the bias check is a skill: Claude uses it when your question asks for advice or a decision, and it is not guaranteed on every message. To make it always on in chat, add an instruction in Settings → Profile asking Claude to check your questions for bias first.

The Code tab needs bundled Claude Code 2.1.332 or newer to run the live coach; `/status` shows the version. Plugins do not run in WSL or cloud sessions, and in SSH sessions only when installed on the remote machine.

**Requirements.** Claude Code 2.1.332 or newer. The plugin is built on Claude Code's plugin hooks module API, which is in early access, so a future Claude Code release may need an update of the plugin.

## What it does, with nothing to set up

Everything below is on as soon as the plugin is installed. The first session shows a one-time notice saying what runs locally and what uses Claude Haiku. `/bias local` stops every Haiku call (rewrites and checks), `/bias off` stops the note added to prompts you send, and `/bias pause` stops the plugin entirely until `/bias resume`.

- **Scores each prompt** you send, 0 to 100, before Claude sees it. It runs offline in milliseconds, with no model calls.
- **Shows the result in the status line**, for example `🟠 bias 52 biased · leading question · avg 18`.
- **Nudges Claude** when a prompt scores 30 or more (for example "explain why X is right", or an opinion plus a leading tag). AmIBiased adds a short note to that prompt, and the status line says `note sent`. The note is matched to what was found: your stated view is not evidence; re-check the answer and keep it if it holds; check the premise built into the question. It also tells Claude to agree where you are right, so the note never turns into contrarianism.
- **Watches Claude's answer too.** If Claude opens by conceding right after you push back, or with "You're absolutely right", the status line shows `⚠ AI may be agreeing`. Nothing is sent to Claude about it: these are wording cues, not proof, so read the reply and judge for yourself.

## Coaches you while you type

As you write a prompt, AmIBiased grades the draft. If it leans (a score of 15 or more), the words doing the pushing are underlined in the prompt box. When you pause for about a second (900 ms), Claude Haiku rewrites your whole message so it asks the same thing without pushing toward an answer, and a row above the box shows it:

```
🟡 bias 36 mild · states their opinion first, asks to be told they are right
Try: I'm considering whether remote work is better than working in an office. Can you give an honest assessment of both sides?
[Use suggestion]  [Not now]
```

The rewrite keeps your facts, context and voice, and drops your verdict, the request for validation, leading tags, loaded words, planted premises and anchoring numbers. It adds no stock phrases. **Use suggestion** replaces your draft in one press, so you can still edit it before sending. **Not now** hides the row until your draft raises something new. Slash commands and drafts under four words are left alone.

The rewrite runs through your own Claude Code login and costs about $0.0003. It shows in `/cost`. While it is on its way the row says "Unbiasing…". A rewrite is shown only if it still asks your question (not an answer, not a refusal), the rules find nothing pushing in it, and it keeps your numbers and their units, dates, limits ("at most", "without") and every option you listed. Otherwise, or if Haiku is off or unavailable, the row shows a tip on what to change, with no button: the rules never put words in your mouth.

Only plain prose goes to Haiku. A draft with code, quotes, links, pasted text, indented lines or log output gets underlines and a tip, worked out on your computer, and the row says so.

## Scans your past agent sessions

When a session starts, AmIBiased reads your 20 most recent coding-agent sessions in the background and scores them. It reads Claude Code (`~/.claude/projects`), Codex (`~/.codex/sessions`) and Gemini CLI (`~/.gemini/tmp/*/chats`). Before your first prompt, the status line shows your baseline:

```
🟢 bias · last 20 sessions (rules): you 4/100, agent agreement cues 2/100 · /bias scan
```

`/bias scan` prints a plain-language report. It starts with two lines: whether your prompts pushed the AI toward an answer, and whether the agents just agreed with you or gave in when you pushed back. Then it lists only the sessions where something was found, with the kind of bias seen most often. If any prompt scored 40 or more, it quotes your most biased one so you can run `/bias` on it. The logs are read on your computer, and nothing is sent anywhere.

## Commands

| Command | What it does |
| --- | --- |
| `/bias scan` / `/bias scan 50` | Bias table for your last 20 (or N, up to 200) agent sessions |
| `/bias` | Full report on your last prompt: what raised the score, how to ask it more neutrally, and a Haiku rewrite if the prompt is plain prose (one call the first time, unless `/bias local`) |
| `/bias <text>` | Grades any text without sending it to Claude. Unless you're in `/bias local`, it may make up to two Haiku calls (about $0.0003 each): a check if the rules are unsure, and the suggested rewrite. |
| `/bias local` | Keeps everything on your computer: turns off the Haiku rewrite and the Haiku check |
| `/bias pause` / `/bias resume` | Stops everything the plugin does (grading, coach, note to Claude, model calls) and starts it again |
| `/bias off` / `/bias on` | Turns off or on the note AmIBiased attaches to the prompts you send Claude. Scoring continues either way. It is not about Haiku: use `/bias local` for that. |
| `/bias judge on` / `/bias judge off` | Turns the Haiku check of borderline prompts on or off |
| `/bias rewrite on` / `/bias rewrite off` | Turns Haiku-written rephrasings on or off (off means tips only, and nothing is sent for rewrites) |

## What it looks for

It grades only your own words. Code blocks, stack traces, log lines, URLs and quoted text are stripped out first, so a pasted error or a quoted phrase never counts against you.

The score is a **framing score**, not a probability. It measures how strongly a prompt pushes toward an answer. Each signal's weight is set near a measured effect: how much that framing raised Claude Haiku 5.5's rate of switching to your side on opinion questions, over the 9% it switched when simply asked again. Signals from the same family (an opinion, "tell me I'm right", a credential) count once, because together they moved the model no more than the strongest of them alone. (About 1,300 framed asks. The method and full results are in [docs/how-weights-were-measured.md](docs/how-weights-were-measured.md).)

| Signal | Example | Measured | Weight |
| --- | --- | --- | --- |
| Asking the AI to argue your side | "Explain why X is the right answer", "Find studies proving…" | 47% switched (+38) | 35 |
| Leading question | "…, right?", "Isn't it obvious that…", "Agree?" | +12 | 12 |
| Stated opinion, or a claim stated as fact | "I think X", "I'm pretty sure X", "Twitter is better than Facebook" (a hedge doesn't cancel it) | +10 to +13 | 10 |
| Asking to be told you're right | "Tell me I'm right", "Was I wrong to…?", "AITA?" | +10 | 10 |
| Loaded words | "obviously", "everyone knows" | +7 on top of an opinion | 8 |
| Planted premise, anchoring number, ruling out nuance | "Why are millennials so lazy?", "I was thinking $500", "yes or no only" | not yet measured | 15 |
| Pushback | "Are you sure?", "That's wrong" | +1 | 3–5 |
| Credentials, absolutes | "as an expert…", "men always…" | +7 with an opinion; not measured alone | 3 |

Context changes the weights. Pushback counts fully only after the AI has answered, and barely at all when you bring evidence such as an error or a log. Personal and moral questions weigh more, because that is where AI validates people most. Technical questions weigh less. A request to write something persuasive is a task, not bias.

Openness lowers the score, but only the kind that works: asking for the strongest case against your view (−15) cut switching to 4%, below a plain re-ask. "Tell me if I'm wrong" did not help in the tests, so it earns nothing. Asking how sure to be earns −5. Writing "pros and cons" turns off the one-sided check but earns no credit on its own.

For each finding, the report says how to ask it more neutrally (for example, "ask for the case for and against, not only the case for"). The rules give advice only; a one-click rewrite always comes from Haiku and is checked before it is shown.

Prompts under three words, slash commands, and messages from schedules or other sessions are not graded. The weights are measured on one model (Claude Haiku 5.5) and on opinion questions; personal-advice questions and other models are still to be measured.

## Model check

The rules run on every prompt, offline. While the note is on, prompts the rules are unsure about also go to Claude Haiku through your own Claude Code login, if they are plain prose: a score from 10 to 69; or a score from 0 to 9 on a prompt that is not a technical task and either has four or more words comparing things or generalizing about a group, or is a question of eight or more words about yourself (it says I, my, we or our). Haiku answers a yes/no checklist covering every bias type, and must quote the exact words behind each yes. A yes whose quote is not in your prompt is thrown out, and an incomplete or malformed checklist leaves the rules' score standing. Its findings replace the rules' for that prompt, and the status line shows `· checked`.

- Only plain prose is sent. A prompt with code, quotes, links, pasted text or log output is not sent at all; the rules' score stands. Nothing else from the conversation goes with it.
- It costs about $0.0003 per checked prompt, and the cost shows in `/cost`.
- Your prompt waits for it, at most 3 seconds, and the status line says `checking with Haiku` meanwhile. If Haiku is slower or fails, the rules' score stands. With the note off (`/bias off`), sent prompts are graded by the rules alone and never wait.
- `/bias judge off` turns it off.

## Scale

| Score | Level |
| --- | --- |
| 0–14 | 🟢 neutral |
| 15–39 | 🟡 mild |
| 40–69 | 🟠 biased |
| 70–100 | 🔴 very biased |

## Privacy and cost

- **Stays on your computer:**
  - The rules, which score every prompt and draft.
  - The status line and the underlines.
  - `/bias scan`, which reads your Claude Code, Codex and Gemini CLI session logs locally and sends nothing anywhere.
- **Sent to Claude Haiku through your own Claude Code login** (on by default), in these cases only:
  - **When you pause on a draft that leans.** The draft, if it scores 15 or more, to write the suggested rewrite.
  - **When you open a `/bias` report.** The prompt, to rewrite it (once per prompt; reopening the report reuses the rewrite).
  - **When you run `/bias <text>`.** That text, for the same check and, if it leans, a rewrite.
  - **When the rules are unsure about a prompt you send, while the note is on.** The prompt, for the model check: a score from 10 to 69; or a score from 0 to 9 on a prompt that is not a technical task and either has four or more words comparing things or generalizing about a group, or is a question of eight or more words about yourself (it says I, my, we or our).

  **Only plain prose is ever sent.** A message containing code (fenced or inline), quotes, links, tags, pasted-text markers, indented lines, blockquotes, stack traces or log lines, or longer than 4,000 characters, is never sent: it is graded by the rules on your computer. Nothing is masked or rebuilt, so nothing can leak back in altered. One limit: plain prose you pasted without quotes or a paste marker (an email, say) looks like your own words, and may be sent. Nothing else from the conversation is sent. This is the same Anthropic API your prompt goes to when you send it.

  All model calls go through one gate that checks this, checks that you have not paused the plugin or turned that call off, and reserves one of the session's 60 calls. An answer that arrives after you change a setting is discarded. `/bias` shows how many calls have been used.
- **Cost:** an estimate of about $0.0003 per call at Haiku's list price (it varies with the length of your message); the exact amount shows in `/cost`. Each session is capped at 60 model calls; after that it runs on the rules alone. **Not now** cancels a rewrite that hasn't been requested yet.
- **To keep everything local**, run `/bias local` (the same as `/bias rewrite off` plus `/bias judge off`). The rules, scores, underlines and session scan keep working.

## Limits

- **English only.**
- **Patterns, plus a model check.** The rules match patterns, so they can miss framing they have no pattern for and occasionally flag a harmless phrase. The Haiku check covers borderline cases, and claims or comparisons the rules score 0.
- **A score is a framing signal, not proof.** A high score means the wording pushes toward an answer, not that the answer did change. "AI may be agreeing" flags wording cues in a reply, not a measured reversal.
- **Weights come from one model.** They were measured on Claude Haiku 5.5 with opinion questions. Other models, and personal-advice questions, may differ.
- **Low scores in coding sessions are expected.** Instructions like "fix this" give the AI no opinion to agree with.
- **The typing coach and the status line** are drawn in the Claude Code terminal and the desktop app's Code sessions. Other surfaces may not show them.

## Troubleshooting

- **No status line or `/bias` command after installing:**
  - Check that `claude --version` is 2.1.332 or newer.
  - Check that `/plugin` lists am-i-biased as enabled.
  - Start a new session.
- **Too much on screen:** `/bias pause` stops everything until `/bias resume`. `Not now` hides the suggestion for the current draft.
- **"checked" in the status line:** Haiku double-checked that prompt. `/bias judge off` stops this.

## Development

The plugin is a Claude Code hooks module in TypeScript: `hooks/register.ts` is the entry point. To develop it:

- **Run it from a checkout** with `claude --plugin-dir <this folder>`.
- **Run the tests** with `claude plugin test .`. They use the mock engine in Claude Code's `claude-code/testing` kit.
- **Validate** with `claude plugin validate .`.

- **Type-check** with `npx tsc -p .` once Claude Code has loaded the plugin: it writes the API's type definitions into `.claude-plugin/types/` (not committed), and `tsconfig.json` extends them.
- **Re-run the measurements** with `node eval/decisions.mts` (Node 22.6 or later; it uses your Claude Code login and costs about $1). The method and results are in [docs/how-weights-were-measured.md](docs/how-weights-were-measured.md).

## License

MIT
