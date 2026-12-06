# Task queue

A pane beside the chat with two lists.

![The Task queue pane: a question from Claude with one-click answers, and the task queue](docs/pane.png)

**Questions from Claude.** When Claude has a question that can wait, it puts it here instead of stopping.
Answer by clicking one of the offered choices or typing your own answer and pressing Enter, or press Dismiss.
Claude gets your answers together with your next message (or press **Send now**).

**Your task queue.** Type a task in "Add a task" and press Enter. Each task has buttons:
**Pre-approve** (it may start on its own), **Run now**, **↑ ↓** to reorder, **Remove**.
When Claude finishes a turn and the top task is pre-approved, it starts by itself. A task that is not
pre-approved waits for your click.

Auto-run never happens when:
- **Pause auto-run** is on (the switch at the top; it stops auto-run in every chat),
- a question from Claude is still open,
- the last turn was stopped or failed,
- the limit of automatic tasks in a row is reached (default 5; change it with − and +). Typing a message
  yourself or pressing Run starts the count over.

Only tasks you type into the pane can be queued. The mod makes no model calls of its own and checks
nothing on a timer: it acts only when a turn ends or you press a button. Each chat has its own queue;
it is saved and comes back after a restart. Open the pane with `/task-queue`. Raw details are behind
**Show details**.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install task-queue --marketplace bossreflex-pixel/Claude_Q
```

Answer `y` to add the marketplace, then pick a scope. From a shell:

```
claude plugin install task-queue --marketplace bossreflex-pixel/Claude_Q
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `bossreflex-pixel/Claude_Q`, then Add plugin.
