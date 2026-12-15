import type { Chunk, Document, PageIndexNode } from "../types"
import {
  buildAndSummarizePageIndex,
  buildPageIndexTree,
  type BuildAndSummarizeOptions,
  type BuildAndSummarizeResult,
  type BuildPageIndexOptions,
} from "./page_index"

export type { BuildPageIndexOptions, BuildAndSummarizeOptions, BuildAndSummarizeResult }
export { buildAndSummarizePageIndex }

export function buildPageIndex(
  doc: Document,
  chunks: readonly Chunk[],
  options?: BuildPageIndexOptions
): PageIndexNode[] {
  return buildPageIndexTree(doc, chunks, options).nodes
}
