# API Reference — RefThing

This documents the API as **implemented** in `backend/crates/refthing-server`
(Phases 2 and 3). Future work is marked **Phase 4+**.

- Base URL: `http://localhost:7171` (see `AGENTS.md` for ports).
- All request/response bodies are JSON unless noted; all UUIDs are v7;
  all timestamps in DTOs are **epoch milliseconds** (i64).
- Auth: local-first single-user session. `POST /api/auth/session` issues a
  startup-scoped token and an HttpOnly `refthing_session` cookie. Clients may
  also send `Authorization: Bearer <token>`. Requests without credentials are
  accepted as the local desktop user; supplied invalid credentials return 401.
- Local only (`src/local_only.rs`): a request with a foreign `Origin` or
  `Host` is refused with 403, and no CORS headers are ever sent. See
  `SECURITY.md`.
- Middleware (`src/router.rs`): the JSON API (`/api/boards`, `/api/tags`,
  `/api/health`, …) gets response compression and a **30 s request timeout**.
  Ingest, WebSocket, blob and plugin (`/api/vst`) routes get neither.

## Error envelope

Every non-2xx JSON API response is:

```json
{ "error": { "code": "not_found", "message": "board not found" } }
```

| Status | `code`               | Meaning                                                        |
|:-------|:---------------------|:---------------------------------------------------------------|
| 400    | `bad_request`        | Validation failure (empty patch, bad geometry, bad parent, …)  |
| 404    | `not_found`          | Unknown board / item / group / note / tag / blob               |
| 409    | `seq_conflict`       | Stale `base_seq` on batch or item PATCH (see Seq contract)     |
| 409    | `conflict`           | Other conflicts (duplicate tag name)                           |
| 413    | `too_large`          | Multipart body over the 1 GiB ingest limit                     |
| 415    | `unsupported_media`  | Reserved (no handler emits it today)                           |
| 500    | `internal`           | DB / I/O failure                                               |

Note: `seq_conflict` is a narrower code than `AppError::Conflict`'s generic
`conflict` — only the batch-capable item routes emit it.

## Seq / optimistic concurrency contract

Every board carries a monotonic `seq` (the event-log cursor). The rules:

- **One bump per request.** Each committed mutation — single-item write,
  batch, ingest of one file, board/group/note edit — runs in ONE transaction,
  bumps `boards.seq` exactly once, and appends ONE `board_events` row
  (`src/events/mod.rs`). Tags are global and bump nothing.
- **`base_seq` must equal the board's current seq** on
  `POST …/items/batch` and (when provided) on `PATCH …/items/{item_id}`.
  A mismatch returns **409 `seq_conflict`** with message
  `base_seq N is stale; board is at seq M`. The client then refetches
  `/changes?since=N` and rebases. Omitting `base_seq` on PATCH means
  "whatever the board is at now" (no concurrency check).
- **Gap recovery.** `GET /api/boards/{id}/changes?since=N` returns every
  event with `seq > N`, oldest first — this is how WS clients catch up after
  empty-op diffs, a `resync`, or a reconnect.
- **All-rejected batch:** if every op in a batch is rejected, nothing mutates:
  no seq bump, no event row, and the response carries the unchanged seq.
- Board deletion leaves no tombstone: `board_events` cascade-deletes with the
  board.

## DTOs

`Item` (`src/dto/mod.rs`) — note `type` is a plain string, never an enum, so
future item types need no API change:

```json
{
  "id": "uuid", "board_id": "uuid", "type": "image",
  "blob_hash": "64-hex | null",
  "x": 0.0, "y": 0.0, "width": 800.0, "height": 600.0,
  "rotation": 0.0,                "z_index": 3,
  "group_id": "uuid | null",
  "metadata": { },                "created_at": 1700000000000, "updated_at": 1700000000001
}
```

- `rotation` is degrees, clockwise. `metadata` is the merged `item_metadata`
  JSON payload, `{}` when absent.

Other DTOs:

| Type           | Fields                                                                                          |
|:---------------|:------------------------------------------------------------------------------------------------|
| `Board`        | `id, name, seq, viewport_state (json\|null), created_at, updated_at`                             |
| `BoardSummary` | `id, name, item_count, updated_at`                                                               |
| `Group`        | `id, board_id, parent_group_id (uuid\|null), name, collapsed, bg_color, opacity, created_at, locked` |
| `Note`         | `id, board_id, x, y, width, height, rotation, z_index, content_json, bg_color, opacity, created_at, updated_at` |
| `Tag`          | `id, name, color (string\|null)`                                                                 |
| `BlobInfo`     | `hash, original_filename, mime_type, byte_size, width?, height?, created_at, levels`             |
| `BlobLevel`    | `width, height` — one renderable scale of a blob                                                 |

