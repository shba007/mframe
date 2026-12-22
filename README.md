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

1. **Frames (`/`)** — Flat editorial wallpaper grid (`system` / `light` / `dark` theme mode) with orientation filters (`All`, `Fits screen`, `Desktop`, `Mobile`) and `DUAL` / aspect badges loaded from configurable JSON registries (`public/store/curated.json` by default; `public/store/celebs.json` is opt-in only).
2. **Preview & Apply (`/wallpaper/:id`)** — Edge-to-edge preview with Back, extracted color palette, metadata, dual-variant badge, and Apply controls (`All monitors` / `Primary monitor` on Windows; `Home` / `Lock` / `Both` on Android) plus peer sync toggle.
3. **Devices (`/devices`)** — QR code pairing (show/scan/paste), discovered & paired LAN devices, and manual IP + OTP pairing fallback.
4. **Settings (`/settings`)** — Appearance toggle, device name, auto-apply synced wallpapers, default remote target, and registry source management (bundled `/store/...`, remote `http(s)://`, `file://`, or local filesystem paths).

## Store & Outpainting Pipeline

Lightweight bundled JSON registries live in `public/store/`, while local downloaded/outpainted images live in the gitignored root `store/` directory (so installers stay small and fast):

```text
public/store/
├── curated.json      # Default registry (committed)
└── celebs.json       # Opt-in registry (committed)

store/                # Gitignored local images & local-only registries
├── curated/          # <id>-landscape.* and <id>-portrait.*
└── celebs/
```

Each wallpaper item supports optional orientation variants so desktop and mobile receive natively framed artwork from a single synced item:

```json
{
  "id": "alpine-valley-glow",
  "url": "/store/curated/alpine-valley-glow-landscape.jpg",
  "orientation": "universal",
  "variants": {
    "landscape": "/store/curated/alpine-valley-glow-landscape.jpg",
    "portrait": "/store/curated/alpine-valley-glow-portrait.png"
  }
}
```

To download native images and outpaint missing orientation variants using an OpenAI-compatible image editing API (see [tools/README.md](tools/README.md)):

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