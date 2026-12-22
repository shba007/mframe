# MFrame Tools

Reusable automation scripts for MFrame's local wallpaper store (`store/` at repo root, gitignored so large images stay out of git and app installers).

## Store Layout

```text
public/store/               # Lightweight bundled JSON registries (committed, portable HTTPS URLs)
├── curated.json            # Default registry
├── celebs.json             # Opt-in registry
└── surreal.json            # Opt-in registry (surreal geometry)

store/                      # Local downloaded/outpainted images (gitignored)
├── curated/
│   ├── <id>-landscape.jpg
│   └── <id>-portrait.png
├── celebs/
│   ├── <id>-portrait.jpg
│   └── <id>-landscape.png
└── <custom-registry>.json  # Local-only registry pointing to disk files (add via Settings)
```

> **Important:** Keep `public/store/*.json` portable with `https://` URLs. For local-only registries that reference absolute paths inside `store/`, copy the JSON to `store/<name>.json` and run `tools/outpaint.mjs --registry store/<name>.json`. A `-local` suffix is ignored for the image folder, so `store/curated-local.json` uses `store/curated/` and no image is stored twice.

## Outpaint Pipeline (`tools/outpaint.mjs`)

Downloads source wallpapers for a registry JSON, saves native originals into `store/<registry>/`, calls an OpenAI-compatible image editing API (`/v1/images/edits`) to outpaint the missing orientation variant (`landscape` ↔ `portrait`), **color-matches** the outpaint back to the original palette/white balance (via `ffmpeg` RGB mean/std transfer), and cleanly **upscales** to `1920×1080` (landscape) or `1080×1920` (portrait) so wallpapers stay crisp on desktop and mobile.

### Verified Baseline (Live Tested)

- **Endpoint:** `http://127.0.0.1:8081/v1/images/edits` (Rune Infer)
- **Model:** `qwen-image-2.1-uncensored-7b-q8-0` (`~7.5 GB` VRAM estimate)
- **Settings:** `--input-max-edge 1024 --landscape-size 1024x576 --portrait-size 576x1024 --timeout-ms 600000`
- **Observed runtime:** **~81.5 s** for a single `3840×4801` portrait → `1024×576` seamless landscape outpaint on an RTX 5060 Ti (16 GB) with no other large model resident.

### Environment Variables

| Variable                  | Default                             | Description                                                                     |
| ------------------------- | ----------------------------------- | ------------------------------------------------------------------------------- |
| `RUNE_API_KEY`            | _(required for generation)_         | Bearer token for the OpenAI-compatible API. **Never hardcode in source files.** |
| `OUTPAINT_API_BASE`       | `http://127.0.0.1:8081/v1`          | OpenAI-compatible API base URL                                                  |
| `OUTPAINT_MODEL`          | `qwen-image-2.1-uncensored-7b-q8-0` | Image editing model ID from `/v1/models`                                        |
| `OUTPAINT_LANDSCAPE_SIZE` | `1024x576`                          | Target size when outpainting to desktop landscape                               |
| `OUTPAINT_PORTRAIT_SIZE`  | `576x1024`                          | Target size when outpainting to mobile portrait                                 |
| `OUTPAINT_INPUT_MAX_EDGE` | `1024`                              | Max edge (px) sent to the API (resized via `ffmpeg` if present)                 |
| `OUTPAINT_TIMEOUT_MS`     | `600000`                            | Per-request timeout in ms (10 minutes)                                          |

### CLI Usage

```bash
# 1. Verify API connectivity and check no giant LLM is occupying VRAM
curl -H "Authorization: Bearer $RUNE_API_KEY" http://127.0.0.1:8081/v1/models

# 2. Plan what will be generated without calling the API
bun tools/outpaint.mjs --registry store/my-reg.json --dry-run

# 3. Download native originals only into store/<name>/
bun tools/outpaint.mjs --registry store/my-reg.json --download-only

# 4. Outpaint missing orientation variants for a registry
RUNE_API_KEY=<key> bun tools/outpaint.mjs --registry store/my-reg.json

# 5. Outpaint a single wallpaper using a specific model/size
RUNE_API_KEY=<key> bun tools/outpaint.mjs --registry store/my-reg.json --id celeb-studio-portrait-01 --model qwen-image-edit-2511-20.4b-q3-k-l
```

### Operational Gotchas & Troubleshooting

1. **HTTP 400 `Image is invalid or exceeds 4096x4096 pixels`**: Rune rejects oversized raw 4K/portrait inputs. The script auto-resizes API inputs via `ffmpeg` (`--input-max-edge 1024`) while keeping the original 4K file untouched on disk.
2. **Slowness or timeouts**: If a large resident LLM is loaded in Rune Infer or VRAM nears 16 GB (e.g., `1536 px` input + `1344x768` output), generations can stall or time out. Use the default `1024` input cap and `1024x576` / `576x1024` output sizes, and pass `--timeout-ms 600000` for slower models.
3. **Blurry variants**: the image model renders about 1024 px, so an upscaled outpaint has no real 1080p detail. When the original is large enough, the script builds the variant from its own pixels (`<id>-<orientation>-native.png`) and skips the API. Per item, set `"focus": { "x": 0.5, "y": 0.3 }` to move the crop, or `"framing": "fit"` to keep the whole image and continue its plain backdrop to both sides (best for studio portraits). `"framing": "extend"` does the same for scenes with plain walls and floors, following each row, and crops when the target is tall. A square original gets both a wide and a tall version. Outpainting is only used for originals that are too small.
4. **Output schema**: Each processed item is updated in place with:
   ```json
   {
     "url": "<path-to-native>",
     "orientation": "universal",
     "variants": {
       "landscape": "<path-to-landscape>",
       "portrait": "<path-to-portrait>"
     }
   }
   ```
5. **Adding to MFrame**: Paste the path to `store/<name>.json` in **Settings → Registries**. MFrame loads local files and automatically grants Tauri's `assetProtocol` scope for that registry's folder.
6. **Security**: Never commit `RUNE_API_KEY` into git or registry files.