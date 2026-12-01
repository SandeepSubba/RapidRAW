import { useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { toast } from 'react-toastify';
import { ImportCullingSuggestions, SortDirection } from '../types/library';
import { Invokes } from '../types/invokes';
import { DriveInfo, ImportSortKey, restoreSelection, useImportStore } from '../store/useImportStore';
import { useUIStore } from '../store/useUIStore';
import { useSettingsStore } from '../store/useSettingsStore';
import {
  FileTypeFilter,
  ImportFilterState,
  computeVisible,
  computeVisibleSet,
  frameKey,
  importsJpeg,
  importsRaw,
  pairCompanions,
  pairViewOf,
} from '../components/views/import/importFilters';
import { CullLearning, keepersOf, learnFromImport, loadCullLearning, rankedGroups } from '../utils/importLearning';

const rawExts = () => useSettingsStore.getState().supportedTypes?.raw ?? [];

const filterState = (): ImportFilterState => {
  const s = useImportStore.getState();
  return { fileType: s.fileTypeFilter, rating: s.filterRating, colors: s.filterColors };
};
/**
 * What an import of the current selection copies: the kept photos, plus — when RAW and
 * JPEG are both on and pairs show as one tile — the hidden half of every kept pair (its
 * JPEG, or its RAW when pairs show as JPEG). A companion takes its tile's rating and
 * colour label. Companions already in the destination are left out.
 */
export function importSelection() {
  const s = useImportStore.getState();
  // Never copy a file type that's switched off, whatever got into keptPaths.
  const typeVisible = computeVisibleSet(s.scannedPaths, s.fileTypeFilter, rawExts());
  const kept = typeVisible ? [...s.keptPaths].filter((p) => typeVisible.has(p)) : [...s.keptPaths];
  const paths = new Set(kept);
  const ratings = { ...s.ratings };
  const colors = { ...s.colors };
  let companionCount = 0;
  const companions = pairCompanions(s.scannedPaths, rawExts(), s.fileTypeFilter);
  kept.forEach((shown) => {
    (companions.get(shown) ?? []).forEach((p) => {
      if (s.alreadyImported.has(p) || paths.has(p)) return;
      paths.add(p);
      companionCount++;
      if (ratings[shown]) ratings[p] = ratings[shown];
      if (colors[shown]) colors[p] = colors[shown];
    });
  });
  return { paths: [...paths], ratings, colors, companionCount };
}

/**
 * Keeping is per frame (a RAW + JPEG pair is one frame): the files on show under `filter`
 * whose frame has any file in `kept`, minus photos already in the destination.
 */
function keptFramesShown(kept: Iterable<string>, scannedPaths: string[], filter: FileTypeFilter, alreadyImported: Set<string>) {
  const frames = new Set([...kept].map(frameKey));
  const visible = computeVisibleSet(scannedPaths, filter, rawExts());
  return new Set(
    scannedPaths.filter((p) => frames.has(frameKey(p)) && (!visible || visible.has(p)) && !alreadyImported.has(p)),
  );
}

const visibleNow = () => {
  const s = useImportStore.getState();
  return computeVisible(s.scannedPaths, filterState(), s.ratings, s.colors, rawExts());
};

// Write ratings/labels onto the source sidecars so they travel with import_files.
async function writeCullingMetadata(paths: string[], ratings: Record<string, number>, colors: Record<string, string>) {
  const byRating: Record<number, string[]> = {};
  paths.forEach((p) => {
    const r = ratings[p] || 0;
    if (r > 0) (byRating[r] ||= []).push(p);
  });
  const byColor: Record<string, string[]> = {};
  paths.forEach((p) => {
    const c = colors[p];
    if (c) (byColor[c] ||= []).push(p);
  });
  await Promise.all([
    ...Object.entries(byRating).map(([r, ps]) => invoke(Invokes.SetRatingForPaths, { paths: ps, rating: Number(r) })),
    ...Object.entries(byColor).map(([c, ps]) => invoke(Invokes.SetColorLabelForPaths, { paths: ps, color: c })),
  ]);
}

// Bits in the backend's perceptual hash (culling.rs: DoubleGradient at 16x16
// hashes a 9x9 image as 72 row + 72 column gradients). Must track that config.
const HASH_BITS = 144;

// Map a Capture One–style "Similarity %" (higher = stricter) to the backend's
// perceptual-hash Hamming-distance threshold (lower = stricter).
function groupSettings(similarity: number) {
  const threshold = Math.max(1, Math.round(((100 - similarity) / 100) * HASH_BITS));
  return { groupSimilar: true, filterBlurry: false, similarityThreshold: threshold, blurThreshold: 100 };
}

// Each grouping mode keeps its own max gap: a burst gap for 'time', a wider scene window for 'visual'.
function gapSeconds(s: { groupMode: 'visual' | 'time'; timeGapSeconds: number; sceneGapSeconds: number }) {
  return s.groupMode === 'time' ? s.timeGapSeconds : s.sceneGapSeconds;
}

// Grouping invoke args from current store state — scene (look + time) or time-burst mode.
function groupArgs() {
  const s = useImportStore.getState();
  return { settings: groupSettings(s.similarity), mode: s.groupMode, timeGapSeconds: gapSeconds(s) };
}

/**
 * "Auto-select best": per similar group, keep the frames the keep policy says you keep —
 * by default only the highest-scoring frame, and only when that frame grades 3+ on the
 * badges' 0–5 scale. With "Personalize selection" on, `learning` carries the policy learned
 * from your past imports (e.g. you keep the top two of a burst, or keep weaker bursts).
 * Every ungrouped single is kept; blurry shots are dropped. The user can still change the
 * selection afterward.
 */
export function computeDefaultKeepers(
  scannedPaths: string[],
  suggestions: ImportCullingSuggestions,
  learning: CullLearning | null = null,
): Set<string> {
  const grouped = new Set<string>();
  const kept = new Set<string>();

  rankedGroups(suggestions).forEach((group) => {
    group.ranked.forEach((p) => grouped.add(p));
    keepersOf(group, learning).forEach((p) => kept.add(p));
  });

  const blurry = new Set(suggestions.blurryImages.map((img) => img.path));
  scannedPaths.forEach((p) => {
    if (!grouped.has(p) && !blurry.has(p)) kept.add(p); // ungrouped singles (unique shots)
  });

  return kept;
}

// Recompute which scanned photos already exist in the destination, removing them
// from the keep set. No-op (and clears the set) when the option is off or no
// destination yet. Module-level so scan completion and the ImportView
// destination-default effect can trigger it, not just the toggle.
export async function refreshAlreadyImportedNow(): Promise<void> {
  const { excludeImported, destinationFolder, scannedPaths, setImport } = useImportStore.getState();
  if (!excludeImported || !destinationFolder || scannedPaths.length === 0) {
    setImport({ alreadyImported: new Set() });
    return;
  }
  try {
    const existing = await invoke<string[]>(Invokes.FindExistingInDestination, {
      sourcePaths: scannedPaths,
      destinationFolder,
    });
    const set = new Set(existing);
    setImport((state) => ({
      alreadyImported: set,
      keptPaths: new Set([...state.keptPaths].filter((p) => !set.has(p))),
    }));
    if (set.size > 0) toast.info(`${set.size} photo(s) already in the destination will be skipped.`);
  } catch (err) {
    toast.error(`Failed to check for duplicates: ${err}`);
  }
}

export function useSdImportActions() {
  const detectDrives = useCallback(async () => {
    try {
      const drives = await invoke<DriveInfo[]>(Invokes.ListSourceDrives);
      useImportStore.getState().setImport({ drives });
    } catch (err) {
      console.error('Failed to list drives:', err);
    }
  }, []);

  // Cheap re-group of the cached analysis at the current similarity. Runs live as the
  // slider moves. Does NOT change the selection.
  const regroup = useCallback(async () => {
    try {
      const suggestions = await invoke<ImportCullingSuggestions>(Invokes.GroupForImport, groupArgs());
      useImportStore.getState().setImport({ suggestions });
    } catch (err) {
      toast.error(`Grouping failed: ${err}`);
    }
  }, []);

  // First-time grouping: analyze for grouping (hash only — fast) then group. Scoring is
  // a separate step, so this resets scoresReady.
  const analyzeThenGroup = useCallback(async () => {
    const { scannedPaths, fileTypeFilter, setImport } = useImportStore.getState();
    if (scannedPaths.length === 0) return;
    // Analyse only the file types on show: the hidden JPEG of a RAW + JPEG pair is the same
    // frame again, and would only crowd the scene grouping's look-ahead.
    const typeVisible = computeVisibleSet(scannedPaths, fileTypeFilter, rawExts());
    const paths = typeVisible ? scannedPaths.filter((p) => typeVisible.has(p)) : scannedPaths;
    setImport({ stage: 'culling', cullProgress: { current: 0, total: paths.length, stage: 'Starting…' } });
    const unlisten = await listen('sd-import-cull-progress', (event: any) => {
      useImportStore.getState().setImport({ cullProgress: event.payload });
    });
    try {
      await invoke<number>(Invokes.AnalyzeForImport, { paths });
      const suggestions = await invoke<ImportCullingSuggestions>(Invokes.GroupForImport, groupArgs());
      setImport({ suggestions, analysisReady: true, scoresReady: false, cullProgress: null, stage: 'review' });
    } catch (err) {
      setImport({ error: String(err), cullProgress: null, stage: 'review' });
      toast.error(`Grouping failed: ${err}`);
    } finally {
      unlisten();
    }
  }, []);

  // The "AI score" step: score the photos, then re-group so each group is ranked with a
  // best-of-group pick and the score badges appear. Separate from grouping for speed.
  const scoreImages = useCallback(async () => {
    const { scannedPaths, analysisReady, setImport } = useImportStore.getState();
    if (scannedPaths.length === 0) return;
    // Scoring needs the grouping analysis cached; run it first if needed.
    if (!analysisReady) await analyzeThenGroup();
    setImport({ stage: 'scoring', cullProgress: { current: 0, total: scannedPaths.length, stage: 'Scoring…' } });
    const unlisten = await listen('sd-import-score-progress', (event: any) => {
      useImportStore.getState().setImport({ cullProgress: event.payload });
    });
    try {
      const s = useImportStore.getState();
      await invoke<number>(Invokes.ScoreForImport, {
        groupSettings: groupSettings(s.similarity),
        mode: s.groupMode,
        timeGapSeconds: gapSeconds(s),
        personalize: s.personalizeSelection,
      });
      const suggestions = await invoke<ImportCullingSuggestions>(Invokes.GroupForImport, groupArgs());
      setImport({ suggestions, scoresReady: true, cullProgress: null, stage: 'review' });
    } catch (err) {
      setImport({ error: String(err), cullProgress: null, stage: 'review' });
      toast.error(`Scoring failed: ${err}`);
    } finally {
      unlisten();
    }
  }, [analyzeThenGroup]);

  const setEnableGroups = useCallback(
    (on: boolean) => {
      const { analysisReady, setImport } = useImportStore.getState();
      setImport({ enableGroups: on });
      if (on) {
        if (analysisReady) regroup();
        else analyzeThenGroup();
      } else {
        setImport({ suggestions: null });
      }
    },
    [regroup, analyzeThenGroup],
  );

  const setSimilarity = useCallback(
    (pct: number) => {
      const { enableGroups, analysisReady, setImport } = useImportStore.getState();
      setImport({ similarity: pct });
      if (enableGroups && analysisReady) regroup();
    },
    [regroup],
  );

  const setGroupMode = useCallback(
    (mode: 'visual' | 'time') => {
      const { enableGroups, analysisReady, setImport } = useImportStore.getState();
      setImport({ groupMode: mode, scoresReady: false });
      if (enableGroups && analysisReady) regroup();
    },
    [regroup],
  );

  const setTimeGap = useCallback(
    (seconds: number) => {
      const { enableGroups, analysisReady, groupMode, setImport } = useImportStore.getState();
      setImport(groupMode === 'time' ? { timeGapSeconds: seconds } : { sceneGapSeconds: seconds });
      if (enableGroups && analysisReady) regroup();
    },
    [regroup],
  );

  // --- selection helpers ------------------------------------------------------------
  const selectAll = useCallback(() => {
    const { scannedPaths, alreadyImported, setImport } = useImportStore.getState();
    const visible = visibleNow();
    setImport({
      keptPaths: new Set(scannedPaths.filter((p) => !alreadyImported.has(p) && (!visible || visible.has(p)))),
    });
  }, []);

  // The file-type mode governs what gets imported. Keeping is per frame: switching modes
  // keeps every frame that had any of its files kept (so a kept RAW + JPEG pair stays kept
  // whichever half is on show), and a newly shown file takes its frame's rating/label.
  // Rating/colour filters are view-only and don't change the selection.
  const setFileTypeFilter = useCallback(
    (filter: FileTypeFilter) => {
      const { scannedPaths, fileTypeFilter, analysisReady, enableGroups, alreadyImported, ratings, colors, setImport } =
        useImportStore.getState();
      if (filter === fileTypeFilter) return;
      const exts = rawExts();
      const keptPaths = keptFramesShown(importSelection().paths, scannedPaths, filter, alreadyImported);
      const visible = computeVisibleSet(scannedPaths, filter, exts);
      const shown = visible ? scannedPaths.filter((p) => visible.has(p)) : scannedPaths;

      const frameRating: Record<string, number> = {};
      const frameColor: Record<string, string> = {};
      scannedPaths.forEach((p) => {
        if (ratings[p]) frameRating[frameKey(p)] ??= ratings[p];
        if (colors[p]) frameColor[frameKey(p)] ??= colors[p];
      });
      const nextRatings = { ...ratings };
      const nextColors = { ...colors };
      shown.forEach((p) => {
        if (!nextRatings[p] && frameRating[frameKey(p)]) nextRatings[p] = frameRating[frameKey(p)];
        if (!nextColors[p] && frameColor[frameKey(p)]) nextColors[p] = frameColor[frameKey(p)];
      });
      setImport({ fileTypeFilter: filter, keptPaths, ratings: nextRatings, colors: nextColors });
      if (importsRaw(filter) && importsJpeg(filter)) setImport({ lastPairView: pairViewOf(filter) });

      // Grouping only analysed the files that were on show; re-analyse if that changed.
      const before = computeVisibleSet(scannedPaths, fileTypeFilter, exts);
      const sameShown =
        before === visible || (!!before && !!visible && before.size === visible.size && [...visible].every((p) => before.has(p)));
      if (analysisReady && !sameShown) {
        setImport({ analysisReady: false, scoresReady: false });
        if (enableGroups) analyzeThenGroup();
        else setImport({ suggestions: null });
      }
    },
    [analyzeThenGroup],
  );

  const setActivePath = useCallback((p: string | null) => useImportStore.getState().setImport({ activePath: p }), []);

  // Replace the grid multi-selection. `active` becomes the cursor cell; `anchor` is the fixed
  // end used for Shift-click ranges. Always keep them consistent in one update.
  const setSelection = useCallback((paths: string[], active: string | null, anchor: string | null) => {
    useImportStore.getState().setImport({ selectedPaths: paths, activePath: active, selectionAnchor: anchor });
  }, []);

  // Keep/skip a whole set at once: if every (importable) target is already kept, skip them all;
  // otherwise keep them all. Already-imported photos can't be kept, so they're ignored.
  const toggleKeepMany = useCallback((paths: string[]) => {
    const { keptPaths, alreadyImported, setImport } = useImportStore.getState();
    const targets = paths.filter((p) => !alreadyImported.has(p));
    if (targets.length === 0) return;
    const allKept = targets.every((p) => keptPaths.has(p));
    const next = new Set(keptPaths);
    targets.forEach((p) => (allKept ? next.delete(p) : next.add(p)));
    setImport({ keptPaths: next });
  }, []);

  const setFilterRating = useCallback((r: number) => useImportStore.getState().setImport({ filterRating: r }), []);
  const setSortKey = useCallback((key: ImportSortKey) => useImportStore.getState().setImport({ sortKey: key }), []);
  const setSortOrder = useCallback((order: SortDirection) => useImportStore.getState().setImport({ sortOrder: order }), []);
  const toggleFilterColor = useCallback((c: string) => {
    const { filterColors, setImport } = useImportStore.getState();
    setImport({ filterColors: filterColors.includes(c) ? filterColors.filter((x) => x !== c) : [...filterColors, c] });
  }, []);

  // --- culling metadata (act on the active photo) -----------------------------------
  const rateActive = useCallback((rating: number) => {
    const { activePath, ratings, setImport } = useImportStore.getState();
    if (!activePath) return;
    const final = rating === (ratings[activePath] || 0) ? 0 : rating; // press same star to clear
    setImport({ ratings: { ...ratings, [activePath]: final } });
  }, []);

  const colorActive = useCallback((color: string | null) => {
    const { activePath, colors, setImport } = useImportStore.getState();
    if (!activePath) return;
    const next = { ...colors };
    if (!color || colors[activePath] === color) delete next[activePath];
    else next[activePath] = color;
    setImport({ colors: next });
  }, []);

  const keepActive = useCallback(() => {
    const { activePath, keptPaths, alreadyImported, setImport } = useImportStore.getState();
    if (!activePath || alreadyImported.has(activePath)) return;
    setImport({ keptPaths: new Set(keptPaths).add(activePath) });
  }, []);

  const skipActive = useCallback(() => {
    const { activePath, keptPaths, setImport } = useImportStore.getState();
    if (!activePath) return;
    const next = new Set(keptPaths);
    next.delete(activePath);
    setImport({ keptPaths: next });
  }, []);

  const selectNone = useCallback(() => {
    useImportStore.getState().setImport({ keptPaths: new Set() });
  }, []);

  // Auto-select best = run the full analysis (group + score) if it hasn't been done, then
  // keep the single best of each group + all ungrouped singles. This is the one-click
  // entry point — it no longer requires the user to enable grouping first. (Previously it
  // only scored when groups already existed, so a first click with no analysis fell
  // through to "select everything".)
  const autoSelectBest = useCallback(async () => {
    if (!useImportStore.getState().scoresReady) {
      useImportStore.getState().setImport({ enableGroups: true }); // reflect that grouping is now active
      await scoreImages(); // analyzes + groups + scores as needed, sets scoresReady + suggestions
    }
    const { scannedPaths, suggestions, alreadyImported, personalizeSelection, fileTypeFilter, setImport } =
      useImportStore.getState();
    if (!suggestions) return; // analysis failed; leave the current selection untouched
    const learning = personalizeSelection ? await loadCullLearning() : null;
    const kept = computeDefaultKeepers(scannedPaths, suggestions, learning);
    alreadyImported.forEach((p) => kept.delete(p));
    // Only the file types on show can be kept (a hidden JPEG of a pair rides along with
    // its RAW at import; with RAW only it isn't imported at all).
    const typeVisible = computeVisibleSet(scannedPaths, fileTypeFilter, rawExts());
    if (typeVisible) kept.forEach((p) => !typeVisible.has(p) && kept.delete(p));
    setImport({ keptPaths: kept });
  }, [scoreImages]);

  const scanSource = useCallback(async (path: string) => {
    const { setImport } = useImportStore.getState();
    setImport({
      sourcePath: path,
      stage: 'scanning',
      scannedPaths: [],
      captureTimes: {},
      aiDecisions: {},
      suggestions: null,
      activePath: null,
      selectedPaths: [],
      selectionAnchor: null,
      error: null,
    });
    try {
      const scannedPaths = await invoke<string[]>(Invokes.ScanSourceImages, { path });
      if (scannedPaths.length === 0) {
        toast.info('No supported images found in that location.');
        setImport({ stage: 'source' });
        return;
      }
      // Show all photos with nothing selected, unless this source was being culled before
      // (importer closed or app restarted mid-way) — then pick up where that left off.
      // Grouping is opt-in (the "Group similar" toggle); selection is explicit.
      const saved = restoreSelection(useImportStore.getState().savedSelection, path, scannedPaths);
      // The saved picks may come from another RAW / JPEG mode: map them onto this one's
      // files. With every file on show ('all') they come back exactly as saved.
      const mode = useImportStore.getState().fileTypeFilter;
      const restored =
        mode === 'all' ? saved : { ...saved, keptPaths: keptFramesShown(saved.keptPaths, scannedPaths, mode, new Set()) };
      if (restored.keptPaths.size > 0) {
        toast.info(`Restored your earlier selection: ${restored.keptPaths.size} photos kept.`);
      }
      setImport({
        scannedPaths,
        ...restored,
        suggestions: null,
        enableGroups: false,
        analysisReady: false,
        scoresReady: false,
        stage: 'review',
      });
      // The exclude toggle persists across sessions; recompute against the new scan
      // now, or a toggle already ON shows "0 already in destination" until flipped.
      refreshAlreadyImportedNow();
      // Best-effort, in the background: load EXIF capture dates so "sort by date" works.
      // The grid renders immediately; date sorting falls back to filename until these land.
      invoke<Record<string, number>>(Invokes.GetCaptureTimes, { paths: scannedPaths })
        .then((times) => {
          // Ignore if a newer scan has started in the meantime.
          if (useImportStore.getState().scannedPaths === scannedPaths) setImport({ captureTimes: times });
        })
        .catch(() => {});
    } catch (err) {
      setImport({ error: String(err), stage: 'source' });
      toast.error(`Scan failed: ${err}`);
    }
  }, []);

  const browseFolder = useCallback(async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: 'Select SD card or folder' });
      if (typeof selected === 'string') {
        await scanSource(selected);
      }
    } catch (err) {
      toast.error(`Failed to open folder: ${err}`);
    }
  }, [scanSource]);

  const refreshAlreadyImported = useCallback(() => refreshAlreadyImportedNow(), []);

  const setExcludeImported = useCallback(
    (on: boolean) => {
      useImportStore.getState().setImport({ excludeImported: on });
      refreshAlreadyImported();
    },
    [refreshAlreadyImported],
  );

  const pickDestination = useCallback(async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: 'Select destination folder' });
      if (typeof selected === 'string') {
        useImportStore.getState().setImport({ destinationFolder: selected });
        refreshAlreadyImported();
      }
    } catch (err) {
      toast.error(`Failed to choose destination: ${err}`);
    }
  }, [refreshAlreadyImported]);

  const startImport = useCallback(async () => {
    const { destinationFolder, importSettings, setImport } = useImportStore.getState();
    const { paths: sourcePaths, ratings, colors } = importSelection();
    if (sourcePaths.length === 0) {
      toast.warn('No images selected to import.');
      return;
    }
    if (!destinationFolder) {
      toast.warn('Choose a destination folder first.');
      return;
    }
    setImport({ stage: 'importing' });
    try {
      // Persist culling ratings/labels onto the source sidecars so they travel with the
      // imported copies (import_files copies the .rrdata sidecar). This is best-effort —
      // a read-only card / sidecar write failure must NOT block the actual import.
      try {
        await writeCullingMetadata(sourcePaths, ratings, colors);
      } catch (metaErr) {
        console.warn('Could not write culling metadata to source sidecars (continuing import):', metaErr);
      }
      // Learn from this culling: what you kept of each burst (auto-select's cue weights and
      // keep policy) and which of the assistant's decisions you overrode. Best-effort —
      // never blocks the import.
      try {
        await learnFromImport();
      } catch (e) {
        console.warn('Culling learning skipped:', e);
      }
      await invoke(Invokes.ImportFiles, { destinationFolder, settings: importSettings, sourcePaths });
      // import-complete / import-error are handled by the global listeners (useProcessStore.importState).
    } catch (err) {
      setImport({ stage: 'review', error: String(err) });
      toast.error(`Failed to start import: ${err}`);
    }
  }, []);

  // Eject the source card if requested. Resolves the source's mount point from the
  // detected drives (longest matching prefix). No-op if the source isn't a known drive.
  const maybeEjectSource = useCallback(async () => {
    const { ejectAfterImport, drives, sourcePath } = useImportStore.getState();
    if (!ejectAfterImport || !sourcePath) return;
    const drive = drives
      .filter((d) => sourcePath.startsWith(d.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!drive) return;
    try {
      await invoke(Invokes.EjectDrive, { mountPoint: drive.path });
      toast.success(`Ejected ${drive.name}.`);
    } catch (err) {
      toast.error(`Couldn't eject ${drive.name}: ${err}`);
    }
  }, []);

  const setPersonalize = useCallback((on: boolean) => useImportStore.getState().setImport({ personalizeSelection: on }), []);

  // Forget everything the auto-selection has learned from past culling.
  const resetLearning = useCallback(async () => {
    try {
      await invoke(Invokes.ResetCullModel);
      toast.success('Selection learning reset to defaults.');
    } catch (e) {
      toast.error(`Failed to reset learning: ${e}`);
    }
  }, []);

  const closeImporter = useCallback(() => {
    useImportStore.getState().reset();
    useUIStore.getState().setUI({ isImportViewActive: false });
  }, []);

  return {
    detectDrives,
    browseFolder,
    scanSource,
    setEnableGroups,
    setSimilarity,
    setGroupMode,
    setTimeGap,
    scoreImages,
    setFileTypeFilter,
    setActivePath,
    setSelection,
    toggleKeepMany,
    setFilterRating,
    toggleFilterColor,
    setSortKey,
    setSortOrder,
    rateActive,
    colorActive,
    keepActive,
    skipActive,
    selectAll,
    selectNone,
    autoSelectBest,
    pickDestination,
    refreshAlreadyImported,
    setExcludeImported,
    startImport,
    maybeEjectSource,
    setPersonalize,
    resetLearning,
    closeImporter,
  };
}
