# Architecture

## Module map

```
RefThing/
├── backend/                  # Rust workspace
│   ├── crates/
│   │   ├── refthing-core/    # domain types, board model, business logic (no I/O)
│   │   └── refthing-server/  # axum HTTP + WebSocket server, SQLite persistence
│   └── Cargo.toml
├── frontend/                 # React + PixiJS app (Vite)
│   └── src/
│       ├── main.tsx          # entry; mounts React shell
│       ├── canvas/           # PixiJS engine: mounts once into #canvas-host, imperative
│       ├── components/       # UI chrome only (floating toolbars, popovers, sheets)
│       ├── ui/               # chrome primitives: icons, popover, motion, appearance
│       ├── shell/            # desktop (Tauri) window bridge — inert in a browser
│       ├── state/            # zustand stores
│       ├── color/            # palette / colour wheel items, harmonies, sampling
│       ├── media/            # YouTube links, clips and the embed's address (pure)
│       ├── pdf/              # PDF.js: the shared worker, page rendering, page maths
│       ├── draw/             # drawn lines: strokes, joints, joining to nodes (pure) + the tool's state
│       ├── vst/              # plugin items: ports, cable rules, board gestures, editors in their nodes
│       └── api/              # HTTP + WebSocket client for the backend
├── sidecar/                  # Node service for Node-only rendering (stub until Phase 11)
├── vst-host/                 # C++ / JUCE helper program: loads VST3 plugins, plays them
└── docs/
```

- **refthing-core** — pure domain logic, no framework or database imports.
  Everything testable lives here.
- **refthing-server** — thin shell: HTTP/WebSocket transport, SQLite via
  sqlx, wiring core logic to the outside world.
- **frontend/src/canvas** — the PixiJS engine. Owns the canvas and all
  board rendering; updated imperatively, not through React.

## Frontend board pipeline

```
pointer ─► NodeInteractionController (canvas presses: select, drag, box select)
        └► SelectionOverlay (DOM shell over the selection: zones, gestures)
                 │ pointer samples
                 ▼
           canvas/transform.ts  (pure gesture math: move, resize, rotate,
                 │               flip, aspect reset — unit-tested)
                 ▼ NodeChange[]
App.commitBoardOps ─► state/history.ts prepareCommand (inverse ops, no-ops
                 │    dropped; one entry per gesture) ─► undo stack
                 ▼
           optimistic applyOps  +  api/batchQueue.ts (ONE REST batch in
                                   flight, each with the current base_seq)
WebSocket (api/ws.ts) is receive-only: other clients' diffs and job events.
```

- **Every node kind is a canvas sprite.** Images, GIFs and notes share one
  scene graph and one paint order (`z_index` is a single space across items
  and notes; ties break by kind then id). Notes paint through
  `NoteTextureSource` from a `@chenglou/pretext` layout; only the note being
  edited swaps to a DOM textarea (`NoteEditor`) showing the raw text in the
  note's font. Notes render markdown (`canvas/nodes/markdown.ts` → blocks,
  laid out by pretext rich-inline in `noteText.ts`) and carry a style in
  `content_json.style`; unfilled notes take the theme's flipped text colour,
  so note textures key on the theme and repaint when it changes.
- **Fonts** (`fonts/`): a `.ttf` / `.otf` the user adds is stored as a blob
  (`POST /api/blobs`), and every note set in it names its files
  (`content_json.style.font` = `{ family, files: [{ hash, weight, italic }] }`),
  so exports and `.ref` files carry them. The Font menu's list is per machine
  (`fonts/library.ts`). A variable font draws any weight in its range; for
  the rest `fonts/weights.ts` finds which weights look different, and the
  Weight slider steps through those. Slant is a skew applied while painting,
  so it works in any font and changes no widths (the editor shows it upright).
  A font arriving clears the text measurements (`fontsChanged`) and repaints.
- **DOM chrome positions from the rendered camera.** Pixi eases the camera;
  `BoardCanvas` publishes the camera it actually painted each frame
  (`onRenderedViewportChange`, committed synchronously) and every overlay
  uses it. `canvas/coordinates.ts` is the one screen↔world converter.
