import { assign, initialTransition, setup, transition, type SnapshotFrom } from "xstate"

export type DocReaderFrameEvent =
  | { type: "META"; imageCount: number }
  | { type: "IMAGE" }
  | { type: "END" }

export type DocReaderFramePhase =
  | "awaitingMetadata"
  | "receivingImages"
  | "awaitingEnd"
  | "complete"
  | "incomplete"
  | "invalid"

export type DocReaderFrameContext = {
  remaining: number
}

export const DOCREADER_FRAME_MACHINE_ID = "docReaderFrame"

export const docReaderFrameMachine = setup({
  types: {
    events: {} as DocReaderFrameEvent,
    context: {} as DocReaderFrameContext,
  },
  guards: {
    declaresImages: ({ event }) => event.type === "META" && event.imageCount > 0,
    declaresNoImages: ({ event }) => event.type === "META" && event.imageCount === 0,
    lastImage: ({ context }) => context.remaining === 1,
  },
}).createMachine({
  id: DOCREADER_FRAME_MACHINE_ID,
  initial: "awaitingMetadata",
  context: { remaining: 0 },
  states: {
    awaitingMetadata: {
      on: {
        META: [
          {
            guard: "declaresImages",
            target: "receivingImages",
            actions: assign({
              remaining: ({ event }) => (event.type === "META" ? event.imageCount : 0),
            }),
          },
          {
            guard: "declaresNoImages",
            target: "awaitingEnd",
            actions: assign({ remaining: 0 }),
          },
        ],
        IMAGE: { target: "invalid" },
        END: { target: "invalid" },
      },
    },
    receivingImages: {
      on: {
        IMAGE: [
          {
            guard: "lastImage",
            target: "awaitingEnd",
            actions: assign({ remaining: 0 }),
          },
          {
            target: "receivingImages",
            actions: assign({ remaining: ({ context }) => context.remaining - 1 }),
          },
        ],
        META: { target: "invalid" },
        END: { target: "incomplete" },
      },
    },
    awaitingEnd: {
      on: {
        IMAGE: { target: "invalid" },
        META: { target: "invalid" },
        END: { target: "complete" },
      },
    },
    complete: {},
    incomplete: {},
    invalid: {},
  },
})

export type DocReaderFrameSnapshot = SnapshotFrom<typeof docReaderFrameMachine>

export function initialDocReaderFrameSnapshot(): DocReaderFrameSnapshot {
  return initialTransition(docReaderFrameMachine)[0]
}

export function nextDocReaderFrameSnapshot(
  snapshot: DocReaderFrameSnapshot,
  event: DocReaderFrameEvent,
): DocReaderFrameSnapshot {
  return transition(docReaderFrameMachine, snapshot, event)[0]
}

export function docReaderFramePhaseOf(snapshot: DocReaderFrameSnapshot): DocReaderFramePhase {
  return snapshot.value as DocReaderFramePhase
}

export function docReaderRemainingImagesOf(snapshot: DocReaderFrameSnapshot): number {
  return snapshot.context.remaining
}

export function isDocReaderMetadataExpected(snapshot: DocReaderFrameSnapshot): boolean {
  return docReaderFramePhaseOf(snapshot) === "awaitingMetadata"
}

export function isDocReaderStreamComplete(snapshot: DocReaderFrameSnapshot): boolean {
  return docReaderFramePhaseOf(snapshot) === "complete"
}

export function isDocReaderStreamIncomplete(snapshot: DocReaderFrameSnapshot): boolean {
  return docReaderFramePhaseOf(snapshot) === "incomplete"
}

export function isDocReaderStreamInvalid(snapshot: DocReaderFrameSnapshot): boolean {
  return docReaderFramePhaseOf(snapshot) === "invalid"
}
