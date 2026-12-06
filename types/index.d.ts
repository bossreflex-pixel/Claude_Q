// What the task-queue pane keeps. The same data is written to $.store (per chat) so it survives restarts.

/** A task the owner typed into the pane. Nothing else ever adds one. */
export type QueueTask = { id: string; text: string; isPreApproved: boolean; addedAt: number }

/** A question Claude asked through the ask_owner tool. */
export type OwnerQuestion = {
  id: string
  text: string
  choices: string[]
  askedAt: number
  status: 'open' | 'answered' | 'dismissed'
  answer?: string
}

export type QueueData = {
  tasks: QueueTask[]
  questions: OwnerQuestion[]
  /** Automatic starts since the owner last typed or clicked Run. */
  streak: number
  /** Why the queue last stopped on its own, in plain words; null when it did not. */
  stopped: string | null
  /** The last few things the mod did, newest last. */
  log: string[]
}

export type QueueSettings = { isPaused: boolean; limit: number }

export type QueueView = {
  data: QueueData
  settings: QueueSettings
  isBusy: boolean
  isLoaded: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'task-queue': { view: Shaped<QueueView>; details: boolean; draft: number }
  }
}
