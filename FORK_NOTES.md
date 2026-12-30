# Fork notes (SandeepSubba/RapidRAW)

This fork tracks the upstream project [`CyberTimon/RapidRAW`](https://github.com/CyberTimon/RapidRAW)
and adds a set of custom changes on top. This file documents the remote layout,
the maintenance/rebase workflow, and a couple of the earliest changes in detail.

> **For the full, current catalog of what this fork adds, see
> [`docs/FEATURES.md`](docs/FEATURES.md).** This file focuses on maintenance.

## Git remotes

```
origin  -> https://github.com/CyberTimon/RapidRAW.git   (upstream / the original author)
fork    -> https://github.com/SandeepSubba/RapidRAW.git  (this fork)
```

> If `origin` points at the fork on your machine, rename it: `git remote rename
> origin fork` and add upstream as `git remote add origin https://github.com/CyberTimon/RapidRAW.git`.

## Branches

| Branch | Contents | Purpose |
| ------ | -------- | ------- |
| `integration/all-features` | Every fork feature integrated together (see [`docs/FEATURES.md`](docs/FEATURES.md)) | The full fork — **run, build, and rebase this one.** |
| feature branches (e.g. `feat/crop-opt-in-toggle`, `sd-card-importer`, `fix-exif-usercomment`) | One feature each | Each feature also lives on its own branch and is merged into `integration/all-features`. Handy for isolating or PR-ing a single change upstream. |

Each feature is developed on its own branch and then integrated into
`integration/all-features`, so the integration branch is what you build and
release from, while individual branches stay available for upstream PRs.

## Custom changes in this fork

All changes are kept **small, isolated, and additive** specifically so they
survive upstream updates with minimal merge friction.

### 1. Capture One–style adjustment shortcuts  (`feat:` commit)
Increase/decrease keyboard shortcuts for the core tonal & color sliders, shown
in **Settings → Controls → Adjustments** and fully remappable.

| File | Change | Conflict risk |
| ---- | ------ | ------------- |
| `src/utils/keyboardUtils.ts` | adds the `adjustments` section + the `ADJUSTMENT_NUDGES` table, spread into `KEYBIND_DEFINITIONS` | low (additive) |
| `src/hooks/useKeyboardShortcuts.ts` | one generated handler per nudge, after the `actions` map | low (additive) |
| `src/i18n/locales/en.json` | section label + action labels | low (additive) |

To change/extend: edit the single `ADJUSTMENT_NUDGES` array in
`keyboardUtils.ts` (combo, target adjustment key, step, clamp range). The
dispatcher and the keybind UI are both driven from it, so nothing else needs
to change.

### 2. Metadata export-naming tokens + single-image file naming  (`feat:` commit)
Export filename templates gain metadata tokens that mirror the Metadata panel's
editable fields, the File Naming section shows for single-image export (not just
batch), and unknown tokens fall back to the default template.

| File | Change | Conflict risk |
| ---- | ------ | ------------- |
| `src-tauri/src/file_management.rs` | `{title}`/`{author}`/`{copyright}`/`{comments}` substitution + `sanitize_filename_component` + `generate_export_filename` command | low (additive) |
| `src-tauri/src/lib.rs` | registers `generate_export_filename` | low (additive) |
| `src/components/ui/ExportImportProperties.tsx` | new token list entries + `DEFAULT_FILENAME_TEMPLATE` + `sanitizeFilenameTemplate` | low (additive) |
| `src/components/panel/right/ExportPanel.tsx` | show naming UI for single image; resolve single-image name via backend | low |
| `src/hooks/useExportSettings.ts` | sanitize template on preset apply | low |
| `src/components/ui/AppProperties.tsx` | `GenerateExportFilename` invoke enum entry | low (additive) |

To add a metadata token: add the substitution in `generate_filename_from_template`
and the `{token}` string to `FILENAME_VARIABLES`.

### 3. Backend hardening + refactors  (`fix:` / `refactor:` commits)
See the `code-analysis-fixes` branch / the open PR to upstream. These are
candidates to be merged upstream; if they are, drop them from the fork.

### 4. RCD demosaic for Bayer RAWs  (`feat(raw):` commit)
**Dropped in the v1.7 sync** — upstream now ships GPU RCD/Markesteijn with a
CPU fallback. Kept below for history.

`src-tauri/src/rcd_demosaic.rs` replaces rawler's PPG for full-quality decodes
of 2x2 Bayer RAWs (RCD v2.3, darktable/RawTherapee's default). `develop_internal`
in raw_processing.rs drops rawler's `Demosaic` step and runs RCD on the rescaled
mosaic over the active area, white-balanced by the as-shot multipliers (divided
back out), so the existing `cfa_balance` branch sees the same layout PPG gave.
Not used for: the fast/thumbnail decode (superpixel), X-Trans, 4-colour CFAs,
linear DNGs, Apple RAW. Measured on a 5D III fabric shot: ~25% less colour
speckle at 100% than PPG, same speed (~0.35 s / 22 MP). Unit tests compare it
against PPG; `compare_on_real_raw` (ignored) writes PPG/RCD crops of a real file.
If upstream's rawler gains RCD, switch to it and drop the module.

Fujifilm X-Trans (6x6 CFA) takes the same path with
`src-tauri/src/xtrans_markesteijn.rs` (Markesteijn 1-pass, ported from dcraw's
`xtrans_interpolate` as used by darktable/RawTherapee) instead of rawler's
simple 4-pass X-Trans interpolation, which mottled grey cloth purple/green.
Tiles mirror their border with a phase shift (X-Trans is not mirror-symmetric).
One deliberate deviation from dcraw: in the "2x2 green block" step the two
diagonal direction buffers are filled too (dcraw's 1-pass leaves them at 0 there).
Rotated SuperCCD-style frames (`fuji_rotation_width`) keep rawler's path.
Measured on an X-T5 jacket shot: colour blotching 4.93 -> 2.30 (Fuji's own JPEG
2.37); ~19x less false colour than rawler's on an off-angle test texture.

### 5. Moiré (false colour) reduction  (`feat(detail):` commit)
Detail → Noise Reduction → **Moiré** (`moireReduction`, 0..100, masks -100..100;
gated by the `noiseReduction` tool). Fine fabric weaves on sensors without an AA
filter (X-T5 X-Trans especially) demosaic into purple/green blotches tens of pixels
wide; upstream's GPU Markesteijn and LibRaw both produce them and colour NR treats
them as signal. `effects/moire.rs` + `shaders/moire.wgsl` run after denoise
(render/gpu/output.rs): area-downsample, wide cross-bilateral chroma smoothing
(log-luma + chroma range weights, 40 full-res px radius scaled by `input.scale` so
preview and export match), joint-bilateral upsample, luminance kept exactly. The
Rust-only `moire` fields sit in shader.wgsl's `_pad_end2` (GlobalAdjustments) and
`_pad_end4` (MaskAdjustments) slots, like `pixelate` — if upstream uses those pads,
move them. Brush a mask over the garment and raise its Moiré for selective use.

## Updating when upstream releases a new version

The branch now carries hundreds of commits including merge commits, so upstream
syncs are done with a **merge**, not a rebase (a rebase would flatten the
topology and force-push rewritten history to every machine; the v1.6.2 sync,
commit `2579cdf1`, is the template):

```bash
# 1. Get the latest upstream code
git fetch origin   # origin = upstream in this layout

# 2. Merge it into the integration branch
git checkout integration/all-features
git merge origin/main

# 3. Resolve conflicts. Two recurring rules:
#    - Where upstream grew a parallel implementation of a feature the fork
#      already ships (tethering, negative conversion), the fork's version
#      wins — the film scanner / Film panel / TetherMenu are built on it.
#    - Where the fork refactored a file upstream keeps editing
#      (SettingsPanel widgets, image_processing/analysis.rs), keep the
#      fork's structure and port upstream's new behaviour into it.

# 4. Reinstall deps, then verify
npm install
cd src-tauri && cargo check && cd ..
npm run build        # vite production bundle
npm start            # smoke-test the app

# 5. Update the fork (a merge needs no force push)
git push fork integration/all-features
```

Watch the GPU uniform struct when both sides added fields: the Rust struct in
`image_processing.rs` and its WGSL mirror in `shaders/shader.wgsl` must keep
identical field order, and the scalar count before the `mat3x3` block must stay
a multiple of 4 — absorb `_pad_*` slots rather than growing the struct.

### v1.6.3 sync notes

The v1.6.3 merge (see `docs/UPSTREAM-1.6.3-PLAN.md` for the full per-feature
analysis) retired fork code in favour of upstream equivalents:

- **Guided keystone → guided perspective.** The fork's TS solver UI
  (`GuidedKeystoneOverlay.tsx`, `keystoneLines`/`guidedKeystoneActive` store
  fields, `solveKeystone` usage in CropPanel) is gone; upstream's
  `guided_perspective.rs` Rust homography (persisted, re-editable guides,
  native `compute_max_inscribed_crop` auto-crop) replaces it.
  `src/utils/keystone.ts` stays: `fitScaleForParams` still auto-zooms the
  manual perspective sliders and old sidecars (wired into the Geometry
  accordion's V/H onChange and a CropPanel effect), and the solver tests
  document the shared homography math.
- **Export claim-set semantics kept.** Upstream 27f27c3b added an
  `output_path.exists()` check (never overwrite files already on disk).
  The fork deliberately overwrites on re-export (web-export workflow), so
  only the fork's in-run `used_output_paths` claim set survives; upstream's
  `used_paths` pass was dropped during the merge.
- **Thumbnails split small/medium** (upstream): grid uses
  `smallThumbnailResolution`, filmstrip/preview `mediumThumbnailResolution`.
  The RAW fast path still goes through the fork's
  `fast_raw_preview_scaled` (IDCT-scaled embedded preview), now honouring
  upstream's `always_decode_raw_thumbnails` setting.
- **Uncropped preview**: upstream's `geometry_cache` pipeline adopted; the
  fork's generation-counter coalescing was re-injected on top.
- **EXIF caches**: primary `.rrdata`-embedded EXIF (with the fork's
  UserComment healing) is consulted first, then upstream's new `.rrcache`;
  legacy `.rrexif` files still migrate into the primary sidecar.
- `is_tethering_supported` is implemented on the fork's `tether-usb`
  feature (upstream keys it on their `tethering` feature).

### v1.6.4 sync notes

The v1.6.4 merge again retired fork code where upstream shipped an equivalent:

- **Editor canvas color → neutral grey toggle.** The fork's
  `editorCanvasColor` preset dropdown (theme/white/greys/black, "Editor
  Canvas" in Settings → General, `EDITOR_CANVAS_COLORS` in themes.ts) is
  gone; upstream's `editorNeutralGreyBg` switch ("Neutral Grey Canvas")
  replaces it for the color-judgement use case. Old settings files carrying
  `editorCanvasColor` simply drop the key on the next save.
- **TIFF bit depth → upstream `TiffBitDepth`.** The fork's
  `ExportSettings.tiff_bit_depth: Option<u8>` (added for the external-editor
  8-bit option days before upstream's PR #1466 landed the same field) was
  replaced by upstream's `TiffBitDepth` enum + Export-panel dropdown +
  true-16-bit GPU pipeline. `start_external_edit` maps its `tiff8` format
  onto `TiffBitDepth::Eight`; 16-bit external edits now render through the
  high-precision (Rgba16Float) GPU path instead of upscaled 8-bit.
- **GPU readback hybrid.** Upstream's 16-bit path reads each tile from the
  float tile texture (the Rgba8Unorm working texture would truncate it); the
  fork's single whole-ROI readback optimization is kept for 8-bit exports
  (`run()` picks per-tile vs whole-ROI by `RenderOutputPrecision`).
- **RAW highlight desaturation → `recover_clipped_pixel`.** The fork's
  `HIGHLIGHT_DESAT_RANGE` roll-to-white was dropped for upstream's highlight
  color recovery (`40cfa3df`, `85bf424a`). The `rawHighlightCompression`
  setting is now ignored by the pipeline (upstream `_highlight_compression`),
  so its Settings slider is hidden like upstream's; the serde field stays.
- **Upstream's "external edit" is not ours.** Their `launch_request.rs` /
  `useExternalEditSession` make RapidRAW act as the editor for *other* apps
  (`rapidraw --edit <in> --output <out>`); the fork's "Edit in External
  Editor" (send a rendered TIFF *to* Photoshop/Affinity and watch for saves)
  is unrelated and both coexist.
- Settings tab layout kept the fork's structure (upstream reordered General/
  Processing); upstream's new toggles were slotted into the fork's lists.

## Build / run

```bash
npm install        # Node.js LTS + Rust toolchain required
npm run typecheck  # 0 errors since the v1.7 sync; the Vite/esbuild build
                   # does not gate on them
npm start          # tauri dev — builds the Rust backend and launches the app
```

### v1.7.5 sync notes (upstream main 7baf8921, v1.7.5 + 2)

- **Mask overlay toggle**: upstream added its own (O key, `toggle_mask_overlay`, per-mask
  eye in the mask list, `editor.isMaskOverlayHidden`). The fork's duplicate (UI-store
  `showMaskOverlay`, header eye button in MasksPanel, second keybind entry) was removed
  in favour of upstream's; the key and action name are unchanged.
- **Snapshots** now carry a `version` (upstream: restore older edits with their look).
  `migrate_fork_snapshots` stamps migrated fork snapshots with the sidecar's own format
  version, since they were saved in that same file.
- **AI patches** (useAiMasking): upstream rewrote erase/replace to update the photo the
  task started on (`updateContainers`) and dropped quick erase (inpaint mode per erase).
  Took upstream's; the fork's `amendAdjustments` helper stays for its other callers.
  `invoke_generative_replace_with_mask_def` now takes `mode` (fast/object/generative)
  instead of `useFastInpaint`; the fork's assistant (`buildRemovalPatch`) calls it too.
  tsc does not check `invoke` arguments, so compare command signatures after a sync.
- Kept fork behaviour on top of upstream changes: CropPanel rotate buttons still go
  through `handleRotateWithSelection`; image navigation keeps the no-wrap setting with
  upstream's "start at the first image when the current one is filtered out"; the
  recursive-view Left/Right folder filter now skips path views like upstream's; the
  metadata panel keeps the fork's `bodySetting` (de-duplicated make/model) with
  upstream's `exifGps` + sidecar GPS merge; `type:negative` sits beside upstream's
  `type:video` / `type:project`.
- Index `SCHEMA_VERSION` unchanged upstream (2), fork stays 1002.

### v1.7.4 sync notes (upstream main 1ffa50dc, v1.7.4 + 41)

Upstream v1.7.3/v1.7.4 and 41 commits past (+165): an index-backed photo library
(SQLite under `catalog/`: albums, keywords, duplicates, offline drives, Lightroom
sync), keyword paths instead of flat tags, an IPTC metadata editor, sidecar-level
snapshots and edit history, AI object removal, a unified brush, "match camera"
start looks, HEIC on Linux, a new XMP module (`metadata/xmp/`), filter pills instead
of `filterCriteria`. 41 files conflicted. How the fork fits:

- **Speed edit is off by default** (user request): `AppSettings.speedEditEnabled`
  (Rust `speed_edit_enabled`), checked in SpeedEditOverlay's `canSpeedEdit`, toggle in
  Settings → Controls → Speed Edit. Holding W otherwise takes over W/A/D/Q/E/R/C/V,
  which collide with the fork's custom shortcuts and held-key chords.
- **Film negatives in the index.** `images.negative` column (`SidecarFacts.negative`,
  from `fork_film_conversion_enabled`), surfaced as `ImageFile.is_negative` (badge) and
  as the filter pill `type:negative` (backend `catalog/query.rs`, frontend
  `utils/libraryFilter.ts`, "Filter by Negatives" in the view options). The index
  schema version is upstream's + 1000 (`SCHEMA_VERSION = 1002`) so a mismatch rebuilds
  the index; bump it to upstream's new value + 1000 whenever upstream bumps it. Saved
  legacy `negativeStatus` filters migrate to the pill.
- **Snapshots.** Upstream's snapshots (sidecar `snapshots`, `useSnapshotStore`) replace
  the fork's (`adjustments.snapshots`). `metadata/sidecar.rs migrate_fork_snapshots`
  moves old fork snapshots into upstream's list when a sidecar is read; `snapshots`
  left `defaultAdjustments.json`. The fork's separate `PresetItemDisplay.tsx` went with
  it; PresetsPanel is upstream's plus the fork's apply-to-selection (preset + strength
  slider) via `applyToOtherSelected`.
- **Import culling CLIP.** Upstream's `ClipModels` returns normalised embeddings; the
  fork's face/aesthetic scoring (`library/tagging/mod.rs` `clip_prompt_probs`) now
  softmaxes 100 × cosine over `clip_embeddings`, equivalent to the old logits.
- **Assistant** reads keywords as paths (`keywordLeaf`), labels from `ImageFile.label`,
  edits keywords through `handleKeywordsChanged`, and writes title/creator/copyright/
  caption through `set_meta_for_paths` (it still speaks EXIF keys internally).
- **Library** keeps the fork's manual (drag) order in upstream's sorter and its
  range-extend / no-wrap Up/Down navigation fed by upstream's `libraryGridLayout`.
  Root folders stay renamable (only offline drives are blocked).
- **Export.** Upstream's `export_xmp_packet` (keyword export rules) and TIFF XMP in
  the encoder replace the fork's keyword packet builder; the fork's ".xmp next to the
  export" fallback for AVIF/JXL now uses `export_xmp_packet`.
  The file is written only when the export holds no XMP packet at all (in practice
  AVIF), not whenever the photo has no keywords.
- **Kept fork behaviour** over upstream rewrites: per-batch worker sizing from free
  memory (`batch_workers`), GPU context teardown outside the lock, upload cached only
  after the OOM scope, fork Auto (with `base_look` for exposure, incl. match camera),
  RAF orientation thumbnail salt (now inside `thumbnail_cache_key`), alpha flattening
  and CMYK in the decoder, the rotation command (now through `update_sidecar`).
- `library_cull.rs` refreshed from upstream's `culling.rs` (verbatim, as before).
- Metadata panel is upstream's IPTC editor; the fork's EXIF creator editor is gone
  (`update_exif_fields` was removed upstream). Values typed into the old editor stay in
  the sidecar's EXIF block.
- **Transparent export** (after the sync): photo masks get upstream's video
  "cutout" scissors (MasksPanel, `isPhotoEdit`); `export/cutout.rs` turns the visible
  cut-out masks into the alpha of PNG/WebP/TIFF/AVIF/JXL exports. The export pipeline
  now keeps one mask bitmap slot per container (`container_bitmaps`) so the alpha
  knows which mask is which; the renderer still gets only the produced bitmaps.

### upstream main 3bfbaa5e sync notes (v1.7.2 + 53)

Unreleased upstream main past v1.7.2: AI shake reduction (one "Enhance" section with
RapidRes), retouch tools and generative fill rebuilt as live GPU ops anchored to image
content, GPU hot-pixel removal, faster demosaic/capture sharpening, denoise and
sharpening fixes, crop orientation switch with "Original", ORT telemetry off, local
Poppins + update-check toggle, case-folded move collisions. 9 files conflicted.

- **`{sequence:…}` keeps the fork's meaning.** Upstream added `{sequence:N}` = pad to
  N digits from 1; the fork's `{sequence:START}` (start number, its digits set the
  padding, per-name numbering in batch export) wins, decided with the user so saved
  templates don't change. `{sequence:0001}` covers upstream's use. The token chip stays
  `{sequence:2}`; `isUniqueFilenameTemplate` accepts any `{sequence:\d+}`; video export
  (`store/videoExport.ts`) now reads it the same way as photos.
- **Live retouch.** Patches are no longer baked into the cached base, so upstream
  dropped `hash_ai_patches` (the fork's full-content hash went with it) and
  `handleDirectPatch`. The fork's "re-render the patch on brush-slider release" is gone:
  retuning applied strokes now updates the live op directly. Auto's
  `render_for_analysis` follows the preset-preview path: `source.retouched(..)`, the new
  `base` argument of `get_cached_or_generate_masks`, `MotionBlurs::new(&source, ..)`.
- **AI masks** send upstream's `unretouched(adjustments)` (everything minus retouch and
  generated maps) instead of the fork's hand-picked `getTransformAdjustments`; the
  assistant's mask tools and the face-region mask use it too (exported from
  `useAiMasking`).
- **Shortcut rows.** The fork's `KeybindRow` (settings/widgets.tsx: held chords, nudge
  step) gained upstream's clear / reset-to-default button; Esc now cancels recording
  instead of clearing (upstream behaviour). Physical-key labels use upstream's
  `formatPhysicalKeyCode` + `subscribeKeyboardLayout`.
- `orientPoint` / `unorientPoint` come from `utils/cropUtils` (fork) — upstream's local
  copies in ImageCanvas were identical and dropped, along with the fork's unused 3×3
  matrix helpers.

### v1.7.2 sync notes

Upstream v1.7.2 (+38 commits past the v1.7.1 merge; mostly video, plus
RawTherapee-style capture sharpening, faster culling and export fixes). 13 files
conflicted. How the fork fits:

- **Culling is now two engines.** Upstream rewrote the library Cull dialog
  (`CullingModal.tsx`: similarity/blur sensitivity levels, closed-eye detection,
  cancellable, flat `similarGroups: ImageAnalysisResult[][]`). Its backend is
  taken verbatim as `library/library_cull.rs` and registered as `cull_images`.
  The fork's `library/culling.rs` keeps everything else — import-window culling
  (`run_culling`, `analyze_paths`, grouping), assistant grouping, the embedded
  preview fast paths used by thumbnails/image_loader, and the sharpness/exposure
  helpers used by tagging and SD import — minus its old `cull_images` wrapper.
  On the TS side the import window uses its own `ImportCullingSettings` /
  `ImportCullingSuggestions` / `ImportCullGroup` / `ImportImageAnalysis`
  (`types/library.ts`); upstream's `CullingSettings`/`CullingSuggestions` belong
  to the library dialog only.
- **Linear RAW mode is gone upstream** (`linear_raw_mode` setting, its i18n keys);
  dropped on our side too. The fork's `auto_profile` / `auto_adjust` settings stay.
- **Thumbnail badges moved** into upstream's shared `ThumbnailParts.tsx`
  (`ThumbnailBadges`). The fork's film-negative icon is now its `isNegative` prop,
  drawn after the edit icon; `LibraryItems` passes `showNegativeIcon`.
- **Open-with files**: upstream's `filesToOpen` (multi-file, launch + second
  instance) replaces the fork's `initialFileToOpen` effect in App.tsx.
