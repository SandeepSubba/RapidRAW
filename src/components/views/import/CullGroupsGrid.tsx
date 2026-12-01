import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Check, Layers, Droplet, Grid2x2, Eye, Sparkles } from 'lucide-react';
import { useImportStore } from '../../../store/useImportStore';
import { useSettingsStore } from '../../../store/useSettingsStore';
import { useSdImportActions } from '../../../hooks/useSdImportActions';
import { ImportCullingSuggestions, SortDirection } from '../../../types/library';
import { computeVisible, pairCompanions } from './importFilters';
import ImportFilterBar from './ImportFilterBar';
import FileTypeToggles from './FileTypeToggles';
import { RatingColor } from './RatingColor';
import LazyThumb from './LazyThumb';
import ImportViewer from './ImportViewer';

interface CellProps {
  path: string;
  kept: boolean;
  focused: boolean;
  selected?: boolean;
  disabled?: boolean;
  badge?: string;
  best?: boolean;
  rating?: number;
  color?: string;
  onToggleKeep(path: string): void;
  onSelect(path: string, e: React.MouseEvent): void;
  onOpen(path: string): void;
}

function Cell({ path, kept, focused, selected, disabled, badge, best, rating, color, onToggleKeep, onSelect, onOpen }: CellProps) {
  // Ring priority: multi-selection (accent, brightest on the active cell) wins, then the
  // keep state (green), then a plain hover outline.
  const ring = selected
    ? focused
      ? 'ring-accent'
      : 'ring-accent/60'
    : kept
      ? 'ring-green-500'
      : focused
        ? 'ring-accent'
        : 'ring-transparent hover:ring-surface';
  return (
    <div
      data-path={path}
      onClick={(e) => onSelect(path, e)}
      onDoubleClick={() => onOpen(path)}
      title={
        disabled
          ? `${path.split(/[\\/]/).pop()} — already imported`
          : `${path.split(/[\\/]/).pop()} — click to select (⌘/Ctrl or ⇧ for multi) · double-click to open`
      }
      className={`relative aspect-square rounded-md overflow-hidden cursor-pointer group ring-2 transition-all ${ring}`}
    >
      <LazyThumb
        path={path}
        className="w-full h-full"
        imgClassName={`w-full h-full object-cover ${disabled ? 'opacity-20 grayscale' : ''}`}
      />
      {selected && <div className="absolute inset-0 bg-accent/15 pointer-events-none" />}
      {!disabled && <RatingColor rating={rating} color={color} />}
      {disabled ? (
        <span className="absolute top-1.5 left-1.5 right-1.5 text-[9px] uppercase tracking-wide text-white/80 bg-black/70 rounded px-1 py-0.5 text-center pointer-events-none">
          already imported
        </span>
      ) : (
        /* keep toggle — the ONLY control that changes import selection */
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleKeep(path);
          }}
          title={kept ? 'Selected for import — click to skip' : 'Skipped — click to keep'}
          className={`absolute top-1.5 right-1.5 w-5 h-5 rounded-full flex items-center justify-center border transition-colors ${
            kept ? 'bg-green-500 border-green-500 text-white' : 'bg-black/50 border-white/60 text-white/30 hover:text-white'
          }`}
        >
          <Check size={13} />
        </button>
      )}
      {badge && (
        <span className="absolute bottom-0 left-0 right-0 px-1 py-0.5 text-[10px] text-white bg-black/60 truncate text-center pointer-events-none">
          {badge}
        </span>
      )}
    </div>
  );
}

function SectionHeader({ icon, title, count }: { icon: React.ReactNode; title: string; count: number }) {
  return (
    <div className="flex items-center gap-2 mb-2 mt-1">
      {icon}
      <h3 className="text-sm font-medium text-text-primary">{title}</h3>
      <span className="bg-surface text-text-secondary rounded-full px-2 py-0.5 text-xs">{count}</span>
    </div>
  );
}

const CELL_GRID = 'grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-10 gap-2';

// A row of the grouped grid: one similar-group stack, or a run of ungrouped photos.
type TimelineItem = { group: boolean; paths: string[] };