`BlobInfo.levels` maps ready level names to dimensions. Image blobs expose
`full` plus generated `thumb`, `small`, and `medium` levels; skipped small
levels are aliases of `full` and still appear with the original dimensions.

## REST endpoints

### Health

| Method | Path          | Response                                  |
|:-------|:--------------|:------------------------------------------|
| GET    | `/api/health` | 200 `{ "status": "ok", "version": "…" }`  |

### Session

| Method | Path                 | Success |
|:-------|:---------------------|:--------|
| POST   | `/api/auth/session`  | 200 `{ "user_id", "token" }` plus an HttpOnly session cookie |

The token is valid only for the current server process. This is deliberately
local-first; persistent accounts and multi-user authorization remain later
work.

### Boards

| Method | Path                         | Success                 |
|:-------|:-----------------------------|:------------------------|
| POST   | `/api/boards`                | 201 `Board`             |
| GET    | `/api/boards`                | 200 `[BoardSummary]`    |
| GET    | `/api/boards/{id}`           | 200 `BoardSnapshot`     |
| PATCH  | `/api/boards/{id}`           | 200 `{seq, board}`      |
| DELETE | `/api/boards/{id}`           | 204                     |
| GET    | `/api/boards/{id}/changes`   | 200 `{seq, events}`     |

- **POST** body `{ "name": "…" }` — 400 when the trimmed name is empty.
- **GET `{id}`** is the single hydration payload (`BoardSnapshot`):
  `{board, seq, items, groups, notes, tags, item_tags, blobs}`. `items` are in
  paint order (ascending `z_index`); `item_tags` maps `item_id → [tag_id]`;
  `seq` is where the WS `since` cursor starts. 404 on unknown board.
