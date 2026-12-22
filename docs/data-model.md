# Data Model (Phase 1)

RefThing persists everything under the gitignored `data/` directory: a
SQLite database (`data/refthing.db`) plus a content-addressed blob store
on disk (`data/blobs/`). Migrations live in `backend/migrations/` and run
embedded at startup via `sqlx::migrate!()` — forward-only, no
down-migrations (rollback = restore a board export).

All IDs are `TEXT` UUIDv7 (time-ordered, k-sortable). All timestamps are
`TEXT` ISO-8601 UTC with
`DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`.

## Tables

| Table | Why it exists |
|:------|:--------------|
| `boards` | One row per board: name, `viewport_state` (JSON `{x,y,zoom}`, nullable = default view), `seq` (see below). |
| `items` | One row per canvas item: board FK, `type` string, optional `blob_id` FK, transform (`x`, `y`, `width`, `height`, `rotation`, `z_index`), optional `group_id`. |
| `item_metadata` | 1:1 with `items`; a `json_valid`-checked JSON payload whose shape is per item type. This is the Phase 11 extensibility seam — new types store their fields here instead of new columns. |
| `groups` | Hierarchical (`parent_group_id` self-FK) item grouping: name, `collapsed`, `bg_color`, `opacity`, `locked` (§6 RULE 3: no group-level transforms; migration 0009). |
| `notes` | Standalone rich-text notes on the board: transform (incl. `rotation`, `z_index`) + `content_json` + `bg_color`/`opacity`. Kept separate from `items` because notes never reference blobs. |

**One paint order.** `items.z_index` and `notes.z_index` are a single space:
the canvas interleaves both kinds, a new item or note lands at
`max(both) + 1`, and selecting a node raises it above everything.

