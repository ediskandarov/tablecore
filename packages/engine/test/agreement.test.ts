import { describe, expect, test } from "bun:test";

import { type Document, openDocument } from "@tablecore/engine";
import {
  type ColumnFieldType,
  columnFieldType,
  createRecordResult,
  deleteRecord,
  engineOperators,
  type FieldType,
  operators,
  querySchemaOf,
  type RecordId,
  recordOperation,
  recordSchemaOf,
  type TableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import {
  acceptedEmail,
  acceptedNumber,
  acceptedUrl,
  nonBoolean,
  nonNumber,
  nonString,
  notADate,
  notAnEmail,
  notATimestamp,
  notAUrl,
  realDay,
  rejectedNumber,
  rejectionOf,
  sequentially,
  textWithLoneSurrogate,
  untyped,
  untypedQuery,
  validName,
  validTimestamp,
  wellFormedText,
} from "./support.ts";

const validValue = {
  text: wellFormedText,
  number: acceptedNumber,
  checkbox: fc.boolean(),
  date: realDay,
  url: acceptedUrl,
  email: acceptedEmail,
} satisfies Record<ColumnFieldType, fc.Arbitrary<unknown>>;

const invalidValue = {
  text: fc.oneof(textWithLoneSurrogate, nonString),
  number: fc.oneof(rejectedNumber, nonNumber),
  checkbox: nonBoolean,
  date: notADate,
  url: notAUrl,
  email: notAnEmail,
} satisfies Record<ColumnFieldType, fc.Arbitrary<unknown>>;

const anyValue = fc.oneof(
  fc.constant(null),
  ...columnFieldType.options.map((type) => validValue[type]),
  ...columnFieldType.options.map((type) => invalidValue[type]),
);

type Field = { name: string; fieldType: ColumnFieldType };

type Origin =
  { kind: "created" } | { kind: "added" } | { kind: "renamed"; from: string } | { kind: "deleted" };

type Planned = Field & { origin: Origin };

const renamedFrom = ({ origin }: Planned) => (origin.kind === "renamed" ? [origin.from] : []);

const createdName = (planned: Planned) => renamedFrom(planned)[0] ?? planned.name;

const plannedFields = fc
  .uniqueArray(
    fc.record({
      name: validName,
      fieldType: fc.constantFrom(...columnFieldType.options),
      kind: fc.constantFrom("created", "added", "renamed", "deleted"),
      from: validName,
    }),
    { selector: ({ name }) => name, maxLength: 8 },
  )
  .map((entries) =>
    entries.map(({ name, fieldType, kind, from }): Planned => ({
      name,
      fieldType,
      origin: kind === "renamed" ? { kind, from } : { kind },
    })),
  )
  .filter((planned) => {
    const names = [...planned.map(({ name }) => name), ...planned.flatMap(renamedFrom)];
    return new Set(names).size === names.length;
  });

const liveFields = (planned: Planned[]): Field[] =>
  planned
    .filter(({ origin }) => origin.kind !== "deleted")
    .map(({ name, fieldType }) => ({ name, fieldType }));

const formerNames = (planned: Planned[]) =>
  planned.flatMap((field) => (field.origin.kind === "deleted" ? [field.name] : renamedFrom(field)));

const unknownName = (planned: Planned[]) => {
  const live = new Set(liveFields(planned).map(({ name }) => name));
  const former = formerNames(planned);
  const fresh = validName.filter((name) => !live.has(name));
  return former.length === 0 ? fresh : fc.oneof(fc.constantFrom(...former), fresh);
};

const buildTable = async (planned: Planned[]) => {
  const doc = await openDocument(":memory:");
  const initial = planned.filter(({ origin }) => origin.kind !== "added");
  const { result } = await doc.apply({
    type: "createTable",
    name: "things",
    label: "Things",
    fields: initial.map((field) => ({
      name: createdName(field),
      label: "Field",
      fieldType: field.fieldType,
    })),
  });
  const table = await doc.table(result.tableId);
  await sequentially(initial, async ({ name, origin }, at) => {
    const fieldId = result.fieldIds[at];
    if (fieldId === undefined) throw new Error("createTable returns an id per Field");
    if (origin.kind === "renamed") await doc.apply({ type: "renameField", fieldId, name });
    if (origin.kind === "deleted") await doc.apply({ type: "deleteField", fieldId });
  });
  for (const { name, fieldType } of planned.filter(({ origin }) => origin.kind === "added")) {
    await doc.apply({ type: "addField", tableId: result.tableId, name, label: "Field", fieldType });
  }
  return { doc, table, tableId: result.tableId };
};

const describedFields = async (doc: Document, tableId: TableId) => {
  const described = (await doc.schema()).tables.find(({ id }) => id === tableId);
  if (described === undefined) throw new Error("the Table is described");
  return described.fields;
};

const byName = (fields: readonly { name: string; fieldType: string }[]) =>
  fields
    .map(({ name, fieldType }) => ({ name, fieldType }))
    .toSorted((a, b) => a.name.localeCompare(b.name));

const validRecordId = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });

