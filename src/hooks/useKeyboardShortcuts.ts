import { useCallback, useEffect, useRef } from 'react';
import { toast } from 'react-toastify';
import { ImageFile, ImageFlag } from '../types/library';
import { Panel } from '../types/ui';
import { MAX_BRUSH_SIZE } from '../utils/maskUtils';
import { ExifOverlay, LibraryViewMode } from '../types/settings';
import {
  actionFor,
  ADJUSTMENT_NUDGES,
  comboCandidates,
  comboMapFor,
  refreshKeyboardLayout,
  resolveNudgeStep,
  speedEditKeyCode,
} from '../utils/keyboardUtils';

import { cancelCanvasTool, getZoomContentSize, getZoomPercent, useEditorStore } from '../store/useEditorStore';
import { LibraryGridLayout, useLibraryStore } from '../store/useLibraryStore';
import { useSettingsStore } from '../store/useSettingsStore';
import {
  isPanelVisible,
  toggleBottomPanel,
  toggleSidePanel,
  toggleTimeline,
  usableActivePanel,
  useUIStore,
} from '../store/useUIStore';
import { useProcessStore } from '../store/useProcessStore';
import { applyCrop, cancelCrop, useEditorActions } from './useEditorActions';
import { useLibraryActions } from './useLibraryActions';
import { getDevicePixelRatio } from '../utils/displayScale';
import {
  blocksPhotoAction,
  canOpenInEditor,
  newVideoProject,
  openProjectSwitcher,
  photoEditHistory,
  programCanvas,
  projectMediaRating,
  shortcutEditorState,
  videoEscape,
  videoShortcutMatcher,
} from '../store/videoIntegration';
import { deleteActivePenPoint, hasActivePenPoint } from '../components/panel/editor/overlays/ShapeMaskOverlay';
import { shortcutTargets, toggleSetKeyword } from '../store/useOrganizeStore';
import { isPathsViewId, targetAlbumId } from '../store/useNavigatorStore';
import { addToAlbum } from '../utils/libraryOps';
import { isImmichAlbumId } from '../utils/immichApi';

const SPEED_EDIT_IMAGE_DIRECTIONS: Record<string, number> = { KeyQ: -1, KeyE: 1 };
export const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'range',
  'button',
  'submit',
  'reset',
  'color',
  'file',
]);

const getParentFolder = (path: string) => {
  const physicalPath = path.split('?vc=')[0];
  const separator = physicalPath.includes('/') ? '/' : '\\';
  const lastSep = physicalPath.lastIndexOf(separator);
  return lastSep === -1 ? physicalPath : physicalPath.slice(0, lastSep);
};

interface KeyboardShortcutsProps {
  sortedImageList: Array<ImageFile>;
  handleBackToLibrary(): void;
  handleDeleteSelected(): void;
  handleDeleteRejected(): void;
  handleGoHome(): void;
  handleImageSelect(path: string, openInEditor?: boolean): void;
  handlePasteFiles(str: string): void;
  handleZoomChange(zoomValue: number, fitToWindow?: boolean): void;
}

