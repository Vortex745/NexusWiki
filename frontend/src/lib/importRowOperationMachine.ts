import { initialTransition, setup, transition, type SnapshotFrom } from "xstate"

export type RowOperationEvent =
  | { type: "CANCEL_REQUESTED"; hasDocId: boolean; uploading: boolean }
  | { type: "RESUME_REQUESTED" }
  | { type: "UPLOAD_IDENTIFIED"; docId: string | null }
  | { type: "CANCEL_SETTLED" }
  | { type: "RESUME_SETTLED" }

export type RowOperationPhase = "idle" | "awaitingIdentity" | "cancelling" | "resuming"

export const ROW_OPERATION_MACHINE_ID = "importRowOperation"

export const rowOperationMachine = setup({
  types: {
    events: {} as RowOperationEvent,
  },
  guards: {
    hasIdentity: ({ event }) => event.type === "CANCEL_REQUESTED" && event.hasDocId,
    uploadingWithoutIdentity: ({ event }) =>
      event.type === "CANCEL_REQUESTED" && !event.hasDocId && event.uploading,
    identified: ({ event }) => event.type === "UPLOAD_IDENTIFIED" && event.docId !== null,
  },
}).createMachine({
  id: ROW_OPERATION_MACHINE_ID,
  initial: "idle",
  states: {
    idle: {
      on: {
        CANCEL_REQUESTED: [
          { guard: "hasIdentity", target: "cancelling" },
          { guard: "uploadingWithoutIdentity", target: "awaitingIdentity" },
        ],
        RESUME_REQUESTED: { target: "resuming" },
      },
    },
    awaitingIdentity: {
      on: {
        UPLOAD_IDENTIFIED: [
          { guard: "identified", target: "cancelling" },
          { target: "idle" },
        ],
      },
    },
    cancelling: {
      on: { CANCEL_SETTLED: { target: "idle" } },
    },
    resuming: {
      on: {
        RESUME_SETTLED: { target: "idle" },
        CANCEL_REQUESTED: { guard: "hasIdentity", target: "cancelling" },
      },
    },
  },
})

export type RowOperationSnapshot = SnapshotFrom<typeof rowOperationMachine>

export function initialRowOperationSnapshot(): RowOperationSnapshot {
  return initialTransition(rowOperationMachine)[0]
}

export function nextRowOperationSnapshot(
  snapshot: RowOperationSnapshot,
  event: RowOperationEvent,
): RowOperationSnapshot {
  return transition(rowOperationMachine, snapshot, event)[0]
}

export function rowOperationPhaseOf(snapshot: RowOperationSnapshot): RowOperationPhase {
  return snapshot.value as RowOperationPhase
}

export type CancelDecision = "issue" | "intent" | "local" | "blocked"

export function cancelDecisionOf(
  snapshot: RowOperationSnapshot,
  identity: { hasDocId: boolean; uploading: boolean },
): CancelDecision {
  const phase = rowOperationPhaseOf(snapshot)
  if (phase === "cancelling" || phase === "awaitingIdentity") return "blocked"
  if (identity.hasDocId) return "issue"
  if (phase === "resuming") return "blocked"
  return identity.uploading ? "intent" : "local"
}

export function resumeDecisionOf(snapshot: RowOperationSnapshot): "issue" | "blocked" {
  return rowOperationPhaseOf(snapshot) === "idle" ? "issue" : "blocked"
}