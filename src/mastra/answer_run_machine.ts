import { assign, initialTransition, setup, transition, type SnapshotFrom } from "xstate"
import type { AnswerTerminalStatus } from "../types"

export type AnswerRunPhase =
  | "retrieving"
  | "assembling"
  | "drafting"
  | "validating"
  | "supplementing"
  | "approved"
  | "terminal"

export type AnswerRunEvent =
  | { type: "RETRIEVED" }
  | { type: "CONTEXT_READY" }
  | { type: "DRAFT_READY" }
  | { type: "VALIDATION_FAILED" }
  | { type: "APPROVED" }
  | { type: "DRAFT_REGENERATED" }
  | { type: "PUBLISHED" }
  | { type: "TERMINATE"; status: AnswerTerminalStatus }

export type AnswerRunContext = {
  validations: number
  terminalStatus: AnswerTerminalStatus | null
}

export const ANSWER_RUN_MACHINE_ID = "answerRun"

export const answerRunMachine = setup({
  types: {
    events: {} as AnswerRunEvent,
    context: {} as AnswerRunContext,
  },
  guards: {
    notTerminated: ({ context }) => context.terminalStatus === null,
  },
}).createMachine({
  id: ANSWER_RUN_MACHINE_ID,
  initial: "retrieving",
  context: {
    validations: 0,
    terminalStatus: null,
  },
  on: {
    TERMINATE: {
      guard: "notTerminated",
      target: ".terminal",
      actions: assign({
        terminalStatus: ({ event }) => (event.type === "TERMINATE" ? event.status : null),
      }),
    },
  },
  states: {
    retrieving: {
      on: { RETRIEVED: { target: "assembling" } },
    },
    assembling: {
      on: { CONTEXT_READY: { target: "drafting" } },
    },
    drafting: {
      on: { DRAFT_READY: { target: "validating" } },
    },
    validating: {
      on: {
        APPROVED: {
          target: "approved",
          actions: assign({ validations: ({ context }) => context.validations + 1 }),
        },
        VALIDATION_FAILED: {
          target: "supplementing",
          actions: assign({ validations: ({ context }) => context.validations + 1 }),
        },
      },
    },
    supplementing: {
      on: { DRAFT_REGENERATED: { target: "validating" } },
    },
    approved: {
      on: {
        PUBLISHED: {
          target: "terminal",
          actions: assign({ terminalStatus: () => "completed" as const }),
        },
      },
    },
    terminal: {},
  },
})

export type AnswerRunSnapshot = SnapshotFrom<typeof answerRunMachine>

export function initialAnswerRunSnapshot(): AnswerRunSnapshot {
  return initialTransition(answerRunMachine)[0]
}

export function nextAnswerRunSnapshot(
  snapshot: AnswerRunSnapshot,
  event: AnswerRunEvent,
): AnswerRunSnapshot {
  return transition(answerRunMachine, snapshot, event)[0]
}

export function answerRunPhaseOf(snapshot: AnswerRunSnapshot): AnswerRunPhase {
  return snapshot.value as AnswerRunPhase
}

export function canValidateAnswerRun(snapshot: AnswerRunSnapshot): boolean {
  return answerRunPhaseOf(snapshot) === "validating" && snapshot.context.validations < 3
}

export function answerValidationRoundOf(snapshot: AnswerRunSnapshot): number {
  return snapshot.context.validations
}

export function isAnswerRunApproved(snapshot: AnswerRunSnapshot): boolean {
  return answerRunPhaseOf(snapshot) === "approved" ||
    (answerRunPhaseOf(snapshot) === "terminal" && snapshot.context.terminalStatus === "completed")
}

export function answerTerminalStatusOf(snapshot: AnswerRunSnapshot): AnswerTerminalStatus | null {
  return snapshot.context.terminalStatus
}
