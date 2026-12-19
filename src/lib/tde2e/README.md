# tde2e: end-to-end encryption of conference calls

Telegram's `tde2e` library (the key chain of a conference call, its emoji verification, and the encryption of its
media and messages), compiled to WebAssembly, and the code that runs it in the app.

| File | What |
| --- | --- |
| `e2eCall.ts` | The facade the app calls. It starts the worker on the first request and attaches `RTCRtpScriptTransform`s to it. |
| `e2eCall.worker.ts` | The worker: one wasm instance, the key and call of one join, and the frame transforms. |
| `e2eCallSession.ts` | The key chain requests of one call on a `tde2e` instance. |
| `mediaFrames.ts` | What stays unencrypted in a frame and the audio level trailer, as tgcalls' `GroupFrameTransformer.cpp` does it. |
| `tde2e.ts` | A typed binding over the wasm exports: bytes in and out, BigInt ids, `Tde2eError` with the library's code. |
| `prebuilt/` | `tde2e.mjs` (Emscripten glue) and `tde2e.wasm`, committed so the web build needs no toolchain; `prebuilt.sha256` lists their hashes. `tde2e.d.mts` is written by hand. |
| `wrapper/tde2e_wasm.cpp` | The C ABI over `tde2e_api` that the module exports (calling convention at its top). |
| `build/` | The build scripts and the one patch to tdlib. |
| `test/` | A Node test of the binding and the requests, and a loopback page that sends encrypted media between two workers. |

The `.wasm` is emitted as an asset and fetched by the worker on its first request, so only when an encrypted call
starts. It is 2.07 MB (about 810 KB gzipped); most of it is OpenSSL 3, whose provider tables keep every algorithm.

## Licences

- tdlib, and with it tde2e: Boost Software License 1.0 (`licenses/LICENSE.tdlib`).
- OpenSSL 3.5.10: Apache License 2.0 (`licenses/LICENSE.openssl`).
- The Emscripten runtime and the libc and libc++ linked in: MIT, and Apache 2.0 with the LLVM exception
  (see `upstream/emscripten/LICENSE` in emsdk).

## Versions

- tdlib `ba53e6aefe05047ca11c476bfad519c5d580e7d5`, with `build/td-tdutils-gperf-optional.patch` (gperf only makes MIME
  tables, which tde2e does not use).
- Emscripten 7.0.5 (emsdk `7f4280111b8477703938110161e480c85229f710`).
- OpenSSL 3.5.10 from vcpkg `27c5bb0a5135fc82649f2634cf0488342fd3b058` (`openssl:wasm32-emscripten`).
- Linked with `-O2 -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=web,worker -sALLOW_MEMORY_GROWTH -sFILESYSTEM=0`.

## Rebuilding

Windows, with Visual Studio 2022 Build Tools (for CMake, Ninja and the native step that generates tdlib's TL sources;
`VS_BUILD_TOOLS` overrides its folder) and Git. The build folder keeps everything the build fetches and makes:

```bat
src\lib\tde2e\build\build-all.bat <build folder>
```

or step by step, each taking the build folder (or `TDE2E_BUILD_DIR`): `00-fetch` (emsdk, tdlib, the patch), `01-generate`,
`02-openssl` (about 15 minutes), `03-build-wasm`, `04-link`. `04-link` writes `prebuilt/` and `prebuilt.sha256`;
given a second argument, it writes to that folder and `<folder>.sha256` instead, to compare. The link is
reproducible: two links of the same libraries give the same bytes.

## Using it

- Blocks and broadcasts that the library takes must be in the form the server returns them in, with the constructor id
  at their start incremented by one. The app passes the server's bytes as they are and sends what the library makes.
- A key is good for one `call_create` only, even a failed one: every join, and every retry, starts with
  `prepareE2eJoin`.
- A block other than the next one fails the call for good, so `applyE2eChainBlocks` skips the blocks the call has and
  stops at a gap; the height it returns tells how far it got.
- Run the Node test with a Vitest config that only includes `src/lib/tde2e/test/*.test.ts` (environment `node`), and the
  loopback test at `/src/lib/tde2e/test/loopback.html` on the dev server (`window.e2eLoopbackResult`).
