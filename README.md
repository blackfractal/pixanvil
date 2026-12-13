# PixAnvil

A local image studio. Windows owns your gallery and generation history; ComfyUI on SPARK renders the images. The app is served only on `127.0.0.1`.

## Quick start

From this directory in PowerShell (Python 3.11+):

```powershell
python -m pip install -r requirements.txt
python pixanvil.py generate "Create a high quality image of a young, handsome teenage water knight casting a powerful water spell. Sleeveless armor, cinematic lighting"
```

This starts PixAnvil if needed, opens the gallery, submits the prompt to ComfyUI, waits for the result, and prints its saved Windows path. The gallery refreshes automatically. Default: installed **FLUX.1 Dev**, 1024×1024, 28 steps. First model load takes longer than subsequent renders.

If ComfyUI is stopped, add `--start-comfy` or use **Start ComfyUI** in the app. **Restart ComfyUI** in Settings restarts it over SSH (`docker restart comfyui`) when jobs fail in ways a fresh start fixes; it is refused while a job is rendering, and queued jobs wait. First-ever startup can download the configured SPARK container and install its dependencies, which can take substantially longer than a normal start.

```powershell
# Open the gallery without generating
python pixanvil.py open

# Enter your prompt interactively
python pixanvil.py generate

# Faster iteration with a different installed model
python pixanvil.py generate "A watercolor mountain village" --workflow flux-schnell

# SDXL supports negative prompts and phrase emphasis in the UI
python pixanvil.py generate "A cinematic water knight" --workflow sdxl --seed 42 --quality quality

# Two portrait candidates, with exact consecutive seeds
python pixanvil.py generate "A watercolor knight" --width 832 --height 1216 --count 2 --seed 42

# A 4-second 768×512 video with sound (about 3.5 minutes on SPARK)
python pixanvil.py generate "A wizard casts a spell in a stone courtyard. Crackling energy, a rising whoosh." --workflow sulphur-video

# A 5-second 832×448 video with stereo sound on MiniMax H3
python pixanvil.py generate "A wizard casts a spell in a stone courtyard. Crackling energy, a rising whoosh." --workflow minimax-h3-video

# Animate a still image: the clip opens on it (a file is imported into the gallery first)
python pixanvil.py generate "He thrusts his arm forward and casts the spell, a crackling roar" --workflow minimax-h3-video --source C:\path	o\image.png

# The same on Wan 2.2: a silent 5-second clip at 16 fps (about two minutes on SPARK)
python pixanvil.py generate "He thrusts his arm forward and casts the spell" --workflow wan22-video --source <asset-id>

# Change an image by instruction, using a gallery asset id as the source
python pixanvil.py generate "Change the cloak to crimson red. Keep everything else the same." --workflow qwen-image-edit --source <asset-id>

# Add an outside image to the gallery
python pixanvil.py import C:\path	o\image.png

# Run the app in the foreground; Ctrl+C stops the server
python pixanvil.py serve --open

# Stop the server, including one started in the background by generate or open.
# Unfinished jobs are saved and resume on the next start.
python pixanvil.py stop

# Connection diagnostics
python pixanvil.py status
```

Windows also supports `.\pixanvil.cmd generate "your prompt"`. The Python commands above are the canonical entry points. A command can use `--no-browser` and `--port 8790`; `generate --timeout` controls how long the terminal waits, not the lifetime of a submitted job. `generate --json` prints one JSON result (asset ids, file paths, seeds) on stdout and sends progress to stderr, for scripts and agents.

Open **http://127.0.0.1:8790**. Gallery, Generate, History, and Settings are functional, including seed variations, image-to-image refinement, second-model passes, and RealESRGAN upscaling. Video with sound is available through the Sulphur and MiniMax H3 workflows; MiniMax H3 and Wan 2.2 (silent) can animate a still image (see Video below). Images can be changed by instruction with Qwen Image Edit (see Image tools). A/B comparison, full folder/collection organization, adapters (LoRAs, hypernetworks), and realtime painting remain later modules.

## Connection and storage

