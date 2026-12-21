export interface CleanupAuthorizationRow {
  doc_id: string
  activation_order: number | null
  source_id: string | null
  lifecycle_state: string | null
  canonical_source_id: string | null
  active_doc_id: string | null
  active_activation_order: number | null
}

export type CleanupAuthorization =
  | { allowed: true; reason: "retired" }
  | { allowed: true; reason: "superseded"; supersededByDocId: string }
  | { allowed: false; reason: "source_missing" | "active" | "no_active_version" | "not_older_than_active" }

export function cleanupAuthorization(row: CleanupAuthorizationRow | undefined): CleanupAuthorization {
  if (!row?.source_id) {
    return { allowed: false, reason: "source_missing" }
  }
  if (row.lifecycle_state === "retired") {
    return { allowed: true, reason: "retired" }
  }
  if (!row.active_doc_id || row.canonical_source_id !== null || row.active_activation_order === null) {
    return { allowed: false, reason: "no_active_version" }
  }
  if (row.active_doc_id === row.doc_id) {
    return { allowed: false, reason: "active" }
  }
  if (row.activation_order !== null && row.activation_order < row.active_activation_order) {
    return { allowed: true, reason: "superseded", supersededByDocId: row.active_doc_id }
  }
  return { allowed: false, reason: "not_older_than_active" }
}