- **Fuji exposure bias** stays as the fallback when there's no DNG baseline;
  upstream's `dng_baseline` now takes the file bytes.
- **GPU OOM guard** (`render/gpu/output.rs`): upstream added a `needs` argument to
  `build_guided_coeffs`; the call stays inside the fork's error scope.
  A failed render must also call `reclaim_dropped_memory` (context.rs): wgpu's
  pending writes keep dropped uploads alive until the next submit, so polling
  alone frees nothing and the export retry ran out of memory again.
- **System-memory textures** (`render/gpu/spill.rs`, Linux/Vulkan): NVIDIA's Linux
  driver never moves images out of VRAM, so renders failed while Affinity held the
  card. Large render textures go through `create_large_texture`, which puts them in
  system memory when free VRAM (VK_EXT_memory_budget) would drop below 256 MB. Use
  it for any new full-size texture on the render path. `ash` must stay on the
  version wgpu-hal uses. Check by hand with the ignored test
  `full_size_render_when_short` while another program fills the card.
- **Affinity TIFFs** carry a 149 MB private tag that crashed PNG exports; upstream's
  `MAX_COPIED_EXIF_BYTES` (v1.7.5) now skips it. Check a real file with the ignored
  test `saves_a_real_photo` (`EXPORT_SAMPLE=<photo>`).
