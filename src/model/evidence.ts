import { z } from 'zod';

// node_id is what the verifier checks against the graph; ref ("path:line") is for people.
export const EvidenceSchema = z.object({
  type: z.literal('code'),
  node_id: z.string().min(1),
  ref: z.string().regex(/^.+:[1-9]\d*$/, 'ref must look like "path/to/file.ts:42"'),
});

export type Evidence = z.infer<typeof EvidenceSchema>;
