import { ZodError } from "zod";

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

export const atPath = (prefix: readonly PropertyKey[], error: unknown) => {
  if (error instanceof ZodError) {
    return new ZodError(
      error.issues.map((issue) => ({ ...issue, path: [...prefix, ...issue.path] })),
    );
  }
  if (error instanceof UnknownIdError) {
    return new UnknownIdError(error.kind, error.id, [...prefix, ...error.path]);
  }
  return error;
};

export const eachAt = <T, R>(operations: readonly T[], run: (op: T) => R) =>
  operations.map((op, index) => {
    try {
      return run(op);
    } catch (error) {
      throw atPath(["operations", index], error);
    }
  });
