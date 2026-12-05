# Number range and special values

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

SQLite stores 64-bit integers, a JS `number` is exact only within ±2^53. Do we limit numbers to ±2^53, or carry big integers as strings? What happens to `-0`, `NaN` and `Infinity`, which JSON cannot carry?

## Answer

Accept a finite double with |v| ≤ 2^53−1. Every double beyond that is an integer, so this is the integer limit and the range limit at once: `1e20` is rejected. Reject `NaN` and `±Infinity` (SQLite turns `NaN` into `NULL`). `-0` normalizes to `0`. Always stored as `REAL`, so a Column holds one storage class. Big integers as strings are not supported; that would be a separate Field type.