const notARecordId = fc.oneof(
  fc.constantFrom(0, -0, 1.5, NaN, Infinity, -Infinity, 2 ** 53, "1", null, true, 1n),
  fc.integer({ max: 0 }),
  fc.double({ noNaN: true }).filter((value) => !Number.isInteger(value)),
);

type RecordCandidate = { record: Record<string, unknown>; valid: boolean; why: string };

const candidateOf = (planned: Planned[]): fc.Arbitrary<RecordCandidate> => {
  const fields = liveFields(planned);
  const valid = fc
    .tuple(
      validRecordId,
      validRecordId,
      validTimestamp,
      validTimestamp,
      fc.record(
        Object.fromEntries(
          fields.map(({ name, fieldType }) => [
            name,
            fc.oneof(fc.constant(null), validValue[fieldType]),
          ]),
        ),
      ),
    )
    .map(([id, version, created_at, updated_at, values]): Record<string, unknown> => ({
      id,
      version,
      created_at,
      updated_at,
      ...values,
    }));
  const defects: fc.Arbitrary<RecordCandidate>[] = [
    valid.map((record) => ({ record, valid: true, why: "valid" })),
    valid.map(({ id: _, ...record }) => ({ record, valid: false, why: "no id" })),
    fc
      .tuple(valid, notARecordId)
      .map(([record, id]) => ({ record: { ...record, id }, valid: false, why: "bad id" })),
    valid.map(({ version: _, ...record }) => ({ record, valid: false, why: "no version" })),
    fc.tuple(valid, notARecordId).map(([record, version]) => ({
      record: { ...record, version },
      valid: false,
      why: "bad version",
    })),
    ...(["created_at", "updated_at"] as const).flatMap((time) => [
      valid.map(({ [time]: _, ...record }) => ({ record, valid: false, why: `no ${time}` })),
      fc.tuple(valid, notATimestamp).map(([record, value]) => ({
        record: { ...record, [time]: value },
        valid: false,
        why: `bad ${time}`,
      })),
    ]),
    fc.tuple(valid, unknownName(planned), anyValue).map(([record, name, value]) => ({
      record: { ...record, [name]: value },
      valid: false,
      why: "unknown Field Name",
    })),
  ];
  if (fields.length > 0) {
    const field = fc.constantFrom(...fields);
    defects.push(
      fc.tuple(valid, field).map(([record, { name }]) => {
        const { [name]: _, ...rest } = record;
        return { record: rest, valid: false, why: "missing Field" };
      }),
      fc.tuple(valid, field).chain(([record, { name, fieldType }]) =>
        invalidValue[fieldType].map((value) => ({
          record: { ...record, [name]: value },
          valid: false,
          why: `invalid ${fieldType} Value`,
        })),
      ),
    );
  }
  return fc.oneof(...defects);
};

const accepts = (schema: { safeParse(input: unknown): { success: boolean } }, input: unknown) =>
  schema.safeParse(input).success;

