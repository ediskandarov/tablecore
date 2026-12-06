import { revision, seq, timestamp, touch } from "@tablecore/schema";
import { z } from "zod";

import { action } from "./actions.ts";
import { sql } from "./sqlite.ts";

const json = <S extends z.ZodType>(schema: S) =>
  z
    .string()
    .transform((text): unknown => JSON.parse(text))
    .pipe(schema);

export const entry = z.object({
  seq,
  undoes: seq.nullable(),
  revision,
  at: timestamp,
  inverse: json(z.array(action)),
  touches: json(z.array(touch)),
});

export type Entry = z.output<typeof entry>;

export const entryColumns = sql`seq, undoes, revision, at, inverse, touches`;
