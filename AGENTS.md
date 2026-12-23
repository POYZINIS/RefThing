# AGENTS.md — RefThing

A high-performance web-based reference board: thousands of images on a
WebGL canvas at 60fps. Rust/axum backend, React/PixiJS frontend, Node
sidecar (stub until Phase 11). See `RefThing_Project_Plan.txt` for the
product spec and `docs/architecture.md` for the module map.

## Commands

| Task | Command |
|:-----|:--------|
| **Start the desktop app** (double-click; rebuilds first if sources changed) | `RefThing.bat` |
| **Start the Tauri dev window** (double-click; hot reload, repo `data/` — or the folder `REFTHING_DATA_DIR` names, to try the window on throwaway data; `REFTHING_PORT` + `REFTHING_DEV_URL` then let it run beside the working one, and `REFTHING_DEV_WINDOW=x,y,width,height` opens it there in the background, without taking focus — use it whenever a test opens the window; see `src-tauri/src/main.rs`) | `RefThing Dev.bat` |
| Run frontend dev server | `npm run dev` |
| Run desktop app (Tauri window) | `npm run dev:app` |
| Build desktop app (installer; builds and bundles the plugin host first where the C++ toolchain is installed) | `npm run build:app` |
| Build the plugin (VST) host alone (needs MSVC C++ tools + CMake + Ninja; first run downloads JUCE; fine while RefThing is running — restart it to use the new host) | `npm run build:vst` |
| **Release** (GitHub Actions builds, signs and publishes; installed apps update from it) | bump `src-tauri/tauri.conf.json` version, `git tag vX.Y.Z && git push origin vX.Y.Z` — see `docs/releasing.md` |
| Frontend unit tests (transform math, commands, history, filters) | `npm test` |
| Browser gesture tests (boots its own isolated stack on 7191/5191 with a temp data dir; set `BASE_URL` to target a running one) | `npm run test:e2e` |
| Chrome screenshots for design review (throwaway stack only; see header) | `node frontend/e2e/shots.mjs` |
| Lint frontend (Biome) | `npm run lint` |
| Format frontend (Biome) | `npm run fmt` |
| Backend tests | `cargo test --manifest-path backend/Cargo.toml --workspace` |
| Backend lint | `cargo clippy --manifest-path backend/Cargo.toml --workspace --all-targets -- -D warnings` |
| Backend format | `cargo fmt --all --manifest-path backend/Cargo.toml` |
| Backend format check | `cargo fmt --all --manifest-path backend/Cargo.toml -- --check` |

## Repo layout

```
backend/            Rust workspace
  crates/
    refthing-core/  domain types + business logic (no I/O)
    refthing-server/ axum HTTP/WS server + SQLite persistence
  migrations/       SQL migrations — embedded, run at startup (Phase 1)
frontend/           React + PixiJS app (Vite)
  src/canvas/       PixiJS engine — imperative, owns the canvas
  src/canvas/nodes/ unified node model (BoardNode), kind registry, texture
                    sources (pyramid/GIF/note), sprite renderer; notes paint on
                    the canvas via pretext (noteText.ts) in the same z order
                    as images. NodeInteractionController is the ONE pointer
                    state machine; canvas/transform.ts is the pure gesture math
  src/canvas/model/ 3D model worker: three.js on an OffscreenCanvas renders
                    model items to bitmaps (never in the main bundle)
  src/color/        colour: harmonies, palette sampling, the blob-less
                    palette / colorwheel items (pure, unit-tested)
  src/media/        YouTube links, clips and the nocookie embed (pure)
  src/pdf/          PDF.js (lazy): one shared worker, page rendering on
                    the main thread, page maths (pages.ts — pure)
  src/fonts/        fonts the user adds for notes: reading the file (sfnt.ts,
                    pure), the list and loading (library.ts), which weights
                    a font can draw (weights.ts)
  src/draw/         drawn lines: the `stroke` item, smoothing, joints,
                    joining to nodes (strokes.ts — pure) + the tool state
  src/vst/          plugins: the blob-less `vst` item, ports and cable rules
                    (items.ts — pure, unit-tested), the board's plugin
                    gestures and menus (useVst.ts), the plugin's own editor
                    in its node — pictures of it (frames.ts) and its place
                    there (live.ts, overlap.ts), where the host shows the
                    real window while the pointer is on it
  src/components/   UI chrome only (toolbar, panels, dialogs)
  src/state/        zustand stores; history.ts = command/undo engine
                    (prepareCommand + applyBoardOps — applyOps delegates to it);
                    commands.ts = pure board commands (group, duplicate, ...)
  src/api/          HTTP + WebSocket client; batchQueue.ts = the ONE write
                    path (one REST batch in flight); ws.ts is receive-only
frontend/tests/     node:test unit suites + gesture-paths.mjs (canonical
                    motion primitives from the testing conventions)
frontend/e2e/       Playwright browser suites (isolated seeded boards)
sidecar/            Node service for Node-only rendering (stub until Phase 11)
vst-host/           C++ / JUCE helper program that loads VST3 plugins and
                    plays them (optional; its own CMake build, not part of
                    the Rust workspace). See `vst-host/README.md`
src-tauri/          Tauri desktop app (standalone crate, NOT in the backend
                    workspace) — embeds refthing-server in-process; the webview
                    loads the app over HTTP from the embedded server itself
docs/               architecture, prerequisites, ADRs, onboarding guides
data/               local state (SQLite DB, uploads) — NEVER commit
```