- **Stacking** is one CSS ladder (`index.css`): canvas < note editor < hover
  outline < selection shell < drawing < floating chrome < menus.
- **Commands** (`state/commands.ts`) are pure snapshot+selection → ops
  functions shared by the keyboard map (`canvas/controls.ts`) and the
  context menu.
- **Item types** (Phase 11): backend `item_types.rs` handlers pick type,
  placement and poster job per sniffed MIME; the frontend maps `type` to a
  node kind (`canvas/nodes/itemKind.ts`) drawn from a pyramid poster or a
  `CardTextureSource` card. A lone selected video/audio item mounts
  `components/MediaPlayer.tsx`: the media element on the editor rung and
  custom controls above the selection shell (`--z-media-controls`). The
  controls are sections that come up together — the whole bottom bar
  (play / pause, timeline, time, volume) as one, revealed by one
  `useProximityReveal` over the item or its strip — not one control at a
  time. Videos keep their own shape: the server sizes the item to the
  picture as shown (ffprobe's sample aspect ratio and rotation,
  `item_types.rs` `display_size`; older videos are refitted once at
  startup, `jobs/media_poster.rs` `refit_videos`, and a portrait clip
  whose box was left sideways — its poster had already recorded it
  upright — is set upright before any board is served, `upright_videos`),
  and the sprite fits its texture inside the box (contain) rather than
  stretching it. A lone
  selected GIF gets the same bar (`components/GifPlayer.tsx`): play /
  pause and a scrub bar over the clock `GifTextureSource` keeps per item.
  See `docs/onboarding-new-item-type.md`.
- **Pictures dragged in from a web browser.** A browser drag carries the
  picture's address, not its bytes (`text/html`'s `<img src>`, then
  `text/uri-list`, then a plain-text address — `state/dropped.ts`). The
  board sends the addresses to `POST /api/boards/{id}/items:fetch`; the
  server downloads each one under the rules in `SECURITY.md` → "Dragged
  addresses" (`services/fetch_service.rs`) and lands it exactly like a
  dropped file. A YouTube address among them becomes a video instead.
- **YouTube** (`type = youtube`, `media/youtube.ts`): a blob-less item
  whose `metadata.youtube` is `{ id, start, end, title }` — the video and
  the clip of it that plays (in and out points, set from its bar, its
  menu or a double-click). The blob, when there is one, is the thumbnail
  the server fetched (`POST /api/youtube:resolve`, `services/youtube.rs`),
  so the item draws offline and travels in a `.ref`. A note that is only a
  YouTube link turns into the video; links among other words each get a
  video under the note, once. Playing is a `youtube-nocookie.com` iframe
  over the lone selected item (`components/YoutubePlayer.tsx`), driven
  through YouTube's IFrame API messages and kept inside the clip; the
  desktop app opens "Watch on YouTube" in the system browser.
- **PDF** (`file` items whose MIME is `application/pdf` → node kind `pdf`).
  `pdf/engine.ts` holds pdfjs-dist, imported lazily: one shared PDF.js
  worker (`pdf/parser.worker.ts`), documents opened by range requests on
  `/blob/{hash}/full`, an LRU of 8 open documents. Pages are rendered on
  the main thread (PDF.js paces them by animation frame, one at a time,
  the urgent first) at the size they are shown, in √2 steps, capped by a
  pixel budget that follows the device's memory (`pdf/pages.ts`); the
  next page in the reading direction is rendered ahead.
  `canvas/nodes/PdfTextureSource.ts` turns those into the item's texture,
  drawn on white paper inside the box. The box takes the first page's
  shape once (not an undo step; `metadata.pdf.aspect` records it); the
  page shown is `metadata.pdf.page` — turned from the page bar under the
  lone selected PDF (`components/PdfPlayer.tsx`), PageDown / PageUp or the
  menu, one undo step for a run of turns. Fonts, CMaps and the image
  decoders come from the app itself (`/pdfjs/…`, the `pdfjsAssets` plugin
  in `vite.config.ts`); scripting and XFA are off.
