import {
  deleteRecord,
  type DeleteRecordInput,
  type FieldShapes,
  type RecordBatchInput,
  type RecordId,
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

type Deletes = readonly [DeleteRecordInput, ...DeleteRecordInput[]];

const selected = z.object({
  id: deleteRecord.shape.recordId,
  version: deleteRecord.shape.expectedVersion,
});

const listedOnce = (records: readonly { id: RecordId }[], ctx: z.RefinementCtx) => {
  const seen = new Set<RecordId>();
  for (const [index, { id }] of records.entries()) {
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "id"],
        message: "A Record is deleted once",
        input: id,
      });
    }
    seen.add(id);
  }
};

const selection = z.tuple([selected], selected).superRefine(listedOnce);

const deleteRecordOf = ({ id, version }: z.output<typeof selected>): DeleteRecordInput => ({
  type: "deleteRecord",
  recordId: id,
  expectedVersion: version,
});

export const deleteOf = <F extends FieldShapes = FieldShapes>(
  records: readonly [RecordOf<F>, ...RecordOf<F>[]],
): RecordBatchInput<F, Deletes> => {
  const [first, ...rest] = selection.parse(records);
  return { type: "batch", operations: [deleteRecordOf(first), ...rest.map(deleteRecordOf)] };
};
