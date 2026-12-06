# MIT license

tablecore is published under the MIT license. The engine is a layer that Host applications embed (ADR 0008), so anyone may embed it, including in closed commercial products, and the Host application stays under its own terms. Licensing was one of the reasons every reviewed engine was ruled out (ADR 0001), and a short permissive license removes that obstacle for others. No dependency constrains the choice: Zod and Bun are MIT and SQLite is public domain. Publishing to npm waits for the first release; the packages stay `private` until then.

## Considered Options

- Apache-2.0: permissive as well, with an explicit patent grant, but a longer text and a NOTICE convention that MIT does without.
- Source-available (FSL, BSL): the code is open, but a competing product may not be built on it until it converts to MIT or Apache after a few years; dropped, because the engine is not what the business sells.
- Closed, with a private repository: dropped, because there is nothing to protect in the engine that outweighs being embeddable.
- AGPL with a commercial license: the very terms that ruled out the reviewed engines.