- **SPARK:** the active configuration uses `http://192.168.1.160:8188`. The hostname `spark-86e6.local` resolved to both IPv4 and IPv6, and HTTP requests through it intermittently timed out on this network. Settings → Find SPARK shows discovered IPv4 addresses; use the verified address when the hostname is unreliable. Recheck it when networks change.
- **SSH:** `exordium@spark-86e6.local`. The Start button runs `python3 ~/ai/scripts/spark_services.py comfyui` through your existing Windows SSH configuration. Establish trusted host keys and key access in your own terminal first if needed. PixAnvil does not save SSH passwords or private keys.
- **Default library:** `.local/library/Generations/YYYY-MM-DD/` in this repo. Choose another absolute Windows folder in Settings before generating. Changing the setting affects new outputs; existing assets retain their original locations.
- **App state:** `.local/config.json`, `.local/pixanvil.sqlite3`, and `.local/server.log`. Set `PIXANVIL_STATE` before launching to place app state elsewhere. Use the same value in every terminal instance. App state and generated media are ignored by Git.
- **Backup:** copy the app-state database/config and every configured library, with the server stopped. Originals, thumbnails, and recipe sidecars are in each library. Model weights stay on SPARK and are not part of a library backup.
- **Metadata:** every output is a PNG with PixAnvil recipe metadata and the exact submitted ComfyUI API graph, plus a JSON sidecar. Generated API graphs are not mislabeled as ComfyUI editor-layout files.

Ordinary jobs save automatically. If transfer fails after rendering, collection is retried without generating another image. After a restart the coordinator reconciles saved prompt ids with ComfyUI. If a submission response was lost, it searches queue/history using the local job id rather than blindly resubmitting. An unresolved job blocks subsequent dispatch until it can be reconciled or you choose **Abandon local job** in History. Abandoning never cancels remote execution.

Only jobs still in PixAnvil's local queue can be cancelled in v1. Running ComfyUI work is not interrupted because another client may share the backend.

Generate and History show a live progress bar with counts such as **Sampling · 12 / 28 · 43%**. The terminal prints the same step counts as an ASCII bar. Percentages describe the current node's reported work, not total render time; loading, prompt encoding, decoding, and saving use stage labels. PixAnvil subscribes to ComfyUI's WebSocket before submission, filters events by the exact remote prompt id, and reconnects after interruptions. If live progress is unavailable, generation and result collection continue through HTTP. A full sampling bar does not mean the image is saved yet. Browser and terminal displays refresh every two seconds; intermediate previews are not implemented.

## Workflows and controls

`workflows/*.json` packages contain versioned execution graphs, model discovery rules, profiles, and explicit bindings from UI settings to node inputs. Installed nodes and model filenames are checked before enabling a workflow. SDXL, FLUX.1 Dev, and FLUX.1 Schnell are initial integrations because their weights are already on SPARK. They are not a claim that these are the best models available today.

**SD 1.5 and A1111 checkpoints:** the **SD 1.5 · Classic** workflow (`sd15`) runs Stable Diffusion 1.5 and the checkpoints built on it. It lists every checkpoint in `checkpoints/sd15/` on SPARK, plus the stock `v1-5-pruned` file; copy a checkpoint into that folder and it appears in the Model menu on the next page load. Canvases are 512 to 768 pixels a side, the sampler is DPM++ 2M Karras, and negative prompts and phrase emphasis work as with SDXL. Seed variations, Refine and Upscale work on its results. Reading the settings from an A1111 PNG picks the matching checkpoint by name when exactly one installed file has that name. Not carried over from A1111: clip skip, separate VAE files and A1111's sampler list.

**LoRAs, hypernetworks and embeddings** (SD 1.5 and SDXL workflows):

