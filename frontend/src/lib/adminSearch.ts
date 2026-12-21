import { z } from "zod"

export const adminSearchSchema = z.object({
  tab: z.enum(["users", "tasks"]).optional(),
  q: z.string().trim().max(100).optional(),
  status: z.enum(["all", "active", "disabled"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  view: z.enum(["dead_letters", "failed", "active"]).optional(),
  op: z.enum(["all", "ingest", "cleanup"]).optional(),
})

export type AdminSearch = z.infer<typeof adminSearchSchema>
