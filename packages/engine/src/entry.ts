import { revision, seq, touch } from "@tablecore/schema";
import { z } from "zod";

import { action } from "./actions.ts";

const json = <S extends z.ZodType>(schema: S) =>
  z
    .string()
    .transform((text): unknown => JSON.parse(text))
    .pipe(schema);

export const entry = z.object({
  seq,
  undoes: seq.nullable(),
  revision,
  inverse: json(z.array(action)),
  touches: json(z.array(touch)),
});

export type Entry = z.output<typeof entry>;

export const entryColumns = Object.keys(entry.shape).join(", ");
