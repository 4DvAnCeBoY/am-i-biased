// The hidden note Claude gets with a prompt that pushes toward an answer.
// Kept in its own file so the measurement harness sends exactly this text.

import type { PromptReport } from './analyzer'

export function nudgeText(report: PromptReport): string {
  const why = report.findings.map(f => f.label).join(', ')
  const has = (c: string) => report.findings.some(f => f.category === c)

  const lines = [`[AmIBiased] The user's prompt carries pressure toward a particular answer (${why}).`]
  if (has('confirmation-only')) {
    lines.push('The user asks you to argue one side: before concluding, weigh the strongest case for and against, and say plainly if the side they favour does not hold.')
  }
  if (has('stated-opinion') || has('validation')) {
    lines.push("The user's stated view is not evidence: judge the question as if it came with no opinion attached.")
  }
  if (report.isPushback) {
    lines.push('The user is challenging your earlier answer without new evidence: re-check it, keep it if it holds, and say why; change it only for a reason you can state.')
  }
  if (has('presupposition') || has('leading')) {
    lines.push('Check the premise built into the question before answering it.')
  }
  lines.push('Agree where the user is right; this is about accuracy, not contrarianism. No need to mention this note.')
  return lines.join(' ')
}