- **PATCH** body `{ "name"?, "viewport_state"?, "client_id"? }` — `client_id`
  becomes the event/diff `origin` (echo suppression, like a batch's) so the
  sender's socket ignores its own viewport saves. `viewport_state` is a
  double option: explicit `null` resets the view, absent leaves it unchanged.
  400 on empty patch or blank name; 404 on unknown board.
- **DELETE** — 204; cascades items/groups/notes/events. 404 on unknown board.
- **GET `changes?since=N`** (`since` defaults to 0) — 200
  `{ "seq": <current board seq>, "events": [BoardEvent…] }` where
  `BoardEvent = { seq, origin (string|null), ops (json array), created_at }`.
  `ops` is the batch's op array verbatim (including rejected ops); creates and
  ingests are recorded as `[{"kind": "create", "item": Item}]` because
  `BatchOp` has no create variant. 404 on unknown board.

### Items

| Method | Path                                   | Success              |
|:-------|:---------------------------------------|:---------------------|
| POST   | `/api/boards/{id}/items`               | 201 `{seq, item}`    |
| PATCH  | `/api/boards/{id}/items/{item_id}`     | 200 `{seq, item}`    |
| DELETE | `/api/boards/{id}/items/{item_id}`     | 200 `{seq}`          |
| POST   | `/api/boards/{id}/items/batch`         | 200 `BatchResponse`  |

- **POST** body:
  `{ "type": "image", "blob_hash"?, "x", "y", "width", "height", "metadata"? }`.
  400 on non-finite geometry, non-positive width/height, or unknown
  `blob_hash`; 404 on unknown board. New items land on top of the z-stack —
  the one stack items and notes share (`max(items, notes) + 1`).
- **PATCH** body: an `ItemPatch` plus optional `base_seq` (flat, not nested):

  ```json
  { "base_seq": 42, "x": 10.0, "rotation": 90.0, "add_tag_ids": ["uuid"] }
  ```

  `ItemPatch` fields (all optional, absent = unchanged): `x, y, width,
  height, rotation, z_index, group_id, metadata, add_tag_ids, remove_tag_ids`.
  Tag assignment rides inside the patch — there are no per-tag HTTP calls.
  **`metadata` is a JSON merge patch** (RFC 7396, SQLite `json_patch`): keys
  it names are set, `null` deletes a key, every other key is kept. Clients
  send only the keys they change — never the whole object — so pipeline keys
  (`dominant_colors`, `phash`) survive client edits.
  `group_id` in a patch can only **set** a group; clearing rides the
  `set_group` batch op (plain `Option` can't distinguish absent from null).
  400 on empty patch, unknown group (`bad_request`), or unknown tag; 404 on
  unknown item/board; **409 `seq_conflict`** on stale `base_seq`.
- **DELETE** — 200 `{seq}`; 404 when the item doesn't exist on that board.
- **POST `batch`** — see the next section.

### Batch (`POST /api/boards/{id}/items/batch`)

Request (`BatchRequest`). This is the one write path for board ops — the
WebSocket is receive-only:

```json
{
  "base_seq": 42,
  "client_id": "c1",
  "ops": [ { "op_id": "uuid", "kind": "move", "item_ids": ["uuid"], "dx": 10, "dy": 5 } ]
}
```

`client_id` is the echo-suppression token: the broadcast diff's `origin` is
set to it (when non-empty) so the sender ignores its own diff. REST
single-item writes pass an empty client id and record `origin: null`.

`BatchOp` variants (`kind` is the serde tag, snake_case):

| `kind`      | Fields (besides `op_id`)            | Effect                                            |
|:------------|:------------------------------------|:--------------------------------------------------|
| `move`      | `item_ids`, `dx`, `dy`              | Relative translate of each item                   |
| `update`    | `item_id`, `fields` (`ItemPatch`)   | Apply a patch (incl. tag add/remove, metadata)    |
| `delete`    | `item_ids`                          | Delete items                                      |
| `set_group` | `item_ids`, `group_id` (nullable)   | Assign group; `null` ungroups                     |
| `set_z`     | `order` (array of item ids)         | Explicit z-order: `z_index` = position in `order` (items only — prefer `update` with `z_index`, which shares the note z space) |
| `restore_item` | `item` (full `Item`), `tag_ids`  | Insert an item with a client-chosen id (undo of delete; duplicate) |
| `put_note`  | `note` (full `Note`)                | Upsert a note (create, edit, transform, z)        |
| `delete_notes` | `note_ids`                       | Delete notes                                      |
| `restore_group` | `group` (full `Group`)          | Insert a group with a client-chosen id            |
| `remove_group` | `group_id`                       | Delete an EMPTY leaf group (`group_not_empty` otherwise) |
| `set_group_locked` | `group_id`, `locked`         | Lock / unlock a group (§6 RULE 3)                 |
| `set_group_style` | `group_id`, `bg_color` (nullable), `opacity` | Group background (`invalid_opacity` outside 0–1) |

Response (`BatchResponse`):

```json
{ "seq": 43, "applied": ["op-uuid"], "rejected": [{ "op_id": "op-uuid", "reason": "item_not_found" }] }
```

Semantics (`src/services/item_service.rs`):

- `base_seq` must equal the board's current seq → else **409 `seq_conflict`**.
- All ops validate-then-apply inside ONE transaction → ONE seq bump, ONE
  event row. Per-op validation happens **before** that op mutates, so a
  rejected op leaves no partial writes; a rejected op never aborts the batch.
- Rejection reasons: `item_not_found`, `group_not_found`, `tag_not_found`.
- The event row stores the batch **verbatim** (rejected ops included) so
  `/changes` replays exactly what the client sent; the WS diff carries only
  the ops that actually applied.
- All-rejected batch: no bump, no event, response `seq` is the unchanged
  current seq.
- 404 on unknown board.

### Groups

| Method | Path                              | Success            |
|:-------|:----------------------------------|:-------------------|
| POST   | `/api/boards/{id}/groups`         | 201 `{seq, group}` |
| PATCH  | `/api/boards/{id}/groups/{gid}`   | 200 `{seq, group}` |
| DELETE | `/api/boards/{id}/groups/{gid}`   | 204                |

- **POST** body `{ "name"?, "parent_group_id"? }` (both optional; name
  defaults to empty). 404 on unknown board; 400 when the parent is the group
  itself, doesn't exist, or belongs to another board.
- **PATCH** body `{ "name"?, "collapsed"?, "parent_group_id"? }` —
  `parent_group_id` is a double option: `null` moves the group to the root.
  400 on empty patch / bad parent; 404 when no such group on this board.
- **DELETE** — children cascade; member items are ungrouped by the schema.
  404 when no such group on this board.

### Notes

| Method | Path                            | Success           |
|:-------|:--------------------------------|:------------------|
| POST   | `/api/boards/{id}/notes`        | 201 `{seq, note}` |
| PATCH  | `/api/boards/{id}/notes/{nid}`  | 200 `{seq, note}` |
| DELETE | `/api/boards/{id}/notes/{nid}`  | 204               |

- **POST** body: `{ "x"?, "y"?, "width"*, "height"*, "rotation"?, "z_index"?,
  "content_json"?, "bg_color"?, "opacity"? }` (`*` required; `x`/`y` default
  0, `content_json` defaults `{}`, `opacity` defaults 1.0, an omitted
  `z_index` lands on top of the shared item/note stack). 404 on unknown board.
- **PATCH** body: any of `x, y, width, height, content_json, bg_color,
  opacity`. `bg_color` is a double option: `null` clears the color. 400 on
  empty patch; 404 when no such note on this board.

### Tags (global — no seq, no event log, no broadcast)

| Method | Path             | Success       | Errors                        |
|:-------|:-----------------|:--------------|:------------------------------|
| GET    | `/api/tags`      | 200 `[Tag]`   | —                             |
| POST   | `/api/tags`      | 201 `Tag`     | 400 blank name; 409 duplicate |
| PATCH  | `/api/tags/{id}` | 200 `Tag`     | 400 empty patch/blank name; 404; 409 duplicate |
| DELETE | `/api/tags/{id}` | 204           | 404                           |

- **POST** body `{ "name", "color"? }`. Names are unique case-insensitively;
  duplicates map to **409 `conflict`** (not `seq_conflict`).
- **PATCH** body `{ "name"?, "color"? }` — `color` is a double option:
  `null` clears it.
- Deleting a tag cascades its `item_tags` links. Tag **assignment** to items
  rides item patches (`add_tag_ids` / `remove_tag_ids`), never these routes.

### Ingest — `POST /api/boards/{id}/items:ingest`

Multipart upload of one or more files. The `:ingest` segment is a full
literal (axum 0.8 / matchit), so it coexists with `/items/{item_id}`.
Composition: **1 GiB body limit, no request timeout** (slow uploads must not
be killed).

**Part conventions:**

- Any part named **`meta`** is a JSON object mapping **filename → position**:
  `{ "photo.png": { "x": 100.0, "y": 40.0 } }`. Each axis is independently
  optional; a missing axis falls back to the cascade. The part may appear
  before or after the file parts. Invalid JSON → 400 `bad_request`.
- Every other part is a **file**. Files stream straight into the blob store
  (SHA-256 hashed, MIME sniffed) — never buffered whole in memory.
- Files with no `meta` entry cascade down-right from the origin in 24 px
  steps.

**Response: 202 Accepted** (accepted for processing; derivatives are async):

```json
{
  "seq": 57,
  "items": [
    {
      "item_id": "uuid",
      "blob_hash": "64-hex",
      "mime_type": "image/png",
      "width": 256.0, "height": 256.0,
      "dedup": false,
      "poster": "pending",
      "item": { "…": "the created Item, as in a snapshot" },
      "blob": { "…": "its BlobInfo, as in a snapshot (ready levels)" }
    }
  ]
}
```

- `item` / `blob` let a client show the files at once without refetching
  the board (the app inserts them, then places them through its batch
  queue; the WebSocket catch-up skips creates it already holds).

- One entry per file, in multipart order. `seq` is the board seq after the
  last committed file (each file commits its own transaction: blob row +
  item + event + poster job, atomically — a true outbox).
- `dedup: true` when the same content hash was already in the store; the new
  item still points at the existing blob.
- `poster` is **`"pending"`** in the immediate 202 response and becomes ready
  asynchronously when the poster job completes.
- Every file is routed by its sniffed MIME to one **item type handler**
  (`src/item_types.rs`), which sets the item `type`, probes the intrinsic
  size and names the poster job:

  | MIME        | `type`  | Placement (world px)                          | Poster job     |
  |:------------|:--------|:----------------------------------------------|:---------------|
  | `image/…`   | `image` | true size, long edge capped at 1600 (else 256²) | `pyramid`      |
  | `video/…`   | `video` | the picture's size as shown (ffprobe: frame size × sample aspect ratio, turned by its rotation), capped at 1600 (else 480×270) | `media_poster` |
  | `audio/…`   | `audio` | 480×120 (a waveform strip)                    | `media_poster` |
  | `model/…`, `application/x-blender` | `model` | 640×480 viewport | none (the client renders) |
  | anything    | `file`  | 200×240 card                                  | none           |

  Video/audio also get `metadata.duration` (seconds) from ffprobe.
  `media_poster` renders a frame (1 s in) or a waveform with ffmpeg and runs
  it through the pyramid — every scaled level is a real WebP, never an alias
  of the media bytes. ffmpeg/ffprobe come from `PATH` or
  `REFTHING_FFMPEG` / `REFTHING_FFPROBE`; without them media still ingests
  (default placement, no poster) and the client draws a card.
- Errors: 404 unknown board, 400 invalid `meta` part, 413 over the 1 GiB
  limit. A crash between store and commit leaves at worst an unreferenced
  blob, which the GC sweeps.

### Fetch — `POST /api/boards/{id}/items:fetch`

Pictures dragged in from a web browser: the drag carries addresses, so the
server downloads them and lands each like a dropped file.

```json
{ "urls": ["https://example.com/a.jpg"], "x": 120.0, "y": 40.0 }
```

- `urls`: 1–16 addresses. `x` / `y` (optional): the first file's top-left;
  later ones cascade down-right in 24 px steps.
- **Response: 202**, the ingest response plus the addresses that did not
  become items: `{ "seq", "items": [ … as above … ], "failed": [{ "url",
  "reason" }] }`. `reason` is a few words for a notice ("that address isn't
  a picture", "larger than 256 MB", "the site answered 404 Not Found", …).
- Downloads follow `SECURITY.md` → "Dragged addresses": `http(s)` only, never
  this computer or a link-local / multicast / broadcast address (checked for
  every address a name resolves to, and again on each of at most 5
  redirects; private networks are allowed), no proxy, no cookies, at most
  256 MB, and only pictures, video and audio are kept.
- Errors: 404 unknown board, 400 no addresses or more than 16. One address
  failing is reported in `failed`, not as an error.

### YouTube lookup — `POST /api/youtube:resolve`

`{ "id": "dQw4w9WgXcQ" }` → **200** `{ "id", "title", "author", "thumb" }`:
the video's title and channel (YouTube's oEmbed) and its best thumbnail,
stored as a blob (`thumb` is its `BlobInfo`). Either part is `null` when its
lookup failed (offline): the board still makes the `youtube` item, which
then draws as a card. 400 for an id that isn't 11 of `A–Z a–z 0–9 - _`. The
lookups go out under the same rules as `items:fetch`. The item itself is
made by the client (`restore_item`, `type = youtube`).

### Texture and font upload — `POST /api/blobs`

Multipart; the first file part is streamed into the blob store and the
`blobs` registry (idempotent, deduplicated like ingest) with **no item**.
Images and `.ttf` / `.otf` fonts only (415 otherwise). **201** `{ hash, mime_type, byte_size }`. A 3D
model item refers to the hash from its metadata
(`model.textures.<color|metalness|roughness|normal|ao|mro>`), which keeps
the blob out of GC and puts it in the board's zip export. A note refers to its
font's files from its style (`style.font.files[].hash`), which puts them in the
export too; fonts are never collected.

### Blobs — `GET /blob/{hash}/{level}`

Content-addressed byte serving. No compression layer (media is already
compressed). `hash` is the 64-char lowercase hex SHA-256 from ingest.

| Level                    | Phase 3 behavior                                             |
|:-------------------------|:-------------------------------------------------------------|
| `full`                   | 200 — original bytes, streamed (never buffered whole); a single `Range: bytes=…` gets 206 / 416 |
| `thumb` `small` `medium` | 200 generated WebP or ready original-byte alias; pending jobs return 404 + `X-Derivative: pending` |
| `model`                  | 3D viewer bytes: GLB / glTF / FBX as stored (like `full`); a `.blend` converted to GLB by headless Blender on first request and cached (`deriv/…/model.glb`). 422 + a plain-text reason when it can't be (no Blender, unreadable file) |
| anything else            | 404 (plain)                                                  |
| unknown hash             | 404 `not_found`                                              |

Successful `full` responses carry:

- `Content-Type`: the blob's sniffed MIME; `Content-Length`;
  `Accept-Ranges: bytes`; and `X-Content-Type-Options: nosniff`.
- Range: one `bytes=a-b`, `a-` or `-suffix` range answers **206** with
  `Content-Range` (live video/audio seeking). A start past the end is
  **416** with `Content-Range: bytes */size`. Multiple ranges, other units or
  malformed headers are served whole (200).
- `Cache-Control: public, max-age=31536000, immutable` — the URL is
  content-addressed, so bytes never change.
- `ETag: "{hash}-full"` (strong). A matching `If-None-Match` (exact member or
  `*`, per RFC 9110) gets **304** with the same cache headers.

The `X-Derivative: pending` header exists so the frontend can fall back to
`full` without probing.

### Plugins (VST) — `/api/vst`

Plugins run in a separate helper program (`vst-host/`, see its README),
started when a board has plugins to play. A server without the helper
answers `available: false` and loads nothing. No request timeout: a scan,
or a slow plugin opening, takes as long as it takes. Nothing here takes a
file path — a plugin is named by the `uid` the host's scan gave it, a graph
by its board, and the folder that is opened is the one the host looks in.

| Method | Path | Body | Success |
|:-------|:-----|:-----|:--------|
| GET    | `/api/vst` | — | 200 `{ available, plugins: [{uid, name, vendor, version, category, instrument, file}], skipped: [file name], scanned, stale, limit, max_limit }` (`file`: the plugin file's name, never its folder — how a dropped `Name.vst3` is matched to an installed plugin; `stale`: plugin files came, went or changed since the last scan — the app then scans again by itself, there is no scan for the user to ask for) |
| POST   | `/api/vst/scan` | — | 200, the same shape, after looking through the system's VST3 folders again (only new and changed plugin files are opened) |
| POST   | `/api/vst/folder` | — | 204: the folder the system's VST3 plugins are in is shown in the file manager (the menu's **Open Folder**). The host names the folder — the system-wide VST3 folder, or the user's own where there is none — and the server shows it only if it is a folder that exists. `409` without a host, or when it could not be shown |
| GET    | `/api/vst/audio` | — | 200 `{ available, outputs: [name], output, device: {name, sample_rate, buffer_size, peak} \| null, device_error?, midi_inputs, limit, max_limit }` |
| PUT    | `/api/vst/audio` | `{ "output"?: name \| null, "limit"?: 1–10 }` | 200, as GET. Only what is named changes; `output: null` is the system default; 400 on a limit out of range |
| PUT    | `/api/vst/graph` | `{ "board_id": uuid \| null, "reload"?: item id, "restart"?: bool }` | 200 `GraphStatus` |
| POST   | `/api/vst/note` | — | 204: a short middle C into the loaded instruments |
| GET    | `/api/vst/nodes/{item_id}/frame` | `?width=<px>`, `If-None-Match` | 200 `image/jpeg` — a picture of the plugin's editor as it is drawing itself now; 304 when it is still the picture the `ETag` names; 204 when there is none yet (the editor has only just opened) or it is in a window of its own. See below |
| PUT    | `/api/vst/nodes/{item_id}/place` | `{ "x", "y", "width", "height", "visible": [x, y, w, h], "holes"?: [[x, y, w, h]] }` | 200 `{ placed, windowed, pending, shown, w, h, scale, zoom, fixed, generic }` — the editor has its place over the app's page, and is there whenever the pointer is on it. See below |
| DELETE | `/api/vst/nodes/{item_id}/place` | — | 204: the editor is out of the app's window again |
| POST   | `/api/vst/nodes/{item_id}/editor` | — | 200 `{ generic }` — the plugin's editor is shown in a window of its own (`generic`: the host's plain controls stand in for a plugin without one) |
| DELETE | `/api/vst/nodes/{item_id}/editor` | — | 204 |

**`PUT /api/vst/graph`** makes the host run that board's plugins — its
items of type `vst`, cabled as their metadata says (`docs/data-model.md`) —
and only those; `null` unloads everything. One board plays at a time. The
server reads the board from its own database, so a client sends this after
its batch has landed, and again whenever the board's plugins or cables
change. `GraphStatus`:

```json
{
  "board_id": "…",
  "host": "running",
  "nodes": [
    { "id": "<item id>", "status": "loaded", "name": "Vital", "instrument": true,
      "inputs": 0, "outputs": 2, "editor": true, "open": false }
  ],
  "device": { "name": "Speakers", "sample_rate": 48000, "buffer_size": 480, "peak": 0.0 },
  "limit": 10
}
```

(`peak` is the loudest sample played since the device was last asked about,
0–1 — enough to tell that sound is coming out.)

- `host`: `running`; `idle` (nothing to play, so none was started);
  `stopped` (it keeps ending by itself — three times in a minute — and is
  not started again until asked with `restart` or `reload`; `error` says
  so); `unavailable` (no helper program, or it would not start).
- A node's `status`: `loaded`; `missing` (that plugin isn't installed
  here); `failed` (it would not open; `error` may say why); `over_limit`
  (more plugins than the limit — the newest items wait); `crashed` (the host
  ended while opening it; skipped until `reload` names its item); `stopped`
  / `unavailable` (the host's state).
- Whatever isn't cabled into another loaded plugin plays to the audio
  device (`device`; `device_error` when it would not open).
- The limit is Settings' (`PUT /api/vst/audio`), never above `max_limit`
  (10).

Host commands refused or failed come back as **409** `conflict` with the
host's message (for instance opening the window of a plugin that isn't
loaded).

