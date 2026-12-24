import { useEffect, useMemo, useState } from 'react';
import {
  Cpu,
  ExternalLink as ExternalLinkIcon,
  Server,
  Image as ImageIcon,
  Scaling,
  Mouse,
  RotateCcw,
  Touchpad,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import clsx from 'clsx';
import { useUser, useAuth, useClerk } from '@clerk/react';
import { open } from '@tauri-apps/plugin-shell';
import { useTranslation } from 'react-i18next';
import Button from '../../ui/Button';
import Text from '../../ui/Text';
import { TextColors, TextVariants, TextWeights } from '../../../types/typography';
import { formatCombo, getDefaultCombo, KeybindDefinition, normalizeCombo } from '../../../utils/keyboardUtils';
import SegmentedControl from '../../ui/SegmentedControl';
import { TooltipLabel } from './SettingItem';

export interface KeybindRowProps {
  def: KeybindDefinition;
  currentCombo?: string[];
  osPlatform: string;
  onSave: (action: string, combo: string[]) => void;
  recordingAction: string | null;
  onStartRecording: (action: string) => void;
  isConflicting: boolean;
  // Present only for adjustment nudge rows: the configurable step magnitude.
  step?: number;
  defaultStep?: number;
  onStepChange?: (step: number) => void;
}

export const KeybindRow = ({
  def,
  currentCombo,
  osPlatform,
  onSave,
  recordingAction,
  onStartRecording,
  isConflicting,
  step,
  defaultStep,
  onStepChange,
}: KeybindRowProps) => {
  const { t } = useTranslation();
  const recording = recordingAction === def.action;

  // Records a single chord, or a held chord: hold a letter and press another key
  // (hold E, press + -> ['KeyE','Equal']). A lone letter commits on release as a
  // single key; holding it and pressing a second key commits the pair.
  useEffect(() => {
    if (!recording) return;
    const held: string[] = [];
    let pendingLeader: string | null = null;
    let done = false;
    const commit = (combo: string[]) => {
      if (done) return;
      done = true;
      onSave(def.action, combo);
      onStartRecording('');
    };
    const onDown = (e: KeyboardEvent) => {
      // Escape cancels recording (upstream v1.7.2+); clearing is the row's trash button.
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        done = true;
        onStartRecording('');
        return;
      }
      e.preventDefault();
      if (e.repeat || /^(Control|Shift|Alt|Meta)/.test(e.code)) return;
      const others = [...held];
      held.push(e.code);
      const parts = normalizeCombo(e, osPlatform);
      if (others.length > 0) return commit([...others, ...parts]); // held chord
      if (parts.length === 1 && /^Key[A-Z]$/.test(e.code)) {
        pendingLeader = e.code; // lone letter — could be tapped or held as a leader
        return;
      }
      commit(parts); // modifier combo or non-letter single key
    };
    const onUp = (e: KeyboardEvent) => {
      const i = held.indexOf(e.code);
      if (i >= 0) held.splice(i, 1);
      if (pendingLeader === e.code) {
        commit([e.code]); // tapped a letter → single key
        pendingLeader = null;
      }
    };
    window.addEventListener('keydown', onDown, { capture: true });
    window.addEventListener('keyup', onUp, { capture: true });
    return () => {
      window.removeEventListener('keydown', onDown, { capture: true });
      window.removeEventListener('keyup', onUp, { capture: true });
    };
  }, [recording, def.action, onSave, onStartRecording, osPlatform]);

  // Local text state for the step field so partial input (e.g. "0.") doesn't get
  // clobbered by the committed value while typing; commit valid positives only.
  const [stepText, setStepText] = useState(step != null ? String(step) : '');
  useEffect(() => {
    setStepText(step != null ? String(step) : '');
  }, [step]);

  const defaultCombo = getDefaultCombo(def, osPlatform);
  const displayCombo = currentCombo ?? defaultCombo;
  const isAssigned = displayCombo.length > 0;
  const actionLabel = recording
    ? t('contextMenus.editor.cancel')
    : isAssigned
      ? t('settings.data.clear')
      : t('settings.controls.speedEdit.keys.reset');

  return (
    <div className="group/keybind-row flex justify-between items-center py-2 gap-4">
      <Text variant={TextVariants.label}>
        <TooltipLabel tooltip={def.tooltip && t(def.tooltip)}>
          {t(def.description as any, def.descriptionValues ?? {})}
        </TooltipLabel>
      </Text>
      <div className="flex items-center gap-3 shrink-0">
        {onStepChange && (
          <div className="flex items-center gap-1.5">
            <Text variant={TextVariants.small} className="text-text-secondary">
              {t('settings.controls.step')}
            </Text>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step={defaultStep ?? 1}
              value={stepText}
              onChange={(e) => {
                setStepText(e.target.value);
                const v = parseFloat(e.target.value);
                if (!Number.isNaN(v) && v > 0) onStepChange(v);
              }}
              onBlur={() => setStepText(step != null ? String(step) : '')}
              className="w-16 px-2 py-1 text-sm text-text-primary bg-bg-primary border border-border-color rounded-md focus:border-accent focus:outline-none [color-scheme:dark]"
              aria-label={t('settings.controls.step')}
            />
          </div>
        )}
        {isConflicting && <span className="text-yellow-400 text-xs">⚠</span>}
        <div className="min-w-[13rem] flex justify-end items-center gap-1 shrink-0">
          <button
            aria-label={actionLabel}
            className={clsx(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-surface hover:text-text-primary',
              !recording && isAssigned && 'invisible group-hover/keybind-row:visible',
            )}
            onClick={() => {
              if (recording) onStartRecording('');
              else onSave(def.action, isAssigned ? [] : defaultCombo);
            }}
            data-tooltip={actionLabel}
            type="button"
          >
            {recording ? <X size={14} /> : isAssigned ? <Trash2 size={14} /> : <RotateCcw size={14} />}
          </button>
          <button onClick={() => onStartRecording(def.action)} className="flex items-center gap-1 shrink-0">
          {recording ? (
            <Text
              as="kbd"
              variant={TextVariants.small}
              color={TextColors.accent}
              weight={TextWeights.semibold}
              className="px-2 py-1 font-sans bg-bg-primary border border-accent rounded-md animate-pulse"
            >
              {t('settings.controls.pressKey')}
            </Text>
          ) : (
            <Text
              as="kbd"
              variant={TextVariants.small}
              color={TextColors.primary}
              weight={TextWeights.semibold}
              className={`px-2 py-1 font-sans bg-bg-primary border rounded-md cursor-pointer hover:border-accent transition-colors ${isConflicting ? 'border-yellow-400' : 'border-border-color'}`}
            >
              {isAssigned ? (
                formatCombo(displayCombo, osPlatform)
              ) : (
                <span className="text-text-secondary italic">{t('settings.controls.notAssigned')}</span>
              )}
            </Text>
          )}
          </button>
        </div>
      </div>
    </div>
  );
};

