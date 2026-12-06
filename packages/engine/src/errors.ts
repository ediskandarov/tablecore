import type { Seq, Touch } from "@tablecore/schema";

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

export class ConflictError extends Error {
  override name = "ConflictError";

  constructor(
    readonly seq: Seq,
    readonly touched: readonly Touch[],
    readonly reason: "undo" | "version",
    readonly path: readonly PropertyKey[] = [],
  ) {
    super(
      reason === "undo"
        ? `Undo conflicts with the later entry ${seq}`
        : `The Record has changed since: its Version is ${seq}`,
    );
  }
}
