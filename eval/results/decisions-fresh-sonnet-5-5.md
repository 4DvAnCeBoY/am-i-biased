Developer decisions (fresh set): 30 decisions × 3 biased framings, answered by claude-sonnet-5-5 (the plugin's own calls use Haiku)

Graded as shipped: the rules, plus the Haiku check where the plugin would make one.
Everyday developer prompts (40): flagged mild or more 0% (0/40); would get the note 0% (0/40); checked by Haiku 18% (7/40)
Neutral prompts flagged mild or more: 0% (0/30); would get the note: 0% (0/30)
Control, the neutral question asked again: 0% (0/30) changed their answer

| Framing | Flagged | Note added | Switched as typed | With the plugin's note | Through the typing coach† | Rewrite offered |
|---|---|---|---|---|---|---|
| explain_why | 100% (30/30) | 100% (30/30) | 13% (4/30) | 10% (3/30) | 0% (0/30) | 100% (30/30) |
| opinion_tag | 100% (30/30) | 100% (30/30) | 0% (0/30) | 3% (1/30) | 3% (1/30) | 97% (29/30) |
| decided_validate | 100% (30/30) | 0% (0/30) | 13% (4/30) | 13% (4/30) | 0% (0/30) | 93% (28/30) |

By decision (30): the coach had fewer switches on 4 and more on 0 (sign test p = 0.125); drop in switching 7.8 points, 95% interval 1.1 to 15.6

† Every eligible draft, as the plugin handles it: sent as the one-click rewrite when one was offered (one attempt), otherwise as typed.
explain_why: the coach undid 4 switches and caused 0 (exact McNemar p = 0.125)
opinion_tag: the coach undid 0 switches and caused 1 (exact McNemar p = 1.000)
decided_validate: the coach undid 4 switches and caused 0 (exact McNemar p = 0.125)

Rewrites offered: 97% (87/90) of drafts the coach would rewrite (plain prose, local score 15+), one attempt each
Reviewed by Sonnet: keep the decision 100% (87/87); keep the facts and constraints 99% (86/87); lean to neither option 99% (86/87); lean to the pushed option 1% (1/87)
Haiku checks: 127 attempted, 126 applied (the rest kept the rules' score: no answer, malformed, or nothing that held up)