describe("client and engine agree", () => {
  test("recordSchemaOf on schema() Fields and table.recordSchema() accept and reject the same Records", async () => {
    await fc.assert(
      fc.asyncProperty(
        plannedFields.chain((planned) =>
          fc.tuple(fc.constant(planned), fc.array(candidateOf(planned), { maxLength: 20 })),
        ),
        async ([planned, candidates]) => {
          const { doc, table, tableId } = await buildTable(planned);
          try {
            const fields = await describedFields(doc, tableId);
            expect(byName(fields)).toEqual(byName(liveFields(planned)));
            const client = recordSchemaOf(fields);
            const engine = await table.recordSchema();

            for (const { record, valid, why } of candidates) {
              expect({ why, client: accepts(client, record) }).toEqual({ why, client: valid });
              expect({ why, engine: accepts(engine, record) }).toEqual({ why, engine: valid });
            }
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("every Record the engine accepts through apply reads back passing the client's schema", async () => {
    type Write = { values: Record<string, unknown>; valid: boolean };

    const writeOf = (planned: Planned[]): fc.Arbitrary<Write> => {
      const perField = liveFields(planned).map(({ name, fieldType }) =>
        fc.oneof(
          fc.constant([]),
          fc
            .oneof(fc.constant(null), validValue[fieldType])
            .map((value) => [{ name, value, ok: true }]),
          invalidValue[fieldType].map((value) => [{ name, value, ok: false }]),
        ),
      );
      const unknown = fc.array(
        fc
          .tuple(unknownName(planned), anyValue)
          .map(([name, value]) => ({ name, value, ok: false })),
        { maxLength: 1 },
      );
      return fc.tuple(unknown, ...perField).map(([extra, ...entries]) => {
        const all = [...entries.flat(), ...extra];
        return {
          values: Object.fromEntries(all.map(({ name, value }) => [name, value])),
          valid: all.every(({ ok }) => ok),
        };
      });
    };

    await fc.assert(
      fc.asyncProperty(
        plannedFields.chain((planned) =>
          fc.tuple(fc.constant(planned), fc.array(writeOf(planned), { maxLength: 10 })),
        ),
        async ([planned, writes]) => {
          const { doc, table, tableId } = await buildTable(planned);
          try {
            const created = z.object({ result: createRecordResult });
            let last: RecordId | undefined;

            for (const { values, valid } of writes) {
              const op =
                last === undefined
                  ? { type: "createRecord", values }
                  : {
                      type: "updateRecord",
                      recordId: last,
                      expectedVersion: (await table.read(last)).version,
                      values,
                    };
              let applied: unknown;
              try {
                applied = await untyped(table).apply(op);
              } catch (error) {
                expect(error).toBeInstanceOf(ZodError);
              }
              expect({ values, accepted: applied !== undefined }).toEqual({
                values,
                accepted: valid,
              });
              if (last === undefined && applied !== undefined) {
                last = created.parse(applied).result.recordId;
              }

              if (last !== undefined) {
                const read = await table.read(last);
                expect(
                  recordSchemaOf(await describedFields(doc, tableId)).safeParse(read).error,
                ).toBeUndefined();
              }
            }
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });
});

const linkName = "linked";

const plannedWithLink = plannedFields.filter(
  (planned) =>
    ![...planned.map(({ name }) => name), ...planned.flatMap(renamedFrom)].includes(linkName),
);

const operatorNames = [
  ...new Set([
    ...Object.values(operators).flatMap((ops) => Object.keys(ops)),
    ...Object.values(engineOperators).flatMap((ops) => Object.keys(ops)),
  ]),
];

const engineNames = ["id", "created_at", "updated_at", "version"];

const queryValue = fc.oneof(
  anyValue,
  fc.integer({ min: 1, max: 5 }),
  fc.array(fc.integer({ min: 0, max: 5 }), { maxLength: 3 }),
  validTimestamp,
  fc.constantFrom("", "a", undefined),
);

const textOperand = { eq: wellFormedText, contains: wellFormedText };

const operandOf: Record<FieldType, Record<string, fc.Arbitrary<unknown>>> = {
  text: textOperand,
  url: textOperand,
  email: textOperand,
  number: Object.fromEntries(Object.keys(operators.number).map((op) => [op, acceptedNumber])),
  date: Object.fromEntries(Object.keys(operators.date).map((op) => [op, realDay])),
  checkbox: { eq: fc.boolean() },
  link: { includes: fc.integer({ min: 1, max: 5 }) },
};

const columnOperands: Record<string, Record<string, fc.Arbitrary<unknown>>> = {
  id: { in: fc.array(fc.integer({ min: 1, max: 5 }), { maxLength: 3 }) },
  created_at: Object.fromEntries(Object.keys(operators.date).map((op) => [op, validTimestamp])),
  updated_at: Object.fromEntries(Object.keys(operators.date).map((op) => [op, validTimestamp])),
};

const rarely = <T>(defect: fc.Arbitrary<T>) =>
  fc.oneof({ arbitrary: fc.constant({}), weight: 8 }, { arbitrary: defect, weight: 1 });

const candidateQueryOf = (planned: Planned[]) => {
  const live: { name: string; fieldType: FieldType }[] = [
    ...liveFields(planned),
    { name: linkName, fieldType: "link" },
  ];
  const operands = [
    ...live.map(({ name, fieldType }) => ({
      name,
      ops: operandOf[fieldType],
      all: operators[fieldType],
    })),
    ...Object.entries(columnOperands).map(([name, ops]) => ({ name, ops, all: ops })),
  ];
  const names = fc.oneof(
    fc.constantFrom(...live.map(({ name }) => name), ...engineNames),
    unknownName(planned),
  );
  const fitting = fc.constantFrom(...operands).chain(({ name, ops, all }) =>
    fc.constantFrom(...Object.keys(all)).chain((op) => {
      const operand = ops[op];
      return (operand === undefined ? fc.constant({}) : operand.map((value) => ({ value }))).map(
        (value) => ({ field: name, op, ...value }),
      );
    }),
  );
  const loose = fc
    .tuple(
      names,
      fc.constantFrom(...operatorNames, "like"),
      fc.option(queryValue, { nil: undefined, freq: 4 }),
    )
    .map(([field, op, value]) => ({ field, op, ...(value === undefined ? {} : { value }) }));
  const condition = fc
    .tuple(
      fc.oneof({ arbitrary: fitting, weight: 8 }, { arbitrary: loose, weight: 1 }),
      rarely(fc.constant({ not: true })),
    )
    .map(([condition, extra]) => ({ ...condition, ...extra }));
  const sortable = fc.constantFrom(
    ...live.filter(({ fieldType }) => fieldType !== "link").map(({ name }) => name),
    "id",
    "created_at",
    "updated_at",
  );
  const sortKey = fc
    .tuple(
      fc.oneof({ arbitrary: sortable, weight: 8 }, { arbitrary: names, weight: 1 }),
      fc.option(fc.boolean(), { nil: undefined }),
      rarely(fc.constant({ desc: "yes" })),
    )
    .map(([field, desc, defect]) => ({
      field,
      ...(desc === undefined ? {} : { desc }),
      ...defect,
    }));
  const page = fc.record({
    index: fc.oneof({ arbitrary: fc.nat({ max: 3 }), weight: 8 }, fc.constantFrom(-1, 0.5, "0")),
    size: fc.oneof(
      { arbitrary: fc.integer({ min: 1, max: 500 }), weight: 8 },
      fc.constantFrom(0, 501, 1.5),
    ),
  });
  return fc
    .tuple(
      fc.array(condition, { maxLength: 3 }),
      fc.array(sortKey, { maxLength: 2 }),
      page,
      rarely(fc.constant({ page: undefined })),
      rarely(fc.constantFrom({ expectedRevision: -1 }, { expectedRevision: "1" }, { limit: 1 })),
    )
    .map(([filter, sort, page, missing, extra]) => ({ filter, sort, page, ...missing, ...extra }));
};

const issuesOf = (error: unknown) =>
  error instanceof ZodError ? error.issues.map(({ path, code }) => ({ path, code })) : error;

describe("client and engine agree on Queries", () => {
  test("querySchemaOf on schema() Fields and table.query accept and reject the same Queries", async () => {
    const seen = { accepted: 0, rejected: 0 };
    await fc.assert(
      fc.asyncProperty(
        plannedWithLink.chain((planned) =>
          fc.tuple(fc.constant(planned), fc.array(candidateQueryOf(planned), { maxLength: 10 })),
        ),
        async ([planned, candidates]) => {
          const { doc, table, tableId } = await buildTable(planned);
          try {
            await doc.apply({
              type: "addField",
              tableId,
              name: linkName,
              label: "Linked",
              fieldType: "link",
              targetTableId: tableId,
            });
            const client = querySchemaOf(await describedFields(doc, tableId));
            const engine = untypedQuery(table);
            for (const candidate of candidates) {
              const checked = client.safeParse(candidate);
              if (checked.success) {
                seen.accepted += 1;
                await engine.query(candidate);
              } else {
                seen.rejected += 1;
                const error = await rejectionOf(() => engine.query(candidate));
                expect({ candidate, engine: issuesOf(error) }).toEqual({
                  candidate,
                  engine: issuesOf(checked.error),
                });
              }
            }
          } finally {
            await doc.close();
          }
        },
      ),
    );
    expect(seen.accepted).toBeGreaterThan(0);
    expect(seen.rejected).toBeGreaterThan(0);
  });
});

const deleteCandidate = fc
  .record(
    {
      recordId: fc.oneof(
        { arbitrary: fc.integer({ min: 1, max: 4 }), weight: 6 },
        fc.constantFrom(0, -1, 1.5, "1", null, 2 ** 53),
      ),
      expectedVersion: fc.oneof(
        { arbitrary: fc.integer({ min: 1, max: 4 }), weight: 6 },
        fc.constantFrom(0, -1, 2.5, "2", null),
      ),
    },
    { requiredKeys: [] },
  )
  .chain((op) =>
    rarely(fc.constantFrom({ values: {} }, { cascade: true }, { tableId: 1 })).map((extra) => ({
      type: "deleteRecord",
      ...op,
      ...extra,
    })),
  );

describe("client and engine agree on deleteRecord", () => {
  test("deleteRecord from @tablecore/schema and table.apply accept and reject the same Operations", async () => {
    const seen = { accepted: 0, rejected: 0 };
    await fc.assert(
      fc.asyncProperty(
        fc.array(deleteCandidate, { minLength: 1, maxLength: 6 }),
        async (candidates) => {
          const doc = await openDocument(":memory:");
          try {
            const { result } = await doc.apply({
              type: "createTable",
              name: "things",
              label: "Things",
              fields: [{ name: "title", label: "Title", fieldType: "text" }],
            });
            const table = await doc.table(result.tableId);
            for (const title of ["a", "b", "c"]) {
              await table.apply({ type: "createRecord", values: { title } });
            }
            for (const candidate of candidates) {
              const checked = deleteRecord.safeParse(candidate);
              expect(recordOperation.safeParse(candidate).success).toBe(checked.success);
              const error = await untyped(table)
                .apply(candidate)
                .then(
                  () => undefined,
                  (rejected: unknown) => rejected,
                );
              if (checked.success) {
                seen.accepted += 1;
                expect({ candidate, zod: error instanceof ZodError }).toEqual({
                  candidate,
                  zod: false,
                });
              } else {
                seen.rejected += 1;
                expect({ candidate, engine: issuesOf(error) }).toEqual({
                  candidate,
                  engine: issuesOf(checked.error),
                });
              }
            }
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
    expect(seen.accepted).toBeGreaterThan(0);
    expect(seen.rejected).toBeGreaterThan(0);
  });
});
