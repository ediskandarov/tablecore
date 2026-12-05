# Empty vs absent Values

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

Is `''` the same Value as `null` for text? Is a whitespace-only string kept, trimmed, or treated as empty? Is an unchecked checkbox `false` or `null`?

## Answer

`null` means the Field has no Value, for every Field type; `write(f, null)` clears the Value.

- text: `''` is a Value of its own, distinct from `null`. Whitespace-only strings are kept as given.
- checkbox: three states, `true`, `false` and `null`. A newly added checkbox Field has no Value in existing Records, not `false`.
