import { batchOf } from "@tablecore/schema";
import { z, ZodError } from "zod";

import { UnknownIdError } from "./errors.ts";

const batch = batchOf(z.unknown());

const isBatch = (input: unknown) => z.object({ type: z.literal("batch") }).safeParse(input).success;

const atOperation = (index: number, error: unknown) => {
  const prefix = ["operations", index];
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

export const applyOneOrBatch = <Op, R>(
  input: unknown,
  operation: z.ZodType<Op>,
  apply: (op: Op) => R,
): R | R[] => {
  if (!isBatch(input)) return apply(operation.parse(input));
  return batch.parse(input).operations.map((op, index) => {
    try {
      return apply(operation.parse(op));
    } catch (error) {
      throw atOperation(index, error);
    }
  });
};