- `rawler::Orientation::from_u16` now returns `Option` (culling.rs fixed).
- Right panel: upstream's `rightPanels()` helper, with the fork's
  `!isScannerActive` guard; the beside-viewer layout is editor-only.

### v1.7 sync notes

Upstream v1.7.0 (+86 commits past the v1.6.9 merge base). The big one: the Rust
backend was split into module directories (`adjustments/`, `ai/`, `app/`,
`decode/`, `effects/`, `export/`, `integrations/`, `library/`, `masks/`,
`merge/`, `metadata/`, `platform/`, `render/` incl. `render/gpu/*`, `retouch/`)
and `ui/AppProperties.tsx` was split into `src/types/{invokes,settings,ui,library,
editor,export,masks}.ts`. Also new: Rec.2020 working space, HDR + display colour
management, GPU RCD/Markesteijn demosaic with CPU fallback, per-camera develop
defaults (incl. auto lens correction), native panorama rewrite, rotate around
the crop frame (`CropRotateArea`), export colour spaces, strict i18n key typing.
How the fork fits:

- **Where fork code lives now.** Film: `adjustments/negative_conversion.rs`
  (upstream's flat-key converter is `adjustments/negative_conversion/inline.rs`,
  still standing down when the fork's conversion is enabled). Auto:
  `adjustments/auto_adjust.rs`. Assistant/labels: `ai/assistant.rs`,
  `ai/label_detect.rs`; face-region masks in `ai/models.rs`. Culling/order/SD
  import: `library/{cull_model,manual_order,sd_import}.rs`. Scanner:
  `integrations/scanning.rs`; tethering: `integrations/tethering/{mod,usb}.rs`
  (upstream's `tethering.rs` dropped as before). CMYK ICC: `decode/icc.rs`.
  External edit: `export/external_edit.rs`. Uniforms: `render/uniforms.rs`;
  settings struct: `app/settings.rs`; sidecar save guard: `library/sidecars.rs`.
- **Demosaic.** Upstream now ships RCD (Bayer) and Markesteijn (X-Trans) on the
  GPU with a CPU fallback, so the fork's `rcd_demosaic.rs` /
  `xtrans_markesteijn.rs` are gone (section 4 above is history).
- **Film conversion in Rec.2020.** Decode now hands out working-space (Rec.2020)
  pixels. The film module still works in sRGB primaries: `maybe_apply_negative`
  converts working→sRGB primaries (keeping the encoding: linear for RAW,
  gamma for JPEG/TIFF scans), converts, and converts back. Film params changes
  re-decode via `LoadImage`; FilmPanel then bumps `displayRevision` so the editor
  asks for a new frame (nothing else changes, so without it the canvas kept the
  old render).
- **Skin smoothing.** Bindings 7 (`tonal_blur_texture`, fine), 8
  (`skin_mid_blur_texture`) and 16 (`skin_broad_blur_texture`); blur slots 1–3.
  `render/uniforms.rs` has a size test pinning `GlobalAdjustments` (2160 B),
  `MaskAdjustments` (1368 B) and `AllAdjustments` (45952 B) to the WGSL layout,
  and `render/gpu/pipelines.rs` has a test that parses + validates the assembled
  shaders with naga (a dropped brace in the merge only showed as a black canvas).
- **Point Color** converts with upstream's `working_to_hsv` / `hsv_to_working`,
  so hue/sat/value are still the sRGB-encoded HSV the reference was picked in.
- **Auto.** Ported onto upstream's retuned constants (shadow 35/44, highlight
  92/50) plus the fork's `HIGHLIGHT_RECOVERY_FLOOR` 21 and
  `CLIPPED_RECOVERY_SCALE` 613 (rescaled for the working-space luma).
  `render_for_analysis` uses `render::preview::prepare_preview_source`.
- **Embedded preview.** The fork's `_with_fallback` decode API is replaced by
  upstream's `is_embedded_preview(path)`; the frontend maps it to
  `isPreviewFallback` so the auto-crop guard still skips fallback frames.
- **Lens correction on import.** Upstream's develop defaults can apply auto lens
  correction to every image. The fork's Import-window toggle is kept
  (`ImportSettings.auto_lens_correction`, serde default) and now writes upstream's
  `auto_lens_correction_adjustments()` into the sidecar when Lensfun matches.
- **Crop.** Upstream's `CropRotateArea` (drag outside the crop / image to rotate)
  replaces the fork's rotate zones; crop handles are still opt-in via the crop
  tool button, and the guided-perspective UI is unchanged.
- **Panorama.** Upstream's native panorama rewrite replaces the fork's
  (incl. `restraighten_panorama` and auto-crop-to-content).
- **Export.** Upstream's `RenderedPixels` readback replaces the fork's 8-bit
  single readback. Fork JPEG encoder (optimised Huffman, 4:4:4, density) kept,
  now embedding `color_space.icc_profile()`; the fork's own sRGB ICC builder is
  gone (CMYK decode kept). `{sequence:N}` stems are precomputed and passed
  through `export_file_stem(.., copy_number)`.
- **Frontend.** All `ui/AppProperties` imports point at `src/types/*`. Missing
  fork i18n keys (`modals.negativeConversion.*` used by FilmPanel/App,
  `settings.data.statuses.processing`) were added to en.json — they never
  existed, so those labels used to render as raw keys. `npx tsc --noEmit`
  is at 0 errors (upstream baseline 0, previous fork baseline 64).

### v1.6.9 sync notes

Upstream v1.6.8 + v1.6.9 (+165 commits: geometry/relight/fog/lens blur on the
GPU, viewport-sized mask + crop overlays, lensfun-exact lens correction resolved
per image, rebuilt clone/heal (`clone_heal.rs`, draggable source overlay),
liquify/retouch rework, match-brush mask, motion blur, light-pyramid
glow/halation/flare, rebuilt grain, expanded colour mixer + pipette, B&W mix and
toning, "Edit In" external apps, second viewer window, speed edit, interface
scale, image preloading, embedded-ICC conversion, history labels, Wayland WGPU,
camera tethering). How the fork fits:

- **Skin smoothing.** Upstream dropped the 8 px / 40 px clarity/structure blur
  textures (guided-filter clarity and the light pyramid replaced them). The
  fork's frequency-separation skin smoothing keeps its own two blurs: shader
  bindings 8 (`skin_mid_blur_texture`) and 16 (`skin_broad_blur_texture`),
  blur slots 2/3, computed only when skin smoothing is non-zero (dummy view
  otherwise). `GlobalAdjustments` lost one pad (`_pad_lut7`) to fit upstream's
  `grain_softness` — Rust and WGSL must stay field-for-field identical.
- **Point Color** runs after the HSL panel in the non-monochrome branch (upstream
  moved hue/creative colour there); hidden for B&W images like Color Calibration.
- **ICC.** Profiled CMYK still goes through the fork's `crate::icc` path first;
  RGB profiles (and EXIF-tagged Adobe RGB) use upstream's moxcms conversion. The
  fork's alpha-over-white flatten is kept.
- **Decoding.** `decode_pristine` returns the embedded-preview fallback flag; the
  pristine cache and upstream's new background preloader never cache a fallback.
- **Display.** Upstream's rewritten `WgpuDisplay` (viewer window, content keys)
  is used as is. Fork robustness re-applied on top: the main window's resize is
  recorded in `pending_surface_size` before the try-lock (applied by the next lock
  holder), `ScaleFactorChanged` and focus regain repaint, and a frame that can't
  present schedules `schedule_redraw_retry`.
- **Tethering.** The fork keeps its own `tethering` module (folder watch +
  `tether-usb` gphoto2); upstream's `camera_tethering` stays out of the build.
- **Lens correction.** Upstream resolves the lensfun profile from EXIF at render
  time (`lens_correction::lens_profile`), so `lensDistortionParams` is no longer
  stored. The fork's import-time auto lens correction now only writes the `auto`
  mode + toggles, and only when `lens_profile` finds a match.
- **Thumbnails.** `regenerate_thumbnails_for_paths` (negative conversion) is a thin
  wrapper over upstream's `regenerate_thumbnails`; the CPU geometry cache is gone.
- **Clone/heal.** Upstream's rebuilt clone/heal with its draggable source overlay
  supersedes the fork's source-drag code (removed).
- **Crop UI** moved into upstream's viewport overlay. Fork behaviour ported in:
  crop handles only when the crop tool is activated, drag-outside-the-crop to
  rotate (zones in % of the crop box so they follow zoom), the rotation readout,
  and the guided-perspective labels/handles/draft preview/hint (sizes divided by
  zoom since the overlay group is zoom-scaled).
- **Export names.** Upstream now never overwrites an existing file (adds `_1`,
  `_2`…, also for "export original"); the fork's per-run claim set is that
  mechanism's set.
- **History.** Upstream's labelled history; the fork's `amendHistory` keeps the
  label array in step. Auto adjust records a labelled step.
- **Settings.** Fork layout kept; upstream's speed edit section, Edit In apps,
  interface scale, hide collapsed panels, Wayland WGPU toggle and new languages
  were slotted in; the static preview resolution setting is gone (upstream).

### v1.6.7 sync notes

Upstream v1.6.7 (+ ~100 commits: Immich library, ESAM3/BiRefNet AI masks with text
and face-part masks, global AI job tracker, GPU-accelerated AI on Windows/macOS,
split / side-by-side compare, non-destructive negative conversion and BM3D
denoise (denoise modal removed), Auto strength levels, DNG dual-illuminant
camera colour, highlight reconstruction, dehaze rewrite, decode sharing,
binary analytics packets, data-management settings). How the fork fits:

- **Negative conversion — two systems, one owner.** The fork's film stack
  (`negativeConversion` object, sidecar-owned, decode time, Film panel,
  scanner, profiles) stays the film workflow. Upstream's simpler conversion
  (flat `negative*` keys, applied after denoise) lives in
  `negative_conversion/inline.rs`, re-exported from `negative_conversion.rs`
  so upstream callers are unchanged. It stands down when the fork's
  conversion is enabled (never inverts twice), and its Details controls only
  show on images that already use it. Context menus keep the fork's
  Convert/Revert + Apply Film Settings.
- **Auto adjust.** Upstream's Subtle/Normal/Strong is `AutoAdjustOptions.strength`
  (Rust `AutoAdjustMode`, scales every correction incl. white balance), set in
  the fork's Auto popover; `calculate_auto_adjustments` / batch auto accept an
  optional one-off `mode` (upstream's library menu). Upstream dropped
  brightness from Auto; the fork keeps it (own switch) — `AutoAdjustmentResults`
  carries `brightness` again.
- **AI masks.** Upstream's ESAM3 sky/text/face and BiRefNet foreground replace
  U-2-Net/sky-seg. The fork's YuNet detector (`face_model`, eyes/mouth masks,
  import culling face cues) stays, downloaded via a `FACE_DETECTOR_ASSET`
  through upstream's asset API; `ai-eyes`/`ai-mouth` render beside `ai-face`.
  They are not in upstream's AI job types, so presets/paste keep their data.
- **Decoding.** `get_or_decode_pristine` (upstream, with `DecodeFlights`
  sharing a decode between same-file requests) gained a `_with_fallback`
  variant reporting the fork's embedded-preview fallback (never cached); the
  fork's one-decode-at-a-time `decode_permit` still gates `load_image`.
- **Export.** Upstream's memory budget + `exportWorkerThreads` replace the
  fork's RAM heuristic. The fork keeps its single whole-ROI 8-bit readback
  (now from `display_textures().working_texture`); 16-bit tiles store raw
  half-float bits and upstream's final pass converts them once.
- **Library.** Upstream's `build_image_file` listing (with `is_negative` added)
  and async/parallel album + folder-tree code were ported into
  `file_management/{albums,folder_tree}.rs`; the duplicate copies upstream
  re-added to `file_management.rs` were removed again, as were its embedded
  preview helpers (the fork uses `fast_raw_preview_scaled`).
- **Arrow keys.** Up/Down use upstream's on-screen row geometry
  (`libraryGridRows`), falling back to the fork's column step; Left/Right,
  wrap, Shift/Ctrl selection building and the first-press seed are the fork's.
- **Settings.** Fork layout kept; upstream's DataManagementSettings (storage
  usage, cache limits, clear actions, logs), Immich section, AI GPU
  acceleration, advanced processing (export threads, export memory limit) and
  the updated credits were slotted in.
