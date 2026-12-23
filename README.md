# RefThing

A web-based, PureRef-style reference board: thousands of images on a WebGL
canvas (PixiJS) at 60fps, backed by a Rust/axum server. React frontend,
Rust backend, monorepo workspaces.

## Prerequisites

See [docs/prerequisites.md](docs/prerequisites.md) for the required toolchain
(Rust stable with rustfmt + clippy, Node 24, npm).

## Quickstart

```sh
npm install
npm run dev
```

Then open <http://localhost:5173>.

`npm run dev` starts both the axum API (`dev:api`) and the Vite dev server
(`dev:web`) side by side via `concurrently`.

## Desktop app (Windows)

Double-click from the repo root:

| Launcher           | What it starts                                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| `RefThing.bat`     | The standalone app. Rebuilds it first whenever a source file is newer than the last build (the first build takes ~5 min), then opens it. Boards live in `%APPDATA%\com.refthing.app`. |
| `RefThing Dev.bat` | The Tauri dev window with hot reload (Vite + embedded server), using the repo's `data/`. Close its console to stop it. |

Both refuse to start while another RefThing (or `npm run dev`) holds port
7171. Each full build also writes an installer to
`src-tauri/target/release/bundle/nsis/`.

## Rebinding controls

Every mouse press, double-click, key and drag modifier comes from one
bindings table (defaults: `DEFAULT_BINDINGS_TOML` in
`frontend/src/canvas/bindings.ts`). To change any of them, put a
`bindings.toml` in the data folder (`%APPDATA%\com.refthing.app` for the
desktop app, `data/` in dev) with just the entries you want to change, e.g.

```toml
[keys.undo]
key = "u"

[gesture]
constrain = ["alt"]   # Alt now locks aspect / snaps rotation / locks the move axis
```

It is read when the app starts; an invalid file is ignored (the defaults
stay) and a banner shows the parse error.

## On the board

- **Pictures from a web browser:** drag one out of a page onto the board;
  RefThing downloads it (the drag carries its address, not the picture).
- **Videos and GIFs** keep their own shape. Selected, a video's or GIF's
  controls — play / pause, the timeline, sound — come up together while
  the pointer is over it.
- **YouTube:** type or paste a YouTube link into a note (a note that is
  only the link becomes the video), or drag a video's link in. It plays in
  YouTube's privacy-enhanced (`youtube-nocookie.com`) embed, which cuts
  tracking; YouTube may still show ads. Set in and out points from its bar,
  its menu or a double-click to play just a clip of it.
- **PDFs** show their pages: the page bar under a selected PDF,
  PageDown / PageUp, or its menu (Go to Page…).
- **Text:** right-click a note for its font, size, weight, slant, spacing
  and colors. **Font → Add Font…** takes `.ttf` and `.otf` files; a board
  carries the added fonts its notes use. With a variable font, Weight moves
  smoothly; with others it steps through the weights the font has.
- **Drawing:** the pen button beside the colour wheel's, or `P` (a right
  click puts it away; Settings → Mouse). Lines are
  smoothed as you draw (the toolbar can turn that off), and a line drawn
  from one item to another stays joined to both as they move, stopping at
  their edges. Right-click a line to make it an arrow, dashed or dotted,
  thicker, another colour; select it to drag its joints, or drag the line
  itself — it goes where you put it, joined to whatever its ends land on. Drawn from one plugin to another, the line
  is a cable instead — hold Shift to draw the line.

## Plugins (VST) — optional, Windows

Boards can hold VST3 instruments and effects as nodes you cable together;
whatever isn't cabled into another plugin plays to your audio device.

- **Add one:** drop its `.vst3` file on the board, or right-click the
  board → **More Formats** → **VST3** and pick it. (A dropped file isn't
  copied or installed: RefThing loads the plugin of that name from your
  VST3 folder, and says so if it isn't there. VST2 plugins can't be
  loaded: hosting them needs Steinberg's VST2 kit, which is no longer
  licensed.) **Open Folder**, at the end of that menu, shows your VST3
  folder; a plugin you install is in the menu the next time you open it,
  with no scan to run.
- **See it:** the plugin's own interface shows in its node, drawn by the
  plugin itself, and moves and zooms with the board.
- **Use it:** in the desktop app, just point at it. While the pointer is on
  the plugin's interface the mouse and keyboard are the plugin's own —
  knobs, menus, the wheel — and the moment it leaves they are the board's
  again. The strip along the top of the node is always the board's: click
  it to select the node, drag it to move it. This works with the node at
  50–300% of the plugin's size; a plugin that can't redraw itself at
  another size is live at 100% only, and says "double-click to use" in its
  header anywhere else.
- **Focus it:** double-click a plugin and the camera goes to it — the whole
  node in view, as large as the window lets it be used — and stays on it as
  the window is resized. Any camera control takes the camera back: zoom,
  pan, zoom to fit. (A plugin that only draws at one size is shown at that
  size; if the window is too small for it, it opens in a window of its own
  instead — as it does in a browser, or from the node's menu.)
- **The camera still works over a plugin:** the board's pan button (the
  middle one, unless you changed it) pans from anywhere, a plugin's
  interface included, and a turn of the wheel that the plugin does nothing
  with zooms the board. On a knob, a list, anything of the plugin's that
  answers the wheel, the wheel is the plugin's. (Plugins whose interface is
  a web page keep both while the pointer is on them.)
- **Cable it:** drag from a port at either end of the node's header.

The output device and the plugin limit (up to 10) are in **Settings →
Audio**.

Plugins run in a small helper program that needs the MSVC C++ tools to
build: `npm run build:vst` (see
[docs/prerequisites.md](docs/prerequisites.md) → "Plugin host"). Without
it everything else works and plugins are simply off. The helper is built on
JUCE, so that one program is distributed under the AGPLv3 — see
[Licence](#licence).

## Useful scripts

| Command             | What it does                                    |
| ------------------- | ----------------------------------------------- |
| `npm run dev`       | Run API + web dev servers together              |
| `npm run build:vst` | Build the plugin host (`vst-host/`)             |
| `npm run dev:api`   | Run the backend only (plain `cargo run`; use `cargo-watch` if you want auto-reload — see docs) |
| `npm run dev:web`   | Run the frontend only                           |
| `npm run lint`      | Biome check + `cargo clippy`                    |
| `npm run fmt`       | Biome format + `cargo fmt`                      |
| `npm run typecheck` | TypeScript typecheck of the frontend            |

## Licence

RefThing is [MIT-licensed](LICENSE).

The optional plugin helper (`refthing-vst-host`, [vst-host/](vst-host/)) is a
separate program. Its own sources are MIT too, but it is built on
[JUCE](https://juce.com), used under the GNU AGPL v3 — so the built helper,
and only it, is distributed under the AGPLv3. An installer that includes it
carries its licences beside it (`refthing-vst-host.LICENSES.txt`), and its
complete source is this repository. Details:
[vst-host/README.md](vst-host/README.md#licence).
