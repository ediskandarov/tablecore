import { z } from "zod";

import { recordId, seq } from "./ids.ts";
import { revision } from "./revision.ts";
import { touch } from "./touches.ts";
import { version } from "./version.ts";

export const conflict = z.discriminatedUnion("reason", [
  z.strictObject({ reason: z.literal("revision"), revision }),
  z.strictObject({ reason: z.literal("version"), recordId, version }),
  z.strictObject({ reason: z.literal("undo"), seq, touched: z.array(touch).readonly() }),
  z.strictObject({ reason: z.literal("linked"), recordId, touched: z.array(touch).readonly() }),
]);

export type Conflict = z.output<typeof conflict>;
