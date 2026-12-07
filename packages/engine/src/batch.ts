import { batchOf } from "@tablecore/schema";
import { z, ZodError } from "zod";

import { ConflictError, NameTakenError, UnknownIdError } from "./errors.ts";

const batch = batchOf(z.unknown());

export const hasType = (input: unknown, type: string) =>
  z.object({ type: z.literal(type) }).safeParse(input).success;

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
  if (error instanceof NameTakenError) {
    return new NameTakenError(error.kind, error.taken, [...prefix, ...error.path], error.tableId);
  }
  if (error instanceof ConflictError) {
    return new ConflictError(error.conflict, [...prefix, ...error.path]);
  }
  return error;
};

export const applyOneOrBatch = async <Op, R>(
  input: unknown,
  operation: z.ZodType<Op>,
  apply: (op: Op) => Promise<R>,
): Promise<R | R[]> => {
  if (!hasType(input, "batch")) return apply(operation.parse(input));
  const results: R[] = [];
  for (const [index, op] of batch.parse(input).operations.entries()) {
    try {
      results.push(await apply(operation.parse(op)));
    } catch (error) {
      throw atOperation(index, error);
    }
  }
  return results;
};
