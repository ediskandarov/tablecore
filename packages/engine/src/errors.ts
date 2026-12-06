export class UnknownIdError extends Error {
  override name = "UnknownIdError";

  constructor(
    readonly kind: "table" | "field" | "record",
    readonly id: number,
    readonly path: readonly PropertyKey[] = [],
  ) {
    super(`Unknown ${kind} id ${id}`);
  }
}
