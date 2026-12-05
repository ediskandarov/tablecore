# Text and Unicode

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

Do we normalize text to NFC, or keep the code points as given? Are lone surrogates, which are not valid UTF-8, rejected?

## Answer

Keep text exactly as given: no NFC or other Unicode normalization. Reject strings with lone surrogates, which the driver would otherwise replace with U+FFFD.
