import { z } from "zod";

import { columnFieldType } from "./fieldValue.ts";
import { fieldId, tableId } from "./ids.ts";
import { label, name } from "./names.ts";
import { revision } from "./revision.ts";

export const fieldMetadata = z.discriminatedUnion("fieldType", [
  z.strictObject({ id: fieldId, name, label, fieldType: columnFieldType }),
  z.strictObject({
    id: fieldId,
    name,
    label,
    fieldType: z.literal("link"),
    targetTableId: tableId,
  }),
]);

export type FieldMetadata = z.output<typeof fieldMetadata>;

export const tableMetadata = z.strictObject({
  id: tableId,
  name,
  label,
  fields: z.array(fieldMetadata),
});

export type TableMetadata = z.output<typeof tableMetadata>;

export const documentSchema = z.strictObject({
  revision,
  tables: z.array(tableMetadata),
});

export type DocumentSchema = z.output<typeof documentSchema>;