- **Misc.** `save_primary_metadata` → upstream `update_sidecar`; the fork's
  processor square-sizing gave way to upstream's grow-only sizing; folder
  rename keeps the fork's full path remapping (roots, pins, icons, selection).

### v1.6.6 sync notes

Upstream v1.6.6 (+8 commits: relight, fog, AI denoise, auto straighten,
DNG-style baseline exposure, per-tool `activeTools`, shared
`defaultAdjustments.json`, zero-copy histogram/waveform, export DPI, Android
selection mode). How the fork was re-expressed on the new APIs:

- **`sectionVisibility` → `activeTools`.** Per-tool on/off replaces per-section
  eye toggles. Fork tools map as: point colors → `pointColor` (added to the
  Rust legacy `color` list so old sidecars keep working), skin smoothing /
  texture / scale → `presence` (global and per-mask), Auto's outputs →
  `basic`, `whiteBalance`, `colorPresence` (vibrance), `presence`
  (clarity/dehaze), `vignette`. The assistant's LUT action enables `lut`.
- **Shared defaults.** `src/utils/defaultAdjustments.json` is read by both TS
  and Rust (sidecars holding only defaults are deleted). The fork appended
  `pointColors`, `skinSmoothing`, `skinSmoothingScale`, `skinTexture`,
  `snapshots`; any new fork adjustment key belongs there too.
