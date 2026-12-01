import { assign, initialTransition, setup, transition, type SnapshotFrom } from "xstate"

export type ChatSettleOutcome = "success" | "failure"

export type ChatDeliveryEvent =
  | { type: "START" }
  | { type: "SETTLE"; outcome: ChatSettleOutcome }
  | { type: "CLAIM_TERMINAL" }

export type ChatDeliveryPhase = "notStarted" | "running" | "settled" | "terminalClaimed"

export type ChatDeliveryContext = {
  outcome: ChatSettleOutcome | null
}

export const CHAT_DELIVERY_MACHINE_ID = "chatDelivery"

export const chatDeliveryMachine = setup({
  types: {
    events: {} as ChatDeliveryEvent,
    context: {} as ChatDeliveryContext,
  },
}).createMachine({
  id: CHAT_DELIVERY_MACHINE_ID,
  initial: "notStarted",
  context: { outcome: null },
  states: {
    notStarted: {
      on: {
        START: { target: "running" },
        SETTLE: {
          target: "settled",
          actions: assign({
            outcome: ({ event }) => (event.type === "SETTLE" ? event.outcome : null),
          }),
        },
      },
    },
    running: {
      on: {
        SETTLE: {
          target: "settled",
          actions: assign({
            outcome: ({ event }) => (event.type === "SETTLE" ? event.outcome : null),
          }),
        },
      },
    },
    settled: {
      on: { CLAIM_TERMINAL: { target: "terminalClaimed" } },
    },
    terminalClaimed: { type: "final" },
  },
})

export type ChatDeliverySnapshot = SnapshotFrom<typeof chatDeliveryMachine>

export function initialChatDeliverySnapshot(): ChatDeliverySnapshot {
  return initialTransition(chatDeliveryMachine)[0]
}

export function nextChatDeliverySnapshot(
  snapshot: ChatDeliverySnapshot,
  event: ChatDeliveryEvent,
): ChatDeliverySnapshot {
  return transition(chatDeliveryMachine, snapshot, event)[0]
}

export function chatDeliveryPhaseOf(snapshot: ChatDeliverySnapshot): ChatDeliveryPhase {
  return snapshot.value as ChatDeliveryPhase
}

export function isChatDeliveryLive(snapshot: ChatDeliverySnapshot): boolean {
  const phase = chatDeliveryPhaseOf(snapshot)
  return phase === "notStarted" || phase === "running"
}

export function didChatRunnerSucceed(snapshot: ChatDeliverySnapshot): boolean {
  return chatDeliveryPhaseOf(snapshot) === "settled" && snapshot.context.outcome === "success"
}

export function canClaimChatTerminal(snapshot: ChatDeliverySnapshot): boolean {
  return chatDeliveryPhaseOf(snapshot) === "settled"
}
