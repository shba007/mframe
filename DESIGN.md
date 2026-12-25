# MFrame design

How MFrame looks and behaves. Update this file together with the UI so it stays the single place explaining why things are built the way they are. Design tokens live in [`src/style.css`](src/style.css); the app is one Vue 3 + Tailwind CSS v4 + Tauri 2 codebase for Windows and Android, so everything below holds across desktop, mobile, and local web preview.

## Principles

1. **The wallpaper is the product.** Every available pixel belongs to the artwork. In the preview (`PreviewView.vue`) only small controls sit at the edges; details live in a drawer that stays closed until asked for.
2. **A frame instrument, not a dashboard.** Screens borrow from hardware instruments: tight `1 px` hairline cell grids, tiny uppercase labels above condensed display values, one primary action button, and zero decoration for its own sake.
3. **One accent, zero glassmorphism.** Surfaces are crisp flat fills (`ink` / `cell` in dark mode, clean paper/white in light mode) separated by `1 px` `line` borders—never `backdrop-blur`. A single blue accent (`#6172FF` in both themes) marks what is active, live, or primary.
4. **Quiet by default, plain words.** Sentence case for controls and copy (`Set wallpaper`, `Add a registry`, `Sync now`). Short uppercase labels (`RESOLUTION`, `ASPECT RATIO`, `LAN ADDRESS`, `AUTO-APPLY`) anchor each cell. Errors state what happened and what to do next.
5. **Honest state.** The real aspect ratio of the loaded image, extracted palette swatches, actual LAN IPv4/port, real paired/online peer counts, and live sync progress are shown directly. Disabled controls are dimmed (`40 %` opacity or `dim`), not removed, so grids never jump.

## Brand

- **Mark:** a solid `#6172FF` circle with a near-black picture on it: sun and hills cut out, and the edge of a second frame behind (the next wallpaper). Source: [`public/logo.svg`](public/logo.svg); adaptive Android artwork lives in [`src-tauri/icons/adaptive-source.svg`](src-tauri/icons/adaptive-source.svg).
- **In the app:** [`WindowTitlebar.vue`](src/components/WindowTitlebar.vue) renders the mark at `16 px` on the left of the desktop title bar with no wordmark text beside it—the logo is enough.

## Colour

Theme mode defaults to **`system`** and switches between `system`, `light`, and `dark` in Settings (`src/composables/useDarkMode.ts`).

| Token                                        | Dark (`:root.dark`)      | Light (`:root`)         | Use                                                                    |
| -------------------------------------------- | ------------------------ | ----------------------- | ---------------------------------------------------------------------- |
| `--mf-canvas` (`canvas`)                     | `#0b0b0f`                | `#f3f3f6`               | window background, desktop title bar, Android system bars              |
| `--mf-canvas-deep` (`canvas-deep`)           | `#000000`                | `#e8e8ef`               | behind wallpapers, preview stage                                       |
| `--mf-surface` (`surface`)                   | `#101015`                | `#ffffff`               | cell panels, bottom dock, preview details drawer                       |
| `--mf-surface-elevated` (`surface-elevated`) | `#15151c`                | `#f7f7fb`               | secondary strips, inputs, hover fills, footer bars                     |
| `--mf-border-subtle` (`line`)                | `#20202a`                | `#dcdce6`               | `1 px` hairline borders between cells and rows                         |
| `--mf-border-strong`                         | `#323242`                | `#c0c0d0`               | swatch rims, unchecked circular checkboxes                             |
| `--mf-dim` (`dim`)                           | `#4b4b58`                | `#9e9eae`               | disabled values, offline dots                                          |
| `--mf-text-muted`                            | `#8a8a98`                | `#646474`               | `9 px` uppercase cell labels, captions                                 |
| `--mf-text-secondary`                        | `rgba(255,255,255,0.70)` | `rgba(11,11,15,0.70)`   | helper copy, idle tab text                                             |
| `--mf-text-primary`                          | `#ffffff`                | `#0b0b0f`               | primary values, titles, active inputs                                  |
| `--mf-accent` (`accent`)                     | `#6172ff`                | `#6172ff`               | active dock tab, active frame ring, primary CTAs, progress, QR refresh |
| `--mf-accent-soft` (`accent-soft`)           | `#a0aaff`                | `#6172ff`               | accent text/tags on dark surfaces                                      |
| `--mf-accent-bg` (`accent-bg`)               | `rgba(97,114,255,0.14)`  | `rgba(97,114,255,0.11)` | subtle hover washes, active tag fill                                   |
| `--color-danger`                             | `#e5484d`                | `#e5484d`               | close button hover, destructive actions, error borders                 |
| `--color-success`                            | `#22c55e`                | `#22c55e`               | online peer dot only                                                   |

## Type