- **As-shot data.** The fork's as-shot WB cache in `white_balance.rs` moved to
  upstream's `as_shot.rs` (`AsShot { white_balance, exposure }`). Auto adjust
  measures at the effective baseline exposure (absolute mode) and reads WB
  from `loaded.as_shot`; `render_for_analysis` uses `RenderOptions`.
- **Histogram/waveform.** Upstream's zero-copy `AnalyticsFrame` code replaced
  the fork's copy inside `image_processing/analysis.rs`; the fork's auto
  analysis, auto profile and learning stay there. Upstream's duplicate block
  in `image_processing.rs` was dropped again.
- **Batch auto.** Rebuilt inside upstream's generic
  `update_sidecars_from_images` closure (git had silently merged the fork's
  auto code into the generic helper, which auto-straighten also uses).
- **Thumbnails.** Took upstream's downscale-then-warp path with relight, fog
  and lens blur — lens blur had been lost from thumbnails in the v1.6.5 merge.
- **Export XMP.** Upstream's `embed_xmp` (keywords + rating + label, merged
  with the source's XMP) now writes JPEG/PNG/WebP; the fork's keyword splicers
  for JPEG/PNG were removed. TIFF still gets the fork's XMP IFD entry (upstream
  writes nothing to TIFF), and AVIF/JXL keep the `.xmp` sidecar fallback.
  `jpeg_encoder` (fork) gained upstream's DPI density.