- **Drawing** (`type = stroke`, `draw/strokes.ts`): the draw tool (its
  button beside the colour wheel's, or `P`; options in
  `components/DrawToolbar.tsx`) turns the board's left press into a pen
  (`NodeInteractionController` target `draw`). A drawn path is smoothed by
  default (resampled, blurred, straightened when it was meant straight),
  simplified — drawn as a curve, down to the joints the curve needs to
  stay within 2 screen px of the path — and laid out as joints no further
  apart than 128 px as the whole board shows (its own scale,
  `state/commands.ts` `boardZoom`: the zoom that fits everything on it,
  at most 1 — or as drawn, when drawn further out than that);
  it becomes a blob-less `stroke` item whose `metadata.stroke` holds the
  joints (as fractions of its box), its look (width, colour or the theme's
  ink, solid / dashed / dotted, arrowheads), and the nodes its ends were
  drawn on (`from` / `to`: an id and a point in that node's box). The look
  is changed afterwards from the line's menu.
  - Joined ends follow their nodes: at render time `pulledJoints` moves
    each joined end to its anchor and carries the joints between along
    (each keeps its place along the line and its offset from it); both
    ends on one node move the line rigidly with it. When the move is
    committed, `settledStroke` bakes the result into the line in the same
    undo step, and a bone stretched past twice its length is split
    (`grow`) — more joints, the chain unbroken.
  - A line's weight is in screen px (`lineWidthAt`): all of it fully
    zoomed in, easing to a quarter (`LINE_FAR_SCALE`) with the whole board in
    view, so it neither fades out on a wide board nor swells zoomed in.
  - A line stops short of the nodes its ends are joined to: the path is
    drawn from where it leaves one node's box to where it reaches the
    other's, a gap outside each edge (`visiblePath` / `clippedPath`), so
    an arrowhead points at a node rather than lying over it. Only the
    drawing is cut — the joints still run to the anchors, so the line
    keeps following. Presses hit what is drawn (`BoardCanvas.strokeHit`,
    through the controller's `hits`), and the selected line's end handles
    sit at its drawn ends. Both ends on one node (a mark drawn on it):
    nothing is cut.
  - A line can be moved on its own. While a gesture moves it, an end
    joined to a node the gesture isn't moving lets go (`loosened`; the
    canvas is told the shell's gesture through `setGesture`, and knows its
    own drags); when it's put down, each such end joins the node it lands
    on, or none (`rejoined`, in the same undo step). Ends joined to nodes
    moving with it keep them.
  - Selected alone, a line shows its joints (`components/StrokeJoints.tsx`):
    drag one to reshape; an end dragged onto a node joins it, off it lets
    go; a double-click removes an inner joint. The handles follow the zoom
    at half the rate the line does, against the board's own scale
    (`jointHandlePx`: 12 px with the whole board in view and further out,
    twice that four times closer in, at most 32 px) — so on a board of
    large pictures spread wide they are bigger at any given zoom.
  - Drawn from one plugin to another, the stroke is a cable
    (`useVst.connectDrawn`); the bindings' `draw_line` role (Shift) draws
    the line instead.
- **3D models** (`type = model`: GLB / glTF / FBX / `.blend`): rendered by
  the client, not the server. `canvas/model/modelWorker.ts` is a Web Worker
  owning one WebGL context (three.js on an OffscreenCanvas): it parses the
  file (`modelLoad.ts`), bakes every mesh into world-space buffers bucketed
  by base-colour texture (one draw call per texture), and renders a cheap
  diffuse shader with back-face culling; the sky is a separate pass drawn
  only where the depth buffer is empty, so Background off is transparent
  and lights the model identically. Renders come back as ImageBitmaps that
  `ModelTextureSource` turns into the item's sprite texture (so z-order,
  culling and the selection shell are unchanged); settled renders are
  cached in IndexedDB (`posterCache.ts`) so a board of models reopens
  without loading any. Per-item view settings (`item_metadata.model`,
  `canvas/nodes/modelView.ts`) are merge-patched like any metadata;
  `components/ModelOrbit.tsx` is orbit mode. `.blend` files reach the
  worker as GLB via `GET /blob/{hash}/model` (headless Blender, server side,
  `services/model_service.rs`).
