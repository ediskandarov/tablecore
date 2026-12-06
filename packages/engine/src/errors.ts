export class UnknownIdError extends Error {
  override name = "UnknownIdError";

  constructor(
    readonly kind: "table" | "field" | "record",
    readonly id: number,
  ) {
    super(`Unknown ${kind} id ${id}`);
  }
}
