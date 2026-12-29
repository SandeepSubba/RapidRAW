# RapidRAW — Fork Features (`integration/all-features`)

This fork of [`CyberTimon/RapidRAW`](https://github.com/CyberTimon/RapidRAW) bundles a
set of workflow-oriented additions on top of upstream, aimed at high-volume
photo culling and portrait/product retouching. Everything below lives on the
`integration/all-features` branch and is kept additive so it survives upstream
updates.

> Maintenance / rebase workflow and the remote layout are documented separately in
> [`FORK_NOTES.md`](../FORK_NOTES.md).

---

## Import & culling (Capture One–style)

A dedicated **image importer** for offloading and triaging a shoot, documented in
detail in [`docs/IMAGE_IMPORTER.md`](IMAGE_IMPORTER.md).

- **SD-card / source import** with a culling grid modeled on Capture One.
- **AI scoring** — face detection plus eyes / gaze / expression analysis to rank
  keepers; scoring is a separate step from grouping so it can be re-run.
- **Non-people tuning** — scoring adapts for product / landscape shots where face
  metrics don't apply.
- **0–5 grades + keep threshold**, a **compare / zoom viewer**, and a green outline
  that marks the images you've **kept** (not just the AI's best guess).
- **Focus and light in the score** — focus is measured at the eyes (sharper eye, from face
  landmarks) and on the subject region at full size, not on a 1920px copy; lighting counts
  highlights, shadows, too-dark / too-bright frames, and the light on each face.
- **Learns from your culling** — every import teaches it which frames you keep (cue
  weights for people, non-people and technical-only scores alike) and how many per burst
  / how weak a burst you still keep; auto-select applies that next time, and the import
  settings say what it has learned. The assistant's culls learn from the decisions you
  override at import.
- **Grouping modes** — including **time-based (burst) grouping**.
- **Grid controls** — sort by name, capture date, or quality; **multi-select**
  with Ctrl/Shift+click.
- **Auto lens correction on import** — reads lens metadata and seeds the matching
  correction so imported RAWs open already corrected.
- **Destination defaults to the current library folder** — the importer opens ready
  to import into the folder you're viewing (albums excluded); an explicit choice is
  never overwritten.
- **Rename-proof duplicate detection** — "exclude already-imported" matches by
  filename stem *or* file content (size-gated BLAKE3 hash), so photos renamed in the
  library still register as already imported.
- **Windows SD-card eject** support from within the importer.

## Film scanner

Scan 35mm film directly into the library via SANE, documented in detail in
[`docs/FILM_SCANNER.md`](FILM_SCANNER.md). Frames land already inverted, tuned,
and dated.

- **C-41 / B&W / E-6** — colour-negative, B&W-negative, and slide film, inverted
  (or not, for slides) on scan with automatic orange-mask neutralisation.
- **Runtime capability detection** — sources, resolutions, depth, and infrared
  availability are read from the scanner via `scanimage -A`, so the UI adapts to
  each device instead of assuming one model.
- **IR dust & scratch removal** — an infrared pass detects and inpaints dust,
  hair, and surface scratches (when the scanner exposes an IR source), with a
  **sensitivity slider** to trade defect removal against fine-detail retention.
- **Film metadata** — per-roll stock / ISO / camera / lens / notes written to the
  sidecar and embedded as EXIF for cross-app cataloguing.
- **Multi-sampling** — averages N passes to cut shadow noise.
- **Auto-tone** — density-domain inversion with hue-neutral high-dpi handling;
  Exposure/Contrast are written as re-tunable editor adjustments.
- **Film-base eyedropper** — click the orange rebate on the raw negative to pin
  the mask base point for stubborn stocks; per-roll, rides the tone into the scan.
- **Auto crop** — detects the film frame (holder bars, aperture shadow, rebate)
  and writes a non-destructive crop; the preview dims what will be trimmed.
- **10 / 12 / 16-bit compressed TIFF** — deflate + predictor; 12-bit halves the
  file with no visible loss.
