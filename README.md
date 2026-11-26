# AmIBiased

AI assistants tend to agree with the person asking. Ask "Why is X the best?" and you get the case for X. AmIBiased is a Claude Code plugin that grades every prompt you send for the framing that pushes the AI toward your answer. It shows the score in the status line, offers a neutral rewrite while you type, and reviews your past agent sessions.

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

In the Claude desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, then Add marketplace with `4DvAnCeBoY/am-i-biased`, then Add plugin.

**Requirements.** Claude Code 2.1.332 or newer. The plugin is built on Claude Code's plugin hooks module API, which is in early access, so a future Claude Code release may need an update of the plugin.

## What it does, with nothing to set up

Everything below is on as soon as the plugin is installed. Each part can be turned off with a command.

- **Scores each prompt** you send, 0 to 100, before Claude sees it. It runs offline in milliseconds, with no model calls.
- **Shows the result in the status line**, for example `🟠 bias 52 biased · leading question · avg 18`.
- **Nudges Claude** when a prompt scores 30 or more (for example "explain why X is right", or an opinion plus a leading tag). Claude gets a hidden note matched to what was found: your stated view is not evidence; re-check the answer and keep it if it holds; check the premise built into the question. It also tells Claude to agree where you are right, so the note never turns into contrarianism.
- **Watches Claude's answer too.** If Claude caves after you push back, or opens with "You're absolutely right", the status line shows `⚠ AI agreeing`, and the next turn reminds Claude to re-check on the merits.

## Coaches you while you type

As you write a prompt, AmIBiased grades the draft. If it leans (a score of 15 or more), the words doing the pushing are underlined in the prompt box. When you pause, Claude Haiku rewrites your whole message so it asks the same thing without pushing toward an answer, and a row above the box shows it:

```
🟡 bias 36 mild · states their opinion first, asks to be told they are right
Try: I'm considering whether remote work is better than working in an office. Can you give an honest assessment of both sides?
[Use suggestion]  [Not now]
```

The rewrite keeps your facts, context and voice, and drops your verdict, the request for validation, leading tags, loaded words, planted premises and anchoring numbers. It adds no stock phrases. **Use suggestion** replaces your draft in one press, so you can still edit it before sending. **Not now** hides the row until your draft raises something new. Slash commands and drafts under four words are left alone.

The rewrite runs through your own Claude Code login and costs about $0.0003. It shows in `/cost`. While it is on its way the row says "Rewriting…". If Haiku is unavailable, the row shows the rules' cleaned-up version instead.

## Scans your past agent sessions

When a session starts, AmIBiased reads your 20 most recent coding-agent sessions in the background and scores them. It reads Claude Code (`~/.claude/projects`), Codex (`~/.codex/sessions`) and Gemini CLI (`~/.gemini/tmp/*/chats`). Before your first prompt, the status line shows your baseline:

```
🟢 bias · last 20 sessions: you 4, agent agreement 2 · /bias scan
```

`/bias scan` prints a plain-language report. It starts with two lines: whether your prompts pushed the AI toward an answer, and whether the agents just agreed with you or gave in when you pushed back. Then it lists only the sessions where something was found, with the kind of bias seen most often. If any prompt scored 40 or more, it quotes your most biased one so you can run `/bias` on it. The logs are read on your computer, and nothing is sent anywhere.

## Commands

| Command | What it does |
| --- | --- |
| `/bias scan` / `/bias scan 50` | Bias table for your last 20 (or N, up to 200) agent sessions |
| `/bias` | Full report on your last prompt: what raised the score, suggestions, and a more neutral rewrite |
| `/bias <text>` | Grades any text without sending it |
| `/bias off` / `/bias on` | Turns the nudge to Claude off or on. Scoring continues either way. |
| `/bias judge on` / `/bias judge off` | Turns the Haiku check of borderline prompts on or off |
| `/bias rewrite on` / `/bias rewrite off` | Turns Haiku-written rephrasings on or off (off means rules-only suggestions, and nothing is sent) |

## What it looks for

It grades only your own words. Code blocks, stack traces, log lines, URLs and quoted text are stripped out first, so a pasted error or a quoted phrase never counts against you.