- **One typeface, `Barlow Condensed`,** on every platform and for every role: headings, readouts, uppercase status values (`4K`, `ON`, `ACTIVE`), sentences, buttons, inputs, PINs and addresses. It loads from Google Fonts in weights `400`–`700`; offline, Windows falls back to `Bahnschrift`, others to the system font.
- **Helpers in [`src/style.css`](src/style.css):**
  - `.mf-label`: `9 px`, uppercase, `letter-spacing: 0.08em`, semibold, muted grey.
  - `.mf-value`: display font, `tabular-nums`, tight `1.05` line-height.
- Scrollbars are hidden across the entire app while keeping containers scrollable.

## Window chrome

- **Video wallpapers on Windows:** An item with a `video` field plays it behind the desktop icons ([`live.rs`](src-tauri/src/live.rs)), over its still image. The video is muted, loops, fills the primary monitor and pauses while a maximized or fullscreen window covers it. While one is playing, **Close** hides the app to the tray instead of quitting. The tray menu has **Open**, **Stop video wallpaper** and **Quit**. **Settings → Start with Windows** (off by default) brings it back after a restart.
- **Video wallpapers on Android:** [`LiveWallpaperService.kt`](src-tauri/gen/android/app/src/main/java/com/modesthumanbrands/mframe/LiveWallpaperService.kt) loops the video muted, cropped to the screen, and pauses while the wallpaper is hidden. It runs in its own process, so it goes on after the app is closed. The first time, Android shows its own screen to confirm; after that, MFrame shows stills through the same service too ([`StillPainter.kt`](src-tauri/gen/android/app/src/main/java/com/modesthumanbrands/mframe/StillPainter.kt)), so every later change is direct, also through sync. If a synced one arrives before that first confirmation, the still is applied. Up to Android 13 there is no live wallpaper for the lock screen alone, so target **lock** applies the still. Xiaomi phones keep a separate lock screen picture, so there **both** puts the still on it.
- **Windows desktop (frameless):** [`WindowTitlebar.vue`](src/components/WindowTitlebar.vue) is a `32 px` (`h-8`) bar in `canvas` with no line below, so it runs into the page: `16 px` logo left, empty drag region (`data-tauri-drag-region`, double-click maximizes), and **three** `46 px`-wide buttons on the right (**Minimize**, **Maximize**, **Close**) with `10 px`, `1 px`-thin line icons at `55 %` text colour. The first two hover a subtle wash; **Close** hovers `#e5484d` with a white icon. `F11` / `Esc` toggles fullscreen, which hides the title bar and taskbar.
- **Android:** [`MainActivity.kt`](src-tauri/gen/android/app/src/main/java/com/modesthumanbrands/mframe/MainActivity.kt) enables edge-to-edge with surface colors matching `--mf-canvas` (`#0B0B0F` dark / `#F3F3F6` light). Views use `.safe-pt`, `.safe-pb`, and `.safe-bottom-float` so content respects status bars, cutouts, and gesture navigation bars.

## Layout & screens

No page headers clutter the top of tabs; necessary context lives inside each screen's hairline cells.

- **Bottom navigation dock ([`BottomDock.vue`](src/components/BottomDock.vue)):** Floating flat pill (`rounded-[14px]`, `1 px` `line` border, `surface` fill) centered at the bottom on all views except Preview. Three tabs: **Frames** (`/`), **Devices** (`/devices`), **Settings** (`/settings`) with a sliding solid `accent` indicator (`150 ms` ease-out) and a small `success` dot when peers are online.
- **Frames ([`CollectionView.vue`](src/views/CollectionView.vue)):** Borderless masonry gallery (`rounded-[6px]`). Every frame keeps its own aspect ratio and goes into the shortest column (`1`–`5` columns by width), so sizes vary and reading order stays close to list order. A scrollable tab row with an `accent` underline sits above it: `All`, then one tab per registry, each with a `14 px` icon, its name and its frame count. The icon is the registry's optional `icon` (inline SVG), drawn as a mask in the text colour so it follows the theme; it is never inserted as markup. A wallpaper is one frame, shown in its best version. Title, author, `Live` or `Static`, a style that is not real, and how many more versions there are appear on hover or keyboard focus, and stay visible on touch screens. The active wallpaper gets a `2 px` `accent` ring and an `Active` label. Empty state shows an outlined frame icon, **"No wallpapers yet"**, one helper line, and a single `accent` **`Add a registry`** button.
- **Preview ([`PreviewView.vue`](src/views/PreviewView.vue)):**
  - **Stage:** The whole wallpaper, never cropped, over a blurred copy of itself. It shows the chosen version, or the one for this screen's shape. **Variations** in the side panel has a row of chips each for motion, style and shape; a row with one choice is plain text. Back button, position (`3 / 16`) and status chips on top; previous / next buttons at the sides; a small caption with round **Slideshow**, **Set wallpaper** and **Details** buttons at the bottom. **Set wallpaper** does what the drawer button does, without opening the drawer. Arrow keys and swipes also move through the gallery's selected collection.
  - **Details drawer:** Closed by default; slides from the right (`320 px`, `lg+`) or from the bottom (`< lg`). Open with the Details button or `I`; close with `Esc`, the close button or a tap on the picture. It holds title + author/category → `RESOLUTION` | `ASPECT RATIO` → clickable `PALETTE` swatches (copy hex) → `TAGS` → circular-checkbox `Sync` row → single solid `accent` **`Set wallpaper`** button (applies directly using the target configured in Settings) with inline progress bar fill while applying. While it is closed, apply progress shows in the stage caption.
  - **Slideshow ([`SlideshowOverlay.vue`](src/components/SlideshowOverlay.vue)):** Screensaver mode. Hides everything, including the cursor, title bar, taskbar and Android system bars, and keeps the screen awake. Frames cross-fade every `7 s` with a slow zoom. Each shows the version for the screen’s current shape and switches when the device rotates. A click, tap, mouse movement or key ends it on the frame being shown; `←` / `→` skip instead.
