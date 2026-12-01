import { initialTransition, setup, transition, type SnapshotFrom } from "xstate"

export type RunEvent =
  | { type: "START" }
  | { type: "CANCEL_REQUESTED" }
  | { type: "SETTLED" }

export type RunPhase = "idle" | "running" | "awaitingRelease"

export const RUN_MACHINE_ID = "conversationRun"

export const runControlMachine = setup({
  types: {
    events: {} as RunEvent,
  },
}).createMachine({
  id: RUN_MACHINE_ID,
  initial: "idle",
  states: {
    idle: {
      on: { START: { target: "running" } },
    },
    running: {
      on: {
        CANCEL_REQUESTED: { target: "awaitingRelease" },
        SETTLED: { target: "idle" },
      },
    },
    awaitingRelease: {
      on: { SETTLED: { target: "idle" } },
    },
  },
})

export type RunSnapshot = SnapshotFrom<typeof runControlMachine>

export function initialRunSnapshot(): RunSnapshot {
  return initialTransition(runControlMachine)[0]
}

export function nextRunSnapshot(snapshot: RunSnapshot, event: RunEvent): RunSnapshot {
  return transition(runControlMachine, snapshot, event)[0]
}

export function runPhaseOf(snapshot: RunSnapshot): RunPhase {
  return snapshot.value as RunPhase
}

export function isRunActive(snapshot: RunSnapshot): boolean {
  const phase = runPhaseOf(snapshot)
  return phase === "running" || phase === "awaitingRelease"
}
