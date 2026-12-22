# MFrame — TODO

Planned next tasks for future iterations.

## 1. Local File Scanning & Background Wallpaper Generation

- Scan user-selected local folders/directories on desktop and mobile for image files (`.jpg`, `.jpeg`, `.png`, `.webp`).
- Run scanning and wallpaper preparation in a background task so the UI stays responsive (report progress via the Dynamic Island progress toast).
- Smart-crop and cache generated wallpapers (`2560×1440` desktop / `1080×2340` mobile, JPEG q=92) into the app cache directory.
- Generate and persist a local registry entry (`dimensions`, `palette`, `sha256`, file path) so local wallpapers appear alongside remote registry items in **Collections** and can be synced/applied seamlessly.
- Watch or re-scan folders on demand to pick up newly added or deleted images without duplicating entries.

## 2. Semantic Search with Native AI Embedding Model

- Integrate a lightweight native on-device embedding model (e.g., via `candle`, `ort`/ONNX Runtime, or `fastembed`) so search runs fully offline without external API calls.
- Compute and cache embeddings in the background for both registry wallpapers (title, author, category, tags) and locally scanned files.
- Store embeddings alongside local metadata (keyed by wallpaper `id` / `sha256`) and incrementally index only new or changed items.
- Add a minimal search input (matching the flat editorial aesthetic) that ranks wallpapers by cosine similarity for natural-language queries (e.g., _"calm blue ocean at dusk"_, _"dark minimal architecture"_).

- Fix screen flash in android
