import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { OwnerQuestion, QueueData, QueueSettings, QueueTask, QueueView } from '../types'

// A side pane with two lists, drawn for a person:
//  1. Questions Claude has for the owner. The model adds one with the ask_owner tool and keeps working;
//     the owner answers or dismisses it in the pane; answers ride along (hidden context) with the next prompt.
//  2. The owner's queue of future tasks. Only text typed into the pane's own field becomes a task: no tool,
//     file or page can add one. When a main-chat turn ends and the next task is pre-approved, the mod
//     submits it as the next prompt, unless auto-run is paused, a question is still open, the last turn
//     was interrupted, or the limit of automatic tasks in a row is reached.
// Events only: no timers that poll, no model calls. State lives in $.store (per chat) and is mirrored
// into $.state for drawing.

const PANE = 'task-queue'
const TITLE = 'Task queue'
const TOOL = 'ask_owner'
const SETTINGS_KEY = 'settings'
const MAX_TASKS = 50
const MAX_OPEN_QUESTIONS = 20
const MAX_TEXT = 4000
const LOG_KEEP = 12

const EMPTY: QueueData = { tasks: [], questions: [], streak: 0, stopped: null, log: [] }

const view = atom(
  { plugin: 'task-queue', key: 'view' } as const,
  { data: EMPTY, settings: { isPaused: false, limit: 5 }, isBusy: false, isLoaded: false } as QueueView,
  { shape: 'view-1' },
)
const details = atom({ plugin: 'task-queue', key: 'details' } as const, false)
// Bumped after each added task: a new key gives the add field a fresh, empty box.
const draft = atom({ plugin: 'task-queue', key: 'draft' } as const, 0)

// Per load. A reload starts it over; everything that matters is in the store.
const cfg = { sid: '', defaultLimit: 5 }

// ---------------------------------------------------------------- small helpers

type Tone = 'ok' | 'busy' | 'warn' | 'bad' | 'idle'
const COLOR: Record<Tone, string> = { ok: 'success', busy: 'suggestion', warn: 'warning', bad: 'error', idle: 'inactive' }
const ICON: Record<Tone, string> = { ok: '✓', busy: '◐', warn: '!', bad: '✖', idle: '❚❚' }