interface AiProviderSwitchProps {
  selectedProvider: string;
  onProviderChange: (provider: string) => void;
}

export const AiProviderSwitch = ({ selectedProvider, onProviderChange }: AiProviderSwitchProps) => {
  const { t } = useTranslation();

  // ponytail: cloud stays hidden in the fork (no cloud sign-in wired); add it back with the Cloud decision.
  const aiProviders = useMemo(
    () => [
      { id: 'cpu', label: t('settings.processing.ai.providers.cpu'), icon: Cpu },
      { id: 'ai-connector', label: t('settings.processing.ai.providers.aiConnector'), icon: Server },
      { id: 'ai-free', label: t('settings.processing.ai.providers.aiFree'), icon: Unplug },
    ],
    [t],
  );

  return (
    <SegmentedControl variant="outlined" options={aiProviders} value={selectedProvider} onChange={onProviderChange} />
  );
};

export const CloudDashboard = () => {
  const { user } = useUser();
  const { getToken } = useAuth();
  const { signOut } = useClerk();
  const [usage, setUsage] = useState<{ requests: number; limit: number; month: string } | null>(null);
  const { t } = useTranslation();

  useEffect(() => {
    const fetchUsage = async () => {
      try {
        const token = await getToken();
        if (!token) return;
        const res = await fetch('https://getrapidraw.com/api/usage', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          setUsage(await res.json());
        }
      } catch (e) {
        console.error('Failed to fetch cloud usage', e);
      }
    };
    fetchUsage();
  }, [getToken]);

  const isPro = user?.publicMetadata?.plan === 'pro';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between border-b border-border-color pb-4">
        <div className="flex items-center gap-3">
          <div>
            <Text variant={TextVariants.heading}>{user?.fullName || user?.primaryEmailAddress?.emailAddress}</Text>
            <Text variant={TextVariants.small} color={isPro ? TextColors.success : TextColors.error}>
              {isPro
                ? t('settings.processing.ai.cloud.signedIn.active')
                : t('settings.processing.ai.cloud.signedIn.inactive')}
            </Text>
          </div>
        </div>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            className="bg-transparent text-text-secondary hover:text-text-primary hover:bg-surface border-none shadow-none"
            onClick={() => open('https://www.getrapidraw.com/dashboard')}
          >
            {t('settings.processing.ai.cloud.signedIn.manage')} <ExternalLinkIcon size={14} className="ml-1" />
          </Button>
          <Button
            variant="ghost"
            onClick={async () => {
              await signOut();
            }}
          >
            {t('settings.processing.ai.cloud.signedIn.logout')}
          </Button>
        </div>
      </div>

      {isPro ? (
        <div className="bg-surface p-4 rounded-md">
          <div className="flex justify-between items-center mb-2">
            <Text variant={TextVariants.label}>{t('settings.processing.ai.cloud.signedIn.usage')}</Text>
            <Text variant={TextVariants.small}>
              {t('settings.processing.ai.cloud.signedIn.usageStats', {
                requests: usage?.requests ?? 0,
                limit: usage?.limit ?? 500,
              })}
            </Text>
          </div>
          <div className="w-full bg-bg-primary rounded-full h-2">
            <div
              className="bg-accent h-2 rounded-full transition-all duration-500"
              style={{ width: `${Math.min(100, ((usage?.requests ?? 0) / (usage?.limit ?? 500)) * 100)}%` }}
            />
          </div>
        </div>
      ) : (
        <div className="bg-red-900/10 border border-red-500/50 p-4 rounded-md text-center">
          <Text className="mb-3">{t('settings.processing.ai.cloud.signedOut.upgradeDesc')}</Text>
          <Button onClick={() => open('https://www.getrapidraw.com/cloud')}>
            {t('settings.processing.ai.cloud.signedOut.upgradeBtn')}
          </Button>
        </div>
      )}
    </div>
  );
};

