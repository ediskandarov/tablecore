import { z } from "zod";

export const revision = z.int().nonnegative().brand<"Revision">();

export type Revision = z.output<typeof revision>;