const cut = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1))}…`)
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
const clampLimit = (n: number): number => Math.max(1, Math.min(50, Math.round(Number(n) || 5)))
let idSeq = 0
const newId = (): string => `${Date.now().toString(36)}${(idSeq++).toString(36)}`
const stamp = (): string => new Date().toISOString().slice(11, 16)

function asData(v: unknown): QueueData {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<QueueData>
  return {
    tasks: Array.isArray(o.tasks) ? o.tasks.filter(t => t && typeof t.text === 'string') : [],
    questions: Array.isArray(o.questions) ? o.questions.filter(q => q && typeof q.text === 'string') : [],
    streak: typeof o.streak === 'number' ? o.streak : 0,
    stopped: typeof o.stopped === 'string' ? o.stopped : null,
    log: Array.isArray(o.log) ? o.log.filter(l => typeof l === 'string') : [],
  }
}
function asSettings(v: unknown): QueueSettings {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<QueueSettings>
  return { isPaused: o.isPaused === true, limit: clampLimit(o.limit ?? cfg.defaultLimit) }
}
const withLog = (d: QueueData, line: string): QueueData => ({ ...d, log: [...d.log, `${stamp()} ${line}`].slice(-LOG_KEEP) })

// ---------------------------------------------------------------- store <-> view

async function chatKey($: EngineInterface): Promise<string> {
  if (!cfg.sid) cfg.sid = await $.session.id()
  return `chat:${cfg.sid}`
}

async function load($: EngineInterface): Promise<QueueView> {
  const [data, settings] = await Promise.all([$.store.get(await chatKey($)), $.store.get(SETTINGS_KEY)])
  await update($, view, v => ({ ...v, data: asData(data), settings: asSettings(settings), isLoaded: true }))
  return read($, view)
}

async function current($: EngineInterface): Promise<QueueView> {
  const v = await read($, view)
  return v.isLoaded ? v : load($)
}

async function change($: EngineInterface, fn: (d: QueueData) => QueueData): Promise<QueueData> {
  const next = fn((await current($)).data)
  await $.store.set(await chatKey($), next)
  await update($, view, v => ({ ...v, data: next }))
  return next
}

async function changeSettings($: EngineInterface, fn: (s: QueueSettings) => QueueSettings): Promise<QueueSettings> {
  const next = fn((await current($)).settings)
  await $.store.set(SETTINGS_KEY, next)
  await update($, view, v => ({ ...v, settings: next }))
  return next
}

// ---------------------------------------------------------------- running a task

// Submit a task the owner queued, as the owner's own words. Called from a timer so the hook that decided
// to run it has finished first.
function submitLater($: EngineInterface, text: string): void {
  $.clock.after(200, () => {
    void $.prompt.submit({ text, asUser: true }).catch(() => undefined)
  })
}

// The owner pressed Run on a task: it starts now (or as soon as Claude is idle), and the
// automatic-in-a-row count starts over because the owner acted.
async function runByHand($: EngineInterface, id: string): Promise<void> {
  let picked: QueueTask | undefined
  await change($, d => {
    picked = d.tasks.find(t => t.id === id)
    if (!picked) return d
    return withLog({ ...d, tasks: d.tasks.filter(t => t.id !== id), streak: 0, stopped: null }, `ran by hand: ${cut(oneLine(picked.text), 60)}`)
  })
  if (picked) submitLater($, picked.text)
}

type AutoCheck = { go: true; task: QueueTask } | { go: false; why: string; isStop: boolean }

// The one place that decides whether the next task may start on its own.
function autoCheck(v: QueueView, reason: string): AutoCheck {
  const first = v.data.tasks[0]
  if (!first) return { go: false, why: 'The queue is empty.', isStop: false }
  if (!first.isPreApproved) return { go: false, why: 'The next task is not pre-approved: it waits for your click.', isStop: false }
  if (v.settings.isPaused) return { go: false, why: 'Auto-run is paused.', isStop: false }
  if (v.data.questions.some(q => q.status === 'open')) {
    return { go: false, why: 'A question to you is still open: auto-run waits for your answer.', isStop: false }
  }
  if (reason !== 'answer') {
    return { go: false, why: 'The last turn was stopped or failed, so the queue waits for you.', isStop: true }
  }
  if (v.data.streak >= v.settings.limit) {
    return { go: false, why: `Stopped after ${plural(v.settings.limit, 'automatic task')} in a row (your limit).`, isStop: true }
  }
  return { go: true, task: first }
}

async function afterTurn($: EngineInterface, reason: string): Promise<void> {
  const v = await current($)
  const check = autoCheck(v, reason)
  if (!check.go) {
    if (check.isStop && v.data.stopped !== check.why) {
      await change($, d => withLog({ ...d, stopped: check.why }, `held: ${check.why}`))
    }
    return
  }
  const task = check.task
  await change($, d =>
    withLog(
      { ...d, tasks: d.tasks.filter(t => t.id !== task.id), streak: d.streak + 1, stopped: null },
      `auto-ran (${d.streak + 1}/${v.settings.limit}): ${cut(oneLine(task.text), 60)}`,
    ),
  )
  submitLater($, task.text)
}

// ---------------------------------------------------------------- questions

function answersBlock(qs: OwnerQuestion[]): string {
  const lines = qs.map(q =>
    q.status === 'answered'
      ? `- Question: ${q.text}\n  Owner's answer: ${q.answer ?? ''}`
      : `- Question: ${q.text}\n  The owner dismissed this question without answering: use your own judgment or drop it.`,
  )
  return [
    'Answers from the owner to questions you asked earlier with the ask_owner tool (given in the Task queue pane):',
    ...lines,
  ].join('\n')
}

const settled = (q: OwnerQuestion): boolean => q.status !== 'open'

async function answer($: EngineInterface, id: string, text: string): Promise<void> {
  const value = text.trim()
  if (!value) return
  await change($, d => ({
    ...d,
    questions: d.questions.map(q => (q.id === id && q.status === 'open' ? { ...q, status: 'answered', answer: cut(value, MAX_TEXT) } : q)),
  }))
}

// The owner pressed Send now. A prompt the mod submits itself does not pass through its own prompt.submit
// hook, so the answers go in the message's own words, and are taken off the list here.
async function sendAnswersNow($: EngineInterface): Promise<void> {
  let ready: OwnerQuestion[] = []
  await change($, d => {
    ready = d.questions.filter(settled)
    if (ready.length === 0) return d
    const ids = new Set(ready.map(q => q.id))
    return withLog({ ...d, questions: d.questions.filter(q => !ids.has(q.id)) }, `sent Claude ${plural(ready.length, 'answer')}`)
  })
  if (ready.length === 0) return
  const text = `${answersBlock(ready)}

Please continue.`
  void $.prompt.submit({ text, asUser: true }).catch(() => undefined)
}