- **Crop.** `aspectRatio 0` is upstream's `ORIGINAL_RATIO` (resolved per image
  via `resolveAspectRatio`), which retired the fork's "keep Original tracking
  90° turns" effect. Upstream's `normalizeCropChange` replaced the fork's
  "don't persist a full-frame crop" check. The opt-in crop tool, guided
  perspective and remembered ratio (now only when `aspectRatio === 0`) stay.
- **Film panel** is registered in `AdjustmentSection`'s component map; the
  Controls panel only gates it on `negativeConversion.enabled`. The unused
  `NegativeConversionModal.tsx` was deleted rather than receiving upstream's
  pinch-zoom.
- **Settings** keep the fork's layout; upstream's baseline-exposure,
  highlight-preservation and AI-denoise-cache items were slotted into
  Processing.
- **Library arrows** in recursive view stay inside the focused image's folder
  (upstream), combined with the fork's row-step / shift-extend navigation.
- `ai_processing.rs` keeps both the fork's `face_model` and upstream's
  `normal_model` (relight normals).

### v1.6.5 sync notes

Upstream v1.6.5 (guided-filter local contrast, whites rewrite, LMS white
balance, pick/reject flags + rating operators, RAW+JPEG grouping, Apple RAW 9
engine on macOS, cloud/Clerk auth, custom aspect ratios, keybind rework,
AI-free mode, Czech/Dutch locales). Duplicates retired in upstream's favor:

- **Blur-pass gating.** The fork's `compute_blur_needs` (skip gaussian blurs
  with no consumer) was superseded by upstream's equivalent inline gating for
  the new guided-filter shader; the fork extends it with a `need_skin` term so
  skin smoothing keeps its tonal/clarity/structure blurs alive.
- **Saved crop ratios.** The fork's named crop presets
  (`AppSettings.cropPresets`, name + WxH) gave way to upstream's
  `customAspectRatios` (unnamed WxH chips with a Save button beside the custom
  fields). Old `cropPresets` entries drop from settings on next save.
- **Auto-adjustment duplicates.** Upstream's unchanged copies of
  histogram/waveform/auto-analysis were dropped in favor of the fork's
  `image_processing/analysis.rs` (which carries the auto-profile and
  scan-clip extensions); upstream's new white-balance area sampler was kept.
- **Albums/folder-tree.** Upstream's copies were dropped (the fork had moved
  them into `file_management/{albums,folder_tree}.rs`); upstream's `flag`
  field was ported into the fork modules.
- **Export ICC.** JPEG keeps the fork's hand-built profile + mozjpeg-class
  encoder (guard-tested); PNG adopts upstream's new tagging with their
  736-byte CC0 profile.
- **Adjustment visibility.** Upstream's `adjustmentLayout`
  (hidden/reordered/collapsed tools + section focus mode) replaces the fork's
  visibility menu in the UI; Point Color registered as a `pointColor` tool in
  that system. The fork's Rust-side `adjustment_visibility` parse gating
  remains but now stays at its all-visible default.
- **Kept fork-side:** per-mask sharpness loop and skin smoothing in the
  shader (rebuilt around upstream's guided-filter main), point colors,
  negative-conversion stack, panorama projections, assistant stack,
  external-editor round trip, boot error boundary, preview-fallback flag,
  tether/scanning modules, reqwest native-TLS split, thin-LTO release
  profile, fork thumbnail fast path (`fast_raw_preview_scaled`).