**Item metadata keys written by the app** (merge-patched, see below):
`flip_x` / `flip_y` (bool, mirrored about the item's own axes), `opacity`
(0–1). Per type: `pdf` `{ page, aspect }` on a PDF `file` item (the page
shown; the first page's width / height, recorded once when the box was
fitted to it); `youtube` `{ id, start, end, title }` on a `youtube` item
(the video and the clip of it that plays, in seconds, `null` = its own
start / end); `stroke` on a `stroke` item (a drawn line: its joints as
fractions of its box, `width`, `color` or `null` for the theme's ink,
`dash`, `start` / `end` arrowheads, `smooth`, `bone` — the joints' rest
spacing — and `from` / `to`: `{ id, u, v }`, the node an end is joined to
and the point in that node's box, or absent). `youtube` and `stroke`
items have no blob of their own (a `youtube` item's blob, when it has one,
is its thumbnail); like `palette` / `colorwheel` / `vst` they are made
with a `restore_item` op. The pyramid job merges `dominant_colors` and
`phash` into the same object. Updates are RFC 7396 merge patches (SQLite `json_patch`): named keys
are set, `null` deletes a key, all other keys are kept — so a client never
wipes pipeline data.
| `tags` / `item_tags` | Case-insensitive unique tag names (`UNIQUE COLLATE NOCASE`) plus the many-to-many join table. |
| `blobs` | One row per unique file content, keyed by its SHA-256 hex hash: original filename, sniffed MIME, byte size, pixel dimensions. Content-addressing gives dedup for free. |
| `app_settings` | Key → value settings the server needs (migration 0011); `boards_folder` is Settings → Board files; `vst_output` (the audio device plugins play through; absent = the system default) and `vst_limit` (how many plugins may be loaded, 1–10) are Settings → Audio. |
| `board_files` | A board linked to a `.ref` file on disk (migration 0010): the path (unique, case-insensitive), the change token the file last got, its size / mtime as written, and the last write error. See "`.ref` board files" below. |

Key indexes: `items(board_id, z_index)` is the hot paint-order scan;
partial indexes on `items(group_id)` and `items(blob_id)` serve group
lookups and the blob refcount/GC sweep; `item_tags(tag_id)` serves the
"all items with tag X" filter.

## Plugin items (`type = vst`)

A plugin on a board is an item with no blob of its own (like `palette` and
`colorwheel`, created with a `restore_item` op). Everything is in its
metadata:

| Key | Written by | Meaning |
|:----|:-----------|:--------|
| `vst` | the client, once, when the card is added | `{ uid, name, vendor, instrument }` — which plugin this is. `uid` is the name the host's scan gave it (letters, digits, `-`, `_`), **never a file path**; `name` / `vendor` / `instrument` are kept so the card still reads right on a machine without that plugin. |
| `vst_to` | the client (an ordinary, undoable op) | The id of the `vst` item this plugin's sound goes into, or absent: it plays to the audio device. One cable per output; a cable that would close a loop is refused by the client, and the host leaves one unconnected should the data ever hold it. |
| `vst_state` | **the server only** | SHA-256 of a blob (MIME `application/x-refthing-vst-state`) holding the plugin's own saved state, as the plugin wrote it. Merged in a few seconds after the plugin's settings last changed. |
| `vst_view` | the client (not an undo step), when the host says how large the plugin's editor is | `{ w, h }` — the editor's size in logical pixels (1–8192 each). With it the item is drawn as a 40 px header strip over the editor, and its box keeps that shape (`w` × `40 + h`, at any scale); without it the item is the plain 220 × 84 card. Kept so the node has its shape before the plugin has loaded, and on a machine without it. |

Which plugins are loaded, which editors are open and which audio device is
in use are not board data — they are the running host's, asked for with
`PUT /api/vst/graph` (`docs/api.md`). The pictures of a plugin's editor
shown in its node are not stored anywhere.

A plugin **file** (`Name.vst3`) dropped on a board is not stored either: the
client adds a `vst` item for the installed plugin whose file has that name
(`GET /api/vst` → `file`), and says so when none is installed. A `.vst3`
that an older RefThing kept as a `file` item stays one; its menu loads the
plugin of that name the same way.

## Deliberate deviations from the product-plan sketch

These are intentional — do not "fix" them back to the sketch:

1. **`items.blob_id` FK added.** The sketch had no link from items to
   blobs at all. `ON DELETE RESTRICT` so a referenced blob can't vanish;
   `NULL` for link/embed-only items.
2. **`updated_at` + triggers from day one** on `items`, `boards`, and
   `notes`. Phase 8 last-write-wins sync is dead without it, and adding
   the column later means backfilling. The timestamps are maintained by
   SQL triggers (`migrations/0002_updated_at_triggers.sql`), not Rust-side
   writes, so they're correct for any writer — including future sync.
3. **`boards.seq` column.** A monotonic per-board sequence counter, bumped
   once per mutation transaction
   (`UPDATE boards SET seq = seq + 1 WHERE id = ? RETURNING seq`). It is
   the cursor for the WebSocket diff stream and for
   `GET /changes?since={seq}` gap recovery. Bump **once per batch**, not
   per op.
4. **Group `bg_color`/`opacity` hoisted** from Phase 5 into the initial
   schema — additive now, painful to backfill later.
5. **No `CHECK` constraint on `items.type`.** This is the Phase 11
   extensibility invariant: a new item type must be a new `type` string +
   a new `item_metadata.json` shape, with **zero schema changes**. Old
   clients render unknown types via the generic-file poster. Never add a
   `CHECK` (or an enum column) on `items.type` — see
   `docs/onboarding-new-item-type.md`.

## Blob store layout

```
data/
├── refthing.db (+ .db-wal, .db-shm)
├── blobs/
│   └── ab/cd/abcdef0123…     # sha256[0..2]/sha256[2..4]/full-64-hex, no extension
├── deriv/                    # Phase 3 pyramid levels (regenerable; excluded from export)
├── opened/<hash16>/<name>    # named copies the desktop opens in the default app (scratch)
├── vst/                      # the plugin host's own folder: plugins.xml (its last scan),
│   └── state/                #   and plugin states waiting for the server to store them
└── tmp/<uuidv7>.part         # ingest scratch
```

- **Ingest is atomic.** Stream the upload to `tmp/*.part` while hashing
  (single pass) and sniffing MIME via `infer` (never trust client-supplied
  MIME), then `rename` into `blobs/`. A partial blob can never appear at
  a canonical path. Windows caveat: rename-over-existing fails, so an
  existing destination means a dedup hit — delete the tmp file instead.
- **Previews carry their renderer's revision** (`blob_derivatives.rev`,
  migration 0012): 0 for the image pyramid and video frames; audio
  waveforms drawn by an older renderer (ffmpeg's, before 0.3.2) are redrawn
  at startup, and a poster's URL carries its revision (`?v=`), since
  `/blob/...` responses are cached as immutable.
- **Two-level prefix sharding** keeps directory fan-out bounded and plays
  nice with NTFS + antivirus scanning.
- **Dedup is free:** identical content hashes to the same path and the
  same `blobs` row, no matter how many items or boards reference it.
- **GC:** delete blobs whose hash nothing references — no item
  (`items.blob_id`), no 3D model's texture (a hash string under
  `item_metadata.json` → `$.model.textures`, read with `json_each`) and no
  plugin's saved state (`$.vst_state`) — after a grace period. The zip
  export collects the same three sets. Never inline-delete on item removal —
  undo and snapshots come later.
- **Plugin states pile up by design, then get swept.** Every change to a
  plugin's settings stores a new state blob and repoints `vst_state`; the
  old one stays, since an undo may bring an item back with it and a
  snapshot may still name it. At startup the
  server drops state blobs (by their MIME) that no item and no board
  snapshot names any more (`services/vst.rs` `forget_unused_states`).

## Phase 11 promotion rule

`item_metadata.json` fields are not queryable at scale — that's fine for
display-only data. When a Phase 11 field needs **sort or filter at
scale**, promote it with a SQLite generated column:

```sql
ALTER TABLE items ADD COLUMN duration_ms INTEGER
  GENERATED ALWAYS AS (
    json_extract((SELECT json FROM item_metadata WHERE item_id = items.id),
                 '$.duration_ms')
  ) VIRTUAL;
```

This is an additive migration: no backfill, no rewrite of existing rows,
and it can be indexed on demand. Display-only fields stay in the JSON
payload forever.

## Saving: every edit, durably, as it happens

There is no save button. Every edit is committed to SQLite the moment it's
made, with `synchronous = FULL` (migrations run first, then every commit is
on disk before it returns — a power cut can't lose an edit the app showed
as done; WAL's `NORMAL` could lose the last few). New blob and preview
files are synced to disk before they're renamed into place.

## `.ref` board files

A `.ref` file is one board, whole: the zip archive below (`manifest.json` +
every blob), plus each blob's ready previews (`deriv/<hash>/<file>` with
their `blob_derivatives` rows in the manifest's `derivatives` list — an
opened board shows at once instead of regenerating), behind a small header
and AES-128-CTR (`refthing-core/src/export/crypt.rs`):

```text
0..8    b"REFBOARD"    8..10  version u16 LE (1)    10..12  reserved
12..28  IV (fresh per write)    28..  AES-128-CTR(zip)
```

CTR has random access, so the zip reader and writer see plaintext through
a `Read`/`Write` + `Seek` wrapper — no temp copy — and AES runs on the CPU's
AES instructions, far faster than the disk. The key ships in the app: the
contents are opaque to anything but RefThing, not secret from someone
determined (there is no password to lose).

Every board is kept in a file. The boards folder is the Settings choice
(`app_settings.boards_folder`), else the app's default — the desktop app
passes `<Documents>\RefThing`, created on first write (`AppConfig::boards_dir`); plain servers and
tests have none, so boards there get files only when asked. The sync gives
a board without a file `<folder>/<name>.ref` (`<name> (2).ref` when taken —
never another file's name); a board created in the app asks for its folder
first (`POST /api/boards` `file_folder`). Changing the folder in Settings
moves the files in the old one (each written anew, then the old removed).

A board's file is kept written in the
background (`refthing-server/src/services/ref_files.rs`): about 1.5 s after
the board goes quiet, at least every 10 s while edits keep coming, and once
more at shutdown (the desktop app waits for it before exiting). Each write
goes to a temp file beside the target, is synced, then renamed over it — a
crash mid-write leaves the previous file whole, and the database still has
everything for the next write. Opening a `.ref` that is still exactly what
RefThing last wrote finds its board again; any other `.ref` (a copy, a file
changed elsewhere) opens as a new board, linked from then on. A dropped
`.ref` (no path) imports as an unlinked board.

## Backup warning: zip export is the ONLY supported backup path

The database runs in WAL mode, so live data sits in `refthing.db-wal`
(and `-shm`) alongside `refthing.db`. **Copying `refthing.db` alone
produces a stale or corrupt backup.** The supported way to back up or
move a board is the Phase 1 zip export (`manifest.json` + deduplicated
blobs, hashes verified on import) — or its `.ref` form above. Never treat a file copy of the
database as a backup.

## Blob hash algorithm: SHA-256, locked

SHA-256 (64-char lowercase hex) is the permanent content key for every
blob on disk and every hash in every export manifest. BLAKE3 (~10x
faster) was considered and **rejected for v1 interop** — SHA-256 is
universally verifiable outside the app — and the decision is baked into
existing data, so it is not revisitable without a full store migration.