- **TIFF or JPEG XL output** — JPEG XL lossless is ~25% smaller than TIFF and
  bit-exact; high/medium lossy levels stay 16-bit for ~85–93% savings.
- **Embedded metadata** — scan date and scanner make/model as TIFF/EXIF tags for
  cross-application date sorting.
- **Background scanning** with an inactivity watchdog and graceful (SIGTERM)
  shutdown so a wedged scan can't zombie the USB device.
- Runs on **macOS** (`brew install sane-backends`) and **Linux** (`sane-utils`);
  Windows is unsupported (no SANE).

## Tethered shooting

- **Folder-watch tethering (all platforms)** — point RapidRAW at a session folder and
  anything the camera vendor's app drops there is ingested into the library live.
- **Direct USB tethering** over libgphoto2 (`tether-usb` build feature; enabled in the
  Apple Silicon macOS and Linux release builds) — camera picker, in-app shutter release,
  camera-setting sliders, and **live view** when the body supports it. Shutter presses
  on the camera body download into the same watched session folder. Windows and Intel
  macOS builds ship folder-watch tethering only (no libgphoto2 on Windows; no x86_64
  libgphoto2 on the arm64 CI runner).

## AI assistant

- **Chat assistant panel** that sees the current image and edit state and applies
  editor adjustments conversationally. Providers: **OpenAI**, **Anthropic (API key)**,
  or **Claude Code** — the last drives the `claude` CLI so an existing Claude
  subscription works with no API key.
