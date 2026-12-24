# MFrame Tools

Reusable automation scripts for MFrame's local wallpaper store (`store/` at repo root, gitignored so large images stay out of git and app installers).

## Store Layout

```text
public/store/               # Lightweight bundled JSON registries (committed, portable HTTPS URLs)
├── curated.json            # Default registry
├── celebs.json             # Opt-in registry
└── surreal.json            # Opt-in registry (surreal geometry)

store/                      # Local images and local-only registries (gitignored)
├── <registry>-local.json   # Absolute disk paths (add via Settings)
├── curated/
│   ├── <id>-landscape.jpg
│   └── <id>-portrait.png
└── celebs/
    ├── <id>-portrait.jpg
    └── <id>-landscape.png
```

> **Important:** Keep `public/store/*.json` portable with `https://` URLs. Registries with absolute paths belong in `store/`. Running the tool on a committed registry (`--registry curated`) leaves it untouched and saves `store/curated-local.json`; later runs keep that copy's settings and add new items. A `-local` suffix is ignored for the image folder, so `store/curated-local.json` uses `store/curated/` and no image is stored twice.

## Live Pipeline (`tools/live.mjs`)

Reads `public/store/live.json` (or `store/live.json`), saves assets into `store/live/` and writes `store/live-local.json`. It needs `ffmpeg`: `FFMPEG`, else `tools/bin/ffmpeg.exe` on Windows, else the one on `PATH`. No image API is used.

| Item field   | Effect                                                                         |
| ------------ | ------------------------------------------------------------------------------ |
| `video`      | **Required.** The source clip, saved as a silent 1920×1080 30 fps H.264 loop   |
| `start`      | Seconds to skip at the beginning of the clip (default 0)                       |
| `seconds`    | How much of the clip to use (default: the rest)                                |
| `crossfade`  | Seconds the end is faded into the start (default 1.5; `0` if it already loops) |
| `focus`      | `{ "x": 0.5, "y": 0.3 }` moves the crop                                        |
| `sourcePage` | Where the clip comes from, with `author`, `license` and `licenseUrl`           |

The poster and the portrait still are the loop's first frame. Pick clips where something in the scene moves and the camera stands still; a still image is never animated. Downloads are kept as `<id>-source.mp4`. Items whose loop fails are left out of the output. `--overwrite` encodes again.

The committed `live.json` only links to its clips. They are from [Mixkit](https://mixkit.co/license/#videoFree) under its Stock Video Free License; do not add clips marked with its Restricted License.

Both pipelines share registry and download handling in `tools/lib/registry.mjs`.

## Outpaint Pipeline (`tools/outpaint.mjs`)

Makes a wide (1920×1080) and a tall (1080×2400) version of every wallpaper. **Nothing is ever cropped:** the whole original stays in both versions, scaled evenly and with its own pixels. The image model only adds what is missing around it. An original that already has the shape of a screen is used as it is.

It needs `ffmpeg` and `ffprobe` on `PATH`, and the image server.

### Stages

Each stage is a module in `tools/outpaint/`, with tests in `tools/outpaint/__tests__/`.

| Stage | Module                      | What it does                                                                                                                                                                      |
| ----- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load  | `source.mjs`, `raster.mjs`  | Reads PNG, JPEG, WebP or AVIF by content, not by name. Turns photos upright (EXIF) and fills transparency. Refuses broken files, files over 50 MB and sides under 64 px           |
| Plan  | `plan.mjs`                  | Fits the whole original on the screen shape, centred, with plain bars where something is missing. Refuses originals that would fill under 10% of the screen                       |
| Paint | `model.mjs`                 | Asks the model to replace the bars. The model is fixed: `minimax-h3-image-33.1b-q3-k-m-uncensored`                                                                                |
| Join  | `composite.mjs`             | Lines the model's picture up with the original, fits its colours to it, and puts the original's pixels back. Only the outer 24 px next to an added part are blended               |
| Check | `verify.mjs`                | Rejects unfilled bars, lost colours, a moved or changed original, a visible seam or a wrong size, and confirms the original's pixels are identical. A rejected picture is retried |
| Save  | `store.mjs`, `pipeline.mjs` | Backs up what is replaced, writes each file in one step, and updates the registry once both versions of a wallpaper are ready                                                     |

If every try fails, the old version and its registry entry stay as they are, and the run ends with exit code 1. An interrupted run carries on where it stopped: finished versions are listed in `store/<registry>/.outpaint.json` and are only made again if the original, the size or the pipeline version changes. Replaced files go to `store/_removed-<date>-outpaints/`.

NSFW and live wallpapers are always left alone.

### Usage

```bash
bun tools/outpaint.mjs --registry curated --dry-run     # show what would be made
bun tools/outpaint.mjs --registry curated               # make what is missing
bun tools/outpaint.mjs --registry curated --id aurora-night-sky --overwrite
bun tools/outpaint.mjs --bulk                           # every registry in store/
bun tools/outpaint.mjs --help                           # all options
```

`RUNE_API_KEY` is read from the environment or `.env` and is never printed. `OUTPAINT_API_BASE`, `OUTPAINT_LANDSCAPE_SIZE`, `OUTPAINT_PORTRAIT_SIZE` and `OUTPAINT_TIMEOUT_MS` set the defaults of the matching options.

A picture takes about 2 minutes on an RTX 5060 Ti (16 GB), whatever its size.

Look at new pictures before using them: the checks cannot judge taste, or a soft change of tone. For a different result, run the item again with `--overwrite --seed <n>`, and `--only portrait` to keep the wide one. If the model misreads a picture, say what continues where with a `"scene"` on its registry item, for example `"scene": { "portrait": "the sky rises far above, and the wet sand continues far below" }`, and run it again. Only that shape is made again. Titles are not sent, because some do not describe their picture.

### Notes

- Do not send a `mask` to the server: its engine crashes on masked H3 requests. Telling the model to keep the photo unchanged does not work either, as it then keeps the bars too.
- The tall version is made for 9:20 phones. A shorter 9:16 phone trims only the top and bottom.
- To use a registry in MFrame, paste the path of `store/<name>-local.json` in **Settings → Registries**.