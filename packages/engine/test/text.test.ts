import { expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";

test("a text Value written with createRecord reads back", () => {
  const doc = openDocument(":memory:");
  const { result } = doc.apply({
    type: "createTable",
    name: "notes",
    label: "Notes",
    fields: [{ name: "title", label: "Title", fieldType: "text" }],
  });
  const table = doc.table(result.tableId);

  const { result: created } = table.apply({ type: "createRecord", values: { title: "hello" } });

  expect(table.read(created.recordId)).toEqual({ id: created.recordId, title: "hello" });
  doc.close();
});
