# Security

## Reporting a problem

Please report security issues privately through GitHub's
**Security → Report a vulnerability** on this repository rather than in a
public issue.

## How RefThing protects your boards

- **Local only.** The server listens on `127.0.0.1` and answers only
  RefThing's own pages and local programs. A request from another website
  (by its `Origin`) or reaching the server under a foreign host name (DNS
  rebinding) is refused, and no CORS headers are sent, so a web page open in
  your browser can't read or change your boards
  (`backend/crates/refthing-server/src/local_only.rs`).
- **Dropped files can't act as the app.** Files that a browser could run as
  a page (HTML, SVG, XML, scripts) are served with a sandboxing
  `Content-Security-Policy` and `nosniff`: no scripts, no access to the API.
- **Untrusted board files.** Imported `.ref` / archive files are checked
  before anything is written: every blob against its SHA-256, preview file
  names against a strict allow-list (no paths), and references between
  records.
- **Opening a file from a board** (desktop) hands the system a copy under
  its own name, in the app's data folder; the window may open nothing else.
  Programs and scripts (`.exe`, `.bat`, `.ps1`, `.js`, `.lnk`, …) are never
  opened this way — a board from someone else could carry `cute.pdf.exe` —
  and stay downloadable.
- **`.blend` files** are converted by Blender with `--factory-startup
  --disable-autoexec`, so scripts embedded in a file never run.
- **Plugins (VST)** never run inside RefThing: a separate helper program
  loads them, so a plugin that crashes or hangs takes down the helper, not
  your boards. A board can only *name* a plugin — by the id RefThing's own
  scan of the system's VST3 folders gave it. No board, and no request to the
  server, can supply a file to load, so opening someone else's board never
  runs code that wasn't already installed on your machine. A plugin's saved
  state is handed to that plugin only, and is found by a checked SHA-256
  name, never by a path from the board. A plugin **file dropped on a
  board** is not run, read, uploaded or installed: only its name is used,
  to find the plugin of that name already installed. **Open Folder** shows
  the system's VST3 folder in your file manager: the helper names that
  folder, no request can name another, and it is shown only if it is a
  folder — never a file, which a file manager would open. A plugin's interface
  shown in the app is still the helper's own window — pictured into the
  node, or laid over RefThing's window while you use it — and it can only
  be laid over RefThing's own window (the server names its own process; a
  request can't name another), and lets go by itself within seconds if the
  page that asked for it goes away. To put a plugin's interface under the
  pointer the moment you point at it, the helper reads where the mouse
  pointer is and which mouse buttons are down — nothing typed, nothing
  else — and only while a plugin has a place in RefThing's window; it
  shows the interface only where RefThing's window is what is under the
  pointer. What you then click and type goes from Windows straight to the
  plugin, not through RefThing. Two things the helper hands back to the
  board, so its camera works over a plugin: a press of the board's pan
  button, and a turn of the mouse wheel the plugin did nothing with. For
  that it sees the mouse messages on their way to the plugin windows *it*
  made (a hook on its own thread only — not a system-wide one, and never
  the keyboard), compares two looks at a small patch of the plugin's own
  interface round the pointer, and posts the press or the turn to
  RefThing's window where the pointer is — to no other program's.
- **Updates** are downloaded over HTTPS from this repository's releases
  and installed only if their signature matches the public key built into
  the app.

## Known limits

- The `.ref` file encryption key ships inside the app: it keeps board files
  opaque to other programs, not secret from someone determined.
- Audio is decoded by RefThing itself, in memory-safe Rust (Symphonia;
  `rusty-opus` for Opus, whose `unsafe` is confined to its SIMD kernels).
  Video and a few audio codecs (WMA, AC-3, AMR) are decoded by your
  installed FFmpeg, and `.blend` files by Blender (when present); keep them
  up to date.
- A VST plugin is a program from its maker, and runs with your account's
  rights like any other program you install: the helper process contains
  crashes, not a plugin that means harm. A board from someone else does make
  your installed plugins load, with the state saved in that board — so a
  plugin with a flaw in how it reads its state is exposed to boards you
  open. Keep plugins up to date; `REFTHING_NO_VST_HOST=1` at build time, or
  removing `refthing-vst-host.exe`, leaves plugins out entirely.
- The Windows installer isn't Authenticode code-signed yet.