- **Devices ([`DevicesView.vue`](src/views/DevicesView.vue) + [`QrPairPanel.vue`](src/components/QrPairPanel.vue)):**
  - Top 4-cell hairline status strip: `LAN ADDRESS`, `PAIRED`, `ONLINE`, `Sync now`.
  - **QR Pairing (primary):** `Show QR` / `Scan QR` segmented switcher. `Show QR` renders a crisp SVG QR (`uqr`, no `v-html`) on pure white (`#fff`) encoding `mframe://pair?...`, auto-refreshes every `30 s` with condensed countdown, `Copy link`, `New secret`, and a footer **`OTP Fallback · Show 6-digit code`** button. `Scan QR` supports live camera (`getUserMedia` + `jsQR`), **`Scan QR image`** upload, and pasting an `mframe://pair?...` URI.
  - **LAN Devices (OTP fallback):** Hairline-divided rows for auto-discovered and paired peers (online dot, platform tag, `host:port`, `Pair` / `Unpair`, or a red dot with "Needs pairing again", `Remove` and `Pair again` when the device refused the pairing; expandable 6-digit OTP row), plus **`Other (IP + 6-digit OTP)`** for manual fallback.
- **Settings ([`SettingsView.vue`](src/views/SettingsView.vue)):**
  - Top 4-cell hairline status strip: `PLATFORM`, `SYNC PORT`, `REGISTRIES`, `AUTO-APPLY`.
  - **Preferences** (auto-saved, no Save button): `Appearance` (`ThemeToggle` cycling `system` / `light` / `dark`), `Device name`, `Auto-apply synced wallpapers` (circular checkbox), `Default target for incoming syncs`.
  - **Registries:** Hairline-divided list with item counts/errors, `Reload all`, `Remove`, and `Add` input (bundled `/store/...`, remote `http(s)://` URL, `file://` URI, or local JSON file path). Nature, Places, Abstract and People load by default; others load when added. `public/store/` holds only portable JSON; downloaded and generated images live in the gitignored `store/<collection>/`.

## Controls & notifications

- **Checkboxes:** Circular (`1.25 rem`, `2 px` border) with a centered dot (`scale(0) → scale(1)` in `accent`). Styled globally in `src/style.css`.
- **Buttons:** Primary = solid `accent`, `rounded-[8px]`, white semibold; secondary = `1 px` `line` border turning `accent` on hover; destructive = danger outline filling solid `#e5484d` on hover.
- **Dynamic Island toasts ([`App.vue`](src/App.vue)):** Top-center dark pill (`#0b0b0f`, `1 px` `#20202a` border) driven by `useAppNotification()`. Handles background wallpaper sync progress (circular `accent` ring, hidden on Preview where progress fills the button instead), auto-update ready (`Later` / `Apply`), incoming synced wallpaper alert, a device that needs pairing again (red border, names the wallpaper it missed, `Pair again`), 30s TOTP pairing code (tap to copy), and status/error messages.

## Peer sync

- A sync push or a reconcile carries the wallpaper item, not the image. Each device picks the variant for its own platform (`portrait` on Android, `landscape` on desktop). Web URLs and bundled `/store/` images are loaded by the receiver itself.
- A local file (from a local registry) is downloaded from the sending device's peer server. Filesystem paths never leave that device: they are sent as `mframe-peer:` markers ([`peer_files.rs`](src-tauri/src/peer_files.rs)).
- The file endpoint needs a pairing token and names no path. It serves only images of the sender's current wallpaper, and only when that wallpaper was picked on the sender itself.
- A receiver adopts such a wallpaper only after the download succeeds; otherwise it keeps what it has and shows **"Failed to download wallpaper"**. The sync toast has no thumbnail for it.

## Motion

Short and physical: `150 ms` color/opacity/indicator transitions, subtle `active:scale-[0.99]` feedback, GPU-friendly `grid-template-rows` expand/collapse panels, no bounce. Respects `prefers-reduced-motion: reduce`.

## Accessibility

Every icon-only button carries an `aria-label` and `title`; toggles carry `aria-pressed` or `aria-selected`; tab switches use `role="tablist"` / `role="tab"`. Colour is never the only signal: active frames carry both a ring and an `ACTIVE` label, active tabs change both fill and text contrast, and online status pairs a dot with numeric counts.