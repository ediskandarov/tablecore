import { z } from "zod";

import { fieldId, recordId, tableId } from "./ids.ts";
import { name } from "./names.ts";

export const touch = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("table"), tableId }),
  z.strictObject({ kind: z.literal("field"), tableId, fieldId }),
  z.strictObject({ kind: z.literal("record"), tableId, recordId }),
  z.strictObject({ kind: z.literal("value"), tableId, recordId, fieldId }),
  z.strictObject({ kind: z.literal("tableName"), name }),
  z.strictObject({ kind: z.literal("fieldName"), tableId, name }),
]);

export type Touch = z.output<typeof touch>;
