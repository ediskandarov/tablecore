# Number range and special values

Status: ready-for-human
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

SQLite stores 64-bit integers, a JS `number` is exact only within ±2^53. Do we limit numbers to ±2^53, or carry big integers as strings? What happens to `-0`, `NaN` and `Infinity`, which JSON cannot carry?