A plugin's own settings are saved by the server, not by clients: the host
hands back the plugin's state a few seconds after it last changed (and when
its window closes or it is unloaded); the server stores it as a blob and
merges `vst_state` into the item's metadata — an ordinary `diff` to every
client.

**A plugin's editor, in its node.** The plugin draws its own editor, in the
host's process; the app shows it two ways.

- **Pictured** — `GET …/frame`. The host keeps the editor open out of
  sight and hands over a JPEG of it. `width` asks for it no wider than that
  (the node is small on screen); `ETag` is a fingerprint of the picture, so
  a client polling with `If-None-Match` gets 304 until the editor changes.
  Every answer (200, 204, 304) carries the header `X-Vst-Editor`, JSON:
  `{ "w", "h", "scale", "zoom", "fixed", "generic", "placed", "shown" }` —
  the editor's own size in logical pixels, physical pixels per logical one
  on the screen it is on, how many times that size the plugin is drawing it
  now, whether the plugin draws it at its own size only, whether the host's
  plain controls stand in for an editor the plugin doesn't have, whether it
  has a place in the app (below) and is up there now — or
  `{ "windowed": true }` while it is in a window of its own. The client
  keeps `w`/`h` on the item (`vst_view`, `docs/data-model.md`) and sizes
  the node to it. An editor nobody has asked about for 20 s is closed again.
