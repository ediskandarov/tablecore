import { z } from "zod";

const earliest = Date.parse("0001-01-01T00:00:00.000Z");

const latest = Date.parse("9999-12-31T23:59:59.999Z");

const isMoment = (text: string) => {
  const parsed = Date.parse(text);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString() === text;
};

export const timestamp = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    "A Timestamp is UTC as YYYY-MM-DDTHH:mm:ss.sssZ",
  )
  .refine(
    (text) => isMoment(text) && !text.startsWith("0000"),
    "A Timestamp is a real moment in years 0001–9999",
  )
  .brand<"Timestamp">();

export type Timestamp = z.output<typeof timestamp>;

export const clockReading = z.int().min(earliest).max(latest);

export const timestampAt = (reading: z.output<typeof clockReading>): Timestamp =>
  timestamp.parse(new Date(reading).toISOString());

export const earliestTimestamp = timestampAt(earliest);

export const documentOptions = z.strictObject({
  clock: z.custom<() => number>((value) => typeof value === "function").default(() => Date.now),
});

export type DocumentOptions = z.input<typeof documentOptions>;

export type Clock = z.output<typeof documentOptions>["clock"];
