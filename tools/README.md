# MFrame Tools

Everything that makes or prepares wallpapers. Run the commands from the root of the repo.

| I want to…                                                               | Command                                           |
| ------------------------------------------------------------------------ | ------------------------------------------------- |
| [add a picture of my own](#add-a-picture)                                | `bun tools/pixel.mjs add photo.jpg --into nature` |
| [fill in missing versions](#fill-in-missing-versions)                    | `bun tools/variations.mjs fill`                   |
| [turn a photo into pixel art](#photo-to-pixel-art)                       | `bun tools/pixel.mjs still nature:my-photo`       |
| [make that pixel art move](#still-to-live)                               | `bun tools/pixel.mjs live nature:my-photo`        |
| [invent a new moving scene](#a-new-scene)                                | `bun tools/pixel.mjs scene linden-lane`           |
| [restore a screen recording](#restore-a-recording)                       | `bun tools/restore.mjs store/…/recipe.json`       |
| [make a live wallpaper from a video clip](#a-live-wallpaper-from-a-clip) | `bun tools/live.mjs`                              |
| [fix a bad result](#fix-a-bad-result)                                    |                                                   |
| [know where files go](#where-files-go)                                   |                                                   |

## Before you start

- The image server's address is `OUTPAINT_API_BASE` in `.env`, or `--api-base` for one run, and its key is `RUNE_API_KEY`. The models are set there too: `OUTPAINT_MODEL` paints in every tool, and `CUTOUT_MODEL` finds single things for pixel art. None of these has a fallback. Another `OUTPAINT_MODEL` makes earlier outpaints out of date, so the next run makes them again. If it does not answer, start Docker Desktop. A picture takes one to two minutes. `live`, `suggest`, `add` and `tools/live.mjs` need no server.
- `ffmpeg` comes from `FFMPEG`, else `tools/bin/ffmpeg.exe`, else `PATH`.
- Every tool has `--help`. Only one tool at a time can save to `store/`, but `--draft` runs beside it.

What you can rely on:

- Nothing is saved until every shape passed its checks. A failed run changes nothing.
- What is replaced goes to `store/_backups/<date>-<what>/`.
- Finished paintings are kept. After Ctrl+C or a crash, run the same command again: it carries on.
- The same recipe and seed give the same picture.
- NSFW is never touched. People are never repainted and never move.

## Add a picture

```bash
bun tools/pixel.mjs add photo.jpg --into nature
bun tools/variations.mjs fill --id photo        # its other shapes, and its pixel art
```

## Fill in missing versions

```bash
bun tools/variations.mjs                                  # what is missing, what can be made, what cannot and why
bun tools/variations.mjs fill                             # make it all
bun tools/variations.mjs fill --id alpine-valley-glow --kind trim,pixel
```

| Kind       | What it makes                                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| `outpaint` | Real stills in 21:9, 16:9 and 9:20, and in 4:3 if the original is wide. The image model paints what is around the original |
| `trim`     | The shapes in between, cut from those. Only painted area is cut away, never the original                                   |
| `pixel`    | Pixel art stills of every real shape, all in one set of colours                                                            |
| `live`     | Loops of those stills, for wallpapers that have a recipe                                                                   |

## Photo to pixel art

```bash
bun tools/pixel.mjs still nature:neon-rain-alley --draft --shape 16:9   # one shape and its loop, to look sooner
bun tools/pixel.mjs still nature:neon-rain-alley --draft   # all shapes, still only as a draft
bun tools/pixel.mjs still nature:neon-rain-alley           # save; a whole collection: still nature
```

Before the first run, say what the photo shows in `tools/pixel/stills.json`, under the id of the wallpaper:

| Field    | Meaning                                                                                                                                                                                                                                                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prompt` | What is in the picture. **Whatever is named gets painted**, so name only what is there. Dark parts tempt the model: say what they are, and what they are not ("no stones and no path")                                                                                                                                                           |
| `blur`   | Makes the picture this many pixels wide first, so that noise is drawn anew. Try 960                                                                                                                                                                                                                                                              |
| `seed`   | Another number gives another drawing                                                                                                                                                                                                                                                                                                             |
| `redraw` | `false` puts the photo on the grid without painting. People always are done this way                                                                                                                                                                                                                                                             |
| `draw`   | Settings of `tools/pixel/draw.mjs`                                                                                                                                                                                                                                                                                                               |
| `light`  | How strongly to use each step of `tools/pixel/light.mjs`, 0 to 1: `clumps`, `hues`, `glow` (up to 2 for one lit window; at dusk give its place as `lamps`, boxes in shares of the picture), `snap`, `lines` (off unless you set it to 1: takes out dark outlines the model drew), and `match`, how far areas go back to the colours of the photo |
| `plain`  | `true` for pictures without nature, such as rooms, ink or empty sky: no leaves are asked for                                                                                                                                                                                                                                                     |
| `join`   | `false`: every shape keeps its own drawing, in the colours of the wide one. For smooth things that go through the edge of the wide picture, where a join would show                                                                                                                                                                              |
| `shapes` | The same fields for one shape only: `{ "9:20": { "prompt": "…" } }`                                                                                                                                                                                                                                                                              |

Every shape is drawn from its own photo. Then the 16:9 drawing takes its place in 21:9 and 4:3, so those show the very same drawing. 9:20 is too small for that and keeps its own drawing, in the colours of the wide one.

Look at **all four** painted shapes in the draft folder (16:9, 21:9, 4:3 and 9:20), next to the photo. The checks see colours, noise and flat areas, but not a plant or water that the model made up. If you find some, describe that shape by itself, with only what is in it, and use `plain`.

If the still had loops, they are made again, because they must begin with the new still.

## Still to live

Makes a loop of the **same** picture. It begins exactly with the still, only the parts you name move, and everything else stays as it is.

```bash
bun tools/pixel.mjs suggest nature:neon-rain-alley                      # a first recipe
bun tools/pixel.mjs live nature:neon-rain-alley --draft --shape 16:9    # look, change the recipe, repeat
bun tools/pixel.mjs live nature:neon-rain-alley                         # save all shapes
```

1. `suggest` looks for sky, stars, leaves, water and lights, and writes `tools/pixel/recipes/<id>.json`. It is a rough guess. If it finds nothing, the picture stays a still.
2. Look at `16x9-layers.png` (what may move) and `16x9-motion.png` (how much it moves) in `store/_work/pixel/<id>/`, and at the video in its `draft/`.
3. Correct the [layers](#layers) and [effects](#effects) in the recipe. Take away what would not move by itself.

A photo goes on showing as the photo; its live pixel art is there to choose. To change that, edit `default` of the item.

## A new scene

```bash
bun tools/pixel.mjs scene linden-lane --draft
bun tools/pixel.mjs scene linden-lane
```

1. Copy `tools/pixel/recipes/linden-lane.json`. Change `id` (same as the file name), `title`, `collection` and `paint`. Describe one wide picture: what is near, in the middle and far away. `around` says what goes on above and below it (`portrait`) and beside it (`landscape`).
2. Empty `layers` and `effects` and run it with `--draft`. Try other seeds until the still is good. If it looks like a comic, add `redraw` with a `blur` of 160 to 480.
3. Add [layers](#layers) and [effects](#effects), as for a still.

## Recipes

### Layers

A layer is a part of the picture that may move. It needs one of these:

| Field          | Meaning                                                                         |
| -------------- | ------------------------------------------------------------------------------- |
| `find`         | `sky`, `stars`, `bright` (any small light thing), `leaves`, `water` or `lights` |
| `polygon`      | An outline of `[x, y]`                                                          |
| `box`, `point` | The image server cuts out the thing in `[x0, y0, x1, y1]`, or at `[x, y]`       |
| `layer`        | Another layer, which must come before this one                                  |
| `parts`        | A list of the above, joined                                                     |

These correct it: `within` and `without`, `grow` and `shrink` (art pixels), `notColors` (takes pale sky out of a crown), `seeThrough` (the sky, for trees), and `fade` (movement gets weaker towards the edge; with `pale`, only pale parts move).

Places are fractions of the original scene, the same for all shapes. Exactly 0 or 1 goes on to the edge of every shape; numbers outside that range are places in what was painted around it. Lengths are art pixels of a scene 960 wide.

### Effects

| Effect          | For                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `sway`          | Leaves, grass and trees in passing gusts                                                           |
| `lean`          | Whole trees that lean row by row, each in its own rhythm: `trees` are `[x, foot, top, half width]` |
| `canopy`        | A large tree crown, leaf cluster by leaf cluster                                                   |
| `clouds`        | Cloud bands that drift a few pixels                                                                |
| `swell`         | Waves; foam that runs up a beach and back                                                          |
| `shimmer`       | Calm water, light on wet stone                                                                     |
| `ripples`       | Rings of rain drops on water                                                                       |
| `pour`          | Falling water                                                                                      |
| `glow`          | Mist, aurora and other light that slowly wanders                                                   |
| `twinkle`       | Stars                                                                                              |
| `meteor`        | A painted shooting star that burns out and comes back                                              |
| `flicker`       | Lamps and lit windows                                                                              |
| `particles`     | Falling leaves, fireflies                                                                          |
| `litter`        | Leaves on the ground, some skittering                                                              |
| `smoke`         | Chimneys                                                                                           |
| `precipitation` | Rain and snow                                                                                      |

The settings of each are at the top of its file in `tools/pixel/effects/`. A misspelt one is refused.

## Restore a recording

Turns a screen recording of pixel art into a clean live wallpaper, **for your own devices only**: the work in a recording usually belongs to someone else. The recipe stays in `store/`, which git ignores, and needs `"personal": true`.

```bash
bun tools/restore.mjs store/<collection>/<id>/recipe.json --draft
bun tools/restore.mjs store/<collection>/<id>/recipe.json
```

It finds the loop, the border and the art grid by itself, removes the compression noise, and paints only what is missing around the art. A result in which one pixel of the restored art changed is refused.

Recipe fields: `collection`, `recording` (path), `sky` (a box of plain sky), `leaves` (boxes where leaves blow, one per distance), `tree` (`source`: a box with only leaves, `sway`: a box at the cut edge, `moves`: the rows between which the movement fades out), and for each shape `grid`, `scale`, `at` (where the art goes), `prompt`, `seed`, and outlines in art pixels for `tree`, `sway`s and `sky`.

Only some recordings need these:

| Field             | For                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `seamless`        | A recording without a whole loop: how many pictures the loop gets. Every pixel starts over when it suits it best                           |
| `still`           | The picture of the loop that guides the painting, when much moves                                                                          |
| `trim`            | Columns and rows to leave out: left, top, right, bottom                                                                                    |
| `patches`         | What the page drew over the art: a `box`, `circle` or `corner`, and `by`, where the art comes from. `match` its light, or only add `light` |
| `trees` (shape)   | Added trees that lean with one in the clip: `outline`, `like` (its box in the clip), `early`, `share`                                      |
| `echoes` (shape)  | Added water that takes its glitter from the clip: `outline`, `steps` (along a wave, and from wave to wave), `avoid`                        |
| `night` (shape)   | Added night sky: `outline`, `weave` (a box of empty sky in the clip), `moon`                                                               |
| `effects` (shape) | Any effect from the list above, with an `outline`. `bright` picks only small bright spots, such as stars                                   |
| `covers` (shape)  | Hides what was painted twice: `box` and `by`                                                                                               |

## A live wallpaper from a clip

`bun tools/live.mjs` makes a loop for every wallpaper in `store/` that has a `clip`:

| Field of `clip` | Effect                                                                         |
| --------------- | ------------------------------------------------------------------------------ |
| `url`           | **Required.** The source clip, saved as a silent 1920×1080 30 fps H.264 loop   |
| `start`         | Seconds to skip at the beginning of the clip (default 0)                       |
| `seconds`       | How much of the clip to use (default: the rest)                                |
| `crossfade`     | Seconds the end is faded into the start (default 1.5; `0` if it already loops) |
| `focus`         | `{ "x": 0.5, "y": 0.3 }` moves the crop                                        |

Pick clips in which something moves and the camera stands still. `--overwrite` encodes again. The clips in the committed collections are from [Mixkit](https://mixkit.co/license/#videoFree) under its Stock Video Free License; do not add clips with its Restricted License.

## Wide and tall versions only

`variations.mjs` does this for you. To redo one:

```bash
bun tools/outpaint.mjs --registry nature --dry-run
bun tools/outpaint.mjs --registry nature --id aurora-night-sky --overwrite --seed 7 --only portrait
```

The whole original stays in every version with its own pixels. The model only paints around it, and only the outer 24 pixels are blended. If it misreads a picture, say what continues where on the item: `"scene": { "portrait": "the sky rises far above, and the wet sand continues far below" }`.

The added part is lined up with the original in short stretches along the seam. "The seam shows" means that shapes do not meet there or that a line runs along it, judged against how varied the picture is, so dense leaves or stone alone do not cause it. Another `--seed` or a `scene` helps then.

## Fix a bad result

| Problem                                     | What to do                                                                                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The drawing shows things that are not there | Name in `prompt` only what is in the photo, or change `seed`                                                                                                                    |
| "it may still be a photo, not drawn"        | Only a hint: look at the picture. If the model just sharpened it, change `seed`, or say in `prompt` what should be drawn. Small things like drops or masonry can set it off too |
| The colours are too far from the photo      | A higher `match` in `light`, such as 0.7                                                                                                                                        |
| It looks like a comic or has thick outlines | Use `blur`, or `"redraw": false`                                                                                                                                                |
| "is not on the art grid"                    | The still is from an older version. Run `still` again                                                                                                                           |
| "is too restless", or everything crawls     | Smaller `amount`, `share` or `step`, or a smaller layer                                                                                                                         |
| "hardly moves"                              | Look at `-layers.png`: the layer probably misses the thing                                                                                                                      |
| An edge tears or a still thing moves along  | Keep the outline off it, or give the layer a `fade`                                                                                                                             |
| "Another tool is working in the store"      | Wait for it. The lock of a crashed run is taken over by itself                                                                                                                  |
| The server refuses the key or is away       | See [Before you start](#before-you-start), then run the same command again                                                                                                      |
| I want the old one back                     | Copy its files back from `store/_backups/<date>-<what>/`                                                                                                                        |

## Where files go

```text
public/store/               # Collections that come with the app (committed, https:// links only)
├── nature.json  places.json  abstract.json  people.json
└── nsfw.json               # Opt-in; no tool changes it

store/                      # Local files (gitignored)
├── <collection>-local.json # Paths on this computer (add via Settings)
├── <collection>/<id>/      # One folder per wallpaper
│   ├── original.*          # The untouched picture
│   ├── static-real-21x9.*  # <motion>-<style>-<shape>, one file per version
│   ├── live-real-16x9.mp4
│   └── source.mp4          # The clip a live version is made from
├── _work/                  # Drafts, comparison pictures and what the tools remember
└── _backups/<date>-<what>/ # What was replaced
```

> **Important:** Keep `public/store/*.json` portable with `https://` URLs. Tools only write to `store/`, and all take their paths from `tools/lib/store.mjs`. Lists in the older format, such as NSFW, keep their files in one folder.

## What real pixel art has

Measured and compared by eye with three pieces drawn by artists:

| What they do                                                          | Where the tools do it                             |
| --------------------------------------------------------------------- | ------------------------------------------------- |
| Leaves are clumps with a light top, middle tones and a dark underside | The wording in `recipe.mjs` (`drawnAs`), `clumps` |
| Shade is blue-green, never black; light is a little warm              | `hues`                                            |
| Plain areas are calm, detail sits in chosen places                    | The wording, `even` and `smallest`                |
| Edges are clean steps                                                 | `snap`                                            |
| A lamp or window at night glows                                       | `glow`                                            |
| Many small parts move, each in its own rhythm, by whole pixels        | `lean`, and several small layers instead of one   |

They also have **more** single bright pixels than our pictures, so fewer loose pixels is not better by itself. Asked to "redraw" a photo, the model only sharpens it; asked to turn it into pixel art, it draws. Told to "add nothing", it keeps to the photo again.

## How it works

| Folder        | What is in it                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `lib/`        | Shared: collections, where files go, safe writes and the lock, image server, pictures, video                                    |
| `variations/` | Works out what is missing and calls the others                                                                                  |
| `outpaint/`   | Load, plan, paint, join and check                                                                                               |
| `pixel/`      | `paint` (pictures) → `draw` (grid, colours) → `views` (shapes) → `find`, `layers` → `animate`, `effects/` → `encode` → `verify` |

- One art pixel is 2×2 screen pixels in every shape. The scene is painted for 16:9, 21:9, 4:3 and 9:20, and the other shapes are cut from those. All share one set of colours.
- The model draws the shapes. The picture as a whole goes back to the colours and light of the photo, single areas only partly.
- A loop has 12 pictures a second, and all movement is made of whole waves, so it closes exactly.
- Checks refuse art that is harsh, empty, noisy, not like its photo, or still the photo itself; shapes that show another scene; and loops that do not close, do not begin with their still, move outside their layers, hardly move or never rest. They cannot judge taste, so look at every result.
- Do not send a `mask` to the server: its engine crashes on masked requests.

Tests are in `__tests__/` beside each part: `vp test run tools`.