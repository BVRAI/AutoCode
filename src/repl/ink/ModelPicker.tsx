// Stage-2 picker overlay — opens after the user picks a provider in
// ProviderPicker. Shows only models for that provider, otherwise mirrors the
// look of stage 1 (teal border, faint hint line, ▸ marker, ← current tag).
//
// Esc here goes BACK to the provider stage (the bridge transitions
// overlay to {kind:'model-provider'}) rather than closing the whole flow,
// so the user can browse providers without losing the picker. Closing
// is one more Esc away.
//
// Live provider lists run to dozens of rows (OpenAI publishes ~50 chat
// models) and OpenRouter's public list to hundreds, so the list is a window
// of WINDOW rows around the selection with "… N more" markers, PgUp/PgDn
// jump a window at a time, and typing filters rows by id or label (Esc
// clears the filter before it leaves the stage).

import React, { useState, useMemo } from 'react';
import { Box, Text, useInput } from 'ink';
import { useTheme } from './theme.js';
import { isLocalProvider, resolveLocalBaseUrl } from '../../auth/AuthResolver.js';
import {
  DEFAULT_FREE_CODING_MODEL,
  FREE_TIER_PICKER_LABEL,
  findModel,
  getDefaultCodingModel,
  getKnownModels,
  isCloudModelPickerLocked,
  modelBadges,
  modelCatalogDetail,
  type ModelInfo,
} from '../../llm/models.js';

const WINDOW = 14;

/** Printable characters of an input chunk (Ink hands over whatever arrived in one read). */
function printablePart(chunk: string): string {
  let out = '';
  for (const ch of chunk) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) out += ch;
  }
  return out;
}

function fmt(n: number): string {
  return String(Number(n.toFixed(4)));
}

export interface ModelPickerProps {
  // The provider this picker is scoped to. Picked in stage 1.
  provider: string;
  // Highlight the row matching the currently-active model.
  currentProvider: string;
  currentModel: string;
  // The saved launch default, tagged "★ default" in the list.
  defaultProvider?: string;
  defaultModel?: string;
  // Enter picks for this session; Tab picks and saves it as the launch default.
  onPick: (m: ModelInfo, opts: { asDefault: boolean }) => void;
  onBack: () => void;    // Esc — pops back to ProviderPicker.
  onCancel: () => void;  // Reserved; not currently bound. Kept on the
                         // interface so a future "double-Esc to close"
                         // shortcut can wire to it without a contract change.
}

