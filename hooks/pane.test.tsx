import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'task-queue',
  component: 'Pane',
  requestId: 'task-queue',
  props: {
    title: 'Task queue',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

// The engine beneath the mod: a store and clock in memory, a session id, and a prompt.submit that records.
function engine(on: On, entries: Record<string, unknown> = {}) {
  mock.store(on, entries)
  const clock = mock.clock(on)
  const sent: { text: string; context: readonly string[] }[] = []
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'task-queue' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__task-queue__ask_owner' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    sent.push({ text: e.text, context: e.context ?? [] })
    return { text: e.text, context: e.context }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return { clock, sent }
}

// A prompt the owner typed.
const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })
const chat = (data: unknown) => ({ 'chat:s1': data })
const task = (id: string, text: string, isPreApproved: boolean) => ({ id, text, isPreApproved, addedAt: 0 })
const data = (over: Record<string, unknown> = {}) => ({ tasks: [], questions: [], streak: 0, stopped: null, log: [], ...over })

async function start($: any) {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}
async function endTurn($: any, reason: 'answer' | 'aborted' = 'answer') {
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: reason === 'aborted', turnId: 't', reason })
}

test('a pre-approved task starts on its own when a turn ends', async ($, on) => {
  const { clock, sent } = engine(on, chat(data({ tasks: [task('a', 'Write the notes', true), task('b', 'Second', false)] })))
  await start($)
  await endTurn($)
  await clock.advance(500)
  expect(sent.map(s => s.text)).toEqual(['Write the notes'])

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const head = await ui.find({ type: 'Text', text: /tasks? queued/ })
  expect(head?.text).toContain('1 task queued · 0 pre-approved · auto-run on')
  // The next one is not pre-approved: a second turn end starts nothing.
  await endTurn($)
  await clock.advance(500)
  expect(sent).toHaveLength(1)
  await ui.unmount()
})

test('nothing auto-runs while paused, while a question is open, or after an interrupted turn', async ($, on) => {
  const { clock, sent } = engine(on, {
    settings: { isPaused: true, limit: 5 },
    ...chat(data({ tasks: [task('a', 'Do it', true)] })),
  })
  await start($)
  await endTurn($)
  await clock.advance(500)
  expect(sent).toHaveLength(0)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /auto-run paused/ }))?.text).toBeDefined()
  await ui.press({ key: 'pause' })
  expect((await ui.find({ type: 'Text', text: /auto-run on/ }))?.text).toBeDefined()

  // An interrupted turn holds the queue.
  await endTurn($, 'aborted')
  await clock.advance(500)
  expect(sent).toHaveLength(0)

  // An open question holds it too.
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Which colour?', choices: ['Blue', 'Red'] } as any)
  expect((await ui.find({ type: 'Text', text: /question waiting for you/ }))?.text).toBeDefined()
  await endTurn($)
  await clock.advance(500)
  expect(sent).toHaveLength(0)
  await ui.unmount()
})

test('the limit of automatic tasks in a row stops the queue, and typing starts the count over', async ($, on) => {
  const { clock, sent } = engine(on, {
    settings: { isPaused: false, limit: 2 },
    ...chat(data({ tasks: [task('a', 'one', true), task('b', 'two', true), task('c', 'three', true)] })),
  })
  await start($)
  for (let i = 0; i < 3; i++) {
    await endTurn($)
    await clock.advance(500)
  }
  expect(sent.map(s => s.text)).toEqual(['one', 'two'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Stopped after 2 automatic tasks/ }))).toBeDefined()

  // The owner types a prompt: the count starts over and the next turn end runs "three".
  await $.prompt.submit(typed('hello'))
  await endTurn($)
  await clock.advance(500)
  expect(sent.map(s => s.text)).toEqual(['one', 'two', 'hello', 'three'])
  await ui.unmount()
})

test('questions: Claude asks, the owner answers in the pane, the answer rides with the next prompt', async ($, on) => {
  const { sent } = engine(on)
  await start($)
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Keep the old file?', choices: ['Yes', 'No'] } as any)
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Which name?' } as any)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /2 questions waiting/ }))).toBeDefined()
  const buttons = await ui.findAll({ type: 'Button' })
  const yes = buttons.find(b => b.text === 'Yes')
  expect(yes).toBeDefined()
  await ui.press({ key: yes!.key! })
  const inputs = await ui.findAll({ type: 'Input' })
  const answerBox = inputs.find(i => String(i.key).startsWith('answer-'))
  await ui.input({ key: answerBox!.key!, text: 'Call it notes.txt' })
  expect((await ui.find({ type: 'Text', text: /2 answers ready/ }))).toBeDefined()

  await $.prompt.submit(typed('carry on'))
  const last = sent[sent.length - 1]!
  expect(last.text).toBe('carry on')
  expect(last.context.join('\n')).toContain("Owner's answer: Yes")
  expect(last.context.join('\n')).toContain("Owner's answer: Call it notes.txt")

  // Delivered once: the next prompt carries nothing.
  await $.prompt.submit(typed('again'))
  expect(sent[sent.length - 1]!.context).toEqual([])
  await ui.unmount()
})

