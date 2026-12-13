# Releasing RefThing

Releases are built by GitHub Actions (`.github/workflows/release.yml`) on a
clean Windows runner — not on a dev machine, so the no-MSVC link shim
(`docs/prerequisites.md`) never touches a release.

## Cutting a release

1. Bump the version in **`src-tauri/tauri.conf.json`** (the app's version —
   what the updater compares) and, to keep them in step,
   `src-tauri/Cargo.toml`.
2. Commit to `main` and push.
3. Tag and push the tag:

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

The workflow checks the tag matches the version, builds the NSIS installer
(per-user install, no admin), signs the update package, and publishes the
release with:

- `RefThing_<version>_x64-setup.exe` — the installer people download;
- `RefThing_<version>_x64-setup.exe.sig` — its update signature;
- `latest.json` — what installed copies read to find updates.

## Updates

Installed copies check
`https://github.com/POYZINIS/RefThing/releases/latest/download/latest.json`
a few seconds after starting (quietly — offline is fine) and from
**Settings → Updates**. A newer version shows a toast; installing waits for
the user, downloads the installer, checks its signature against the public
key in `tauri.conf.json` (`plugins.updater.pubkey`), and runs it. The repo
must be public for this URL to work.

## The signing key

Updates are signed with a private key that is **not** in the repo:

- on the maintainer's machine: `%USERPROFILE%\.tauri\refthing-updater.key`
  (no password; `.pub` beside it);
- in the repo's Actions secrets: `TAURI_SIGNING_PRIVATE_KEY` (the key
  file's contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (empty).

A local `npm run build:app` (and `RefThing.bat`) doesn't need the key: when
`TAURI_SIGNING_PRIVATE_KEY` isn't in the environment, the app and installer
are built without the update package (`src-tauri/tauri.unsigned.conf.json`)
— fine to run, not something installed copies could update to. Set the
variable to get a signed one locally.

**Back the key up.** If it's lost, installed copies can never be updated
again — they only accept updates signed by it (a new key means people
reinstall by hand).

## Plugins (VST)

The plugin host (`vst-host/`, `refthing-vst-host.exe`) is in a release
only while the repository variable `SHIP_VST_HOST` is `true` (Settings →
Secrets and variables → Actions → Variables, or `gh variable list`). It
has been `true` in this repository since v0.4.0. The workflow then builds
the host on the runner (it has the MSVC tools, CMake and Ninja; JUCE is
downloaded during the build) and passes
`--config src-tauri/tauri.vst.conf.json`, which bundles the exe and its
licence file beside the app. Without the variable the workflow does what
it did before plugins, and the installed app simply has none.

What turning it on means:

- **Licence.** RefThing is MIT (`LICENSE`). The host is a separate program
  built on JUCE, which is dual-licensed: AGPLv3, or a commercial JUCE
  licence. The project holds no commercial one, so a release that carries
  the host carries that one program under the **AGPLv3**: its licence file
  (`refthing-vst-host.LICENSES.txt`, written by the host's build) goes in
  the installer beside it, and its source must be public — this repository
  at the release's tag (the release notes say so when the variable is set).
  See `vst-host/README.md` → "Licence". Turn the variable off again
  (`gh variable delete SHIP_VST_HOST`) and releases carry no JUCE code,
  and no plugins.
- **A failed host build stops the release.** The job ends before the
  installer is built, so no release goes out without the host while the
  variable is set. v0.4.0 was the first release built this way: the host
  built on the runner, and the installer carries `refthing-vst-host.exe`
  and its licence file. After a release, the installed app has both beside
  it, and Settings → Audio lists your output devices.

A local `npm run build:app` builds and bundles the host whenever the C++
toolchain is there (`REFTHING_NO_VST_HOST=1` leaves it out) — keep that in
mind before handing a locally built installer to anyone.

## Not yet

- The installer isn't Authenticode code-signed, so Windows SmartScreen
  warns on first run ("More info → Run anyway"). Fixing that needs a code
  signing certificate.