- **Where the files go on SPARK:** `loras/sd15/` or `loras/sdxl/`, `embeddings/sd15/`, and `hypernetworks/` (SD 1.5 only). The folder decides which workflow offers a file; subfolders below it are kept and group the picker. Reload the page after copying.
- **Extra networks** (A1111's name for LoRAs and hypernetworks together) are chosen in one list under Model, never in the prompt. **Add an extra network** adds a line with an on/off box, the file, a weight, ↑ ↓ to reorder and Remove. The file picker lists LoRAs under their folders and then hypernetworks; choosing a file sets what kind the line is. Any number of each can be combined. LoRAs are applied first, top to bottom, then hypernetworks, so the list keeps them in that order and ↑ ↓ move a line among its own kind. A switched-off line stays in the list and in the recipe and is left out of the render.
- **LoRAs:** one weight sets the strength on both the model and the text encoder, as in A1111. A LoRA's trigger word, if it has one, still has to be typed in the prompt.
- **Hypernetworks:** SD 1.5 only, each with a weight. Several can be used at once, as A1111 allows with more than one `<hypernet:...>` tag.
- **Embeddings:** type the embedding's name as a word in the prompt or negative prompt, as in A1111 (`easynegative`, any letter case, also inside emphasis brackets). PixAnvil sends it to ComfyUI as `embedding:sd15/easynegative`; the line under the negative prompt shows which names were found. The prompt is saved as typed.
- **Recipes** keep the whole stack, so **Reuse settings** restores it. The viewer lists LoRAs, hypernetwork and embeddings.
- **A1111 PNGs:** `<lora:name:weight>` and `<hypernet:name:weight>` tags are taken out of the prompt and become the stack. A name that matches no installed file for the workflow, or more than one, is reported and left out.
- **Not there yet:** a command-line flag for LoRAs, FLUX LoRAs, separate model and text-encoder strengths, and LoRAs in the second-model refinement pass.

Prompt presets can be saved/loaded/deleted. The current preset picker replaces prompt text and emphasis while retaining the current model/settings. SDXL offers one phrase-emphasis slider; FLUX hides unsupported weighting and negative-prompt controls. Seeds travel as decimal strings through the UI/API to preserve all 64 bits. A random seed is resolved before submission; batch members receive consecutive seeds.

Read PNG settings from Generate (choose a file, drop one on the link, or drop one on the prompt box) to recover PixAnvil recipes or A1111 fields. Unknown metadata is preserved in the inspection result. Arbitrary ComfyUI graphs can be inspected but are not automatically converted into forms or executed. Imported settings must be reviewed for available models and workflow compatibility.

The frontend uses native JavaScript modules and CSS, served directly by FastAPI. No Node build or frontend package installation is required. The planned React stack was provisional; v1 keeps deployment smaller while preserving backend/workflow/module boundaries.

## Video

Four video workflows are available in Generate and on the command line. All produce an H.264 MP4. Sulphur and the two MiniMax H3 workflows run at 24 fps with a generated audio track (describe sounds and speech in the prompt) and use eight steps for every speed/quality profile. Wan 2.2 runs at 16 fps, is silent, always starts from an image, and uses four steps.

| Workflow | Model | Canvases | Lengths | Notes |
|---|---|---|---|---|
| **Sulphur · Video** (`sulphur-video`) | Sulphur, an LTX 2.3 fine-tune (`sulphur_distil-Q6_K.gguf`), through the `ComfyUI_LTX2_SM` custom node | 768 × 512, 512 × 768, 640 × 640 | 25 to 241 frames (1.0 to 10.0 s), 8n+1 | Negative prompt supported; an empty one is replaced by the package default because the encoder node fails without it. Seeds limited to 0–2147483647. |
| **MiniMax H3 · Video** (`minimax-h3-video`) | MiniMax H3 with its 8-step turbo LoRA, on ComfyUI's built-in nodes | 832 × 448, 448 × 832, 768 × 768, 1344 × 768 | 56 to 362 frames (2.3 to 15.1 s), 17n+5 | No negative prompt. Stereo 32 kHz audio. Check the MiniMax H3 Community License before use: it excludes some territories. |
| **Wan 2.2 · Image to video** (`wan22-video`) | Wan 2.2 I2V A14B, high-noise and low-noise models (Kijai's fp8 files) with the 4-step Lightning LoRAs, on ComfyUI's built-in nodes | 832 × 448, 448 × 832, 640 × 640, 1280 × 704 | 33 to 81 frames (2.1 to 5.1 s at 16 fps), 4n+1 | Needs a start image; an end image is optional. No sound, no negative prompt. Two passes: steps 1-2 on the high-noise model, 3-4 on the low-noise model. |

| **MiniMax H3 · Reference** (`minimax-h3-reference`) | MiniMax H3 reference model (`ref2va`) with its 4-step turbo LoRA, and the H3 Fun ControlNet when a video is followed | 832 × 448, 448 × 832, 768 × 768, 1344 × 768 | 56 to 362 frames (2.3 to 15.1 s), 17n+5 | Needs at least one reference image or a video to follow. No negative prompt. Stereo audio, newly generated. Same license as H3. |

Each video package in `workflows/` declares its own canvases, frame rate and frame-count rule. The Generate page lists every length the rule allows, with its exact time at the model's frame rate; `--frames` accepts the same values.

- **Start and end images (MiniMax H3 and Wan 2.2):** with one of these workflows selected, Generate shows two slots (optional for H3; Wan 2.2 needs at least one of them), **Start image** and **End image**. Fill either or both with **Choose an image file** (the file is imported into the gallery first), or open a gallery image and choose **Animate** to set it as the start image. The clip opens on the start image and finishes on the end image; the prompt describes the motion and sound. With both slots empty H3 makes plain text-to-video; Wan 2.2 cannot, and Generate stays disabled until an image is added. On the command line use `--source` and `--end`. By default the canvas matches the image's shape at about half a megapixel (a 5:4 image becomes 768 × 640); picking a listed canvas center-crops the image to it. An end image is cropped to the same canvas; with only an end image the canvas follows that image. The result links back to its source with **View source**. Sulphur has not been tested for this and does not offer it.
- **Reference images (MiniMax H3 · Reference):** the clip shows what is in the images (a character, an object, a place) without starting on them.
  - **The list:** Generate shows one line per reference image, tagged `<Picture 1>`, `<Picture 2>`, … Use those tags in the prompt: "`<Picture 1>` walks through the forest of `<Picture 2>`". **Add another reference image** opens a new empty line, up to nine; fill it with a file, a gallery image or a dropped file. Removing a line renumbers the ones after it.
  - **From the gallery:** open an image and choose **Use as reference**.
  - **Command line:** `--reference <asset id or file>`, repeated in tag order.
- **Following a video (MiniMax H3 · Reference):** attach a clip as **Video to follow** (from the gallery, or **Restyle** on an open clip) and the new clip keeps its motion and outlines while the prompt, and any reference images, decide how it looks.
  - **What is taken from the video:** its edges (Canny), fed to the H3 Fun ControlNet. Depth and pose are planned; the workflow file lists guidance kinds under `control_video.types`.
  - **Size and length:** the canvas defaults to the video's shape and the length to the video's, shortened to a length H3 accepts (at most 15 s). PixAnvil cuts the video to that canvas, length and 24 fps on this PC before sending it, so a long or high-resolution source costs SPARK nothing extra, and a 16 or 30 fps source keeps its speed.
  - **Sound:** the source's soundtrack is not kept; H3 generates new audio.
  - **Command line:** `--follow <clip asset id>`, with or without `--reference`.
  - **Branches:** a reference clip or a restyled clip does not start on its inputs, so it joins Branches the way a text-to-video clip does: once one of its frames is saved or it is added by hand.
- **First frame:** open a clip and choose **First frame** to add its opening frame to the gallery as an image, linked to the clip. From there it can be edited and animated again. Clips saved before 2026-11-24 did not keep a full-size first frame.
- **Last frame:** clips made since 2026-11-25 also keep their last frame (`<clip>.last.png`), which Branches continues from.
- **Branches:** a node graph of long shots. Images are nodes and image-to-video clips connect them, left to right.
  - **What's shown:** the graph comes from what each clip already records (start image, end image), so clips made anywhere appear automatically.
  - **Clip ends:** a clip's end is its end image, or its last frame drawn faded until something is built from it.
  - **Building:** **Extend from here** and **Extend backwards** open Generate with the node as the start or end image.
  - **The view:** drag nodes to arrange them (positions are saved), scroll to zoom, press F to fit. Click a clip to play it.
  - **Adding to Branches:** open an image or a text-to-video clip in Gallery and choose **Add to Branches**.
  - **Labels:** give a node a short label such as `A1` in the side panel. It shows on the node and names exported files. Without one, images are named **Keyframe 1**, **Keyframe 2**, ... in the order the tree's images were made (removing an image entirely renumbers the later ones).
  - **Image panel:** **← Extend backward**, **↻ Loop take** (a clip that starts and ends on the image) and **Extend forward →** open Generate filled in; **View in gallery**, **Edit into new** and **Build chain from here…** below. Hover any control for a tooltip.
  - **Dragging new clips:** drag off the right or left quarter of an image (it lights up faintly under the mouse, and the cursor becomes a crosshair). Drop on an image to make a clip between the two: from a right side the image you dragged from is the start, from a left side it is the end; the matching sides of every image light up while you drag, including the image's own, for a loop. Dropping on a connection that already has takes makes a new take. To extend instead, drop on the ghost **Extend forward** or **Extend backward** image that appears beside the image you dragged from. Dropping on empty space cancels. Generate opens filled in; nothing is queued until you press Generate. Drag the middle of an image to move it.
  - **Same start and end image:** a clip that starts and ends on the same image is drawn as a loop over that image, and can be a step in a chain like any other connection.
  - **Chains:** shift-click connections in order, click two images (first clicked is the start; **⇄ Reverse** when a route also runs the other way), or shift-drag a box (forward from the leftmost image to the rightmost). **Play chain** plays them back to back and **Export chain** joins them into one MP4 saved to the gallery, dropping the repeated first frame at each join, fitting every clip to the first clip's size and frame rate, and keeping sound (silence under clips without it). Joining uses the ffmpeg bundled by `imageio-ffmpeg`. **Build chain** makes any chain step by step: click connections to add steps in any direction, loop and repeat as often as you like. The side panel draws the chain as it grows, image by image down the panel, with each step's length and a take dropdown where a step has several takes. Name a chain and **Save chain** to keep it, from the builder or from a chain made by selecting: a tree's saved chains are listed in the side panel when nothing is selected, and open in the builder again. A saved step whose take was deleted uses the connection's preferred take instead; a connection with no take left shows as a gap that fills in when a new take arrives. A chain video exported to the gallery has **Open chain in builder** too. **Exit Build Chain** (or Esc) leaves the builder; an unsaved chain is not kept.
  - **Takes:** every clip between the same two images is one connection, drawn once however many there are, labelled like `5.2 s · take 2 · 5 takes` (the preferred take's length and number), or with a custom label. Dotted means no finished take yet; orange means takes are queued; blinking means a take is generating now, in green when nothing is queued after it. Selection is blue. Click a connection to play its preferred take (★), browse and delete takes in a list, **Play all takes** (loops, and says so), **Open take gallery** to view them in a grid and delete several at once, or **New take** to open Generate with the take's settings, both images and a new seed, so the result becomes another take of the same connection. A take keeps its number for good: deleting take 2 leaves takes 1 and 3, and the next new take is take 4.
  - **Export selected:** select images and connections and download a zip of `images/<label>.png`, `clips/<from>-<to>.mp4` (the preferred take; other takes are `-take<n>`) and a `graph.json` describing the connections. Useful for producing separate pieces assembled elsewhere.
  - **Status:** phases 1 and 1b, takes, chains, dragging and the grouped Gallery are built (`_plans/branches.md`); the timeline, splits and groups come later.
- **Storage:** clips save as `.mp4` beside images in the dated library folder, with a poster-frame thumbnail and the JSON recipe sidecar. The recipe is not embedded in the MP4, so keep the sidecar with the file. Read PNG settings does not apply to videos; use **Reuse settings** from the gallery.
- **Gallery views:** the toolbar's view menu shows the gallery as **Individual** items, **Batches** (everything one submission with Count above 1 made, as one stack) or **Take sets** (every clip between the same two images, as one stack, covered by the preferred take). Click a stack to open it: browse, play, delete one or several, and for take sets choose the preferred take. Search and Favorites show a stack when any of its items match. Items made before batches were recorded stay single. Jobs still on the way group the same way: one placeholder per batch or take set, or an "On the way" line on the group's card once part of it is done. The choice is remembered in the browser.
- **Gallery:** video cards carry a play badge with the length. The viewer plays the clip with sound and offers Download MP4. Vary, Refine, Upscale, and second-model refinement are image-only.
- **Verified:** Sulphur 4-second 768 × 512 clips render in roughly 3.5 to 4 minutes on SPARK including model loading. A 5-second 768 × 640 MiniMax H3 clip from a start image took 163 seconds. Wan 2.2 (2026-12-07, run as graphs on SPARK, not yet from the Generate page): a 5-second clip from a start image took 126 seconds at 832 × 480 and 371 seconds at 1280 × 704; 3-second 832 × 448 clips with a start and an end image, and with an end image only, took 71 and 55 seconds with the models already loaded. MiniMax H3 · Reference (2026-12-11, three real jobs through PixAnvil's job engine into a throwaway library): two reference images, 124 frames at 832 × 448, 87 seconds; following a 16 fps Wan clip, 107 frames at 832 × 512, 84 seconds; the same with one reference image, 88 seconds. The other canvases and lengths are offered but have not each been rendered.
- **SPARK setup:** all three run in one ComfyUI 0.45.4. Wan 2.2 needs `text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors` (fetched by `~/ai/scripts/wan22_download.sh`); the older `models_t5_umt5-xxl-enc-bf16.pth` does not load in the built-in text encoder loader. The Sulphur node needs specific package versions and a torchaudio workaround in the container. These are applied by `spark_services.py`; see `_knowledge/spark_integration.md`.

## Image tools

Open a gallery image and choose **Vary**, **Refine**, **Upscale**, **Edit**, or **Animate** (Animate is described under Video). The original stays intact; a new result appears in Gallery with a **View source** link and the operation settings in its recipe.

- **Vary:** keeps the source model, canvas, and base seed, with a separate variation seed and strength slider. Zero uses the original noise; one uses the variation noise entirely. A batch keeps the base seed fixed and increments only the variation seed. This is seed-noise interpolation, distinct from image-to-image editing. Start from an original generation or a seed variation; use Refine for edited/upscaled images. Requires the small bundled `comfy_nodes/pixanvil_noise.py` node on SPARK. It uses existing PyTorch/ComfyUI dependencies. Exact A1111 matching is not promised.
- **Refine:** runs the selected image through FLUX Dev or SDXL with an editable prompt and denoise strength. Low strength preserves more of the source; larger values permit larger changes. The input is resized to the selected canvas, up to 1536 pixels per side. Schnell is not offered as a refinement model.
- **Second-model refinement:** expand this section in Generate and enable a final image-to-image pass with another FLUX Dev or SDXL model. Each stage uses its own text encoder and VAE, allowing supported cross-family image passes. Only the final image is saved; both stage settings and the full graph remain in its recipe. This is decode → encode → image-to-image refinement, not the dedicated SDXL base/refiner latent handoff. The dedicated SDXL Refiner checkpoint is not installed and that handoff remains a later compatibility task.
- **Edit:** changes the image from a plain instruction ("change the cloak to crimson red; keep everything else the same") with Qwen Image Edit 2511. The result keeps the source's shape at about one megapixel, so its size can differ from the source's. Say what must stay the same; the model otherwise feels free to restyle. Profiles run 10, 20, 30 or 40 steps; a 20-step edit took about 2.5 minutes on SPARK including model loading. One real edit has been checked by eye; edits to people's appearance have not been evaluated.
- **What to make:** the menu at the top of Generate holds one of six modes: New image, New video, Edit an image by instruction, Refine, Upscale, and Seed variation. The mode changes only when you change it, and the Workflow list shows only the workflows that can run it. Edit, Refine and Upscale show a **Source image** slot with **Choose an image file**; New video shows the optional start and end slots. Seed variation is greyed out until a generated image is the source, because it reuses that image's seed and model: start it with **Vary** in the gallery.
- **Import:** `python pixanvil.py import <file>` or **Choose an image file** adds an outside image to `Imports/` in the library. PNG files are kept byte for byte; other formats are converted to PNG. Importing the same file twice gives the same asset. Imported images can be refined, upscaled, edited and animated, but not seed-varied.
- **Upscale:** the installed `RealESRGAN_x4plus.pth` runs at 4×; choose either that output size or a Lanczos resize to 2×. Inputs are capped at 2 megapixels to bound the intermediate 4× image. No diffusion redraw is added to this operation.

Refine, upscale, edit and animate jobs snapshot their source PNG in `.local/inputs/` before entering the queue. The worker verifies its hash and uploads it to ComfyUI's `input/pixanvil/` folder before submission. Network upload retries do not submit duplicate renders, and later library moves do not change queued inputs. Include the inputs directory in backups while unfinished jobs exist. The saved source hash and parent asset id remain in output metadata.

`GET /api/image-tools` reports installed capabilities. `POST /api/jobs` accepts `operation`, `source_asset_id`, `end_asset_id` (video end image), `variation_seed`, `variation_strength`, `denoise`, `scale`, `upscale_model`, and an optional `refinement` object alongside generation settings. `GET /api/assets/{id}` returns source/child metadata. `POST /api/assets/import` (multipart `file`) adds an image and returns its asset; `POST /api/assets/{id}/first-frame` does the same for a clip's opening frame. The `operation` values are `txt2img`, `variation`, `refine`, `upscale`, `edit` and `img2vid`.

## Save and load history

**Settings → Save and load history.** **Export history** builds one zip of every job, gallery item, preset and Branches record (labels, takes, saved chains and so on), with every library file and saved source image, and downloads it as `pixanvil-history-<date>.zip`. **Import history…** merges such a zip into the current library: anything already present is skipped, so importing the same zip twice changes nothing, and for items you already have your own favorites and choices are kept. Files go into the current library folder, so a zip also moves a library to another folder or PC. Jobs that were still queued come back cancelled, never rerun. A saved chain that is both here and in the zip with different steps or name is asked about: keep both, use the export's, or keep yours. A different file already at a destination is moved aside as `….before-import` rather than trusted. Import merges rather than rolling back: your existing choices win, your settings are not replaced (they are shown, never applied), and unfinished jobs come back cancelled.

Every export is read back and checked before it is offered, and can be downloaded again until the next export or a restart. **Verify a backup…** checks a saved zip without importing it: every check an import makes, and every file read to confirm it is intact. Verify a backup, and keep a copy of it, before relying on it for **Delete all**. While an export or import runs, deleting items, jobs or the whole history is refused. Both show a progress bar and can be cancelled; both are refused while a job is rendering. From a terminal: `python pixanvil.py export history.zip`, `python pixanvil.py verify-history history.zip` and `python pixanvil.py import-history history.zip [--chains copy|overwrite|skip]`.

## Tests

```powershell
python -m pytest -q
node --check frontend/app.js
```

Tests cover real CLI → local API → durable queue → generated PNG → gallery behavior using a deterministic simulated ComfyUI backend, plus the HTTP adapter, restart recovery, ambiguous submissions, collection failures, seed precision, metadata round trips, workflow compatibility, presets, local-origin restrictions, and cancellation ownership. Test images are synthetic fixtures, never presented as real SPARK generations. The live SPARK acceptance test is separate and recorded in `_knowledge/spark_integration.md`.

Dependencies are local CPU app dependencies; no model weights or inference libraries are installed on Windows. ComfyUI's GPU environment remains on SPARK. New model downloads and workflow benchmarks are separate from the app installer.
