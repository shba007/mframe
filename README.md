<p align="center">
  <img src="./public/logo.svg" alt="MFrame Logo" width="72" />
</p>

<h1 align="center">MFrame</h1>

<p align="center">
  <strong>Local peer-to-peer wallpaper changer & sync app for Windows and Android.</strong>
</p>

<p align="center">
  <img src="./public/screenshot.png" alt="MFrame Screenshot" width="100%" />
</p>

---

## Stack

- **Shell:** Tauri `2.13` (Rust 2024 edition)
- **Frontend:** Vue `3.5` (Composition API), Tailwind CSS `4.3`, TypeScript `7.1`, Pinia `4.1`, Vue Router `5.7`
- **Tooling:** Vite+ (`vite-plus@1.11.1`) — dev, build, lint (`vp lint`), format (`vp fmt`), test (`vp test`)
- **Networking:** `mdns-sd` (`_mframe._tcp.local.`) + embedded `axum` peer server (`:47831`) with QR + 6-digit TOTP pairing PIN and per-IP rate limiting

## Pages

1. **Frames (`/`)** — Flat editorial wallpaper grid (`system` / `light` / `dark` theme mode) with a tab per collection (icon and count) and `DUAL` / aspect badges loaded from configurable JSON registries (`public/store/curated.json` by default; `public/store/celebs.json` and `public/store/surreal.json` are opt-in only).
2. **Preview & Apply (`/wallpaper/:id`)** — Edge-to-edge preview with Back, extracted color palette, metadata, dual-variant badge, and Apply controls (`All monitors` / `Primary monitor` on Windows; `Home` / `Lock` / `Both` on Android) plus peer sync toggle.
3. **Devices (`/devices`)** — QR code pairing (show/scan/paste), discovered & paired LAN devices, and manual IP + OTP pairing fallback.
4. **Settings (`/settings`)** — Appearance toggle, device name, auto-apply synced wallpapers, default remote target, and registry source management (bundled `/store/...`, remote `http(s)://`, `file://`, or local filesystem paths).

## Sync

Paired devices always settle on the newest wallpaper, wherever it was picked.

- **Chains work.** If A is paired with B, and B with C, a wallpaper picked on A reaches C through B, and the other way round. A and C do not become paired. Pictures and videos that exist only on A travel along.
- **Offline devices catch up.** Every running device compares wallpapers with its paired devices at launch and every two minutes. B keeps the files, so A may be gone by then. MFrame has to be running on a device for it to receive or pass on anything.
- **Each device decides for itself.** With _Auto-apply synced wallpapers_ off, a device keeps its own wallpaper and still passes the new one on.
- All devices in a chain need version 0.1.8 or later: older ones refuse wallpapers that come from a device they are not paired with.

## Updates

MFrame looks for a new GitHub release at launch and every six hours; **Settings** shows the installed version and can check at once. Windows, macOS and Linux download it in the background and install it on **Apply**, or at the next launch after **Later**. Android offers **Update**, downloads the APK and opens the system installer, which has to be confirmed.

A release is made when the `ci(release): update version` pull request, which every push to `develop` opens, reaches `main`. Its version number is always higher than the last one.

## Store & Outpainting Pipeline

Lightweight bundled JSON registries live in `public/store/`, while local downloaded/outpainted images live in the gitignored root `store/` directory (so installers stay small and fast):

```text
public/store/
├── curated.json      # Default registry (committed)
├── live.json         # Default registry: video wallpapers (committed)
├── celebs.json       # Opt-in registry (committed)
└── surreal.json      # Opt-in registry (committed)

store/                # Gitignored local images & local-only registries
├── curated-local.json
├── curated/          # <id>-landscape.* and <id>-portrait.*
└── celebs/
```

### Live wallpapers

Live wallpapers have their own registry (`public/store/live.json`) and their own optimization pipeline, the counterpart of the outpaint one:

```bash
bun tools/live.mjs                 # writes store/live/ and store/live-local.json
```

Then add `store/live-local.json` in **Settings → Registries**. `public/store/live.json` only links to the source clips (real footage from Mixkit), so they stream unoptimized and do not loop cleanly until the pipeline has run. The gallery and preview mark every wallpaper **Live** or **Static**.

An item may also set `video` (a local path, `/store/...` or `http(s)://` link to an MP4 or WebM of up to 200 MB). Windows plays it behind the desktop icons over the item's still `url`. Android plays it as a live wallpaper, which you confirm once on a system screen. A video stored on the PC is sent to paired phones along with the wallpaper.

A registry is one collection tab. Its optional `icon` is inline SVG (starting with `<svg`, up to 8 KB) shown beside its `name`:

```json
{ "version": "1.0.0", "name": "Curated", "icon": "<svg viewBox=\"0 0 24 24\">…</svg>", "items": [] }
```

Each wallpaper item supports optional orientation variants so desktop and mobile receive natively framed artwork from a single synced item:

```json
{
  "id": "alpine-valley-glow",
  "url": "C:/path/to/repo/store/curated/alpine-valley-glow-landscape.jpg",
  "orientation": "universal",
  "variants": {
    "landscape": "C:/path/to/repo/store/curated/alpine-valley-glow-landscape.jpg",
    "portrait": "C:/path/to/repo/store/curated/alpine-valley-glow-portrait.png"
  }
}
```

To make a wide and a tall version of each wallpaper, with the whole original kept in both, using a local image model (see [tools/README.md](tools/README.md)):

```bash
RUNE_API_KEY=<your-key> bun tools/outpaint.mjs --registry curated
RUNE_API_KEY=<your-key> bun tools/outpaint.mjs --registry celebs
```

## Commands

```bash
bun install
bun run dev            # Browser preview (Vite+)
bun run lint           # Vite+ oxlint
bun run format         # Vite+ oxfmt
bun run test:unit      # Unit tests (Vitest)
bun run build          # Production frontend build
bun run tauri:dev      # Desktop dev (Windows)
bun run tauri:build    # Desktop build
```