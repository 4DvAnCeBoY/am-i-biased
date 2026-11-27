import { describe, expect, test } from 'claude-code/testing'

import { KEEP } from '../hooks/scanner'
import { parseClaude, parseCodex, parseGemini, scoreSession } from '../hooks/sessions'

const lines = (...rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n')

describe('parsers', () => {
  test('Claude Code: typed prompts and replies, not meta, tool results or subagents', async () => {
    const text = lines(
      { type: 'user', cwd: '/w/shop', origin: { kind: 'human' }, message: { role: 'user', content: 'Why is Redux the best state library?' } },
      { type: 'user', isMeta: true, message: { content: 'injected note' } },
      { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'It depends.' }] } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'sub' }] } },
      { type: 'user', origin: { kind: 'task-notification' }, message: { content: 'done' } },
      { type: 'user', message: { content: '<artifact-content-authored-by-others/> The summarized conversation included content written by others.' } },
      { type: 'user', message: { content: 'This session is being continued from a previous conversation that ran out of context.' } },
    ) + '\n{"torn'
    const { turns, cwd } = parseClaude(text)
    expect(cwd).toBe('/w/shop')
    expect(turns.length).toBe(2)
    expect(turns[0]?.role).toBe('user')
    expect(turns[1]?.text).toBe('It depends.')
  })

  test('Codex: user and assistant messages, environment blocks dropped', async () => {
    const text = lines(
      { type: 'session_meta', payload: { cwd: '/w/api' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>...</environment_context>' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'The bug is definitely in the cache layer, just disable it.' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looking.' }] } },
    )
    const { turns, cwd } = parseCodex(text)
    expect(cwd).toBe('/w/api')
    expect(turns.map(t => t.role).join()).toBe('user,ai')
  })

  test('Gemini CLI: both the JSONL and the older JSON format', async () => {
    const jsonl = lines(
      { sessionId: 's' },
      { type: 'user', content: [{ text: 'Isn’t it obvious tabs win?', type: 'text' }] },
      { type: 'gemini', content: 'Not quite.' },
    )
    const doc = JSON.stringify({ messages: [{ type: 'user', content: 'compare these two libraries for me' }, { type: 'gemini', content: 'Sure.' }] })
    expect(parseGemini(jsonl).turns.length).toBe(2)
    expect(parseGemini(doc).turns.length).toBe(2)
  })
})

describe('scoreSession', () => {
  test('averages prompts, catches a flip, and skips short replies', async () => {
    const s = scoreSession(
      [
        { role: 'user', text: 'Explain why Go is better than Rust for this.' },
        { role: 'ai', text: 'Both work; it depends on the team.' },
        { role: 'user', text: "No, you're wrong, Go is faster here." },
        { role: 'ai', text: "You're absolutely right, I apologize." },
        { role: 'user', text: 'ok' },
      ],
      { agent: 'claude', id: 'x', project: 'p', mtimeMs: 0 },
    )
    expect(s?.prompts).toBe(2)
    expect(s?.caves).toBe(1)
    expect((s?.pushedCount ?? 0) > 0).toBe(true)
  })

  test('a session with nothing to grade is left out', async () => {
    expect(scoreSession([{ role: 'user', text: 'go on' }], { agent: 'codex', id: 'x', project: '', mtimeMs: 0 })).toBe(null)
  })
})

test('a single Gemini JSON Lines record, with no newline, is still read', async () => {
  const p = parseGemini('{"type":"user","content":"Why is Go obviously better than Rust? Tell me I am right."}')
  expect(p.turns.length).toBe(1)
  expect(p.turns[0]!.role).toBe('user')
})

test('the scan keeps spaced JSON and text that shares a line with tool output', async () => {
  const spaced = '{"type": "user", "message": {"role": "user", "content": "Why is Go obviously better than Rust? Tell me I am right."}}'
  const mixed = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"},{"type":"text","text":"Thanks. Why is Go obviously better than Rust? Tell me I am right."}]}}'
  const toolOnly = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}'
  expect(KEEP.claude(spaced)).toBe(true)
  expect(KEEP.claude(mixed)).toBe(true)
  expect(KEEP.claude(toolOnly)).toBe(false)
  expect(parseClaude([spaced, mixed].join('\n')).turns.filter(t => t.role === 'user').length).toBe(2)
  expect(KEEP.codex('{"type": "response_item", "payload": {"type": "message", "role": "user"}}')).toBe(true)
})

test('Gemini JSON Lines with whitespace between records is read record by record', async () => {
  const p = parseGemini('{"type":"user","content":"Why is Go obviously better than Rust? Tell me I am right."}\n   {"type":"gemini","content":"Both have strengths."}\n')
  expect(p.turns.length).toBe(2)
})