async function dismiss($: EngineInterface, id: string): Promise<void> {
  await change($, d => ({
    ...d,
    questions: d.questions.map(q => (q.id === id && q.status === 'open' ? { ...q, status: 'dismissed' } : q)),
  }))
}

// ---------------------------------------------------------------- the module

export const register: Register = (on, options) => {
  cfg.defaultLimit = clampLimit(Number(options?.autoRunLimit ?? 5))

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: TOOL,
      description:
        'Ask the owner a question without stopping your work. The question goes into a list in the Task queue pane ' +
        'beside the chat; the owner answers or dismisses it there, whenever they like. Their answer is given to you ' +
        'at the start of a later turn. Use this for decisions you can leave open while you carry on with other ' +
        'work; keep doing the work that does not depend on the answer. Write the question in plain, non-technical ' +
        'words. Offer up to 6 short choices when the answer is one of a few options, recommended one first.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question, in plain words.' },
          choices: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: 'Optional short answers the owner can pick with one click; recommended first.',
          },
        },
        required: ['question'],
      },
      isDeferred: false,
      isConcurrencySafe: true,
      searchHint: 'ask the owner a question later, non-blocking',
    })
    await $.command.register({ name: 'task-queue', description: 'Show the Task queue pane (your queued tasks and Claude\'s questions)' })
    await load($)
    if (e.isInteractive) void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'task-queue' }, async $ => {
    await load($)
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Task queue pane opened.' }
  })

  // The question tool. Answered here, ahead of the permission prompt: adding a line to the owner's own
  // list changes nothing else, and stopping to ask permission would defeat its purpose.
  on('tool.call', { tool: `mcp__task-queue__${TOOL}` }, async ($, e) => {
    const input = e as unknown as Record<string, unknown>
    const text = typeof input.question === 'string' ? input.question.trim() : ''
    if (!text) return { deny: 'ask_owner needs a non-empty "question".' }
    const choices = (Array.isArray(input.choices) ? input.choices : [])
      .filter((c): c is string => typeof c === 'string' && c.trim() !== '')
      .map(c => cut(oneLine(c), 80))
      .slice(0, 6)
    const v = await current($)
    if (v.data.questions.filter(q => q.status === 'open').length >= MAX_OPEN_QUESTIONS) {
      return { deny: `The owner already has ${MAX_OPEN_QUESTIONS} open questions. Wait for answers before asking more.` }
    }
    const q: OwnerQuestion = { id: newId(), text: cut(text, MAX_TEXT), choices, askedAt: Date.now(), status: 'open' }
    await change($, d => withLog({ ...d, questions: [...d.questions, q] }, `question added: ${cut(oneLine(text), 60)}`))
    $.ui.toast('Claude added a question for you in the Task queue pane.')
    return {
      // An MCP-style tool's result is text (or content blocks), not an object.
      result:
        `Question added to the owner's Task queue pane (#${q.id}). Do not wait for it: carry on with the work ` +
        'that does not depend on the answer. The answer will be given to you at the start of a later turn.',
    }
  })

  // Answers ride along with the next prompt that enters, as hidden context; the owner typing a prompt
  // also resets the automatic-in-a-row count.
  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    const v = await current($)
    if (e.origin?.kind === 'composer' && (v.data.streak !== 0 || v.data.stopped)) {
      await change($, d => ({ ...d, streak: 0, stopped: null }))
    }
    const ready = v.data.questions.filter(settled)
    if (ready.length === 0) return next(e)
    const r = await next({ ...e, context: [...(e.context ?? []), answersBlock(ready)] })
    if (!('drop' in r && r.drop)) {
      const ids = new Set(ready.map(q => q.id))
      await change($, d =>
        withLog({ ...d, questions: d.questions.filter(q => !ids.has(q.id)) }, `gave Claude ${plural(ready.length, 'answer')}`),
      )
    }
    return r
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await update($, view, v => ({ ...v, isBusy: true }))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    await update($, view, v => ({ ...v, isBusy: false }))
    await afterTurn($, e.reason)
    return r
  })

  // ---------------------------------------------------------------- the pane

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Progress } = $.ui.resolve(e)
    const v = await current($)
    const showDetails = await read($, details)
    const draftNo = await read($, draft)
    const w = Math.max(24, (e.props.bodyColumns ?? e.viewport?.columns ?? 60) - 2)

    const { tasks, questions } = v.data
    const open = questions.filter(q => q.status === 'open')
    const waiting = questions.filter(settled)
    const pre = tasks.filter(t => t.isPreApproved).length
    const next = tasks[0]

    // ---- the headline
    let tone: Tone
    let title: string
    const counts = tasks.length === 0 ? 'Queue empty' : `${plural(tasks.length, 'task')} queued · ${pre} pre-approved`
    if (open.length > 0) {
      tone = 'warn'
      title = `${plural(open.length, 'question')} waiting for you · auto-run held`
    } else if (v.settings.isPaused) {
      tone = 'idle'
      title = `${counts} · auto-run paused`
    } else if (v.data.stopped && next) {
      tone = 'warn'
      title = `${counts} · auto-run stopped`
    } else {
      tone = v.isBusy ? 'busy' : 'ok'
      title = `${counts} · auto-run on`
    }
    const check = autoCheck(v, 'answer')
    const sub: string[] = []
    sub.push(v.isBusy ? 'Claude is working.' : 'Claude is idle.')
    if (v.data.stopped && next) sub.push(v.data.stopped)
    if (next) {
      const name = `“${cut(oneLine(next.text), 50)}”`
      if (check.go) sub.push(v.isBusy ? `Next: ${name} starts on its own when this turn ends.` : `Next: ${name} (press Run to start it now).`)
      else sub.push(`Next: ${name}. ${check.why}`)
    }

    const hero = (
      <Box flexDirection="column" borderStyle="round" borderColor={COLOR[tone]} paddingX={1}>
        <Text size="title" bold color={COLOR[tone]}>{ICON[tone]} {title}</Text>
        <Text wrap="wrap">{cut(sub.join(' '), 3 * w)}</Text>
        <Progress
          label="Automatic tasks in a row"
          value={Math.min(v.data.streak, v.settings.limit)}
          max={v.settings.limit}
          valueText={`${v.data.streak} of ${v.settings.limit}`}
          color={v.data.streak >= v.settings.limit ? 'warning' : 'claude'}
        />
      </Box>
    )
    if (e.props.placement === 'widget') return hero

    const heading = (text: string) => <Text size="caption" bold dimColor>{text}</Text>

    // ---- controls
    const controls = (
      <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
        <Button
          key="pause"
          variant={v.settings.isPaused ? 'primary' : 'secondary'}
          label={v.settings.isPaused ? '▶ Resume auto-run' : '❚❚ Pause auto-run'}
          onPress={() => changeSettings($, s => ({ ...s, isPaused: !s.isPaused }))}
        />
        <Text>Limit in a row: {v.settings.limit}</Text>
        <Button key="limit-down" label="−" onPress={() => changeSettings($, s => ({ ...s, limit: clampLimit(s.limit - 1) }))} />
        <Button key="limit-up" label="+" onPress={() => changeSettings($, s => ({ ...s, limit: clampLimit(s.limit + 1) }))} />
      </Box>
    )

    // ---- questions
    const questionBox =
      open.length + waiting.length === 0 ? null : (
        <Box flexDirection="column" gap={1}>
          {heading(`QUESTIONS FROM CLAUDE (${open.length} open)`)}
          {open.map(q => (
            <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
              <Text wrap="wrap" bold>{cut(q.text, 6 * w)}</Text>
              {q.choices.length > 0 ? (
                <Box flexDirection="row" gap={1} flexWrap="wrap">
                  {q.choices.map((c, i) => (
                    <Button key={`pick-${q.id}-${i}`} variant={i === 0 ? 'primary' : 'secondary'} label={c} onPress={() => answer($, q.id, c)} />
                  ))}
                </Box>
              ) : null}
              <Input key={`answer-${q.id}`} placeholder="Type your answer, then Enter" submitLabel="answer" onSubmit={val => answer($, q.id, val)} />
              <Box flexDirection="row" gap={1}>
                <Button key={`dismiss-${q.id}`} label="Dismiss" onPress={() => dismiss($, q.id)} />
              </Box>
            </Box>
          ))}
          {waiting.length > 0 ? (
            <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
              <Text color="success" wrap="wrap">
                ✓ {plural(waiting.length, 'answer')} ready: Claude gets {waiting.length === 1 ? 'it' : 'them'} with your next message.
              </Text>
              {!v.isBusy ? (
                <Button key="send-answers" label="Send now" onPress={() => sendAnswersNow($)} />
              ) : null}
            </Box>
          ) : null}
        </Box>
      )

    // ---- tasks
    const move = (id: string, by: number) =>
      change($, d => {
        const i = d.tasks.findIndex(t => t.id === id)
        const j = i + by
        if (i < 0 || j < 0 || j >= d.tasks.length) return d
        const list = [...d.tasks]
        const [t] = list.splice(i, 1)
        if (t) list.splice(j, 0, t)
        return { ...d, tasks: list }
      })

    const taskBox = (
      <Box flexDirection="column" gap={1}>
        {heading(`YOUR TASK QUEUE (${tasks.length})`)}
        {tasks.length === 0 ? <Text dimColor wrap="wrap">No tasks yet. Type one below; it runs in this chat.</Text> : null}
        {tasks.map((t, i) => (
          <Box flexDirection="column" borderStyle="round" borderColor={t.isPreApproved ? 'success' : 'inactive'} paddingX={1}>
            <Text wrap="wrap">
              <Text bold>{i + 1}.</Text> {cut(t.text, 4 * w)}
            </Text>
            <Box flexDirection="row" gap={1} flexWrap="wrap">
              <Button
                key={`pre-${t.id}`}
                variant={t.isPreApproved ? 'primary' : 'secondary'}
                label={t.isPreApproved ? '✓ Pre-approved' : 'Pre-approve'}
                onPress={() => change($, d => ({ ...d, tasks: d.tasks.map(x => (x.id === t.id ? { ...x, isPreApproved: !x.isPreApproved } : x)) }))}
              />
              <Button key={`run-${t.id}`} label={v.isBusy ? 'Run next' : 'Run now'} onPress={() => runByHand($, t.id)} />
              {i > 0 ? <Button key={`up-${t.id}`} label="↑" onPress={() => move(t.id, -1)} /> : null}
              {i < tasks.length - 1 ? <Button key={`down-${t.id}`} label="↓" onPress={() => move(t.id, 1)} /> : null}
              <Button key={`remove-${t.id}`} label="Remove" onPress={() => change($, d => ({ ...d, tasks: d.tasks.filter(x => x.id !== t.id) }))} />
            </Box>
          </Box>
        ))}
        {tasks.length < MAX_TASKS ? (
          <Input
            key={`new-task-${draftNo}`}
            label="Add a task:"
            placeholder="What should Claude do later? Enter adds it"
            submitLabel="add"
            rows={2}
            onSubmit={async val => {
              const text = val.trim()
              if (!text) return
              await change($, d => withLog({ ...d, tasks: [...d.tasks, { id: newId(), text: cut(text, MAX_TEXT), isPreApproved: false, addedAt: Date.now() }] }, `task added: ${cut(oneLine(text), 60)}`))
              await update($, draft, n => n + 1)
            }}
          />
        ) : (
          <Text color="warning">The queue is full ({MAX_TASKS} tasks).</Text>
        )}
      </Box>
    )

    const detailBox = showDetails ? (
      <Box flexDirection="column" borderStyle="single" borderColor="inactive" paddingX={1}>
        <Text dimColor wrap="wrap">Chat id: {cfg.sid || '(unknown)'}</Text>
        <Text dimColor wrap="wrap">
          Automatic in a row: {v.data.streak}/{v.settings.limit} · paused: {v.settings.isPaused ? 'yes' : 'no'} · busy: {v.isBusy ? 'yes' : 'no'}
        </Text>
        <Text dimColor wrap="wrap">Auto-run check right now: {check.go ? 'would start the next task' : check.why}</Text>
        <Text dimColor>Recent activity:</Text>
        {v.data.log.length === 0 ? <Text dimColor>  (none yet)</Text> : v.data.log.map(l => <Text dimColor wrap="wrap">  {cut(l, 2 * w)}</Text>)}
        <Text dimColor wrap="wrap">Saved in the mod's own store under "chat:{cfg.sid}" (queue, questions) and "settings" (pause, limit).</Text>
      </Box>
    ) : null

    return (
      <Box flexDirection="column" gap={1}>
        {hero}
        {controls}
        {questionBox}
        {taskBox}
        <Box flexDirection="row" gap={1}>
          <Button key="details" label={showDetails ? 'Hide details' : 'Show details'} onPress={() => update($, details, d => !d)} />
        </Box>
        {detailBox}
      </Box>
    )
  })
}
