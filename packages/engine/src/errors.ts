import { type Conflict, conflict, type Name, type TableId } from "@tablecore/schema";

export class UnknownIdError extends Error {
  override name = "UnknownIdError";

  constructor(
    readonly kind: "table" | "field" | "record" | "seq",
    readonly id: number,
    readonly path: readonly PropertyKey[] = [],
  ) {
    super(`Unknown ${kind} id ${id}`);
  }
}

const owners = { table: "Table", field: "Field of the Table" } as const;

export class NameTakenError extends Error {
  override name = "NameTakenError";

  readonly taken: Name;

  constructor(
    readonly kind: "table" | "field",
    name: Name,
    readonly path: readonly PropertyKey[] = [],
    readonly tableId?: TableId,
  ) {
    super(`This Name is already used by another ${owners[kind]}`);
    this.taken = name;
  }
}

const messageOf = (refused: Conflict) => {
  switch (refused.reason) {
    case "revision":
      return `The schema is at Revision ${refused.revision}`;
    case "version":
      return `Record ${refused.recordId} is at Version ${refused.version}`;
    case "undo":
      return `Undo conflicts with the later entry ${refused.seq}`;
    case "linked":
      return `Links of other Records point at Record ${refused.recordId}`;
  }
};

export class ConflictError extends Error {
  override name = "ConflictError";

  readonly conflict: Conflict;

  constructor(
    refused: Conflict,
    readonly path: readonly PropertyKey[] = [],
  ) {
    const parsed = conflict.parse(refused);
    super(messageOf(parsed));
    this.conflict = parsed;
  }
}

const describeReading = (reading: unknown) =>
  typeof reading === "number" ? String(reading) : `a ${typeof reading}`;

export class ClockError extends Error {
  override name = "ClockError";

  constructor(readonly reading: unknown) {
    super(`The clock read ${describeReading(reading)}, not milliseconds in years 0001–9999`);
  }
}

export class ClosedError extends Error {
  override name = "ClosedError";

  constructor() {
    super("The Document is closed");
  }
}