- **OCR & metadata extraction** through cloud vision models.
- **Model picker that keeps up** — the model list refreshes from the provider
  (live `/models` for OpenAI/Anthropic/LM Studio; for Claude Code the CLI's
  own OAuth login is reused read-only against the Anthropic models API —
  from the CLI's credentials file, or on macOS from the login Keychain — so
  the list stays current by itself, with a maintained fallback list when the
  token isn't available), and a free-text field accepts **any model ID** the
  day it ships. A **Thinking** level (Off/Low/Medium/High) enables extended
  thinking: budget via `MAX_THINKING_TOKENS` for the Claude Code CLI, the
  `thinking` budget for the Anthropic API, and `reasoning_effort` for
  OpenAI-compatible providers.
- **Developer mode** (wrench toggle, Claude Code provider only, dev-server
  builds only — the toggle, its settings and the backend command are disabled
  in packaged builds, where source edits could never reach the running app) —
  chat messages
  become change requests for the app itself: the CLI runs inside the configured
  RapidRAW checkout with edit/git tools allowed, makes the change, verifies it
  (`cargo check` / `tsc`), commits and pushes; tool activity streams under the
  spinner. Set the repository path in Settings → AI Assistant.
- **Zoom-to-read (inspect loop)** — when small text or ruler ticks are illegible
  at the attached resolution, the assistant asks the app for a region and gets it
  back cropped from the original at native pixels (up to 3 rounds per request),
  then answers from what it can actually see — in single-image chat and in batch tag/metadata runs alike. Attachments and batch OCR are also
  fed from the full-quality decode at JPEG q90 instead of the 720px thumbnail
  pipeline.
- **Cropping from chat** — ask for a square / 16:9 / subject-centred crop and the
  assistant emits a pixel rectangle that is validated, clamped to the image, and
  applied as a normal non-destructive crop (undoable, re-editable in the Crop
  panel).
- **Scan-preview mode** — while the scanner pane is open with a preview, the assistant
  drives the scanner controls (tone, crop, film settings) instead of the editor.
- **Pick / reject flags from chat** — "reject this", "pick these", "unflag it" set
  the library flag alongside ratings, labels and tags (a positive rating still
  clears Reject). Re-asking for a rating a photo already has leaves it alone
  instead of toggling it off.
- **Comparative culling** — "cull these", "pick the best of each burst", "rate
  these" on a multi-selection (or "…the whole folder") no longer sends every photo
  in its own conversation. The photos are grouped into bursts of similar shots
  (the import's culling metrics, no ML models), and each group of up to 12 frames
  goes to the model in **one request**, every image labelled with its filename, so
  the model can compare frames and return a rating / pick-reject / label and a
  one-line reason per file. Unrelated photos go in "sets" judged on one scale. The
  chat shows a per-group report (✓ pick, ✗ reject, stars, reason); results are
  applied as ordinary flags/ratings, so they're undoable the usual way. Works with
  all providers (Anthropic tool `cull_photos`, OpenAI-compatible json_schema
  `rapidraw_cull`, Claude Code with labelled image files).
- **Import window mode** — while the Import window shows a card/folder, the
  assistant sees the import grid instead of the editor: groups, the app's Q
  grades, ratings, labels and what is marked to import. Questions ("how many are
  marked?", "which group has the most frames?") are answered from that context;
  "select burst_03", "mark these keepers", "give the selected ones 3 stars" act on
  the grid. Culling here works on the selection (or everything shown when ≤1 is
  selected) using the import's own groups: **pick = mark for import, reject =
  unmark**, ratings and labels are written to the photos on import like manual
  ones. Nothing touches disk before import. The decisions you override before importing
  are remembered and quoted in later cull requests, so it learns your taste. While the import window is open
  without a grid to work on (source picker, scoring, importing) the assistant
  says so rather than acting on the library hidden behind it.

## Crop, rotate & perspective

- **Opt-in crop tool** (fork behaviour) — the Crop panel no longer auto-activates a
  crop; a crop icon toggles it on. The panel shows the *cropped* result until you
  activate the tool, consistent with every other module.
- **Rotate by dragging outside the crop** (Lightroom / Capture One style).
- **Geometry / perspective controls** in the Crop & Rotate panel (upstream v1.6.3
  accordion). The fork pairs every perspective slider change with an automatic
  zoom (`fitScaleForParams`) that hides the black wedges — no manual scale needed.
- **Guided perspective** — draw reference lines on the image to correct
  perspective (upstream v1.6.3 Rust homography solver, replacing the fork's TS
  guided keystone). Click *Guided Perspective* in Geometry, then drag along
  edges that should be straight; a stroke snaps to vertical or horizontal by its
  angle (up to 2 of each) and the correction applies from the second line.
  - Works with the crop tool off: drawing (and Straighten) show the uncropped
    layer themselves — previously both were invisible unless the crop tool was on.
  - On-canvas instruction pill with a live count; the line being dragged
    previews its snap (blue vertical, amber horizontal, red when it will be
    rejected and why). Saved guides are labelled V1/V2/H1/H2, with draggable
    endpoints; hovering a row in the panel highlights its line.
  - *Done* / Esc leaves drawing mode and keeps the guides; *Clear all* and
    per-row delete remove them. Straighten and guided drawing are exclusive.
  - **Auto-crop edges** (on by default) trims the empty corners using the
    solver's largest inscribed rectangle, respecting orientation, flips and a
    locked aspect ratio. The crop it wrote is remembered, so removing the guides
    or switching auto-crop off restores the full frame — a crop adjusted by hand
    is never overwritten.
- **Batch-rotate** selected images with the `[` and `]` shortcuts.
- **Saved crop ratios** — upstream v1.6.5's custom aspect ratios (Save button
  beside the custom W × H fields; chips in the ratio grid with hover-to-delete)
  replaced the fork's named presets.
- **Last-used ratio remembered** — the crop panel reopens on the ratio and orientation
  you last picked instead of resetting to the image's native ratio (classically 3:2
  horizontal) on every image.

## Masks & AI retouching

- **Mask overlay on/off** — the eye button in the Masks panel header (or **O**,
  remappable) hides the red tint over the masked area so the adjustment can be
  judged on the photo; the mask handles and tools keep working.
- **AI Eyes / Mouth masks** — auto-select facial features.
- **Face masks** using YuNet landmarks with a two-pass refine and library-tuned
  placement.
- **One-click Portrait stack** with Add / Subtract chips and atomic undo for AI
  edits (one action = one undo step).
- **Frequency-separation skin smoothing** (global and per-mask) with a
  Picktorial-style **Texture** knob and an adjustable **Smoothing Scale** that
  preserves real skin texture and guards structural edges. It is part of
  the *Presence* tool, so the Presence on/off toggle includes it.

## Snapshots (versions)

- **In-editor snapshots** — checkpoint the full edit state at any point, rendered
  as preset-style cards you can rename and restore. Snapshots are kept out of the
  render payload so they don't affect preview performance.

## Negative conversion

- **One-click negative conversion**, applied **non-destructively in-library**
  instead of baking a TIFF.
- Toggle **Convert ↔ Revert** per image from the library / filmstrip right-click
  menu, with Develop-module tuning. Conversion survives navigation and batch
  revert.
- **Editor Film panel** — conversion parameters stay re-editable after the scan,
  in the develop module.
- **NegaFix-style film-stock profiles** — save conversion parameters per stock
  (params only; frame-specific bounds never pollute a profile) and apply them at
  scan time or from the Film panel.
- **Roll tools in the library** — apply a conversion across a whole roll with batch
  progress, negative badges on thumbnails, and a negative filter.

## Auto-correct

- **Auto-correct** with highlight guards and face-aware metering that **learns
  from your edits** over time: every saved edit's rendered thumbnail teaches it the
  brightness you give faces and mid-tones (as before) and, new, the **look you
  finish with** — how much contrast you keep, how many deep shadows and near-whites
  you tolerate, how saturated you go, and any warm/cool cast you keep on purpose.
  Auto then aims for *your* targets instead of the stock ones (after 3 edits;
  medians/running averages, clamped so an odd edit can't steer it). The Auto
  options popover says what it has picked up ("Learned from 12 edits · you keep
  contrast soft · you keep a warm cast") with a **Reset learning** link. Learning is
  per machine (it lives in settings.json, not the sidecars).
- **Choose what Auto touches** (Capture One–style) — the chevron next to the Auto
  button (or right-click it) opens one switch per slider: Exposure, Brightness,
  Contrast, Highlights, Shadows, Whites, Blacks, White Balance, Vibrance, Clarity,
  Dehaze and Vignette. The creative ones (Vibrance, Clarity, Dehaze, Vignette) are
  off by default — they were what wiped a preset's look. The choice is saved and
  also drives the library's batch Auto.
- **Auto white balance** — a grey-world estimate over the least-saturated mid-tone
  pixels (what you'd click with the picker), damped to 70% and capped at ±40 so a
  colourful scene can't swing it. Previously Auto never touched white balance.
- **Strength** — Subtle / Normal / Strong (upstream v1.6.7's levels) in the same
  popover; scales every correction Auto makes, white balance included.
- **Keep current look** (on by default) — Auto analyses the photo *as rendered*,
  with your preset, edits, masks and LUT, and adds the correction on top of the
  current sliders instead of replacing them with values measured on the untouched
  photo. A preset's contrast or vignette survives; pressing Auto twice converges
  rather than repeating. Turn it off for the old behaviour (absolute values from
  the raw decode). Batch Auto in the library always starts from the untouched
  photo (no per-file render).

## Editing & color

- **Point Color** (Lightroom Point Color / Capture One Advanced Color Editor
  style) — an eyedropper in the Color panel samples any color off the image;
  hue / saturation / luminance sliders then edit **just that color**, with
  Range sliders (hue / saturation / luminance reach, smooth falloff) to fine-
  tune how far the selection extends. Up to 8 point colors per image; they
  ride in the normal adjustments (undo, presets, copy/paste — "Point Color"
  group) and render on the GPU next to the 8-band mixer.
- **Capture One–style keyboard shortcuts** for the core tonal & color sliders —
  shown in **Settings → Controls → Adjustments** and fully remappable (hold the
  letter, press +/−; e.g. E = Exposure, C = Contrast). With a mask layer selected
  in the Masks panel they adjust **that mask's** sliders; otherwise the global ones.
- **Blown-highlight handling** — RAW highlights that clip are desaturated toward
  neutral white instead of going magenta/colored.
- **Keyboard filmstrip selection** — build a multi-image selection from the keyboard
  in the develop module, without reaching for the mouse.

## Merge (panorama / HDR / focus stacking)

- **Panorama quality** (fork improvements on the upstream stitcher):
  the panorama is anchored on the **center** of the match tree instead of an
  end frame, so projective stretch is split evenly instead of accumulating
  toward one edge; per-frame **exposure gain compensation** (solved over the
  overlap regions, normalized to keep overall brightness) removes the
  brightness steps that auto-exposure drift leaves at seams; and feature
  detection retries at lower corner thresholds on low-texture frames
  (skies, water), so borderline frames no longer drop out of the stitch.
- **Panorama projections** (Photoshop Photomerge-style) — the Stitch
  Panorama dialog offers **Auto / Perspective / Cylindrical**. The focal
  length is estimated from the pairwise homographies (OpenCV-style
  rotation-only autocalibration); Auto measures the total field of view and
  switches to cylindrical past ~65°, where planar composition would stretch
  the edge frames without bound. Cylindrical warps every frame onto a
  cylinder first (validity-masked, re-matched), keeping distortion bounded
  at any panorama width. An **auto-crop to content** pass (on by default,
  toggleable in the dialog) trims the ragged stitched boundary to the
  largest clean rectangle.

## Export

- **Transparent export (cut-outs)** — mark a mask with the scissors button in the
  Masks panel and exports to PNG, WebP, TIFF, AVIF or JPEG XL keep only what the
  marked masks cover; the rest is transparent (soft edges follow the mask's
  feather). Several marked masks combine. JPEG stays opaque, and an export border
  or padding stays opaque. The editor canvas doesn't preview the transparency.
  (`export/cutout.rs`; TIFF switches to RGBA only when a pixel is transparent.)
- **Embedded ICC profiles honoured on import** — JPEG/PNG/TIFF/WebP files tagged
  Adobe RGB, ProPhoto, Display P3 or any other matrix/TRC working space are
  converted to sRGB at decode time instead of having their numbers read as sRGB
  (which rendered them desaturated, and tonally wrong for gamma-1.8 spaces).
  Untagged and sRGB-tagged files pass through unchanged.
- **Transparency composited onto white** — PNG/TIFF/WebP alpha used to be
  dropped at decode, so transparent regions rendered as whatever the file
  stored underneath (usually black) in both the editor and the library.
- **CMYK JPEG/TIFF rendered through their press profile** — the embedded CMYK
  profile's A2B LUT (SWOP/FOGRA-class v2 `mft1`/`mft2`, Lab or XYZ PCS) is
  evaluated per pixel instead of the decoders' naive ink inversion, which
  rendered neon primaries and wrong grays. Adobe-inverted CMYK and YCCK JPEGs
  and true-ink TIFFs (8- and 16-bit) are all handled; untagged CMYK files keep
  the old naive conversion.
- **sRGB ICC profile embedded in JPEG exports** — files are colour-tagged instead of
  leaving every browser, editor, and phone gallery to guess. The pipeline already
  renders sRGB, so this states what is true of the pixels; nothing is converted.
- **Smaller JPEGs at identical quality** — per-image optimized Huffman tables
  (typically 5–20% smaller on real photos; the decoded image is bit-identical).
  Full 4:4:4 chroma is kept — no subsampling, colour edges stay sharp.
- **Keyword tags carried into exports** — library keywords are embedded in the
  exported file's metadata: JPEG/PNG/WebP through upstream's XMP writer (with
  rating and label), TIFF as an XMP IFD entry (fork), AVIF/JXL as a `.xmp`
  sidecar next to the export.
- **Export naming** — filename templates gain metadata tokens (`{title}`,
  `{author}`, `{copyright}`, `{comments}`) that mirror the Metadata panel (its
  Title / Creator / Copyright / Caption fields, falling back to the file's EXIF), and the
  File Naming UI is available for **single-image** export (not just batch).
- **`{sequence:START}`** — sequence numbering with a chosen start and padding
  (`{sequence:002}` → `002, 003, …`), counted **per rendered name**: with
  `{title}_{sequence:2}`, images sharing a title number `_2, _3, …` and the
  counter resets for the next title. Bare `{sequence}` still numbers the whole
  batch.
  Video export reads `{sequence:START}` the same way. (Upstream's `{sequence:N}`
  means "pad to N digits"; the fork keeps its own meaning — `{sequence:0001}` gives
  upstream's 4-digit padding.)
- **Templates are used verbatim** — no silent `_{sequence}` suffix is appended.
  If two images in a batch actually render the same name, the later ones get
  `_2`, `_3`, … so nothing is overwritten; templates that already produce unique
  names are left exactly as written.
- **Edit in External Editor** (thumbnail and editor context menus) —
  Lightroom-style round trip: the current adjustments are rendered to a 16-bit
  or 8-bit TIFF, PNG or JPEG (Settings → General, with a Browse… picker for
  the editor executable) as `<name>-Edit.tif` beside the original, the
  configured editor is launched with it (blank path = OS default app; macOS
  `.app` bundles via `open -a`), and a save watcher refreshes the library
  automatically when the editor writes the file — the edited copy appears next
  to the original. The original's rating, color label, keywords and
  user-edited metadata fields carry over to the edited copy's sidecar
  (adjustments don't — they're baked into the rendered file).

## Library & metadata

- **Batch metadata editing** + sync across selected images. With several images
  selected, Creator Details shows each field's shared value or **Mixed**, and typing a
  value sets it on all of them (grouped RAW+JPEG siblings included). **Copy <file> to
  all** copies only the fields that image has filled in — an empty field never wipes
  the others. Enter saves and Escape cancels without triggering library shortcuts
  (Enter used to open the image).
- Selection stays on the nearest visible image when a rating filter would hide the
  current one.

## Settings

- **Wrap Image Navigation** toggle (Settings → General) — turn off the arrow-key
  wrap-around so navigation stops at the first / last image instead of looping.

## RAW loading fixes & robustness

- **Correct RAW orientation** is detected and applied on decode (and on the
  embedded-preview fallback).
- **Fast, oriented RAW thumbnails**; "open with file" works while the app is
  running.
- **Embedded-preview fallback** for RAWs that can't be fully decoded, so the file
  stays viewable/editable.
- **Cancelled loads no longer stick on a low-res preview** — a load superseded by
  fast navigation is not cached as a tiny fallback, so the full image renders.
- **Auto-crop never persists geometry against a fallback preview**, preventing
  corrupt sidecar crops.
- **EXIF UserComment** is decoded properly instead of showing a `0000000…` hex
  dump (e.g. Canon 5D Mark III).
- Backend hardening / correctness fixes and module refactors
  (`file_management`, `image_processing`, settings widgets).

## Performance & platform

- **Thin-LTO release profile** — release builds compile ~3–5× faster than upstream's
  fat-LTO/single-codegen-unit profile, for a runtime cost the GPU-bound pipeline
  doesn't feel.
- **OS-native TLS on Windows and macOS** — assistant/network requests use schannel /
  Secure Transport, matching the system browser on networks that drop rustls's
  ClientHello (Linux keeps rustls to avoid an OpenSSL dependency).

---

## Building & releasing

- Run locally with `npm install` then `npm start` (Tauri dev — Node LTS + Rust
  toolchain required).
- **Desktop installers** are built by a fork-specific GitHub Actions workflow
  ([`.github/workflows/release-fork.yml`](../.github/workflows/release-fork.yml)):
  push a tag like `fork-v1.6.1` (or run it from the Actions tab) and it publishes
  a GitHub Release with unsigned installers for **Windows** (`.exe`), **macOS**
  (`.dmg`, Apple Silicon + Intel), and **Linux** (`.deb` + `.AppImage`).
