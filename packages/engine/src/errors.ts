import { type Conflict, conflict } from "@tablecore/schema";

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

const messageOf = (refused: Conflict) => {
  switch (refused.reason) {
    case "revision":
      return `The schema is at Revision ${refused.revision}`;
    case "version":
      return `Record ${refused.recordId} is at Version ${refused.version}`;
    case "undo":
      return `Undo conflicts with the later entry ${refused.seq}`;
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
