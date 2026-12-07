import {
  deleteRecord,
  type DeleteRecordInput,
  type FieldShapes,
  type RecordBatchInput,
  type RecordOf,
  recordValue,
  type TableMetadata,
  updateRecord,
  type UpdateRecordInput,
} from "@tablecore/schema";
import { z } from "zod";

import { onlyOnce } from "./rules.ts";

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

type Deletes = readonly [DeleteRecordInput, ...DeleteRecordInput[]];

const selectedRecord = z.object({
  id: deleteRecord.shape.recordId,
  version: deleteRecord.shape.expectedVersion,
});

const selectedRecords = z
  .tuple([selectedRecord], selectedRecord)
  .superRefine(onlyOnce("A Record is deleted once"));

const deleteRecordOf = ({ id, version }: z.output<typeof selectedRecord>): DeleteRecordInput => ({
  type: "deleteRecord",
  recordId: id,
  expectedVersion: version,
});

export const deleteOf = <F extends FieldShapes = FieldShapes>(
  records: readonly [RecordOf<F>, ...RecordOf<F>[]],
): RecordBatchInput<F, Deletes> => {
  const [first, ...rest] = selectedRecords.parse(records);
  return { type: "batch", operations: [deleteRecordOf(first), ...rest.map(deleteRecordOf)] };
};