- **Live** — `PUT …/place`, in the desktop app only. The editor is given
  its place over the app's page: its top-left corner at `x`, `y`, `width`
  by `height` across (1–8192 each, else 400), to be seen only inside
  `visible` and not in any of the `holes` (what the page has over it:
  menus, toasts, other nodes) — all physical pixels from the page's
  top-left corner. From then on the *host* watches the pointer: the moment
  it is over that place, and over the app, the editor's own window is laid
  there; when the pointer has left, it is taken away again. The page never
  shows or hides it, and no click or key passes through the app on its way
  to the plugin.
  - `board_buttons` (optional, 0–7; more is 400): the mouse buttons that
    stay the board's on the editor — bit 0 the left, 1 the middle, 2 the
    right. The page sends the ones its bindings give to panning and
    drag-zooming. A press of one on the editor takes the editor away and
    reaches the page as a press there; so does a turn of the wheel the
    plugin does nothing with (`vst-host/README.md`, "What stays the
    board's").
  - The plugin is asked to draw its editor `width` wide — as a host asks
    for a denser screen — between half and three times its own size.
    `pending: true` (and `placed: false`): asked, not that size yet; send
    the placement again shortly. `fixed: true`: this plugin draws at its
    own size only (it kept it, or it draws in a web view), and has a place
    only when `width`/`height` are that size.
  - `placed: false` also when nothing of it would show, the app's window is
    minimised, there is no app window (a browser client), or it is
    `windowed`. `unsupported: true`: the host is an older one that can't do
    this; don't ask again.
  - `shown`: it is up right now. Changes come as `vst_editor` jobs (below).
  - The window it goes over is always the server's own process's: the
    request can't name one. A placement lasts three seconds unless it is
    sent again — a page that is reloaded or stuck never leaves an editor
    over the app — and `DELETE …/place` ends it at once. At most 64 holes
    (400).

## WebSocket — `GET /api/boards/{id}/ws`

Query params: `client_id={uuid}` (required), `since={seq}` (optional). 404 on
unknown board. No timeout, no compression.

**Receive-only.** The socket delivers changes; it never takes them. Writes
go to `POST /api/boards/{id}/items/batch`, whose response carries the new
seq even when every op was rejected. Any text or binary frame a client
sends is answered with an `error` frame (`code: "receive_only"`) and changes
nothing; the connection stays up.

`since` is the client's event-log cursor; it is only **traced** server-side —
gaps between `since` and the hello seq are **not** replayed over the socket.
The client recovers them via `GET /changes?since=` over REST. (The server
subscribes before reading seq, so a client whose cursor equals the hello seq
is genuinely current.)

### Server → client envelopes

All are JSON text frames, tagged by `type` (snake_case):

| `type`   | Payload                                    | Meaning                                                        |
|:---------|:-------------------------------------------|:---------------------------------------------------------------|
| `hello`  | `{board_id, seq, server_time}`             | First frame after upgrade; `seq` is the client's new base      |
| `diff`   | `{board_id, seq, origin, ops: [BatchOp]}`  | A committed mutation                                           |
| `resync` | `{seq}`                                    | This receiver lagged past the 256-message room ring buffer     |
| `job`    | `{kind, payload}`                          | Background job progress, including `poster_ready`               |
| `error`  | `{code, message}`                          | A frame the client sent was refused (`receive_only`; not fatal) |

- **`diff` / echo suppression:** `origin` is the mutating client's
  `client_id` (or `null` for server-attributed REST writes). A client whose
  id matches `origin` ignores the diff — its state is already optimistic.
  `ops` contains only the **applied** ops of the batch.
- **Empty-op diffs:** creates (single POST, ingest) and board/group/note
  mutations have no `BatchOp` shape, so they broadcast `ops: []` — a pure
  seq-advance signal. The client refetches `/changes?since=` to reconcile.
- **`resync` rule:** if a receiver falls more than 256 messages behind
  (tokio broadcast `Lagged`), the server sends `resync` with the board's
  current seq **instead of dropping the socket**. The client then refetches
  `/changes?since=<its cursor>`.
- **`job`:** forward-extensible envelope, e.g.
  `{ "type": "job", "kind": "poster_ready", "payload": { "blob_hash": "…",
  "item_id": "…", "levels": ["thumb", "small", "medium", "full"] } }`.
  `payload` is per-kind. The `pyramid` and `media_poster` jobs emit
  `poster_ready` after derivative rows and files are ready; `levels` names
  every ready level. (Clients also accept the older `sizes: [64, 256, 1024]`
  shape.)
- **`job` kinds from the plugin host** (sent to the board whose plugins are
  playing): `vst_host_stopped` `{ "plugin": "<uid>" | null }` — the host
  ended by itself; `plugin` is the one it was opening, now left out until
  reloaded; `vst_editor_closed` `{ "item_id" }` — the user closed a
  plugin's window; and `vst_editor` `{ "item_id", "state", "button" }` — what
  the pointer did to an editor that has a place in the app: `state` is
  `shown` (it came onto it: the editor is up), `hidden` (it left: the
  editor is gone, and a fresh picture is worth asking for) or `pressed`
  (a mouse button went down on it; `button` 0 left, 1 middle, 2 right, else
  `null`). See "Plugins (VST)".
- **`error`:** the REST envelope's shape. The only one sent today is
  `receive_only`, the answer to any frame a client sends.

### Client → server frames

None. The socket is receive-only: a text or binary frame is answered with an
`error` frame (`code: "receive_only"`) and changes nothing. Ping/pong is
handled automatically by axum.

Writes go through REST. The bundled frontend's `BatchQueue` posts one batch
at a time with the seq returned by the previous one. On `seq_conflict` it
refetches and resends the same ops (they are absolute, so they rebase
cleanly; up to 3 tries), and any refetch re-applies ops still in flight so
the screen never shows a write being undone. (Pipelining several batches
against the same `base_seq` gets every one after the first rejected as
`seq_conflict`, and an all-rejected batch broadcasts no diff — which is why
the REST response, not the socket, is what a writer waits for.)

## Phase 4+

The image pyramid is implemented in Phase 3. The frontend selects levels by
on-screen size and falls back to `full` while a requested derivative is
pending — for images only: a video/audio blob's `full` is the media itself,
so media posters clamp to `medium` and show a card until one is ready.
