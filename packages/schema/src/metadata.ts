import { z } from "zod";

import { fieldType } from "./fieldValue.ts";
import { fieldId, tableId } from "./ids.ts";
import { label, name } from "./names.ts";
import { revision } from "./revision.ts";

export const fieldMetadata = z.strictObject({ id: fieldId, name, label, fieldType });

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