export default function CullGroupsGrid({ suggestions }: { suggestions: ImportCullingSuggestions | null }) {
  const {
    scannedPaths,
    keptPaths,
    alreadyImported,
    enableGroups,
    similarity,
    groupMode,
    timeGapSeconds,
    sceneGapSeconds,
    scoresReady,
    fileTypeFilter,
    filterRating,
    filterColors,
    ratings,
    colors,
    activePath,
    selectedPaths,
    selectionAnchor,
    sortKey,
    sortOrder,
    captureTimes,
    toggleKeep,
  } = useImportStore(
    useShallow((s) => ({
      scannedPaths: s.scannedPaths,
      keptPaths: s.keptPaths,
      alreadyImported: s.alreadyImported,
      enableGroups: s.enableGroups,
      similarity: s.similarity,
      groupMode: s.groupMode,
      timeGapSeconds: s.timeGapSeconds,
      sceneGapSeconds: s.sceneGapSeconds,
      scoresReady: s.scoresReady,
      fileTypeFilter: s.fileTypeFilter,
      filterRating: s.filterRating,
      filterColors: s.filterColors,
      ratings: s.ratings,
      colors: s.colors,
      activePath: s.activePath,
      selectedPaths: s.selectedPaths,
      selectionAnchor: s.selectionAnchor,
      sortKey: s.sortKey,
      sortOrder: s.sortOrder,
      captureTimes: s.captureTimes,
      toggleKeep: s.toggleKeep,
    })),
  );
  const actions = useSdImportActions();
  const { setEnableGroups, setSimilarity, setGroupMode, setTimeGap, setSelection, toggleKeepMany, selectAll, selectNone, autoSelectBest } = actions;
  const gapSeconds = groupMode === 'time' ? timeGapSeconds : sceneGapSeconds;
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const rawExts = useSettingsStore((s) => s.supportedTypes?.raw);
  const selectedCount = keptPaths.size;

  // Combined visibility filter (file type + rating + color); null = show everything.
  const visibleSet = useMemo(
    () => computeVisible(scannedPaths, { fileType: fileTypeFilter, rating: filterRating, colors: filterColors }, ratings, colors, rawExts ?? []),
    [scannedPaths, fileTypeFilter, filterRating, filterColors, ratings, colors, rawExts],
  );
  // Hide already-imported photos entirely (not just dimmed). `alreadyImported` is only
  // populated when "Exclude already-imported" is on AND a destination is set, so this hides
  // them exactly when exclusion is active and shows everything otherwise.
  const vis = (p: string) => (!visibleSet || visibleSet.has(p)) && !alreadyImported.has(p);
  // When a RAW + JPEG pair shows as one tile, that tile stands for both files; say so on its label.
  const pairedTiles = useMemo(
    () => new Set(pairCompanions(scannedPaths, rawExts ?? [], fileTypeFilter).keys()),
    [fileTypeFilter, scannedPaths, rawExts],
  );
  const pairSuffix = fileTypeFilter === 'pairsJpeg' ? ' + RAW' : ' + JPG';
  const nameBadge = (p: string) => `${p.split(/[\\/]/).pop()}${pairedTiles.has(p) ? pairSuffix : ''}`;

  const [viewMode, setViewMode] = useState<'grid' | 'viewer'>('grid');
  const [viewerInitialPath, setViewerInitialPath] = useState<string | null>(null);
  const gridScrollRef = useRef<HTMLDivElement>(null);

  // Reading order + grouping lookups + render-ready arrays, all honouring the file-type
  // filter (hidden paths are dropped; a group that loses members collapses to a single)
  // and the user's chosen sort order (by file name or — once scored — quality).
  const { flat, groups, singles, timeline, blurry, ordered, badgeOf, bestOf, memberOf, collapsed, leadOf } = useMemo(() => {
    const fileName = (p: string) => p.split(/[\\/]/).pop() || p;
    const badge: Record<string, string> = {};
    const best = new Set<string>();
    const members: Record<string, string[]> = {};
    const lead: Record<string, string> = {};
    const visScanned = scannedPaths.filter(vis);

    // Quality scores keyed by path (only populated once an analysis exists).
    const scoreOf: Record<string, number> = {};
    if (suggestions) {
      suggestions.similarGroups.forEach((g) => {
        scoreOf[g.representative.path] = g.representative.qualityScore;
        g.duplicates.forEach((d) => (scoreOf[d.path] = d.qualityScore));
      });
    }

    // User-selected comparator, with file name as the tiebreaker. Quality/date degrade
    // gracefully to the name order when their data isn't loaded yet (before scoring, or
    // before EXIF capture times have finished loading after a scan).
    const dir = sortOrder === SortDirection.Ascending ? 1 : -1;
    const cmp = (a: string, b: string) => {
      let primary = 0;
      if (sortKey === 'quality') primary = (scoreOf[a] ?? -1) - (scoreOf[b] ?? -1);
      else if (sortKey === 'date') primary = (captureTimes[a] ?? 0) - (captureTimes[b] ?? 0);
      if (primary !== 0) return primary * dir;
      return fileName(a).localeCompare(fileName(b), undefined, { numeric: true }) * dir;
    };

    if (!suggestions) {
      const sorted = [...visScanned].sort(cmp);
      sorted.forEach((p) => {
        members[p] = [p];
        lead[p] = p;
      });
      const collapsedList = sorted.map((p) => ({ lead: p, count: 1 }));
      return { flat: sorted, groups: [] as string[][], singles: sorted, timeline: [] as TimelineItem[], blurry: [] as string[], ordered: sorted, badgeOf: badge, bestOf: best, memberOf: members, collapsed: collapsedList, leadOf: lead };
    }

    const grouped = new Set<string>();
    suggestions.similarGroups.forEach((g) => {
      [g.representative.path, ...g.duplicates.map((d) => d.path)].forEach((p) => grouped.add(p));
    });

    // The raw quality score is an abstract 0–1 number; present it as a whole-number 0–5
    // grade (5 = best on this card) by min–max normalizing across all scored photos.
    const scoreVals = Object.values(scoreOf);
    const sMin = scoreVals.length ? Math.min(...scoreVals) : 0;
    const sMax = scoreVals.length ? Math.max(...scoreVals) : 1;
    const to5 = (s: number) => String(Math.round(sMax > sMin ? ((s - sMin) / (sMax - sMin)) * 5 : 5));

    const groupList: string[][] = [];
    const reducedSingles: string[] = [];
    suggestions.similarGroups.forEach((g) => {
      const rep = g.representative.path; // backend's best pick — anchors "best of group" + stack lead
      const visMembers = [rep, ...g.duplicates.map((d) => d.path)].filter(vis);
      if (visMembers.length >= 2) {
        if (scoresReady) best.add(rep); // "best of group" only meaningful once scored
        const sortedMembers = [...visMembers].sort(cmp);
        sortedMembers.forEach((p) => {
          // After scoring, show the 0–5 quality grade ("Q" distinguishes it from the manual
          // 1–5 star rating); before scoring, just the filename since the score is unranked.
          badge[p] = scoresReady ? `Q ${to5(scoreOf[p] ?? 0)}` : nameBadge(p);
          members[p] = sortedMembers;
          lead[p] = rep;
        });
        groupList.push(sortedMembers);
      } else if (visMembers.length === 1) {
        reducedSingles.push(visMembers[0]);
      }
    });

    const blurrySet = new Set(suggestions.blurryImages.map((b) => b.path));
    suggestions.blurryImages.forEach((b) => (badge[b.path] = `sharp ${b.sharpnessMetric.toFixed(0)}`));
    const visBlurry = suggestions.blurryImages.filter((b) => vis(b.path)).map((b) => b.path).sort(cmp);

    const ungrouped = visScanned.filter((p) => !grouped.has(p) && !blurrySet.has(p));
    const singleList = [...ungrouped, ...reducedSingles].sort(cmp);
    [...singleList, ...visBlurry].forEach((p) => {
      members[p] = [p];
      lead[p] = p;
    });

    // One timeline: groups and ungrouped photos interleaved in the chosen sort order, so
    // e.g. sorting by date reads chronologically straight through. A group sits where its
    // first member (in that order) falls; neighbouring singles share one run of cells.
    const entries = [...groupList, ...singleList.map((p) => [p])].sort((a, b) => cmp(a[0], b[0]));
    const timelineList: TimelineItem[] = [];
    entries.forEach((paths) => {
      const last = timelineList[timelineList.length - 1];
      if (paths.length > 1) timelineList.push({ group: true, paths });
      else if (last && !last.group) last.paths.push(paths[0]);
      else timelineList.push({ group: false, paths: [paths[0]] });
    });

    // Collapsed-stack order (viewer) and reading order (keyboard nav) follow the final
    // on-screen order: the timeline, then blurry.
    const collapsedList = [
      ...entries.map((paths) => ({ lead: lead[paths[0]], count: paths.length })),
      ...visBlurry.map((p) => ({ lead: p, count: 1 })),
    ];
    const orderedList = [...entries.flat(), ...visBlurry];

    return { flat: visScanned, groups: groupList, singles: singleList, timeline: timelineList, blurry: visBlurry, ordered: orderedList, badgeOf: badge, bestOf: best, memberOf: members, collapsed: collapsedList, leadOf: lead };
  }, [suggestions, scannedPaths, visibleSet, scoresReady, alreadyImported, sortKey, sortOrder, captureTimes, pairedTiles, pairSuffix]);

  const onOpen = (p: string) => {
    setViewerInitialPath(p);
    setViewMode('viewer');
  };
  const openViewer = () => {
    const start = activePath || ordered[0];
    if (start) {
      setViewerInitialPath(start);
      setViewMode('viewer');
    }
  };

  // Arrow-key navigation across the (sectioned) grid. Left/Right step through the
  // reading order; Up/Down pick the geometrically nearest cell in the row above/below
  // (robust to the responsive column count and the group/single/blurry section breaks).
  // Move the cursor and collapse the multi-selection back to that single cell.
  const focusSingle = useCallback((p: string) => setSelection([p], p, p), [setSelection]);

  const navigate = useCallback(
    (dir: 'left' | 'right' | 'up' | 'down') => {
      const list = ordered;
      if (!list.length) return;
      const cur = activePath && list.includes(activePath) ? activePath : null;
      if (!cur) {
        focusSingle(list[0]); // first keypress just focuses the start
        return;
      }
      if (dir === 'left' || dir === 'right') {
        const i = list.indexOf(cur);
        const ni = dir === 'right' ? i + 1 : i - 1;
        if (ni >= 0 && ni < list.length) focusSingle(list[ni]);
        return;
      }
      const container = gridScrollRef.current;
      const curEl = container?.querySelector<HTMLElement>(`[data-path="${CSS.escape(cur)}"]`);
      if (!container || !curEl) return;
      const r = curEl.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      let best: string | null = null;
      let bestScore = Infinity;
      for (const p of list) {
        if (p === cur) continue;
        const el = container.querySelector<HTMLElement>(`[data-path="${CSS.escape(p)}"]`);
        if (!el) continue;
        const rr = el.getBoundingClientRect();
        const isDown = rr.top > r.top + r.height * 0.5;
        const isUp = rr.bottom < r.bottom - r.height * 0.5;
        if (dir === 'down' && !isDown) continue;
        if (dir === 'up' && !isUp) continue;
        const dy = dir === 'down' ? rr.top - r.top : r.top - rr.top;
        const dx = Math.abs(rr.left + rr.width / 2 - cx);
        const score = Math.abs(dy) + dx * 3; // weight horizontal distance to stay in-column
        if (score < bestScore) {
          bestScore = score;
          best = p;
        }
      }
      if (best) focusSingle(best);
    },
    [ordered, activePath, focusSingle],
  );

  // Mouse selection with standard modifiers, computed over the visual reading order:
  //   plain click     → select just this cell
  //   ⌘/Ctrl + click  → toggle this cell in/out of the selection
  //   ⇧ + click       → select the range from the anchor to this cell
  const handleCellSelect = useCallback(
    (path: string, e: React.MouseEvent) => {
      if (e.shiftKey) {
        const anchor = selectionAnchor ?? activePath ?? path;
        const ai = ordered.indexOf(anchor);
        const bi = ordered.indexOf(path);
        if (ai !== -1 && bi !== -1) {
          const [lo, hi] = ai <= bi ? [ai, bi] : [bi, ai];
          setSelection(ordered.slice(lo, hi + 1), path, anchor); // anchor stays put
          return;
        }
        setSelection([path], path, path);
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        const next = new Set(selectedPaths);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        setSelection([...next], path, path);
        return;
      }
      setSelection([path], path, path);
    },
    [ordered, selectedPaths, selectionAnchor, activePath, setSelection],
  );

  // Keep the focused cell scrolled into view as the user navigates.
  useEffect(() => {
    if (viewMode !== 'grid' || !activePath) return;
    gridScrollRef.current
      ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(activePath)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activePath, viewMode]);

  useEffect(() => {
    if (viewMode !== 'grid') return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.key) {
        case 'ArrowRight':
          e.preventDefault();
          navigate('right');
          break;
        case 'ArrowLeft':
          e.preventDefault();
          navigate('left');
          break;
        case 'ArrowDown':
          e.preventDefault();
          navigate('down');
          break;
        case 'ArrowUp':
          e.preventDefault();
          navigate('up');
          break;
        case ' ': {
          // Keep/skip the whole multi-selection at once (falls back to the active cell).
          const targets = selectedPaths.length > 0 ? selectedPaths : activePath ? [activePath] : [];
          if (targets.length) {
            e.preventDefault();
            toggleKeepMany(targets);
          }
          break;
        }
        case 'Enter':
          if (activePath) {
            e.preventDefault();
            onOpen(activePath);
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewMode, navigate, activePath, selectedPaths, toggleKeepMany]);

  const keptInGroupCount = (paths: string[]) => paths.filter((p) => keptPaths.has(p)).length;

  const cellProps = (p: string) => ({
    path: p,
    kept: keptPaths.has(p),
    focused: activePath === p,
    selected: selectedSet.has(p),
    disabled: alreadyImported.has(p),
    rating: ratings[p] || 0,
    color: colors[p],
    onToggleKeep: toggleKeep,
    onSelect: handleCellSelect,
    onOpen,
  });

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* toolbar */}
      <div className="shrink-0 flex items-center flex-wrap gap-x-3 gap-y-2 px-4 py-2 border-b border-surface">
        <div className="flex rounded-md overflow-hidden border border-surface">
          <button
            onClick={() => setViewMode('grid')}
            className={`flex items-center gap-1 px-2.5 py-1 text-sm ${
              viewMode === 'grid' ? 'bg-accent text-button-text' : 'text-text-secondary hover:bg-surface'
            }`}
          >
            <Grid2x2 size={14} /> Grid
          </button>
          <button
            onClick={openViewer}
            className={`flex items-center gap-1 px-2.5 py-1 text-sm ${
              viewMode === 'viewer' ? 'bg-accent text-button-text' : 'text-text-secondary hover:bg-surface'
            }`}
          >
            <Eye size={14} /> Viewer
          </button>
        </div>

        {/* Group Overview: opt-in grouping, by visual similarity or by capture time */}
        <label className="flex items-center gap-1.5 text-sm text-text-primary cursor-pointer select-none">
          <input type="checkbox" checked={enableGroups} onChange={(e) => setEnableGroups(e.target.checked)} />
          <Layers size={14} className="text-accent" /> Group
        </label>
        <div className={`flex items-center gap-2 ${enableGroups ? '' : 'opacity-40'}`}>
          {/* mode: similar look vs burst-by-time */}
          <div className="flex rounded-md overflow-hidden border border-surface text-xs">
            <button
              onClick={() => setGroupMode('visual')}
              disabled={!enableGroups}
              className={`px-2 py-1 ${groupMode === 'visual' ? 'bg-accent text-button-text' : 'text-text-secondary hover:bg-surface'}`}
            >
              Similar look
            </button>
            <button
              onClick={() => setGroupMode('time')}
              disabled={!enableGroups}
              className={`px-2 py-1 ${groupMode === 'time' ? 'bg-accent text-button-text' : 'text-text-secondary hover:bg-surface'}`}
            >
              By time
            </button>
          </div>
          {groupMode === 'visual' && (
            <>
              <span className="text-xs text-text-secondary">Similarity</span>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={similarity}
                disabled={!enableGroups}
                onChange={(e) => setSimilarity(Number(e.target.value))}
                className="w-24 accent-accent"
              />
              <span className="text-xs tabular-nums text-text-secondary w-9">{similarity}%</span>
            </>
          )}
          <span
            className="text-xs text-text-secondary"
            data-tooltip={
              groupMode === 'time'
                ? 'Photos taken within this gap form a burst'
                : 'Only photos taken within this gap are compared; the closer in time, the easier the match'
            }
          >
            Max gap
          </span>
          <input
            type="range"
            min={1}
            max={60}
            step={1}
            value={gapSeconds}
            disabled={!enableGroups}
            onChange={(e) => setTimeGap(Number(e.target.value))}
            className="w-24 accent-accent"
          />
          <span className="text-xs tabular-nums text-text-secondary w-9">{gapSeconds}s</span>
        </div>

        {/* what to import (RAW / JPEG) and how RAW + JPEG pairs show */}
        <FileTypeToggles />

        {/* filters: sort order + rating / color label */}
        <ImportFilterBar />

        <div className="h-5 w-px bg-surface" />

        {/* Auto-select best = AI-score (if needed) + keep the single best of each group. */}
        <button
          onClick={autoSelectBest}
          className="flex items-center gap-1 px-2.5 py-1 text-sm rounded-md bg-accent text-button-text hover:opacity-90"
          data-tooltip="Score the photos and select the best of each group (plus all ungrouped photos)"
        >
          <Sparkles size={14} /> Auto-select best
        </button>
        <button onClick={selectAll} className="px-2.5 py-1 text-sm rounded-md hover:bg-surface text-text-secondary">
          Select all
        </button>
        <button onClick={selectNone} className="px-2.5 py-1 text-sm rounded-md hover:bg-surface text-text-secondary">
          Select none
        </button>

        <span className="text-xs text-text-secondary">
          {selectedCount} / {flat.length} kept{suggestions ? ` · ${groups.length} groups · ${singles.length} ungrouped` : ''}
          {selectedPaths.length > 1 ? ` · ${selectedPaths.length} selected` : ''}
        </span>
        <span className="ml-auto text-xs text-text-secondary">⌘/Ctrl or ⇧ click to multi-select · space to keep/skip · double-click for viewer</span>
      </div>

      {viewMode === 'viewer' && (viewerInitialPath || ordered[0]) && (
        <ImportViewer
          initialPath={(viewerInitialPath || ordered[0]) as string}
          collapsed={collapsed}
          memberOf={memberOf}
          leadOf={leadOf}
          badgeOf={badgeOf}
          bestOf={bestOf}
        />
      )}

      <div ref={gridScrollRef} className={`flex-1 overflow-y-auto px-4 pb-4 space-y-6 ${viewMode === 'viewer' ? 'hidden' : ''}`}>
        {/* Before analysis: flat grid of everything scanned (file-type filtered). */}
        {!suggestions && (
          <section>
            <div className={CELL_GRID}>
              {flat.map((p) => (
                <Cell key={p} {...cellProps(p)} badge={nameBadge(p)} />
              ))}
            </div>
          </section>
        )}

        {/* Groups (Capture One–style stacks) and ungrouped photos, in one sorted timeline */}
        {suggestions && timeline.length > 0 && (
          <section className="space-y-3">
            {timeline.map(({ group, paths }) =>
              group ? (
                <div key={paths[0]} className="rounded-lg border border-border-color bg-surface/40 p-3">
                  <div className="flex items-center gap-2 mb-2 text-xs text-text-secondary">
                    <span className="bg-accent/20 text-accent rounded px-1.5 py-0.5 font-medium">{paths.length} similar</span>
                    <span>
                      {keptInGroupCount(paths)} of {paths.length} kept
                    </span>
                  </div>
                  <div className={CELL_GRID}>
                    {paths.map((p) => (
                      <Cell key={p} {...cellProps(p)} best={bestOf.has(p)} badge={badgeOf[p]} />
                    ))}
                  </div>
                </div>
              ) : (
                <div key={paths[0]} className={`${CELL_GRID} px-3`}>
                  {paths.map((p) => (
                    <Cell key={p} {...cellProps(p)} badge={nameBadge(p)} />
                  ))}
                </div>
              ),
            )}
          </section>
        )}

        {/* Blurry */}
        {suggestions && blurry.length > 0 && (
          <section>
            <SectionHeader
              icon={<Droplet size={16} className="text-amber-500" />}
              title="Blurry (excluded by default)"
              count={blurry.length}
            />
            <div className={CELL_GRID}>
              {blurry.map((p) => (
                <Cell key={p} {...cellProps(p)} badge={badgeOf[p]} />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