export function ModelPicker({
  provider,
  currentProvider,
  currentModel,
  defaultProvider,
  defaultModel,
  onPick,
  onBack,
}: ModelPickerProps): React.JSX.Element {
  const t = useTheme();
  const isLocal = isLocalProvider(provider);
  const cloudLocked = !isLocal && isCloudModelPickerLocked(provider);
  const freeDefault = getDefaultCodingModel() ?? DEFAULT_FREE_CODING_MODEL;

  const models = useMemo<ModelInfo[]>(() => {
    if (cloudLocked) {
      const existing = findModel(freeDefault.provider, freeDefault.id);
      return [
        {
          provider: freeDefault.provider,
          model: freeDefault.id,
          label: FREE_TIER_PICKER_LABEL,
          notes: `${freeDefault.provider}/${freeDefault.id} · locked on Free tier (BYOK & local unlocked)`,
          inputPerM: existing?.inputPerM ?? 0,
          outputPerM: existing?.outputPerM ?? 0,
          priceUnknown: !existing,
          contextWindow: existing?.contextWindow,
          supportsThinking: existing?.supportsThinking,
          vision: existing?.vision,
        },
      ];
    }
    if (isLocal) {
      const base = resolveLocalBaseUrl(provider);
      const presets = ['qwen2.5-coder:32b', 'llama3.3:70b', 'deepseek-coder-v2:latest'];
      if (isLocalProvider(currentProvider) && currentModel && !presets.includes(currentModel)) {
        presets.unshift(currentModel);
      }
      return presets.map((id) => ({
        provider: 'local',
        model: id,
        label: id,
        notes: `local endpoint (${base})`,
        inputPerM: 0,
        outputPerM: 0,
        priceUnknown: true,
      }));
    }
    return getKnownModels().filter((m) => m.provider.toLowerCase() === provider.toLowerCase());
  }, [provider, cloudLocked, isLocal, freeDefault.provider, freeDefault.id, currentProvider, currentModel]);
  const detail = useMemo(
    () =>
      cloudLocked
        ? `${FREE_TIER_PICKER_LABEL} · locked to ${freeDefault.provider}/${freeDefault.id} · use /keys for BYOK or /model local <model>`
        : isLocal
          ? `Local OpenAI-compatible endpoint (${resolveLocalBaseUrl(provider)}) · type any model name and press Enter`
          : modelCatalogDetail(),
    [cloudLocked, isLocal, provider, freeDefault.provider, freeDefault.id],
  );

  const [query, setQuery] = useState('');
  const visibleModels = useMemo<ModelInfo[]>(() => {
    if (cloudLocked) return models;
    const q = query.trim();
    if (q.length === 0) return models;
    const lower = q.toLowerCase();
    const filtered = models.filter((m) => `${m.model} ${m.label}`.toLowerCase().includes(lower));
    if (isLocal && !filtered.some((m) => m.model.toLowerCase() === lower)) {
      filtered.unshift({
        provider: 'local',
        model: q,
        label: q,
        notes: `custom local model (${resolveLocalBaseUrl(provider)})`,
        inputPerM: 0,
        outputPerM: 0,
        priceUnknown: true,
      });
    }
    return filtered;
  }, [models, query, cloudLocked, isLocal, provider]);

  // "grok-4.6" is not the "grok-4" row: a row matches the active model when
  // the ids are equal or the active id continues past the row's id at a
  // family boundary (a date-suffixed catalog id such as claude-opus-4-7-20251001).
  const matchesCurrent = (m: ModelInfo): boolean =>
    m.provider === currentProvider && (currentModel === m.model || currentModel.startsWith(`${m.model}-`));

  // Pre-select the active model if it matches one in this provider's list;
  // else the first row.
  const initialIdx = useMemo(() => {
    for (let i = 0; i < models.length; i++) {
      if (matchesCurrent(models[i]!)) return i;
    }
    return 0;
  }, [models, currentProvider, currentModel]);

  const [selectedIdx, setSelectedIdx] = useState<number>(initialIdx);
  const count = Math.max(1, visibleModels.length);

  useInput((input, key) => {
    if (key.escape) {
      if (query.length > 0 && !cloudLocked) {
        setQuery('');
        setSelectedIdx(0);
      } else {
        onBack();
      }
      return;
    }
    if (key.return) {
      const m = visibleModels[selectedIdx];
      if (m) onPick(m, { asDefault: false });
      return;
    }
    if (key.tab) {
      const m = visibleModels[selectedIdx];
      if (m) onPick(m, { asDefault: true });
      return;
    }
    if (cloudLocked) return;
    if (key.upArrow) {
      setSelectedIdx((i) => (i - 1 + count) % count);
      return;
    }
    if (key.downArrow) {
      setSelectedIdx((i) => (i + 1) % count);
      return;
    }
    if (key.pageUp) {
      setSelectedIdx((i) => Math.max(0, i - WINDOW));
      return;
    }
    if (key.pageDown) {
      setSelectedIdx((i) => Math.min(count - 1, i + WINDOW));
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      setSelectedIdx(0);
      return;
    }
    if (key.ctrl || key.meta || key.tab) return;
    const printable = printablePart(input);
    if (printable.length > 0) {
      setQuery((q) => q + printable);
      setSelectedIdx(0);
    }
  });

  // Window of rows around the selection.
  const start = visibleModels.length <= WINDOW ? 0 : Math.min(Math.max(0, selectedIdx - Math.floor(WINDOW / 2)), visibleModels.length - WINDOW);
  const visible = visibleModels.slice(start, start + WINDOW);
  const above = start;
  const below = Math.max(0, visibleModels.length - (start + visible.length));
  const countText = query.length > 0 ? `${visibleModels.length} of ${models.length}` : `${models.length}`;

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={t.teal}
      paddingX={1}
      paddingY={0}
      marginX={2}
    >
      <Box>
        <Box flexShrink={0}>
          <Text color={t.teal} bold>
            {cloudLocked ? FREE_TIER_PICKER_LABEL : `${provider.toUpperCase()} models`}
          </Text>
        </Box>
        <Text color={t.inkFaint} wrap="truncate-end">
          {cloudLocked
            ? '  locked on Free tier · enter confirm · esc back'
            : `  ${countText} · type to filter · ↑↓ pick · enter use now · tab set as default · esc back`}
        </Text>
      </Box>
      <Text color={t.inkFaint} wrap="truncate-end">
        {query.length > 0 && !cloudLocked ? `${detail} · filter: ${query}` : detail}
      </Text>
      {visibleModels.length === 0 ? (
        <Box marginTop={1}>
          <Text color={t.inkFaint}>
            {query.length > 0 ? `(no ${provider} model matches "${query}")` : `(no models available for ${provider})`}
          </Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {above > 0 && <Text color={t.inkFaint}>  … {above} more above</Text>}
          {visible.map((m, offset) => {
            const i = start + offset;
            const selected = i === selectedIdx;
            const isCurrent = matchesCurrent(m);
            const isDefault = m.provider === defaultProvider && m.model === defaultModel;
            const marker = selected ? '▸' : ' ';
            const labelColor = selected ? t.teal : isCurrent ? t.add : t.ink;
            const price = m.priceUnknown ? 'price unknown' : `$${fmt(m.inputPerM)}/M in · $${fmt(m.outputPerM)}/M out`;
            const badges = modelBadges(m);
            return (
              <Box key={`m-${m.provider}-${m.model}`}>
                <Text color={selected ? t.teal : t.inkFaint}>{marker} </Text>
                <Box width={32} flexShrink={0} marginRight={1}>
                  <Text color={labelColor} bold={selected} wrap="truncate-end">
                    {m.label}
                  </Text>
                  {isCurrent && <Text color={t.add}>  ← current</Text>}
                  {isDefault && !isCurrent && <Text color={t.warn}>  ★ default</Text>}
                </Box>
                <Box flexShrink={0}>
                  <Text color={t.inkDim}>{price}</Text>
                </Box>
                {badges.length > 0 && <Text color={t.inkDim} wrap="truncate-end">  · {badges.join(' · ')}</Text>}
                {isDefault && isCurrent && <Text color={t.warn}>  · ★ default</Text>}
                {m.notes && <Text color={t.inkFaint} wrap="truncate-end">  · {m.notes}</Text>}
              </Box>
            );
          })}
          {below > 0 && <Text color={t.inkFaint}>  … {below} more below</Text>}
        </Box>
      )}
    </Box>
  );
}
