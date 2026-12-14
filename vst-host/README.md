# RefThing VST host

`refthing-vst-host` is a small helper program that loads VST3 plugins, runs
them in one audio graph and opens their own editors — for RefThing to show
in the plugin's node on the board, or in a window. RefThing's server
starts it when a board has plugins and talks to it over stdin/stdout
(`backend/crates/refthing-server/src/services/vst_host.rs`). Plugins are
other people's native code, so they never run inside RefThing itself: a
plugin that crashes takes this process down, not the app or the board.

It is deliberately bare: the plugin draws its own interface and does the
audio work; the host only loads it, wires it and hands it a device.

- **Plugins:** VST3 only (JUCE cannot host VST2). Effects and instruments.
- **Audio:** Windows, through WASAPI (the system's own driver model). macOS
  and Linux are not built yet.
- **Limit:** at most 10 plugins at once (`maxPlugins` in `src/Engine.h`,
  mirrored by `MAX_PLUGINS` in the server); Settings can lower it.

## Building

```sh
npm run build:vst        # = scripts/build-vst-host.ps1
```

Needs the MSVC C++ toolchain (Visual Studio or the Build Tools, "Desktop
development with C++"); CMake and Ninja are taken from `PATH` or from that
install. The first build downloads JUCE (the release pinned as
`REFTHING_JUCE_TAG` in `CMakeLists.txt`) into `vst-host/build/_deps` and
takes a few minutes. The result is `vst-host/build/refthing-vst-host.exe`,
one self-contained file (static C runtime), and beside it
`refthing-vst-host.LICENSES.txt`, the licence file that goes wherever the
exe goes (see [Licence](#licence)). Building while RefThing is
running a host is fine: the program in use is renamed aside
(`place.cmake`), the running app keeps it, and the next host started is
the new one — so restart RefThing to use what was built.

Only two JUCE modules are linked, `juce_audio_devices` and
`juce_audio_processors` (plus what they depend on), with every plugin
format and audio driver switched off except VST3 hosting and WASAPI.

The host is an optional part of RefThing:

- `npm run dev` / `RefThing Dev.bat` use the built host from
  `vst-host/build/` when it is there;
- `npm run build:app` builds it first where it can and ships it, with its
  licence file, beside the app (`src-tauri/tauri.vst.conf.json`);
- with no host, RefThing runs as before and plugin cards say plugins
  aren't available.

## Licence

The host's own sources (this folder) are MIT, like the rest of RefThing
(`LICENSE` at the root). A built `refthing-vst-host` also contains JUCE,
which is dual-licensed — **AGPLv3**, or a commercial JUCE licence — and
RefThing has no commercial one. So **the built program is distributed under
the GNU AGPL, version 3.** That is this one program: the rest of RefThing
does not link JUCE — it starts the host and exchanges text with it, and
runs without it — and stays MIT.

What the AGPL asks of a release that carries the host, and where it is met:

- *The licence and the notices go with the program.* Every build writes
  `build/refthing-vst-host.LICENSES.txt` (`notices.cmake`): `NOTICE.txt`,
  JUCE's licence, the licences of the third-party code compiled in (the
  VST3 SDK — MIT since 3.8 — zlib, HarfBuzz, SheenBidi, LunaSVG, PlutoVG,
  libpng, libjpeg, libwebp), each read from the JUCE release built against,
  and the AGPL (`LICENSE-AGPL-3.0.txt`). `tauri.vst.conf.json` puts it in
  the installer beside the exe.
- *The complete source is public*: this repository at the release's tag,
  and JUCE at the tag pinned in `CMakeLists.txt`. It has to stay so for as
  long as a release with the host is offered — a private repository, or a
  host built from changes that aren't pushed, would not meet the licence.

Shipping the host under any other terms needs a commercial JUCE licence
(<https://juce.com/legal/juce-9-licence/>). Building and using the host on
your own machine needs none of this. (This note is how the project reads
the licences, not legal advice.)

## Protocol

One JSON object per line, UTF-8, in both directions. stdout carries only
the protocol (anything a plugin prints goes to stderr). The host exits when
its stdin closes, so it never outlives the server.

```
refthing-vst-host --data <folder>
```

`<folder>` is the host's own: the plugin list (`plugins.xml`), the plugin
files the last scan looked through (`plugins-seen.txt`), the scan's crash
marker (`scan-in-progress.txt`) and `state/`, where plugin states are left
for the server.

A request has an `id` and a `cmd`; its reply carries the same `id` and
`"ok": true` (plus the fields below) or `"ok": false, "error": "…"`.
Messages with an `event` instead of an `id` are the host speaking first.

| `cmd` | Fields | Reply |
|:--|:--|:--|
| `hello` | | `version`, `juce`, `max_plugins` |
| `plugins` | | `plugins: [{uid, name, vendor, version, category, instrument, file}]` (`file`: the plugin file's name, without its folder), `skipped: [file]`, `scanned`, `stale` (plugin files came, went or changed since the last scan) |
| `scan` | | as `plugins`, once the system's VST3 folders have been looked through |
| `folder` | | `folder`: where plugins are installed, for the app to show — the system-wide VST3 folder, or the nearest of the folders the scan looks in where there is none (the user's own is made if there is none at all) |
| `devices` | | `outputs: [name]`, `output` (the chosen one or null), `device: {name, sample_rate, buffer_size, peak} \| null`, `device_error?`, `midi_inputs: [name]` |
| `set_device` | `output`: a device name, or null for the system default | as `devices` |
| `set_graph` | `nodes: [{id, uid, state_file?, retry?}]`, `links: [{from, to}]`, `limit` | `nodes: [{id, status, name, instrument, inputs, outputs, editor, open, error?}]`, `device`, `device_error?` |
| `editor_frame` | `node`, `width?` (no wider than this, px), `after?` (the `hash` already held), `process?` (the app's process id) | the editor (below), and one of: `jpeg` (base64) + `hash`; `unchanged` + `hash`; `pending` (no picture yet). Or `windowed` alone, while the editor is in a window |
| `place_editor` | `node`, `process`, `x`, `y`, `width`, `height` (the size the editor is to be drawn, physical px), `visible: [x, y, w, h]`, `holes: [[x, y, w, h]]`, `board_buttons?` (mouse buttons that stay the app's on the editor: 1 left, 2 middle, 4 right) | the editor (below), with `placed`; `pending` while the plugin is being asked to draw at that size; or `placed: false, windowed: true` |
| `park_editor` | `node` | |
| `open_editor` | `node` | `generic`: true when the host's plain controls stand in for a plugin with no editor |
| `close_editor` | `node` | the editor's window and its view (below) are both closed |
| `note` | `note`, `velocity`, `ms` | plays one note into the graph's MIDI input |
| `quit` | | the host saves states, replies and exits |

| `event` | Fields | When |
|:--|:--|:--|
| `ready` | `version`, `max_plugins` | once, at startup |
| `scanning` | `file`, `progress` | during a scan, per plugin file |
| `loading` | `node` | just before a plugin is opened — if the host dies next, this is the plugin to blame |
| `state` | `node`, `file` | a plugin's state was written to `<folder>/state/…` (the reader takes the file and deletes it) |
| `editor_closed` | `node` | the user closed a plugin's window |
| `editor` | `node`, `state`: `shown` \| `hidden` \| `pressed`, `button?` (0 left, 1 middle, 2 right — with `pressed`) | the pointer came onto a placed editor and it was shown, it was taken away again, or a mouse button went down on it |

### Plugins and ids

A plugin is named by its `uid` — the format name and the plugin's own id,
`VST3-6e1cebf4` — never by a path. The host only loads what its own scan of
the standard VST3 folders found, so nothing a board says can make it load a
file. A scan opens no plugin (their channel counts are known once loaded);
a plugin file that crashes the scan is skipped on the next one and listed
in `skipped`.

Nobody asks for a scan. `plugins` compares the plugin files in those
folders — their names and when each last changed, which opens none of
them — with what the last scan looked through, and says `stale` when they
differ; the app then sends `scan`, which only opens the files that are new
or changed. So a plugin installed while RefThing runs is in its menu the
next time the menu opens.

### The graph

`set_graph` is declarative: it names every plugin that should be running
and every cable; the host loads, unloads and rewires to match.

- `status` is `loaded`, `missing` (no such plugin here), `failed` (it would
  not open — not tried again unless the node says `retry`) or `over_limit`
  (past `limit`, in the order given).
- An instrument takes no audio in; an effect takes it in and sends it on.
- **Whatever isn't cabled into another loaded plugin plays to the audio
  device** — the last effect of a chain, or a lone instrument. A cable that
  would close a loop is left out.
- All connected MIDI inputs play the instruments while anything is loaded.
- The device is opened when the first plugin loads and closed when the
  last one goes. Output is clipped to ±1.

### Editors

A plugin draws its own editor; the host only gives it somewhere to do so
(`src/EditorView.cpp`, Windows). There are two kinds of somewhere.

**A view** — the editor in a frameless window with no taskbar button, made
the first time `editor_frame` or `place_editor` names the node. It is
always "shown" as far as the plugin can tell, so the plugin keeps drawing,
and is in one of three states:

- *parked*: hidden by the compositor (DWM cloak) — neither seen nor
  clickable — and at the back of the stack of windows. `editor_frame` takes
  a picture of it there (`PrintWindow` with full content, so GDI, Direct2D,
  OpenGL and web-view editors all come out), shrinks it to `width` and
  returns a JPEG. `hash` is a fingerprint of the pixels: send it back as
  `after` and an unchanged editor costs no encoding. The first picture is
  held back ~350 ms (`pending`) while the plugin draws itself for the first
  time. With `process`, a parked view is kept on the same screen as that
  process's main window, so it is drawn at the scale it will have there.
- *ready*: `place_editor` gave it a place in the main window of `process`
  (RefThing's desktop app) — its top-left corner at `x`, `y`, seen only
  inside `visible` and outside every one of the `holes`, all in physical
  pixels from the top-left corner of the app's page (its web view). It is
  still cloaked: a place is where the editor *would* be. `placed: false`
  when there is no such window, it is minimised, nothing of the editor
  would show, or the plugin cannot draw it at `width` × `height` (below).
  **A place is a lease**: unless `place_editor` is sent again within 3 s
  the view parks itself, so an editor never stays over an app whose page
  has gone. `park_editor` parks it at once.
- *shown*: uncloaked at its place, directly in front of the app's window
  and owned by it while it is up, taking the mouse and keyboard like any
  window. **The host decides this, not the app**: sixty times a second it
  reads where the pointer is and which mouse buttons are down (nothing
  else, and only while some view has a place), and

  - shows a ready view when the pointer is on its place, the app's window
    is what is under the pointer there, no button is down, none was let go
    in the last 90 ms, and the pointer has moved since the place was given
    (so nothing appears under a pointer that is standing still while the
    board moves, or under a drag passing over);
  - hides it when the pointer has been off it for 40 ms — unless a button
    that went down on it is still held (a knob being turned) or the plugin
    has opened a window of its own from it (a menu, a list) — holding the
    last look until a fresh picture of it can have reached the app;
  - hides it at once if a button goes down anywhere else meanwhile (the
    app is being used), or its place is taken away;
  - steps aside for the board (below).

  Each change is an `editor` event. A view that could not be put directly
  in front of the app's window, or that the pointer was never found on once
  shown, stands back for half a second and until the pointer moves again.

*The size it is drawn at.* `width` × `height` is how large the app shows the
editor. The host asks the plugin to draw at that size the way a host tells
a plugin about a denser screen (`setScaleFactor`), between half and three
times its own size; `zoom` in the reply is what the plugin is drawing at.
While the plugin is still taking that in, the reply is `pending` and the
view is parked. "That size" is within 2 px or half a percent (a plugin that keeps its shape
lands a few pixels off). A plugin that has not come to the size within
400 ms is `fixed`: it has a place only at its own size from then on. So is a plugin
whose editor is drawn in another program's window (a web view): it takes
the new size and goes on drawing at its own. Either is said once on stderr.

*The editor*, in both replies: `w`, `h` (its own size, logical px), `scale`
(physical px per logical one, on the app's screen), `zoom`, `fixed`,
`generic` (the host's plain controls, for a plugin with no editor),
`placed`, `shown`.

*What stays the board's.* A shown view covers part of the app, and the
app's camera must not be out of reach there. So the host looks at the mouse
messages of its own message thread — where plugins' windows live — before
the plugin gets them (a `WH_GETMESSAGE` hook; only messages for a shown
view or its child windows, never for a menu the plugin opened):

- A press of a button in `board_buttons` (the app sends the ones its
  bindings give to panning and drag-zooming), with no other button down:
  the view is hidden, and the press is posted to the app's window under the
  pointer. The plugin never sees it; the drag and the release reach the app
  from the system by themselves.
- A turn of the wheel: the plugin gets it, and the host notes what the
  editor looks like round the pointer (36 logical px each way) and how many
  changes the plugin has announced. 80 ms later: a parameter changed, or
  the look did — the wheel is the plugin's for the rest of the run (turns
  no more than 350 ms apart). Neither — the plugin did nothing with it: the
  view is hidden and the turns it was given are posted to the app (so are
  any still on their way). Where a wheel turn or a press changed a
  parameter is remembered (up to 128 spots per editor): the wheel there is
  the plugin's at once.

An editor that draws in another program's window (a web view) gets its
input there, where this hook does not reach: the plugin keeps both.

*Windows and who may move them.* The host is never the program in use, so
Windows will not let it raise a window. It puts the view right behind
whatever window is in front of the app's (`stackAbove`), which it may do;
it makes the view the app window's own only once it is there, and never
moves an owned view in the stack (that would carry the app's window with
it).

*Trying it without the mouse.* With `REFTHING_VST_POINTER` naming a file,
the host reads "x y buttons" (screen pixels; buttons: 1 left, 2 middle,
4 right) from that file in place of the real pointer. For tests on a
computer someone is using; it changes only where the host thinks the
pointer is.

A view nobody has asked about for 20 s is closed (the plugin goes on
playing; the next `editor_frame` opens it again).

**A window** — `open_editor`: the editor in an ordinary titled window, as
in any other host. It closes the node's view; `editor_frame` answers
`windowed` until `close_editor` or the user closes it (`editor_closed`).

### States

A plugin's settings are its own opaque state. The host writes it to
`state/<n>.state` and says so (`state`) a few seconds after the plugin last
changed, when its window closes, when it is unloaded and on `quit`; a
`state_file` on a node is loaded into the plugin as it opens. States over
32 MiB are not kept.

### Threads

Everything runs on JUCE's message thread, one command at a time — plugins
pump the message loop while they load, scan or open an editor, so commands,
timer work and window closes all go through one queue (`Engine::enqueue`).
Only the audio callback runs elsewhere.
