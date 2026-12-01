import { initialTransition, setup, transition, type SnapshotFrom } from "xstate"

export type ImportAdmissionEvent =
  | { type: "PRECHECK_HIT" }
  | { type: "PRECHECK_MISS" }
  | { type: "PRECHECK_FAILED" }
  | { type: "CONFIRM" }
  | { type: "SKIP" }
  | { type: "CLAIM" }
  | { type: "RELEASE" }
  | { type: "RESET" }
  | { type: "EXIT" }

export type ImportAdmissionPhase =
  | "prechecking"
  | "claimable"
  | "awaitingDecision"
  | "claimed"
  | "exited"

export const IMPORT_ADMISSION_MACHINE_ID = "importAdmission"

export const importAdmissionMachine = setup({
  types: {
    events: {} as ImportAdmissionEvent,
  },
}).createMachine({
  id: IMPORT_ADMISSION_MACHINE_ID,
  initial: "prechecking",
  states: {
    prechecking: {
      on: {
        PRECHECK_HIT: { target: "awaitingDecision" },
        PRECHECK_MISS: { target: "claimable" },
        PRECHECK_FAILED: { target: "claimable" },
        EXIT: { target: "exited" },
      },
    },
    awaitingDecision: {
      on: {
        CONFIRM: { target: "claimable" },
        SKIP: { target: "exited" },
        EXIT: { target: "exited" },
      },
    },
    claimable: {
      on: {
        CLAIM: { target: "claimed" },
        EXIT: { target: "exited" },
      },
    },
    claimed: {
      on: {
        RELEASE: { target: "claimable" },
        EXIT: { target: "exited" },
      },
    },
    exited: {
      on: {
        RESET: { target: "claimable" },
      },
    },
  },
})

export type ImportAdmissionSnapshot = SnapshotFrom<typeof importAdmissionMachine>

export function initialImportAdmissionSnapshot(
  needsPrecheck = true,
): ImportAdmissionSnapshot {
  const snapshot = initialTransition(importAdmissionMachine)[0]
  return needsPrecheck
    ? snapshot
    : nextImportAdmissionSnapshot(snapshot, { type: "PRECHECK_MISS" })
}

export function nextImportAdmissionSnapshot(
  snapshot: ImportAdmissionSnapshot,
  event: ImportAdmissionEvent,
): ImportAdmissionSnapshot {
  return transition(importAdmissionMachine, snapshot, event)[0]
}

export function importAdmissionPhaseOf(
  snapshot: ImportAdmissionSnapshot,
): ImportAdmissionPhase {
  return snapshot.value as ImportAdmissionPhase
}

export function isImportRowClaimable(snapshot: ImportAdmissionSnapshot): boolean {
  return importAdmissionPhaseOf(snapshot) === "claimable"
}

export function isImportRowAwaitingDecision(
  snapshot: ImportAdmissionSnapshot,
): boolean {
  return importAdmissionPhaseOf(snapshot) === "awaitingDecision"
}
