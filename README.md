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

1. **Frames (`/`)** — Flat editorial wallpaper grid (`system` / `light` / `dark` theme mode) with a tab per collection (icon and count), loaded from configurable JSON files. Nature, Places, Abstract and People in `public/store/` come with the app. Each wallpaper is one tile, shown in its best version for this screen.
2. **Preview & Apply (`/wallpaper/:id`)** — Edge-to-edge preview with Back, extracted color palette, metadata, a choice of motion, style and shape, and Apply controls (`All monitors` / `Primary monitor` on Windows; `Home` / `Lock` / `Both` on Android) plus peer sync toggle.
3. **Devices (`/devices`)** — QR code pairing (show/scan/paste), discovered & paired LAN devices, and manual IP + OTP pairing fallback.
4. **Settings (`/settings`)** — Appearance toggle, device name, auto-apply synced wallpapers, default remote target, and registry source management (bundled `/store/...`, remote `http(s)://`, `file://`, or local filesystem paths).

## Sync

Paired devices always settle on the newest wallpaper, wherever it was picked.

- **Chains work.** If A is paired with B, and B with C, a wallpaper picked on A reaches C through B, and the other way round. A and C do not become paired. Pictures and videos that exist only on A travel along.
- **A lost pairing shows.** If a device no longer accepts another one, it is marked "Needs pairing again" on the Devices page, and every wallpaper that does not get there is reported with a **Pair again** button. Removing a pairing tells the other device.
- **Offline devices catch up.** Every running device compares wallpapers with its paired devices at launch, when the app comes back to the front, and every two minutes. A wallpaper that did not download or could not be set is tried again, less and less often. B keeps the files, so A may be gone by then. MFrame has to be running on a device for it to receive or pass on anything.
- **NSFW stays here.** Wallpapers of an NSFW collection are only sent if that is turned on for each one. They then go to the paired devices and no further. Devices with an older MFrame do not get them, because it would pass them on.
- **Pairing needs the Devices page.** Other devices can pair only while it is open, and for a minute after. After too many wrong codes everyone waits a minute.
- **Port 47831 must be free.** If another program has it, the Devices page says so. MFrame keeps a small log (`mframe.log`, at most 1 MB in two files) in the app's log folder, without titles, addresses, keys or codes.
- **Android 17 asks first.** From that version on, the phone lets MFrame reach other devices only after the user allows "Nearby devices".
- **Each device decides for itself.** With _Auto-apply synced wallpapers_ off, a device keeps its own wallpaper and still passes the new one on.
- **Every screen gets its own shape.** A wallpaper travels with all shapes of the chosen motion and style, and each device takes the one that fits it. Choosing a shape by hand sends only that one.
- All devices in a chain need version 0.1.8 or later: older ones refuse wallpapers that come from a device they are not paired with.

## Updates

MFrame looks for a new GitHub release at launch and every six hours; **Settings** shows the installed version and can check at once. Windows, macOS and Linux download it in the background and install it on **Apply**, or at the next launch after **Later**. Android offers **Update**, downloads the APK and opens the system installer, which has to be confirmed.

A release is made when the `ci(release): update version` pull request, which every push to `develop` opens, reaches `main`. Its version number is always higher than the last one.

## Collections

A collection is a JSON file with a subject, such as Nature. A wallpaper is in it once, however many versions there are of it. The four in `public/store/` are committed and only link to their originals; the files made from those are in the gitignored `store/`, so installers stay small:

```text
public/store/
├── nature.json  places.json  abstract.json  people.json   # Come with the app
└── nsfw.json                                              # Opt-in

store/                # Local pictures and collections (gitignored)
├── nature-local.json …   # The same collections with every version; add in Settings → Registries
└── nature/ …
```

```json
{
  "version": "2",
  "id": "nature",
  "name": "Nature",
  "icon": "<svg viewBox=\"0 0 24 24\">…</svg>",
  "items": [
    {
      "id": "alpine-valley-glow",
      "title": "Alpine Valley Glow",
      "author": "…",
      "source": "https://…",
      "tags": ["Mountains"],
      "palette": ["#1b2a38"],
      "variations": [
        {
          "motion": "static",
          "style": "real",
          "aspect": "3:2",
          "width": 3840,
          "height": 2563,
          "url": "https://…",
          "origin": "original"
        }
      ]
    }
  ]
}
```

| Field of a version |                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `motion`           | `static` or `live`                                                                                                           |
| `style`            | `real`, `pixel`, or any new word: it gets its own choice in the app                                                          |
| `aspect`           | The nearest standard shape: 21:9, 16:9, 16:10, 3:2, 4:3, 1:1, 3:4, 2:3, 9:16 or 9:20. `width` and `height` are the true size |
| `url`              | The picture, or the still of a live version                                                                                  |
| `video`            | Live only: an MP4 or WebM of up to 200 MB                                                                                    |
| `origin`           | How it was made: `original`, `outpaint`, `trim`, `pixel`, `poster` or `recording`                                            |

The gallery shows live before static, real before others, and then the shape that fits the screen. An item can start with something else: with `"default": { "motion": "static", "style": "real" }`, a photo stays the first choice although it also has moving pixel art. `icon` is inline SVG of up to 8 KB. Files in the first format, with `url` and `variants` on the item, still work.

Windows plays a live version behind the desktop icons. Android plays it as a live wallpaper, which you confirm once on a system screen.

[tools/README.md](tools/README.md) shows how to make versions: other shapes, pixel art, pixel art that moves, and new scenes. To see which are missing, and to make the ones that can be made from what is there:

```bash
bun tools/variations.mjs
bun tools/variations.mjs fill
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