## Invariants

- **React owns UI chrome only and NEVER renders the canvas.** PixiJS
  mounts once into `#canvas-host` and is updated imperatively.
- Ports: backend API **7171**, Vite dev server **5173**, sidecar **7272**.
- **The server answers only local pages** (`refthing-server/src/local_only.rs`:
  foreign `Origin` or `Host` → 403, no CORS). Never add a CORS layer; files a
  browser could run as a page are served sandboxed. See `SECURITY.md`.
- `data/` holds local state (SQLite database, uploaded files). It is
  gitignored and must **never be committed**.
- The root **`.cargo/config.toml` is machine-local (gitignored) and
  required for linking on this box** — Rust links through the shim in
  `backend/target/`, set up when the box had no MSVC toolchain (the Build
  Tools are installed now, and build only `vst-host/`). Do not commit it,
  and note that `cargo clean` deletes the shim. See
  `docs/prerequisites.md` → "No-MSVC machines".
- Input is data: every press / double-click / key / drag modifier resolves
  through `canvas/bindings.ts` (defaults + optional `<data_dir>/bindings.toml`,
  served at `GET /api/settings/bindings`). Never hard-code a button or key.
- Items and notes share ONE `z_index` space (the canvas interleaves them).
  Item `metadata` updates are JSON merge patches — send only changed keys.
- **Plugins run only in the host process** (`vst-host/`), never in the
  server or the app. A plugin is named by the `uid` the host's own scan gave
  it: board data never supplies a file path to load, and nothing under
  `/api/vst` takes one. The host is optional — without it the app runs and
  plugin cards say so (`services/vst.rs`, `SECURITY.md`). A plugin's
  interface is always drawn by the plugin, in the host: the app paints the
  host's pictures of it into the node, or has the host lay its window over
  the node (`docs/architecture.md`) — it never draws a plugin's UI itself,
  and a dropped `.vst3` is matched by file name, never read or ingested.
- Browser tests must create their own boards; never clean up by deleting
  content on a board the test didn't create.
- SQLite migrations live in **`backend/migrations/`** and run **embedded
  at startup** (`sqlx::migrate!()`), forward-only. See
  `docs/data-model.md` for the schema and its invariants (no `CHECK` on
  `items.type`, SHA-256 blob hashes, zip export as the only backup path).

## CI

GitHub Actions (`.github/workflows/ci.yml`) runs on push/PR to `main`:

- `rust` job on ubuntu + windows: `cargo fmt --check`, `clippy -D warnings`,
  `cargo test`, all against `backend/Cargo.toml`.
- `frontend` job on ubuntu: `npm ci`, `npx biome ci .`, typecheck, build.

From **Phase 1** the Rust job sets **`SQLX_OFFLINE=true`** — sqlx
compile-time checked queries build against the committed offline cache
(`backend/.sqlx/`), so CI needs no live database. After changing any
`query!`/`query_as!` call, regenerate the cache:

```sh
cd backend && SQLX_OFFLINE=false DATABASE_URL=sqlite:./data/dev.db cargo sqlx prepare --workspace
```

(requires `sqlx-cli` 0.8.x and a migrated throwaway `backend/data/dev.db`;
both gitignored). Commit the updated `backend/.sqlx/` with the change.