export const useKeyboardShortcuts = ({
  sortedImageList,
  handleBackToLibrary,
  handleDeleteSelected,
  handleDeleteRejected,
  handleGoHome,
  handleImageSelect,
  handlePasteFiles,
  handleZoomChange,
}: KeyboardShortcutsProps) => {
  const {
    setAdjustments,
    handleRotateWithSelection,
    handleAutoStraighten,
    handleCopyAdjustments,
    handlePasteAdjustments,
    handleEnableAdjustments,
    toggleCompare,
  } = useEditorActions();
  const { handleRate, handleSetFlag, handleToggleFlag, handleSetColorLabel, handleClearSelection } =
    useLibraryActions();
  const rate = (rating: number) => {
    const media = projectMediaRating();
    if (media) media.rate(rating);
    else handleRate(rating);
  };
  const toggleFlag = (flag: ImageFlag) => {
    const media = projectMediaRating();
    if (media) media.toggleFlag(flag);
    else handleToggleFlag(flag);
  };
  const setFlag = (flag: ImageFlag | null) => {
    const media = projectMediaRating();
    if (media) media.setFlag(flag);
    else handleSetFlag(flag);
  };

  // Same path as the crop-panel buttons: it picks editor state vs. sidecar per
  // image, so the library and the editor behave alike.
  const rotateActiveAndSelection = useCallback(
    (_s: any, degrees: number) => {
      handleRotateWithSelection(degrees);
    },
    [handleRotateWithSelection],
  );

  const sortedListRef = useRef(sortedImageList);
  useEffect(() => {
    sortedListRef.current = sortedImageList;
  }, [sortedImageList]);

  // Held leader keys must survive this hook's frequent effect re-runs (a nudge
  // re-renders and rebuilds the listener); a closure-local map would reset
  // mid-hold and let + leak through to zoom.
  const heldLeadersRef = useRef(new Map<string, { used: boolean; event: KeyboardEvent }>());

  useEffect(() => {
    void refreshKeyboardLayout();
    window.addEventListener('focus', refreshKeyboardLayout);
    return () => window.removeEventListener('focus', refreshKeyboardLayout);
  }, []);

  const handleCopyImagePaths = useCallback(async (paths: Array<string>) => {
    const physicalPaths = [...new Set(paths.map((path) => path.split('?vc=')[0]))];
    if (physicalPaths.length === 0) {
      return;
    }
    try {
      await navigator.clipboard.writeText(physicalPaths.join('\n'));
    } catch (err) {
      console.error('Failed to copy image path to clipboard', err);
      toast.error(`Failed to copy path: ${err}`);
    }
  }, []);

  useEffect(() => {
    const getStoreState = () => {
      const ui = useUIStore.getState();
      return {
        editor: shortcutEditorState(useEditorStore.getState(), ui),
        library: useLibraryStore.getState(),
        ui,
        settings: useSettingsStore.getState(),
        process: useProcessStore.getState(),
      };
    };
    type ShortcutState = ReturnType<typeof getStoreState>;

    const { appSettings, osPlatform } = useSettingsStore.getState();
    const comboMap = comboMapFor('photo', appSettings?.keybinds, osPlatform);
    const matchVideoShortcut = videoShortcutMatcher(appSettings?.keybinds, osPlatform);
    const videoShortcut = (e: KeyboardEvent, s: ShortcutState) =>
      s.ui.activeView === 'editor' ? matchVideoShortcut(e) : null;

    // Held-chord bindings: a keybind whose first element is a non-modifier key,
    // e.g. ['KeyE','Equal'] = hold E, then press +. Keyed leaderCode -> (restKey
    // -> action). Pulled out of the photo combo map so they never fire as plain combos.
    const leaderChords = new Map<string, Map<string, string>>();
    const MODS = ['ctrl', 'shift', 'alt'];
    for (const [combo, action] of [...comboMap]) {
      const parts = combo.split('+');
      if (parts.length < 2 || MODS.includes(parts[0])) continue;
      comboMap.delete(combo);
      if (!leaderChords.has(parts[0])) leaderChords.set(parts[0], new Map());
      leaderChords.get(parts[0])!.set(parts.slice(1).join('+'), action);
    }

    // Leader keys currently held down. `used` marks that a chord already fired,
    // so the leader's own tap action isn't triggered when it's released.
    const heldLeaders = heldLeadersRef.current;

    // Fork: honours "wrap image navigation" (upstream always wraps).
    const selectAdjacentImage = (s: ShortcutState, direction: number) => {
      const list = sortedListRef.current;
      // Not in the list (filtered out): Next starts at the first image, Previous at
      // the first too (upstream v1.7.5). The fork's no-wrap setting still applies.
      const listIndex = list.findIndex((img) => img.path === s.editor.selectedImage!.path);
      const currentIndex = listIndex === -1 && direction < 0 ? 0 : listIndex;
      const wrap = s.settings.appSettings?.wrapImageNavigation ?? true;
      for (let step = 1; step < list.length; step++) {
        const target = currentIndex + direction * step;
        if (!wrap && (target < 0 || target >= list.length)) return;
        const { path } = list[((target % list.length) + list.length) % list.length];
        if (!canOpenInEditor(path)) continue;
        handleImageSelect(path, true);
        return;
      }
    };

    const getImagePathsForCopy = (s: any): Array<string> => {
      if (s.editor.selectedImage) {
        return [s.editor.selectedImage.path];
      }
      const { libraryActivePath, multiSelectedPaths } = s.library;
      if (multiSelectedPaths.length > 0) {
        const listOrder = new Map(sortedListRef.current.map((image: ImageFile, index: number) => [image.path, index]));
        return [...multiSelectedPaths].sort(
          (a: string, b: string) =>
            (listOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (listOrder.get(b) ?? Number.MAX_SAFE_INTEGER),
        );
      }
      return libraryActivePath ? [libraryActivePath] : [];
    };

    const actions: Record<string, any> = {
      open_image: {
        shouldFire: (s: any) => s.ui.activeView === 'library' && s.library.libraryActivePath !== null,
        execute: (e: any, s: any) => {
          e.preventDefault();
          handleImageSelect(s.library.libraryActivePath!, true);
        },
      },
      copy_adjustments: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleCopyAdjustments();
        },
      },
      paste_adjustments: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handlePasteAdjustments();
        },
      },
      copy_image_path: {
        shouldFire: (s: any) => getImagePathsForCopy(s).length > 0,
        execute: (e: any, s: any) => {
          e.preventDefault();
          handleCopyImagePaths(getImagePathsForCopy(s));
        },
      },
      copy_files: {
        shouldFire: (s: any) => s.library.multiSelectedPaths.length > 0,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.process.setProcess({ copiedFilePaths: s.library.multiSelectedPaths });
        },
      },
      paste_files: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handlePasteFiles('copy');
        },
      },
      select_all: {
        shouldFire: () => sortedListRef.current.length > 0,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const selected = new Set(s.library.multiSelectedPaths);
          if (sortedListRef.current.every((f: ImageFile) => selected.has(f.path))) {
            handleClearSelection();
            return;
          }
          s.library.setLibrary({ multiSelectedPaths: sortedListRef.current.map((f: ImageFile) => f.path) });
          if (s.ui.activeView === 'library') {
            const lastPath = sortedListRef.current[sortedListRef.current.length - 1].path;
            s.library.setLibrary({ libraryActivePath: lastPath });
            handleImageSelect(lastPath, false);
          }
        },
      },
      delete_selected: {
        shouldFire: (s: any) =>
          s.ui.activeView !== 'editor' || (!s.editor.activeMaskContainerId && !s.editor.activeAiPatchContainerId),
        execute: (e: any) => {
          e.preventDefault();
          handleDeleteSelected();
        },
      },
      delete_rejected: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          handleDeleteRejected();
        },
      },
      preview_prev: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          selectAdjacentImage(s, -1);
        },
      },
      preview_next: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          selectAdjacentImage(s, 1);
        },
      },
      zoom_in_step: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentPercent = getZoomPercent(s.editor, programCanvas());
          handleZoomChange(Math.min(currentPercent + 0.1, 2.0));
        },
      },
      zoom_out_step: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentPercent = getZoomPercent(s.editor, programCanvas());
          handleZoomChange(Math.max(currentPercent - 0.1, 0.1));
        },
      },
      cycle_zoom: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const dpr = getDevicePixelRatio();
          const { baseRenderSize } = s.editor;
          const content = getZoomContentSize(s.editor, programCanvas());
          const currentPercent = Math.round(getZoomPercent(s.editor, programCanvas()) * 100);
          let fitPercent = 100;

          if (content.width > 0 && content.height > 0 && baseRenderSize?.width > 0) {
            const contentAspect = content.width / content.height;
            const baseAspect = baseRenderSize.width / baseRenderSize.height;
            fitPercent =
              contentAspect > baseAspect
                ? Math.round(((baseRenderSize.width * dpr) / content.width) * 100)
                : Math.round(((baseRenderSize.height * dpr) / content.height) * 100);
          }

          const doubleFitPercent = fitPercent * 2;
          if (Math.abs(currentPercent - fitPercent) < 5) {
            handleZoomChange(doubleFitPercent < 100 ? doubleFitPercent / 100 : 1.0);
          } else if (Math.abs(currentPercent - doubleFitPercent) < 5 && doubleFitPercent < 100) {
            handleZoomChange(1.0);
          } else {
            handleZoomChange(0, true);
          }
        },
      },
      zoom_in: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentPercent = getZoomPercent(s.editor, programCanvas());
          handleZoomChange(Math.min(currentPercent * 1.2, 2.0));
        },
      },
      zoom_out: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentPercent = getZoomPercent(s.editor, programCanvas());
          handleZoomChange(Math.max(currentPercent / 1.2, 0.1));
        },
      },
      zoom_fit: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any) => {
          e.preventDefault();
          handleZoomChange(0, true);
        },
      },
      zoom_100: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any) => {
          e.preventDefault();
          handleZoomChange(1.0);
        },
      },
      rotate_left: {
        // In the editor: rotate the open image (undoable, through the editor's
        // adjustment state) — and when the filmstrip carries a multi-selection,
        // batch-rotate the other selected images through the sidecar command
        // too, so a selection behaves the same in the editor as in the library.
        // In the library: batch-rotate the whole selection. In library view
        // `selectedImage` is also set (it feeds the metadata/preview panels),
        // so gate on the active view — otherwise a multi-selection would
        // collapse to rotating just the one active image.
        shouldFire: (s: any) => !!s.editor.selectedImage || s.library.multiSelectedPaths.length > 0,
        execute: (e: any, s: any) => {
          e.preventDefault();
          rotateActiveAndSelection(s, -90);
        },
      },
      rotate_right: {
        shouldFire: (s: any) => !!s.editor.selectedImage || s.library.multiSelectedPaths.length > 0,
        execute: (e: any, s: any) => {
          e.preventDefault();
          rotateActiveAndSelection(s, 90);
        },
      },
      undo: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage && photoEditHistory().canUndo,
        execute: (e: any) => {
          e.preventDefault();
          photoEditHistory().undo();
        },
      },
      redo: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage && photoEditHistory().canRedo,
        execute: (e: any) => {
          e.preventDefault();
          photoEditHistory().redo();
        },
      },
      toggle_fullscreen: {
        shouldFire: (s: any) => !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.toggleFullScreen();
        },
      },
      toggle_viewer_window: {
        shouldFire: (s: ShortcutState) => s.settings.osPlatform !== 'android',
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          s.ui.toggleViewerWindow();
        },
      },
      show_original: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any) => {
          e.preventDefault();
          toggleCompare();
        },
      },
      toggle_adjustments: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Adjustments);
        },
      },
      toggle_crop_panel: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Crop);
        },
      },
      toggle_masks: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Masks);
        },
      },
      toggle_ai: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Ai);
        },
      },
      toggle_presets: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Presets);
        },
      },
      toggle_history: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          s.ui.setPanel(Panel.History);
        },
      },
      toggle_metadata: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Metadata);
        },
      },
      toggle_folder_tree: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.FolderTree);
        },
      },
      toggle_analytics: {
        shouldFire: (s: any) => !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          const nextVisibility = !s.editor.isWaveformVisible;
          s.editor.setEditor({ isWaveformVisible: nextVisibility });
          s.settings.handleSettingsChange({
            ...s.settings.appSettings,
            isWaveformVisible: nextVisibility,
          });
        },
      },
      toggle_export: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setPanel(Panel.Export);
        },
      },
      toggle_left_panel: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          toggleSidePanel('left');
        },
      },
      toggle_right_panel: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          toggleSidePanel('right');
        },
      },
      toggle_bottom_panel: {
        shouldFire: (s: any) => s.ui.activeView !== 'library',
        execute: (e: any, s: any) => {
          e.preventDefault();
          if (s.ui.workspaceMode === 'video') toggleTimeline();
          else toggleBottomPanel();
        },
      },
      toggle_library_exif: {
        shouldFire: (s: any) =>
          s.ui.activeView === 'library' || (s.ui.filmstripShowFileInfo && isPanelVisible(s.ui, Panel.Filmstrip)),
        execute: (e: any, s: any) => {
          e.preventDefault();
          const current = s.settings.appSettings?.exifOverlay || ExifOverlay.Off;
          const nextState = {
            [ExifOverlay.Off]: ExifOverlay.Hover,
            [ExifOverlay.Hover]: ExifOverlay.Always,
            [ExifOverlay.Always]: ExifOverlay.Off,
          }[current as ExifOverlay];
          s.settings.handleSettingsChange({ ...s.settings.appSettings, exifOverlay: nextState });
        },
      },
      open_settings: {
        shouldFire: () => true,
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.setUI({ isSettingsOpen: true });
        },
      },
      activate_crop: {
        shouldFire: (s: any) => !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          // In the crop panel: toggle the crop overlay on/off. Otherwise open the
          // panel AND switch the crop tool on (straighten off — that's the S tool)
          // so the crop handles appear right away instead of needing a click.
          if (s.ui.activePanel === Panel.Crop) {
            s.editor.setEditor({ cropToolActive: !s.editor.cropToolActive });
          } else {
            s.editor.setEditor({ isStraightenActive: false, cropToolActive: true });
            s.ui.setPanel(Panel.Crop);
          }
        },
      },
      focus_search: {
        shouldFire: (s: any) => s.ui.activeView === 'library',
        execute: (e: any, s: any) => {
          e.preventDefault();
          s.ui.requestSearchFocus();
        },
      },
      new_video_project: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          newVideoProject();
        },
      },
      open_recent_project: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          openProjectSwitcher();
        },
      },
      toggle_crop: {
        shouldFire: (s: any) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          if (s.ui.activePanel === Panel.Crop) {
            s.editor.setEditor({ isStraightenActive: !s.editor.isStraightenActive });
          } else {
            s.ui.setPanel(Panel.Crop);
            s.editor.setEditor({ isStraightenActive: true });
          }
        },
      },
      auto_straighten: {
        shouldFire: (s: ShortcutState) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          if (s.ui.activePanel !== Panel.Crop) {
            s.ui.setPanel(Panel.Crop);
          }
          handleAutoStraighten();
        },
      },
      toggle_black_white: {
        shouldFire: (s: ShortcutState) => s.ui.activeView === 'editor' && !!s.editor.selectedImage,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          handleEnableAdjustments([s.editor.selectedImage!.path], {
            monochromeEnabled: !s.editor.adjustments.monochromeEnabled,
          });
        },
      },
      rate_0: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(0);
        },
      },
      rate_1: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(1);
        },
      },
      rate_2: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(2);
        },
      },
      rate_3: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(3);
        },
      },
      rate_4: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(4);
        },
      },
      rate_5: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          rate(5);
        },
      },
      toggle_pick: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          toggleFlag(ImageFlag.Pick);
        },
      },
      toggle_reject: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          toggleFlag(ImageFlag.Reject);
        },
      },
      unflag: {
        shouldFire: () => true,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          setFlag(null);
        },
      },
      color_label_none: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel(null);
        },
      },
      color_label_red: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel('red');
        },
      },
      color_label_yellow: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel('yellow');
        },
      },
      color_label_green: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel('green');
        },
      },
      color_label_blue: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel('blue');
        },
      },
      color_label_purple: {
        shouldFire: () => true,
        execute: (e: any) => {
          e.preventDefault();
          handleSetColorLabel('purple');
        },
      },
      ...Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [
          `keyword_set_${index + 1}`,
          {
            shouldFire: (s: ShortcutState) => s.ui.activeView === 'library' || !!s.editor.selectedImage,
            execute: (e: KeyboardEvent) => {
              e.preventDefault();
              toggleSetKeyword(index);
            },
          },
        ]),
      ),
      add_to_target_album: {
        shouldFire: (s: ShortcutState) =>
          (s.ui.activeView === 'library' || !!s.editor.selectedImage) && !isImmichAlbumId(s.library.activeAlbumId),
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          if (e.repeat) return;
          void addToAlbum(targetAlbumId(), shortcutTargets(), true);
        },
      },
      toggle_mask_overlay: {
        shouldFire: (s: ShortcutState) =>
          s.ui.activeView === 'editor' && !!s.editor.selectedImage && usableActivePanel(s.ui) === Panel.Masks,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          s.editor.setEditor({ isMaskOverlayHidden: !s.editor.isMaskOverlayHidden });
        },
      },
      brush_size_up: {
        shouldFire: (s: any) =>
          s.ui.activeView === 'editor' &&
          !!s.editor.selectedImage &&
          (usableActivePanel(s.ui) === Panel.Masks || usableActivePanel(s.ui) === Panel.Ai),
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentSettings = s.editor.brushSettings || { size: 100 };
          const newSize = Math.min((currentSettings.size || 100) + 10, MAX_BRUSH_SIZE);
          s.editor.setEditor({
            brushSettings: { ...currentSettings, size: newSize },
          });
        },
      },
      brush_size_down: {
        shouldFire: (s: any) =>
          s.ui.activeView === 'editor' &&
          !!s.editor.selectedImage &&
          (usableActivePanel(s.ui) === Panel.Masks || usableActivePanel(s.ui) === Panel.Ai),
        execute: (e: any, s: any) => {
          e.preventDefault();
          const currentSettings = s.editor.brushSettings || { size: 100 };
          const newSize = Math.max((currentSettings.size || 100) - 10, 1);
          s.editor.setEditor({
            brushSettings: { ...currentSettings, size: newSize },
          });
        },
      },
    };

    // Capture One–style increase/decrease shortcuts for the tonal & color
    // sliders, generated from the shared ADJUSTMENT_NUDGES config so the
    // keybinds and their behaviour stay in lockstep. Each nudges the adjustment
    // being edited — the active mask layer while one is selected in the Masks
    // panel (the same "editing a mask" test the canvas overlays use), otherwise
    // the global value — and rides the same debounced-history path as the sliders.
    for (const nudge of ADJUSTMENT_NUDGES) {
      actions[nudge.action] = {
        shouldFire: (s: any) => !!s.editor.selectedImage,
        execute: (e: any, s: any) => {
          e.preventDefault();
          // Read the step live so user changes in Settings apply without a rebuild.
          const step = resolveNudgeStep(nudge, useSettingsStore.getState().appSettings?.adjustmentSteps);
          const delta = nudge.delta < 0 ? -step : step;
          const bump = (value: unknown) => {
            const current = typeof value === 'number' ? value : 0;
            // Round to 2 decimals so repeated fractional steps don't accumulate float drift.
            return Math.round(Math.min(nudge.max, Math.max(nudge.min, current + delta)) * 100) / 100;
          };
          const maskId = usableActivePanel(s.ui) === Panel.Masks ? s.editor.activeMaskContainerId : null;
          setAdjustments((prev: any) => {
            if (maskId && prev.masks?.some((m: any) => m.id === maskId)) {
              return {
                ...prev,
                masks: prev.masks.map((m: any) =>
                  m.id === maskId
                    ? {
                        ...m,
                        adjustments: {
                          ...m.adjustments,
                          [nudge.adjustmentKey]: bump(m.adjustments?.[nudge.adjustmentKey]),
                        },
                      }
                    : m,
                ),
              };
            }
            return { ...prev, [nudge.adjustmentKey]: bump(prev[nudge.adjustmentKey]) };
          });
        },
      };
    }

    const builtinShortcuts = [
      {
        match: (e: KeyboardEvent, s: ShortcutState) =>
          s.editor.isSpeedEditActive &&
          !!s.editor.selectedImage &&
          speedEditKeyCode(e, s.settings.osPlatform) in SPEED_EDIT_IMAGE_DIRECTIONS,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          selectAdjacentImage(s, SPEED_EDIT_IMAGE_DIRECTIONS[speedEditKeyCode(e, s.settings.osPlatform)]);
        },
      },
      {
        match: (e: KeyboardEvent) => e.code === 'Escape',
        execute: (e: KeyboardEvent, s: any) => {
          e.preventDefault();
          if (cancelCanvasTool()) return;
          if (s.ui.customEscapeHandler) s.ui.customEscapeHandler();
          else if (s.editor.activeAiSubMaskId) s.editor.setEditor({ activeAiSubMaskId: null });
          else if (s.editor.activeAiPatchContainerId) s.editor.setEditor({ activeAiPatchContainerId: null });
          else if (s.editor.activeMaskId) s.editor.setEditor({ activeMaskId: null });
          else if (s.editor.activeMaskContainerId) s.editor.setEditor({ activeMaskContainerId: null });
          else if (s.ui.activeView === 'editor' && s.ui.activePanel === Panel.Crop) cancelCrop();
          else if (s.ui.isFullScreen) s.ui.toggleFullScreen();
          else if (videoEscape()) return;
          else if (s.ui.activeView === 'editor') handleBackToLibrary();
          else if (s.ui.activeView === 'library' && s.library.rootPaths?.length > 0) handleGoHome();
        },
      },
      {
        match: (e: KeyboardEvent, s: ShortcutState) =>
          s.ui.activeView === 'editor' && (e.code === 'Delete' || e.code === 'Backspace') && hasActivePenPoint(),
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          deleteActivePenPoint();
        },
      },
      {
        match: (e: KeyboardEvent, s: any) => {
          const isDeleteKey = s.settings.osPlatform === 'macos' ? e.code === 'Backspace' : e.code === 'Delete';
          return (
            s.ui.activeView === 'editor' &&
            isDeleteKey &&
            (!!s.editor.activeMaskContainerId || !!s.editor.activeAiPatchContainerId)
          );
        },
        execute: (e: KeyboardEvent, s: any) => {
          e.preventDefault();
          if (s.editor.activeMaskContainerId) {
            setAdjustments((prev: any) => ({
              ...prev,
              masks: prev.masks.filter((c: any) => c.id !== s.editor.activeMaskContainerId),
            }));
            s.editor.setEditor({ activeMaskContainerId: null, activeMaskId: null });
          } else if (s.editor.activeAiPatchContainerId) {
            setAdjustments((prev: any) => ({
              ...prev,
              aiPatches: prev.aiPatches.filter((c: any) => c.id !== s.editor.activeAiPatchContainerId),
            }));
            s.editor.setEditor({ activeAiPatchContainerId: null, activeAiSubMaskId: null });
          }
        },
      },
      {
        match: (e: KeyboardEvent, s: ShortcutState) => videoShortcut(e, s) !== null,
        execute: (e: KeyboardEvent, s: ShortcutState) => {
          e.preventDefault();
          videoShortcut(e, s)?.();
        },
      },
      {
        // Editor view: build a filmstrip selection with the keyboard, so copied
        // settings can be pasted onto several frames without reaching for the
        // mouse. Only modified arrows are claimed here — plain Left/Right still
        // fall through to preview_prev/preview_next and change the open image.
        // The filmstrip is one-dimensional, so Up/Down are left alone.
        match: (e: KeyboardEvent, s: any) =>
          s.ui.activeView === 'editor' &&
          !!s.editor.selectedImage &&
          ['ArrowLeft', 'ArrowRight'].includes(e.code) &&
          (e.shiftKey || e.ctrlKey || e.metaKey),
        execute: (e: KeyboardEvent, s: any) => {
          e.preventDefault();
          const list = sortedListRef.current;
          if (list.length === 0) return;

          // The moving cursor lives in libraryActivePath, same as library view.
          // Mouse clicks in the editor deliberately leave it alone, so seed it
          // from the open image on the first keyboard gesture.
          const cursorPath = s.library.libraryActivePath ?? s.editor.selectedImage!.path;
          const currentIndex = list.findIndex((img) => img.path === cursorPath);
          if (currentIndex === -1) return;

          // Never wrap: a selection that jumped from the last frame to the first
          // would silently include the whole roll.
          const nextIndex = e.code === 'ArrowRight' ? currentIndex + 1 : currentIndex - 1;
          if (nextIndex < 0 || nextIndex >= list.length) return;
          const nextImage = list[nextIndex];
          if (!nextImage) return;

          if (e.shiftKey) {
            const anchorPath = s.library.selectionAnchorPath ?? s.editor.selectedImage!.path;
            const anchorIndex = list.findIndex((img) => img.path === anchorPath);
            if (anchorIndex === -1) {
              s.library.setLibrary({
                libraryActivePath: nextImage.path,
                multiSelectedPaths: [nextImage.path],
                selectionAnchorPath: nextImage.path,
              });
              return;
            }
            const start = Math.min(anchorIndex, nextIndex);
            const end = Math.max(anchorIndex, nextIndex);
            s.library.setLibrary({
              libraryActivePath: nextImage.path,
              multiSelectedPaths: list.slice(start, end + 1).map((f: ImageFile) => f.path),
              selectionAnchorPath: anchorPath,
            });
          } else {
            // Ctrl/Cmd: step the cursor and add that frame, leaving the rest of
            // the selection (and the anchor) intact so ranges can be combined.
            const grown = new Set(s.library.multiSelectedPaths);
            grown.add(s.editor.selectedImage!.path);
            grown.add(nextImage.path);
            s.library.setLibrary({
              libraryActivePath: nextImage.path,
              multiSelectedPaths: Array.from(grown),
              selectionAnchorPath: nextImage.path,
            });
          }
          // The open image deliberately stays put: these are selection-building
          // gestures, and loading a new frame would reset the anchor.
        },
      },
      {
        match: (e: KeyboardEvent, s: any) =>
          (e.code === 'Enter' || e.code === 'NumpadEnter') &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          s.ui.activeView === 'editor' &&
          s.ui.activePanel === Panel.Crop,
        execute: (e: KeyboardEvent) => {
          e.preventDefault();
          applyCrop();
        },
      },
      {
        match: (e: KeyboardEvent, s: any) =>
          s.ui.activeView === 'library' && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code),
        execute: (e: KeyboardEvent, s: any) => {
          e.preventDefault();
          const activePath = s.library.libraryActivePath;
          if (sortedListRef.current.length === 0) return;
          // Nothing focused yet (e.g. just entered the folder, no click): the first
          // arrow press seeds the cursor on the first image so keyboard nav works
          // without needing an initial mouse click.
          if (!activePath) {
            const first = sortedListRef.current[0];
            s.library.setLibrary({
              libraryActivePath: first.path,
              multiSelectedPaths: [first.path],
              selectionAnchorPath: first.path,
            });
            handleImageSelect(first.path, false);
            return;
          }
          const isNext = e.code === 'ArrowRight' || e.code === 'ArrowDown';
          const isVertical = e.code === 'ArrowUp' || e.code === 'ArrowDown';

          // Up/Down follow the grid as drawn (upstream): the item in the next row
          // closest to the current one's centre. Rows come from upstream's
          // libraryGridLayout, so folder headers in recursive view and short last
          // rows are handled; the fork keeps its range-extend / no-wrap handling below.
          const layout: LibraryGridLayout | null = s.library.libraryGridLayout;
          const gridRows: Array<Array<{ path: string; center: number }>> = layout
            ? layout.rows
                .filter((row) => row.type === 'images')
                .map((row) => {
                  let x = 0;
                  return (row.images ?? []).map((image, i) => {
                    const width = row.justifiedWidths ? row.justifiedWidths[i] : layout.itemWidth;
                    const center = x + width / 2;
                    x += width + layout.gap;
                    return { path: image.path, center };
                  });
                })
            : [];
          let targetPath: string | null = null;
          let list = sortedListRef.current;
          const rowIndex = isVertical ? gridRows.findIndex((row) => row.some((item) => item.path === activePath)) : -1;
          if (rowIndex !== -1) {
            const targetRow = gridRows[rowIndex + (isNext ? 1 : -1)];
            if (!targetRow) return;
            const center = gridRows[rowIndex].find((item) => item.path === activePath)!.center;
            targetPath = targetRow.reduce((best, item) =>
              Math.abs(item.center - center) < Math.abs(best.center - center) ? item : best,
            ).path;
          } else {
            // Recursive view groups the grid by folder; Left/Right stay inside the
            // focused image's folder so they move through what's on screen.
            // Not in path views (upstream v1.7.5): they aren't grouped by folder.
            const recursive =
              s.settings.appSettings?.libraryViewMode === LibraryViewMode.Recursive &&
              !isPathsViewId(s.library.activeAlbumId);
            if (recursive) {
              list = list.filter((img) => getParentFolder(img.path) === getParentFolder(activePath));
            }
          }
          const currentIndex = list.findIndex((img) => img.path === activePath);
          if (currentIndex === -1) return;

          // Shift = range-extend from the anchor; Ctrl/Cmd = grow selection by
          // the newly focused image. Either way we never wrap around the ends,
          // so a selection can't jump from the last image to the first.
          const extend = e.shiftKey || e.ctrlKey || e.metaKey;
          const wrap = s.settings.appSettings?.wrapImageNavigation ?? true;

          let nextIndex: number;
          if (targetPath) {
            nextIndex = list.findIndex((img) => img.path === targetPath);
            if (nextIndex === -1) return;
          } else if (isVertical) {
            // No row geometry (list view, or not rendered yet): step a whole row.
            const columnCount = Math.max(1, s.library.libraryColumnCount ?? 1);
            nextIndex = isNext ? currentIndex + columnCount : currentIndex - columnCount;
            if (nextIndex < 0 || nextIndex >= list.length) return;
          } else {
            nextIndex = isNext ? currentIndex + 1 : currentIndex - 1;
            if (nextIndex >= list.length) {
              if (!wrap || extend) return;
              nextIndex = 0;
            }
            if (nextIndex < 0) {
              if (!wrap || extend) return;
              nextIndex = list.length - 1;
            }
          }
          const nextImage = list[nextIndex];
          if (!nextImage) return;

          if (e.shiftKey) {
            const anchorPath = s.library.selectionAnchorPath ?? activePath;
            const anchorIndex = list.findIndex((img) => img.path === anchorPath);
            if (anchorIndex === -1) {
              s.library.setLibrary({
                libraryActivePath: nextImage.path,
                multiSelectedPaths: [nextImage.path],
                selectionAnchorPath: nextImage.path,
              });
              return;
            }
            const start = Math.min(anchorIndex, nextIndex);
            const end = Math.max(anchorIndex, nextIndex);
            const range = list.slice(start, end + 1).map((f) => f.path);
            s.library.setLibrary({
              libraryActivePath: nextImage.path,
              multiSelectedPaths: range,
              selectionAnchorPath: anchorPath,
            });
          } else if (e.ctrlKey || e.metaKey) {
            const grown = new Set(s.library.multiSelectedPaths);
            grown.add(nextImage.path);
            s.library.setLibrary({
              libraryActivePath: nextImage.path,
              multiSelectedPaths: Array.from(grown),
              selectionAnchorPath: nextImage.path,
            });
          } else {
            s.library.setLibrary({
              libraryActivePath: nextImage.path,
              multiSelectedPaths: [nextImage.path],
              selectionAnchorPath: nextImage.path,
            });
            // Actually load the frame: panels (Metadata, histogram) read the editor
            // store's selectedImage, so moving the library focus alone leaves them
            // showing the previous image. Not done for shift/ctrl — those are
            // selection-building gestures, and handleImageSelect resets the
            // range anchor.
            handleImageSelect(nextImage.path, false);
          }
        },
      },
    ];

    const handleKeyDown = (event: KeyboardEvent) => {
      const state = getStoreState();

      // The SD-card importer owns its own keyboard map.
      if (state.ui.openModals > 0 || state.ui.isImportViewActive) return;

      if (state.ui.isSettingsOpen) {
        if (event.code === 'Escape') {
          event.preventDefault();
          state.ui.setUI({ isSettingsOpen: false });
        }
        return;
      }

      const target = event.target;
      const isInputTarget =
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLInputElement && !NON_TEXT_INPUT_TYPES.has(target.type));
      if (isInputTarget) return;

      // Highlighted text means a plain copy is intended — assistant replies are
      // select-text, and selecting one leaves focus on the body rather than an
      // input, so Ctrl+C fell through to copy_adjustments. That action calls
      // preventDefault, so the native copy never ran and the clipboard silently
      // kept whatever it held before.
      const selection = window.getSelection();
      const hasTextSelection = !!selection && !selection.isCollapsed && selection.toString().trim().length > 0;
      if (hasTextSelection && (event.ctrlKey || event.metaKey) && event.code === 'KeyC') return;

      for (const builtin of builtinShortcuts) {
        if (builtin.match(event, state)) {
          builtin.execute(event, state);
          return;
        }
      }

      const candidates = comboCandidates(event, state.settings.osPlatform).map((combo) => combo.join('+'));

      // Held-chord: a leader key is down and this press completes a chord (hold
      // E, press +). Fires the chord and blocks the plain key (so + won't zoom).
      // Held +/- auto-repeat keeps nudging.
      for (const [leader, info] of heldLeaders) {
        if (leader === event.code) continue;
        const chords = leaderChords.get(leader);
        const chordAction = chords && candidates.map((key) => chords.get(key)).find(Boolean);
        const chordHandler = chordAction ? actions[chordAction] : null;
        if (chordHandler && (!chordHandler.shouldFire || chordHandler.shouldFire(state))) {
          event.preventDefault();
          chordHandler.execute(event, state);
          info.used = true;
          return;
        }
      }

      // This key starts a chord: suppress its own single action while held (its
      // tap action fires on release instead). Only arm when a chord here could
      // actually fire, so non-editor single keys stay instant. A modifier means
      // it's a combo, not a leader hold — otherwise binding a chord on KeyC
      // would swallow ⌘C/Ctrl+C before the combo lookup ever runs.
      const table = event.ctrlKey || event.metaKey || event.altKey ? null : leaderChords.get(event.code);
      if (table && [...table.values()].some((a) => !actions[a]?.shouldFire || actions[a].shouldFire(state))) {
        if (!heldLeaders.has(event.code)) heldLeaders.set(event.code, { used: false, event });
        return;
      }

      const action = actionFor(event, comboMap, state.settings.osPlatform);

      if (action && blocksPhotoAction(action)) {
        event.preventDefault();
        return;
      }

      if (action) {
        const handler = actions[action];
        if (handler && (!handler.shouldFire || handler.shouldFire(state))) {
          handler.execute(event, state);
          return;
        }
      }
    };

    // Release: if a leader was held but no chord fired, run its tap action.
    const handleKeyUp = (event: KeyboardEvent) => {
      const info = heldLeaders.get(event.code);
      if (!info) return;
      heldLeaders.delete(event.code);
      if (info.used) return;
      const active = document.activeElement?.tagName;
      const st = getStoreState();
      if (st.ui.isSettingsOpen || st.ui.openModals > 0 || active === 'INPUT' || active === 'TEXTAREA') return;
      const action = comboMap.get(event.code);
      if (!action || blocksPhotoAction(action)) return;
      const handler = actions[action];
      if (handler && (!handler.shouldFire || handler.shouldFire(st))) handler.execute(info.event, st);
    };
    const handleBlur = () => heldLeaders.clear();

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [
    handleBackToLibrary,
    handleDeleteSelected,
    handleDeleteRejected,
    handleGoHome,
    handleImageSelect,
    handlePasteFiles,
    handleZoomChange,
    setAdjustments,
    handleRotateWithSelection,
    handleAutoStraighten,
    handleCopyAdjustments,
    handleCopyImagePaths,
    handlePasteAdjustments,
    handleEnableAdjustments,
    handleRate,
    handleSetFlag,
    handleToggleFlag,
    handleSetColorLabel,
    setAdjustments,
    handleClearSelection,
    toggleCompare,
  ]);
};
