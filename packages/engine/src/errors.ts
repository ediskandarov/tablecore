import type { RecordId, Revision, Seq, Touch } from "@tablecore/schema";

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

export type Conflict =
  | { reason: "revision"; revision: Revision }
  | { reason: "version"; recordId: RecordId; version: Seq }
  | { reason: "undo"; seq: Seq; touched: readonly Touch[] };

const messageOf = (conflict: Conflict) => {
  switch (conflict.reason) {
    case "revision":
      return `The schema is at Revision ${conflict.revision}`;
    case "version":
      return `Record ${conflict.recordId} is at Version ${conflict.version}`;
    case "undo":
      return `Undo conflicts with the later entry ${conflict.seq}`;
  }
};

export class ConflictError extends Error {
  override name = "ConflictError";

  constructor(
    readonly conflict: Conflict,
    readonly path: readonly PropertyKey[] = [],
  ) {
    super(messageOf(conflict));
  }
}
