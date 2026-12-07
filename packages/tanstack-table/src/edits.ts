import {
  type FieldShapes,
  type RecordOf,
  recordValue,
  type TableMetadata,
  updateRecord,
  type UpdateRecordInput,
} from "@tablecore/schema";
import { z } from "zod";

const notAField = z.custom(() => false, "Only a live Field of the Table is edited");

export const updateOf = <F extends FieldShapes = FieldShapes>(
  table: TableMetadata,
  record: RecordOf<F>,
  columnId: string,
  value: unknown,
): UpdateRecordInput<F> => {
  const field = table.fields.find(({ name }) => name === columnId);
  const { values } = z
    .strictObject({
      values: z.strictObject({
        [columnId]: field === undefined ? notAField : recordValue[field.fieldType],
      }),
    })
    .parse({ values: { [columnId]: value } });
  return updateRecord.parse({
    type: "updateRecord",
    recordId: record.id,
    expectedVersion: record.version,
    values,
  }) as UpdateRecordInput<F>;
};