interface CanvasInputModeSwitchProps {
  mode: 'mouse' | 'trackpad';
  onModeChange: (mode: 'mouse' | 'trackpad') => void;
}

export const CanvasInputModeSwitch = ({ mode, onModeChange }: CanvasInputModeSwitchProps) => {
  const { t } = useTranslation();

  const canvasInputModes = useMemo(
    () => [
      { id: 'mouse' as const, label: t('settings.controls.modes.mouse'), icon: Mouse },
      { id: 'trackpad' as const, label: t('settings.controls.modes.trackpad'), icon: Touchpad },
    ],
    [t],
  );

  return <SegmentedControl variant="outlined" options={canvasInputModes} value={mode} onChange={onModeChange} />;
};

interface PreviewModeSwitchProps {
  mode: 'static' | 'dynamic';
  onModeChange: (mode: 'static' | 'dynamic') => void;
}

export const PreviewModeSwitch = ({ mode, onModeChange }: PreviewModeSwitchProps) => {
  const { t } = useTranslation();

  const previewModes = useMemo(
    () => [
      {
        id: 'static' as const,
        label: t('settings.processing.modes.static'),
        icon: ImageIcon,
        tooltip: t('settings.processing.staticDesc'),
      },
      {
        id: 'dynamic' as const,
        label: t('settings.processing.modes.dynamic'),
        icon: Scaling,
        tooltip: t('settings.processing.dynamicDesc'),
      },
    ],
    [t],
  );

  return <SegmentedControl variant="outlined" options={previewModes} value={mode} onChange={onModeChange} />;
};
