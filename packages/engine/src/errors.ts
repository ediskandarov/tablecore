export class UnknownIdError extends Error {
  override name = "UnknownIdError";

  constructor(
    readonly kind: "table" | "record",
    readonly id: number,
  ) {
    super(`Unknown ${kind} id ${id}`);
  }
}
