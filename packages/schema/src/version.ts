import { z } from "zod";

import { seq } from "./ids.ts";

export const version = seq.brand<"Version">();

export type Version = z.output<typeof version>;