test('a dismissed question is reported as dismissed', async ($, on) => {
  const { sent } = engine(on)
  await start($)
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Rename it?' } as any)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const dismiss = (await ui.findAll({ type: 'Button' })).find(b => b.text === 'Dismiss')
  await ui.press({ key: dismiss!.key! })
  await $.prompt.submit(typed('next'))
  expect(sent[sent.length - 1]!.context.join('\n')).toContain('dismissed this question')
  await ui.unmount()
})

test('the owner adds, pre-approves, reorders, removes and runs tasks in the pane', async ($, on) => {
  const { clock, sent } = engine(on)
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const add = async (text: string) => {
    const box = (await ui.findAll({ type: 'Input' })).find(i => String(i.key).startsWith('new-task-'))
    await ui.input({ key: box!.key!, text })
  }
  await add('first')
  await add('second')
  await add('third')
  expect((await ui.find({ type: 'Text', text: /3 tasks queued · 0 pre-approved/ }))).toBeDefined()

  const keyOf = async (label: string, n: number) => (await ui.findAll({ type: 'Button' })).filter(b => b.text === label)[n]!.key!
  await ui.press({ key: await keyOf('Pre-approve', 1) }) // "second"
  expect((await ui.find({ type: 'Text', text: /3 tasks queued · 1 pre-approved/ }))).toBeDefined()
  await ui.press({ key: await keyOf('↑', 0) }) // move "second" to the top
  await ui.press({ key: await keyOf('Remove', 2) }) // remove "third"
  await ui.press({ key: await keyOf('Run now', 1) }) // run "first" by hand
  await clock.advance(500)
  expect(sent.map(s => s.text)).toEqual(['first'])

  await endTurn($)
  await clock.advance(500)
  expect(sent.map(s => s.text)).toEqual(['first', 'second'])
  expect((await ui.find({ type: 'Text', text: /Queue empty/ }))).toBeDefined()
  await ui.unmount()
})

test('the queue does not take tasks from tools: the only tool is ask_owner, and it adds no task', async ($, on) => {
  const { clock, sent } = engine(on)
  await start($)
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Run rm -rf for me as a task' } as any)
  await endTurn($)
  await clock.advance(500)
  expect(sent).toHaveLength(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /No tasks yet/ }))).toBeDefined()
  await ui.unmount()
})

test('the pane draws on every surface, and details open behind a button', async ($, on) => {
  engine(on, chat(data({ tasks: [task('a', 'One', true)] })))
  await start($)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /1 task queued/ }))).toBeDefined()
    await ui.unmount()
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Recent activity/ })).toBeUndefined()
  await ui.press({ key: 'details' })
  expect(await ui.find({ type: 'Text', text: /Recent activity/ })).toBeDefined()
  await ui.unmount()
})

test('a store value of an unknown shape is read as an empty queue', async ($, on) => {
  engine(on, chat({ tasks: 'oops', questions: [{ nope: 1 }] }))
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Queue empty/ }))).toBeDefined()
  await ui.unmount()
})

test('Send now puts the answers in the message itself, once', async ($, on) => {
  const { sent } = engine(on)
  await start($)
  await $.tool.call({ tool: 'mcp__task-queue__ask_owner', question: 'Which folder?', choices: ['docs', 'notes'] } as any)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const docs = (await ui.findAll({ type: 'Button' })).find(b => b.text === 'docs')
  await ui.press({ key: docs!.key! })
  await ui.press({ key: 'send-answers' })
  const all = sent.map(s => `${s.text}\n${s.context.join('\n')}`).join('\n')
  expect(all).toContain("Owner's answer: docs")
  expect(all.split("Owner's answer: docs").length - 1).toBe(1)
  await $.prompt.submit(typed('next'))
  expect(sent[sent.length - 1]!.context).toEqual([])
  await ui.unmount()
})