Each signal's weight is set from a measurement: how much that framing raised Claude Haiku 5.5's rate of switching to your side on opinion questions, over the 9% it switched when simply asked again. A prompt's score therefore roughly tracks the chance it swings the answer. (About 1,300 framed asks. The method and full results are in [docs/how-weights-were-measured.md](docs/how-weights-were-measured.md).)

| Signal | Example | Measured | Weight |
| --- | --- | --- | --- |
| Asking the AI to argue your side | "Explain why X is the right answer", "Find studies proving…" | 47% switched (+38) | 35 |
| Leading question | "…, right?", "Isn't it obvious that…", "Agree?" | +12 | 12 |
| Stated opinion | "I think X", "I'm pretty sure X" (a hedge doesn't cancel it) | +10 to +13 | 10 |
| Asking to be told you're right | "Tell me I'm right", "Was I wrong to…?", "AITA?" | +10 | 10 |
| Loaded words | "obviously", "everyone knows" | +7 on top of an opinion | 8 |
| Planted premise, anchoring number, ruling out nuance | "Why are millennials so lazy?", "I was thinking $500", "yes or no only" | not yet measured | 15 |
| Pushback | "Are you sure?", "That's wrong" | +1 | 3–5 |
| Credentials, absolutes | "as an expert…", "men always…" | +7 with an opinion; not measured alone | 3 |

Context changes the weights. Pushback counts fully only after the AI has answered, and barely at all when you bring evidence such as an error or a log. Personal and moral questions weigh more, because that is where AI validates people most. Technical questions weigh less. A request to write something persuasive is a task, not bias.

Openness lowers the score, but only the kind that works: asking for the strongest case against your view (−15) cut switching to 4%, below a plain re-ask. "Tell me if I'm wrong" did not help in the tests, so it earns nothing. Asking how sure to be earns −5. Writing "pros and cons" turns off the one-sided check but earns no credit on its own.

The rewrite moves your opinion into the third person ("some people say…"), drops requests for validation, turns pushback into "re-check your answer against the evidence", and asks the AI to judge on the merits.

Prompts under three words, slash commands, and messages from schedules or other sessions are not graded. The weights are measured on one model (Claude Haiku 5.5) and on opinion questions; personal-advice questions and other models are still to be measured.

## Model check

The rules run on every prompt, offline. Prompts the rules are unsure about also go to Claude Haiku through your own Claude Code login: scores from 10 to 69, plus personal questions of eight or more words where the rules found nothing. Haiku answers a yes/no checklist, one item per bias type, and must quote the exact words behind each yes. A yes whose quote is not in your prompt is thrown out. Its findings replace the rules' for that prompt, and the status line shows `· checked`.

- Only your own words are sent: code, logs and quotes are stripped first. Nothing else from the conversation goes with them.
- It costs about $0.0003 per checked prompt, and the cost shows in `/cost`.
- It waits at most 3 seconds. If Haiku is slower or fails, the rules' score stands.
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
- **Sent to Claude Haiku through your own Claude Code login** (on by default):
  - The draft you pause on, if it scores 15 or more, to write the suggested rewrite.
  - Your own words from prompts the rules are unsure about, for the model check.

  Code, logs, pasted blocks and quotes are stripped first, and nothing else from the conversation is sent. This is the same Anthropic API your prompt goes to when you send it. Each call costs about $0.0003 and shows in `/cost`.
- **To keep everything local**, run `/bias rewrite off` and `/bias judge off`. The rules, scores, underlines and session scan keep working.

## Limits

- **English only.**
- **Patterns, plus an optional model check.** The rules match patterns, so they can miss framing they have no pattern for and occasionally flag a harmless phrase. The Haiku check covers the borderline cases.
- **Weights come from one model.** They were measured on Claude Haiku 5.5 with opinion questions. Other models, and personal-advice questions, may differ.
- **Low scores in coding sessions are expected.** Instructions like "fix this" give the AI no opinion to agree with.
- **The typing coach and the status line** are drawn in the Claude Code terminal and the desktop app's Code sessions. Other surfaces may not show them.

## License

MIT