- **Colour** (`src/color/`): `harmony.ts` (conversions, the nine
  harmonies, the random generator), `sample.ts` (k-means++ palette
  extraction in OKLab), `items.ts` (the blob-less `palette` / `colorwheel`
  items: metadata, `restore_item` construction, swatch hit-testing, the
  end-to-end join), `wheelLayout.ts` (one layout for the canvas painting
  and the live panel). `canvas/nodes/ColorTextureSources.ts` paints both
  kinds; `components/ColorWheelPanel.tsx` is the wheel's live controls
  (iro.js), shown only while it is the lone selection.
- **Plugins (VST)** (Phase 12): a plugin is a blob-less `vst` item — a
  header strip with ports over the plugin's own editor, cabled to another
  plugin or left open to play to the audio device. Three parts:
  - `vst-host/` — a small C++ program on JUCE (`juce_audio_processors` +
    `juce_audio_devices`, nothing else) that scans the system's VST3
    folders, loads plugins, runs the audio graph into the output device
    (WASAPI) and opens each plugin's own editor (JUCE's generic controls for
    a plugin without one). It is a separate process — a plugin that crashes
    takes the host down, not RefThing — and speaks JSON lines over
    stdin/stdout. Its README has the protocol.
  - `refthing-server/src/services/vst_host.rs` starts and talks to that
    process; `services/vst.rs` decides what it runs: one board at a time
    (`PUT /api/vst/graph`), read from the database, at most the Settings
    limit (≤ 10). It stores each plugin's state as a blob (`vst_state` in
    the item's metadata), blames the plugin a crash happened in, and stops
    restarting a host that keeps ending. Routes: `routes/vst.rs`.
  - Frontend: `vst/items.ts` (pure: metadata, port geometry, cable rules,
    the graph's signature), `canvas/nodes/VstTextureSource.ts` (the card),
    cables in a `Graphics` layer of `BoardCanvas`, `state/vstStore.ts` (what
    the host says), `vst/useVst.ts` (pulling a cable from a port, the
    board menu's More Formats → VST3 entries, re-syncing the graph once the
    batch queue has emptied). A cable is `vst_to` in the source's metadata
    — an ordinary undoable op; the server and host follow the board, never
    the other way round. More Formats is where the board menu keeps what a
    board can hold beyond dropped files, a submenu per format
    (`BoardContextMenu` nests to any depth); VST3 is the first. A format's
    menu lists what is in its standard folder and ends with Open Folder,
    which shows that folder in the file manager (`POST /api/vst/folder`:
    the host names the folder, the server shows it). The list keeps itself
    current — opening the menu fetches it again, and the host says when
    the folder's plugin files have changed since its last scan (`stale`),
    which starts one — so there is no scan to ask for.
  - **The editor is in the node, and the plugin draws it.** A plugin's
    editor is a window of the host's process, and stays one; the app shows
    it two ways (`vst-host/src/EditorView.cpp`, `docs/api.md` → "A plugin's
    editor, in its node"):
    - *Pictured.* The host keeps the editor open but hidden by the
      compositor (cloaked: still drawing, never seen or clickable) and
      hands out pictures of it. `vst/frames.ts` polls
      `GET /api/vst/nodes/{id}/frame` for the plugin nodes on screen, at the
      width they are drawn; `VstTextureSource` paints the latest into the
      node, so the editor pans, zooms and stacks like any item. The editor's
      size (`vst_view`) sets the node's shape (`vst/items.ts` `vstFace`,
      `vstBoxFor`).
    - *Live* (desktop app): a plugin is used by pointing at it. There is
      no mode to enter or leave. `vst/live.ts` gives every loaded plugin on
      screen its place — where its editor is in its node, and how large
      (`PUT …/place`) — and the **host** does the rest: sixty times a second
      it looks where the pointer is, and the moment that is on the editor's
      place, and the app's window is what is under it there, it uncloaks the
      editor's own window over the node; when the pointer has left, it
      cloaks it again. So the plugin gets the real mouse and keyboard, with
      nothing of the app's in between, and everywhere else — the node's
      header strip included — the board's controls are what they always are
      (the header is the handle a plugin node is selected and dragged by).
      A press on the editor is told to the page (`vst_editor`), which
      selects the node as a click on any node would.
      - The plugin is asked to draw its editor the size its node has on
        screen (`EditorView::fit`: the scale a host tells a plugin for a
        denser screen), so this works from half to three times its own
        size. A plugin that keeps its own size — or draws in a web view,
        which takes the size and goes on drawing at its own — is live at
        100% only; anywhere else its header says "double-click to use".
      - The double-click (bindings `open_plugin`) puts the camera on the
        plugin: its whole node in the board's view, as large as it can be
        used there (`vst/items.ts` `vstFocus` — the window's size, the
        50–300% a plugin is asked for, the one size of a plugin that keeps
        its own). That is a state, not one flight (`useVst.ts` `focus`):
        the node is framed again when the window is resized
        (`BoardCanvas` reports its own crop shift as `'window'`), when the
        editor's size becomes known or changes, and when the node takes
        that size. Every other move of the camera — `onViewportChange`
        with any source but the focus's own flight — ends it, so the
        board's camera controls are never fought. A plugin that can't be
        used when framed (one size only, and the window is smaller) opens
        in a window of its own instead.
      - Two things on a shown editor stay the board's, or its camera would
        be out of reach wherever a plugin covers the window: a press of a
        button the bindings give to `pan` or `drag_zoom` (the page sends
        them with the place, `board_buttons`), and a turn of the wheel the
        plugin does nothing with. The host sees both before the plugin
        does (a `WH_GETMESSAGE` hook on its own thread, where plugins'
        windows live): for the press it cloaks the editor and posts the
        press to the page's window under the pointer, which gets the rest
        of the drag from the system itself. The wheel it lets the plugin
        have, then looks 80 ms later at what the plugin made of it — a
        parameter changed (`ChangeFlag::count`), or the editor looks
        different round the pointer (`EditorView::look`) — and only if
        neither, steps aside and posts those turns to the page. Where a
        parameter did change is remembered as a control: the wheel there is
        the plugin's at once. Editors drawn by a web view get their input
        in another process, out of the hook's reach: there the plugin keeps
        both.
      - Never under a pointer that is standing still (the board was zoomed
        or panned under it), never while a mouse button is down (a drag is
        passing over), and not for a moment after a click. A button pressed
        on the editor keeps it up however far the pointer goes (a knob being
        turned), and so does a menu or list the plugin opened from it.
      - The window is not part of the page, so the moment its place changes
        (pan, zoom, drag, resize) the page takes the place back — the
        picture is what shows — and gives it again when it has stood still.
        It is clipped to the board and cut away wherever the page has
        something over it (`vst/overlap.ts` samples `elementFromPoint`) or
        the board another node (`BoardCanvas.nodesOver`).
      - In the stack of windows it sits directly in front of the app's
        window and belongs to it while it is up (`stackAbove`: the host is
        not the program in use, so it may not raise a window — it puts its
        own right behind whatever is in front of the app's).
      - The place is a three-second lease the page renews; another board, a
        reload or a stuck page end it. Rotated nodes are pictures. In a
        browser there is no window to put it in: the double-click opens the
        editor in a window of its own.
  - A plugin file (`Name.vst3`) dropped on the board is not ingested: it
    adds the installed plugin of that file name (`useVst.addFiles`).
- **Board files** (`.ref`): the board archive + previews behind AES-128-CTR
  (`refthing-core/src/export/` — `crypt.rs`, `write_ref_file`,
  `import_ref_file`); linking, the background writer and opening by path
  in `refthing-server/src/services/ref_files.rs` (routes
  `/api/boards/{id}/file`, `/api/boards:open-file`,
  `/api/boards/{id}/download.ref` — the path routes answer only the app's
  own pages). The desktop shell registers `.ref` with Windows, opens a
  launched file (`?open=`), forwards later ones to the running window
  (single-instance), and waits for the final write on exit. See
  `docs/data-model.md`.
- **Board import** (`refthing-core/src/pureref.rs`, `POST /api/boards:import`):
  a PureRef 2 `.pur` is a displaced SQLite database of Qt-serialized items;
  the core reads it into placements and the server commits them through the
  same ingest / note paths as a drop. The frontend routes any dropped,
  chosen or pasted `.pur` there (`isBoardFile` in `api/client.ts`).
- **sidecar** — internal Node helper for puppeteer embed screenshots
  (Phase 11+; 3D models no longer need it — the client renders them). See `sidecar/README.md` and
  `docs/onboarding-new-item-type.md`.

## Chrome (UI around the board)

The board takes the whole window and is clean at rest: the corner groups
fade out until the pointer comes near (`ui/useProximityReveal.ts`, pinned
by CSS while a panel they opened is up or they hold keyboard focus). See
`DESIGN.md`.

- **Top left** — the board switcher (`components/BoardSwitcher.tsx`: list,
  new, rename, delete, snapshots), Add files, the colour wheel button (it
  brings the board's wheel; the theme is in Settings), Settings
  (`SettingsSheet.tsx`: appearance, scroll zoom speed, audio — the output
  device plugins play through and the plugin limit — tags, shortcut
  reference).
- **Search** (`SearchBar.tsx`) has no fixed place: Search… in the canvas
  context menu (or Ctrl+F) opens it as a popover at that point. A filter
  outlives the panel; while one holds, a pill top centre shows the match
  count with Edit / Clear.
- **Top right** — desktop window controls (`WindowControls.tsx`), absent in
  the browser.
- **Bottom centre** — nothing but a status line while a board opens, files
  upload or a board imports. (The saved-views API remains server-side with
  no UI; the canvas's grayscale shader has no toggle.)

Popovers (`ui/Popover.tsx`) portal to `<body>`. Preferences (theme, glass,
backdrop opacity, scroll zoom speed) live in `ui/appearance.ts` and applies as attributes on
`<html>`; `index.html` sets the saved theme before first paint. The Pixi
canvas is transparent, so the themed workspace (and, on desktop, the Acrylic
backdrop) sits behind it and a theme switch never repaints the board.

**Desktop shell** (`src-tauri`): a frameless, transparent window. The page
reaches the window through the global Tauri API (`shell/desktop.ts`); the
page is served over HTTP, so `main.rs` grants window permissions to exactly
that origin at runtime. The top strip is the drag region, and a right-drag
on the board moves the window (`move_window` in `canvas/bindings.ts`).

## Ports

| Port | Service             | Notes                        |
|-----:|:--------------------|:-----------------------------|
| 7171 | Backend API (axum)  | HTTP + WebSocket             |
| 5173 | Vite dev server     | Proxies API calls to 7171    |
| 7272 | Sidecar stub        | 501 everywhere until Phase 11|

## The core invariant

**React owns UI chrome only and NEVER renders the canvas.**

PixiJS mounts **once** into `#canvas-host` and from then on is updated
imperatively (pan/zoom, item add/remove/transform, selection outlines —
all via direct engine calls). React renders the toolbar, panels, dialogs,
and other chrome around the canvas, and communicates with the engine
through an explicit API (commands in, events out). No React component ever
touches canvas contents; there is no React reconciler in the render loop.

## Auth (slot-in plan)

v1 is **local-first**: a single local user, no auth on any endpoint. Auth
is designed to slot in later without restructuring:

- **HTTP**: one axum middleware + a `Principal` extractor. Routes keep
  taking `Principal` (v1: a trivial always-local implementation), so adding
  real auth changes only the middleware.
- **WebSocket**: browser WebSockets cannot send custom headers, so WS auth
  will need a cookie-based session or a short-lived ticket obtained over
  HTTP and presented in the WS handshake URL/subprotocol. Do not design
  the WS protocol assuming `Authorization` headers will ever be available.
