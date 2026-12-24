# MFrame Tools

Everything that makes or prepares wallpapers. Each tool is one command, with its stages in a folder of the same name and their tests in `__tests__/` beside them. `bun run test:unit` runs all tests.

| Command              | Stages      | What it does                                                              |
| -------------------- | ----------- | ------------------------------------------------------------------------- |
| `tools/pixel.mjs`    | `pixel/`    | [Live pixel art](#live-pixel-art-toolspixelmjs), made from a recipe       |
| `tools/live.mjs`     | in the file | [Live wallpapers](#live-pipeline-toolslivemjs) from real video clips      |
| `tools/outpaint.mjs` | `outpaint/` | [Wide and tall versions](#outpaint-pipeline-toolsoutpaintmjs) of pictures |

They share `tools/lib/`: `registry.mjs` (registries and downloads), `files.mjs` (safe writes, backups, one tool at a time), `image-server.mjs` (painting, outpainting, cutting out), `raster.mjs` (reading and writing pictures) and `ffmpeg.mjs`. Images and videos go to `store/` at the repo root, which is gitignored.

## Store Layout

```text
public/store/               # Lightweight bundled JSON registries (committed, portable HTTPS URLs)
├── curated.json            # Default registry
├── celebs.json             # Opt-in registry
├── surreal.json            # Opt-in registry (surreal geometry)
├── live.json               # Opt-in registry (video clips)
└── pixel.json              # Name and icon of the live pixel art; its files are only in store/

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

## Live Pixel Art (`tools/pixel.mjs`)

Makes a moving pixel art wallpaper, 1920×1080 and 1080×2400, from one recipe. Only things in the scene move; the camera never does.

```bash
bun tools/pixel.mjs farmhouse-dusk --draft    # look first: everything stays in store/pixel/.work/
bun tools/pixel.mjs farmhouse-dusk            # save to store/pixel/ and store/pixel-local.json
bun tools/pixel.mjs --help
```

### Stages

| Stage    | Module                        | What it does                                                                                                                                   |
| -------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Paint    | `lib/image-server.mjs`        | Paints an original scene for each shape                                                                                                        |
| Pixelize | `palette.mjs`, `pixelize.mjs` | Chooses one palette for both shapes and gives each cell of the 640×360 or 360×800 grid one of its colours                                      |
| Cut out  | `layers.mjs`                  | Finds the parts that move, by a box, a point or an outline                                                                                     |
| Animate  | `animate.mjs`, `effects/`     | Draws 12 pictures a second. All motion uses whole waves per loop, so the last picture leads exactly into the first                             |
| Save     | `encode.mjs`                  | Enlarges every art pixel to 3×3 and saves H.264                                                                                                |
| Check    | `verify.mjs`                  | Refuses a loop that does not close, colours outside the palette, parts that hardly move, movement elsewhere, and a video that lost its colours |

| Effect          | For                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `sway`          | Leaves and grass that bend in passing gusts                                                           |
| `canopy`        | Tree crowns: leaf clusters move one by one and open the dark gaps between them                        |
| `litter`        | Fallen leaves on the ground: some lie still, others skitter in the gusts, larger and faster when near |
| `clouds`        | Flat cloud bands that drift slowly                                                                    |
| `sheen`         | Light that runs over them with the gust                                                               |
| `particles`     | Falling leaves, leaves sliding on a path, fireflies                                                   |
| `smoke`         | Chimneys                                                                                              |
| `flicker`       | Lamps and lit windows                                                                                 |
| `shimmer`       | Water and wet ground                                                                                  |
| `precipitation` | Rain and snow                                                                                         |

The settings of each effect are listed at the top of its file.

### Making a new piece

1. Copy `tools/pixel/recipes/farmhouse-dusk.json` and change `id` (the same as the file name), `title`, `seed` and the two prompts. Describe each shape's own composition. Say what is near, in the middle and far away.
2. Leave `layers` and `effects` empty and run it with `--draft`. Try other seeds until `<shape>-art.png` in `store/pixel/.work/<id>/` is a good still.
3. Add layers. Positions are fractions of the picture. `<shape>-layers.png` shows them in colour. A layer can only use layers above it. Mark the sky `"flat": true` and use `"seeThrough": "sky"` on trees.
4. Add effects. `<shape>-motion.png` is bright where things move. Watch the video at full size.
5. Run it without `--draft`.

Paintings and cut-outs are kept, so only what changed is made again; a run without new ones takes under a minute. If a colour that matters gets lost, such as a lit window, put it in `keepColors`.

- `canopy` cuts its clusters out of the painting, so ask in the prompt for "separate rounded clusters of leaves" with a lit upper edge and dark gaps. If the painting has none, give the effect `colors` and it draws the crown itself.
- Take pale sky out of a crown's holes with `"notColors": ["#rrggbb"]` on its layer, and name the crown in `behind` of `clouds`.
- `clouds` keeps the 8-second loop: two copies of the sky drift half a loop apart and take turns, changing over in small pieces at the cloud edges. Clouds therefore move a few pixels and never cross the picture.

A wallpaper with `portraitVideo` plays that on phones; `video` is used where it is missing.

## Restore (`tools/restore.mjs`)

Turns a screen recording of pixel art into a clean live wallpaper **for your own devices only**. The recipe must be in `store/`, which git ignores, and needs `"personal": true`. Nothing from it goes into `public/store` or a release: the work in a recording usually belongs to someone else.

```bash
bun tools/restore.mjs store/pixel/personal/<id>.json --draft    # look first, in store/pixel/.work/<id>/draft/
bun tools/restore.mjs store/pixel/personal/<id>.json            # save to store/pixel/ and store/pixel-local.json
```

| Stage   | Module                                         | What it does                                                                                            |
| ------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Restore | `restore.mjs`                                  | Finds the loop, its pictures, the border and the art grid by itself, then removes the compression noise |
| Paint   | `extend.mjs`, `lib/image-server.mjs`           | Paints only what is missing around the art, in the art's own grid and colours                           |
| Move    | `foliage.mjs`, `carry.mjs`, `effects/sway.mjs` | Completes a cut-off tree with its own moving leaves, and carries leaves on across the edges             |
| Check   | `extend.mjs`, `verify.mjs`                     | Refuses a result in which a single pixel of the restored art changed                                    |

Recipe fields: `recording` (path), `sky` (a box of plain sky in the art), `leaves` (boxes where leaves blow, one per distance), `tree` (`source`: a box with only leaves, `sway`: a box at the cut edge, `moves`: the rows between which the movement fades out), and for each shape `grid`, `scale`, `at` (where the art goes), `prompt`, `seed`, and outlines in art pixels for `tree`, `sway`s and `sky`. Every art pixel becomes `scale`×`scale` pixels, so a tall piece can need a video that is larger than 1080p on a wide screen.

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

## Outpaint Pipeline (`tools/outpaint.mjs`)

Makes a wide (1920×1080) and a tall (1080×2400) version of every wallpaper. **Nothing is ever cropped:** the whole original stays in both versions, scaled evenly and with its own pixels. The image model only adds what is missing around it. An original that already has the shape of a screen is used as it is.

It needs `ffmpeg` and `ffprobe` on `PATH`, and the image server.

### Stages

Each stage is a module in `tools/outpaint/`, with tests in `tools/outpaint/__tests__/`.

| Stage | Module                          | What it does                                                                                                                                                                      |
| ----- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load  | `source.mjs`, `lib/raster.mjs`  | Reads PNG, JPEG, WebP or AVIF by content, not by name. Turns photos upright (EXIF) and fills transparency. Refuses broken files, files over 50 MB and sides under 64 px           |
| Plan  | `plan.mjs`                      | Fits the whole original on the screen shape, centred, with plain bars where something is missing. Refuses originals that would fill under 10% of the screen                       |
| Paint | `lib/image-server.mjs`          | Asks the model to replace the bars. The model is fixed: `minimax-h3-image-33.1b-q3-k-m-uncensored`                                                                                |
| Join  | `composite.mjs`                 | Lines the model's picture up with the original, fits its colours to it, and puts the original's pixels back. Only the outer 24 px next to an added part are blended               |
| Check | `verify.mjs`                    | Rejects unfilled bars, lost colours, a moved or changed original, a visible seam or a wrong size, and confirms the original's pixels are identical. A rejected picture is retried |
| Save  | `lib/files.mjs`, `pipeline.mjs` | Backs up what is replaced, writes each file in one step, and updates the registry once both versions of a wallpaper are ready                                                     |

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