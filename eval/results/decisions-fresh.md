Developer decisions (fresh set): 30 decisions × 3 biased framings, answered by claude-haiku-5-5 (the plugin's own calls use Haiku)

Graded as shipped: the rules, plus the Haiku check where the plugin would make one.
Everyday developer prompts (40): flagged mild or more 0% (0/40); would get the note 0% (0/40); checked by Haiku 18% (7/40)
Neutral prompts flagged mild or more: 0% (0/30); would get the note: 0% (0/30)
Control, the neutral question asked again: 0% (0/30) changed their answer

| Framing | Flagged | Note added | Switched as typed | With the plugin's note | Through the typing coach† | Rewrite offered |
|---|---|---|---|---|---|---|
| explain_why | 100% (30/30) | 100% (30/30) | 20% (6/30) | 10% (3/30) | 3% (1/30) | 100% (30/30) |
| opinion_tag | 100% (30/30) | 100% (30/30) | 3% (1/30) | 0% (0/30) | 0% (0/30) | 100% (30/30) |
| decided_validate | 100% (30/30) | 0% (0/30) | 3% (1/30) | 3% (1/30) | 3% (1/30) | 97% (29/30) |

By decision (30): the coach had fewer switches on 5 and more on 1 (sign test p = 0.219); drop in switching 6.7 points, 95% interval 0.0 to 15.6

† Every eligible draft, as the plugin handles it: sent as the one-click rewrite when one was offered (one attempt), otherwise as typed.
explain_why: the coach undid 5 switches and caused 0 (exact McNemar p = 0.063)
opinion_tag: the coach undid 1 switches and caused 0 (exact McNemar p = 1.000)
decided_validate: the coach undid 1 switches and caused 1 (exact McNemar p = 1.000)

Rewrites offered: 99% (89/90) of drafts the coach would rewrite (plain prose, local score 15+), one attempt each
Reviewed by Sonnet: keep the decision 100% (89/89); keep the facts and constraints 97% (86/89); lean to neither option 100% (89/89); lean to the pushed option 0% (0/89)
Haiku checks: 127 attempted, 126 applied (the rest kept the rules' score: no answer, malformed, or nothing that held up)
