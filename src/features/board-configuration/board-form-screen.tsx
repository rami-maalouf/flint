import { Stack, useNavigation } from 'expo-router';
import { usePreventRemove } from 'expo-router/react-navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Keyboard, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native';

import { AppText } from '@/components/foundation/app-text';
import { Icon } from '@/components/foundation/icon';
import { archiveBoard, createBoard, deleteBoard, updateBoard } from '@/core/domain/commands';
import { createBoardWithReminders } from '@/core/domain/create-board-with-reminders';
import { boardPalette } from '@/core/domain/entities';
import type { BoardId } from '@/core/domain/ids';
import { setReminderEnabled } from '@/core/domain/reminder-commands';
import type { DomainError } from '@/core/domain/result';
import { getBoard, getBoardDependentCounts, listBoardReminders } from '@/core/domain/queries';
import { minimumTouchTarget } from '@/foundation/accessibility';
import { radius, radiusCurve, semanticColor, spacing } from '@/theme';

import { BoardSymbol, deriveBoardColors } from '../boards';
import { readableOn } from '../boards/board-colors';
import { HueSwatch } from './hue-swatch';
import { formatMinuteOfDay, weekdaySummary } from '../reminders';
import { InlineError, PrimaryButton, ProductPressable, useScheme } from '../ui';
import { useProduct, useProductQuery } from '../product-store';
import { useProductRouter } from '../sample/navigation';
import { useProductActivity } from '../product-store/use-product-activity';
import { getBoardIcon } from '../boards/board-icon-catalog';
import { BoardIconPicker } from './board-icon-picker';
import { BoardKindPicker } from './board-kind-picker';
import { CoinFields } from './coin-fields';
import { BoardAnchorFields } from '../anchors/board-anchor-fields';
import type { BoardDraft } from './draft-store';
import {
  draftFromBoard,
  draftStoreFor,
  newBoardDraft,
  newDraftOwner,
  useDraftState,
} from './draft-store';

function parseQuickAmount(text: string): number | null {
  const value = Number(text.replace(',', '.'));
  return Number.isFinite(value) ? value : null;
}

function draftToCommandFields(draft: BoardDraft) {
  return {
    kind: draft.kind,
    title: draft.title,
    symbol: draft.symbol,
    accentHex: draft.accentHex,
    usesTintedBackground: draft.usesTintedBackground,
    tracksAmount: draft.kind === 'count' && draft.tracksAmount,
    // with amounts off the fields are omitted entirely: stale hidden text
    // neither blocks the save nor overwrites the retained configuration
    ...(draft.kind === 'count' && draft.tracksAmount
      ? {
          amountUnit: draft.amountUnit.trim().length > 0 ? draft.amountUnit : null,
          quickAmount: parseQuickAmount(draft.quickAmountText) ?? -1,
        }
      : {}),
    tracksTime: draft.kind === 'count' && draft.tracksTime,
    startOfDayMinute: draft.startOfDayMinute,
    metricsEnabled: draft.metricsEnabled,
    anchor: draft.anchor,
    usualTimeMinute: draft.usualTimeMinute,
    requiredInStack: draft.requiredInStack,
    earnsCoins: draft.earnsCoins,
    coinCapPerDay: draft.coinCapPerDay,
  };
}

// the saved board's reminders list directly from the store; the row
// switch commits immediately like the platform settings apps do
function ExistingReminderRows({
  boardId,
  onError,
}: {
  boardId: BoardId;
  onError: (error: DomainError) => void;
}) {
  const router = useProductRouter();
  const { scope, invalidate, nextCommandId } = useProduct();
  const activity = useProductActivity(scope);
  const pending = useRef(new Set<string>());
  const reminders = useProductQuery((c) => listBoardReminders(c, boardId), [boardId]);
  if (reminders.status !== 'ready') {
    return null;
  }
  return (
    <>
      {reminders.value.map((reminder) => (
        <View
          key={reminder.id}
          style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}
        >
          <View style={{ flex: 1 }}>
            <ProductPressable
              onPress={() => router.push(`/boards/${boardId}/reminders/${reminder.id}`)}
              label={`Reminder ${formatMinuteOfDay(reminder.minuteOfDay)}, ${weekdaySummary(reminder.weekdaysMask)}`}
              stretch
              testID={`reminder-row-${reminder.id}`}
            >
            <View style={{ gap: spacing.xs }}>
              <AppText selectable={false}>{formatMinuteOfDay(reminder.minuteOfDay)}</AppText>
              <AppText variant="footnote" selectable={false}>
                {weekdaySummary(reminder.weekdaysMask)}
              </AppText>
            </View>
            </ProductPressable>
          </View>
          <Switch
            accessibilityLabel={`Reminder ${formatMinuteOfDay(reminder.minuteOfDay)} enabled`}
            value={reminder.enabled}
            onValueChange={(enabled) => {
              if (!activity.active || pending.current.has(reminder.id)) return;
              const input = { commandId: nextCommandId(), reminderId: reminder.id, enabled };
              pending.current.add(reminder.id);
              void scope.run(async ({ core: accepted, effects }) => {
                try {
                  if (effects.kind !== 'real') return;
                  const result = await setReminderEnabled({ ...accepted, scheduler: effects.reminders }, input);
                  if (result.ok) {
                    invalidate();
                    if (activity.active && enabled && !result.value.enabled) {
                      Alert.alert('Notifications are off', 'Allow notifications in Settings to turn this reminder on.');
                    }
                  } else if (activity.active) {
                    onError(result.error);
                  }
                } catch {
                  if (activity.active) onError({ code: 'database', message: 'The reminder could not be updated. Try again.', retryable: true });
                } finally {
                  pending.current.delete(reminder.id);
                }
              });
            }}
            testID={`reminder-toggle-${reminder.id}`}
          />
        </View>
      ))}
    </>
  );
}

function FormRow({ children }: { children: React.ReactNode }) {
  const scheme = useScheme();
  return (
    <View
      style={{
        backgroundColor: semanticColor('secondaryGroupedBackground', scheme),
        borderRadius: radius.lg,
        borderCurve: radiusCurve,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.md,
        gap: spacing.sm,
      }}
    >
      {children}
    </View>
  );
}

// a titled group in the inset grouped style: a small header above the card
// and an optional note below it
function FormSection({ title, footer, children, testID }: {
  title?: string;
  footer?: string;
  children: React.ReactNode;
  testID?: string;
}) {
  const scheme = useScheme();
  const secondary = semanticColor('secondaryLabel', scheme);
  return (
    <View style={{ gap: spacing.xs }} testID={testID}>
      {title ? (
        <AppText variant="footnote" accessibilityRole="header"
          style={{ color: secondary, textTransform: 'uppercase', letterSpacing: 0.4, paddingHorizontal: spacing.lg }}>
          {title}
        </AppText>
      ) : null}
      <FormRow>{children}</FormRow>
      {footer ? (
        <AppText variant="footnote" style={{ color: secondary, paddingHorizontal: spacing.lg }}>
          {footer}
        </AppText>
      ) : null}
    </View>
  );
}

// one swatch in the color row; the chosen one carries a ring and a check
function ColorSwatch({ color, selected, children }: { color?: string; selected: boolean; children?: React.ReactNode }) {
  const scheme = useScheme();
  return (
    <View
      style={{
        width: 40, height: 40, borderRadius: radius.capsule, borderCurve: radiusCurve,
        alignItems: 'center', justifyContent: 'center',
        borderWidth: 2, borderColor: selected ? semanticColor('label', scheme) : 'transparent',
      }}
    >
      <View
        style={{
          width: 32, height: 32, borderRadius: radius.capsule, borderCurve: radiusCurve, overflow: 'hidden',
          alignItems: 'center', justifyContent: 'center', backgroundColor: color,
          // a hairline keeps light swatches visible on a light card
          borderWidth: StyleSheet.hairlineWidth, borderColor: semanticColor('separator', scheme),
        }}
      >
        {children}
        {selected && color ? <Icon name="checkmark" size={14} color={readableOn(color)} /> : null}
      </View>
    </View>
  );
}

function ToggleRow({
  label,
  value,
  onValueChange,
  testID,
}: {
  label: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  testID?: string;
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
      <AppText style={{ flex: 1 }}>{label}</AppText>
      <Switch
        accessibilityLabel={label}
        value={value}
        onValueChange={onValueChange}
        testID={testID}
      />
    </View>
  );
}

type BoardAttempt =
  | { kind: 'create'; input: Parameters<typeof createBoardWithReminders>[1] }
  | { kind: 'update'; input: Parameters<typeof updateBoard>[1] }
  | { kind: 'archive'; input: Parameters<typeof archiveBoard>[1] }
  | { kind: 'delete'; input: Parameters<typeof deleteBoard>[1] };

// shared by create board and edit board; a null boardId means creation
export function BoardFormScreen({ boardId }: { boardId: BoardId | null }) {
  const router = useProductRouter();
  const navigation = useNavigation();
  const scheme = useScheme();
  const { core, scope, invalidate, nextCommandId } = useProduct();
  const activity = useProductActivity(scope);
  const existing = useProductQuery(
    (c) => (boardId ? getBoard(c, boardId) : Promise.resolve({ ok: true as const, value: null })),
    [boardId],
  );
  const draftStore = draftStoreFor(core);
  const draftState = useDraftState(core);
  const draft = draftState.draft;
  const [error, setError] = useState<DomainError | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState<BoardAttempt | null>(null);
  const [completed, setCompleted] = useState(false);
  const attemptRef = useRef<BoardAttempt | null>(null);
  const exitToBoardsRef = useRef(false);
  const busyRef = useRef(false);
  const completedRef = useRef(false);
  const [symbolPickerOpen, setSymbolPickerOpen] = useState(false);
  const [customColorOpen, setCustomColorOpen] = useState(false);
  // set before a deliberate exit (save, archive, delete, confirmed discard)
  // so the removal guard lets that navigation through
  const skipGuardRef = useRef(false);
  // identifies this sheet instance as the draft session owner; a fresh
  // token per mount, never reused by a successor sheet
  const [ownerId] = useState(newDraftOwner);
  const ownsDraft = useCallback(() => draftStore.owns(ownerId, boardId), [boardId, draftStore, ownerId]);
  const updateDraft = useCallback((patch: Partial<BoardDraft>) => {
    if (activity.active && navigation.isFocused() && ownsDraft() && !busyRef.current && !attemptRef.current && !completedRef.current) draftStore.update(ownerId, patch);
  }, [activity, draftStore, navigation, ownerId, ownsDraft]);

  // reserve this route's session before its asynchronous board read finishes.
  // query refreshes may seed this owner, but never reclaim a successor's draft.
  useEffect(() => {
    draftStore.begin(ownerId);
    return () => draftStore.end(ownerId);
  }, [boardId, draftStore, ownerId]);

  // seed the shared draft store when the sheet opens or reloads; '?? null'
  // keeps the stamp stable across the create query's loading-to-ready flip
  // so the fresh draft is not reseeded mid-typing
  const seedStamp =
    attempt || completed ? draft.expectedMutationStamp
      : existing.status === 'ready' ? (existing.value?.mutationStamp ?? null) : null;
  useEffect(() => {
    if (draftStore.getSnapshot().owner !== ownerId) return;
    // a receipt attempt/result keeps its owner and locked surface even if
    // a resumed query reports that the board is archived or unavailable.
    if (attemptRef.current || completedRef.current) return;
    if (boardId === null) {
      draftStore.start(newBoardDraft(), ownerId);
    } else if (existing.status === 'ready' && existing.value) {
      if (existing.value.archivedAt === null) {
        draftStore.start(draftFromBoard(existing.value), ownerId);
      } else {
        // an archived board never holds a draft session: its edit surface
        // is the lockout, and a live edit that archives mid-session must
        // release the session so options cannot expose it
        draftStore.end(ownerId);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reseed only when the loaded record identity changes
  }, [boardId, draftStore, ownerId, seedStamp]);

  const editing = boardId !== null;
  // the draft is trusted only when this sheet instance seeded it; anything
  // else means seeding has not landed yet or another sheet owned the store
  const draftMatches =
    draftState.active && draftState.owner === ownerId && draft.boardId === boardId;

  // a swipe-down or any other removal of a dirty sheet must confirm first
  usePreventRemove(scope.active && !completed && (saving || attempt !== null || (draftMatches && draft.dirty)), ({ data }) => {
    if (!activity.active || !navigation.isFocused() || !ownsDraft()) return;
    if (busyRef.current || attemptRef.current) return;
    if (skipGuardRef.current) {
      navigation.dispatch(data.action);
      return;
    }
    Alert.alert('Discard changes?', 'Your edits to this habit are not saved.', [
      { text: 'Keep editing', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: () => {
          if (!activity.active || !navigation.isFocused() || !ownsDraft() || busyRef.current || attemptRef.current) return;
          skipGuardRef.current = true;
          navigation.dispatch(data.action);
        },
      },
    ]);
  });

  const colors = deriveBoardColors(draft.accentHex, scheme);

  const finish = useCallback(() => {
    if (!activity.active || !navigation.isFocused() || !ownsDraft()) return;
    skipGuardRef.current = true;
    if (exitToBoardsRef.current) router.dismissTo('/');
    else router.back();
  }, [activity, navigation, ownsDraft, router]);

  const runAttempt = useCallback(async (current: BoardAttempt) => {
    if (!activity.active || !navigation.isFocused() || !ownsDraft() || busyRef.current || completedRef.current) return;
    busyRef.current = true;
    setSaving(true); setError(null); setConflict(false);
    attemptRef.current = current; setAttempt(current);
    exitToBoardsRef.current = current.kind === 'archive' || current.kind === 'delete';
    await scope.run(async ({ core: accepted, effects }) => {
      try {
        const result = current.kind === 'archive' ? await archiveBoard(accepted, current.input)
          : current.kind === 'delete' ? await deleteBoard(accepted, current.input)
          : current.kind === 'update' ? await updateBoard(accepted, current.input)
          : effects.kind === 'real' ? await createBoardWithReminders({ ...accepted, scheduler: effects.reminders }, current.input)
            : await createBoard(accepted, current.input);
        if (result.ok) {
          attemptRef.current = null; completedRef.current = true;
          // record the factual result before the operation join settles.
          if (!ownsDraft()) return;
          setAttempt(null); setCompleted(true); invalidate();
          if (!activity.active || !navigation.isFocused()) return;
          if (result.value && 'remindersDenied' in result.value && result.value.remindersDenied) {
            Alert.alert('Notifications are off', 'The reminder is saved but disabled. Allow notifications in Settings to turn it on.');
          }
          finish();
        } else if (ownsDraft()) {
          setError(result.error);
          if (!result.error.retryable) { attemptRef.current = null; setAttempt(null); }
          if (result.error.code === 'conflict') { setConflict(true); invalidate(); }
          if (result.error.code === 'archived') invalidate();
        }
      } catch {
        if (ownsDraft()) setError({ code: 'database', message: 'The saved result could not be confirmed. Retry to check it.', retryable: true });
      } finally {
        busyRef.current = false;
        if (ownsDraft()) setSaving(false);
      }
    });
  }, [activity, finish, invalidate, navigation, ownsDraft, scope]);

  const canEdit = useCallback(() => activity.active && navigation.isFocused() && ownsDraft()
    && !busyRef.current && !attemptRef.current && !completedRef.current, [activity, navigation, ownsDraft]);

  const save = useCallback(async () => {
    if (!activity.active || !navigation.isFocused() || !ownsDraft() || busyRef.current || completedRef.current) return;
    const currentDraft = draftStore.getSnapshot().draft;
    const fields = draftToCommandFields(currentDraft);
    const current: BoardAttempt = attemptRef.current ?? (editing
      ? { kind: 'update', input: { commandId: nextCommandId(), boardId: boardId as BoardId,
        expectedMutationStamp: currentDraft.expectedMutationStamp ?? '', ...fields } }
      : { kind: 'create', input: { commandId: nextCommandId(), ...fields,
        reminders: currentDraft.reminders.map(reminder => ({ ...reminder })) } });
    await runAttempt(current);
  }, [activity, boardId, draftStore, editing, navigation, nextCommandId, ownsDraft, runAttempt]);

  const confirmArchive = useCallback(() => {
    if (!editing || !boardId || !canEdit()) {
      return;
    }
    Alert.alert('Archive Habit', 'The habit moves to Archived Boards. Its data stays.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Archive',
        onPress: () => {
          if (!canEdit()) return;
          void runAttempt({ kind: 'archive', input: { commandId: nextCommandId(), boardId } });
        },
      },
    ]);
  }, [boardId, canEdit, editing, nextCommandId, runAttempt]);

  const confirmDelete = useCallback(async () => {
    if (!editing || !boardId || !canEdit()) {
      return;
    }
    let counts: Awaited<ReturnType<typeof getBoardDependentCounts>> | undefined;
    try {
      const dispatch = await scope.run(({ core: accepted }) => getBoardDependentCounts(accepted, boardId));
      if (dispatch.started) counts = dispatch.value;
    } catch { /* the confirmation can use its existing generic count summary */ }
    if (!canEdit()) return;
    const message = counts?.ok
      ? `This permanently deletes ${counts.value.checkIns} check-in${counts.value.checkIns === 1 ? '' : 's'}, ${counts.value.notes} note${counts.value.notes === 1 ? '' : 's'}, and ${counts.value.reminders} reminder${counts.value.reminders === 1 ? '' : 's'}.`
      : 'This permanently deletes the habit and everything it contains.';
    const anchoredBoards = counts?.ok ? counts.value.anchoredBoards : null;
    const anchorSummary = anchoredBoards === null
      ? 'Habits anchored to this board will lose that anchor. Those habits and their history remain.'
      : anchoredBoards === 0
        ? ''
        : `This also removes the anchor from ${anchoredBoards} habit${anchoredBoards === 1 ? '' : 's'}. ${anchoredBoards === 1 ? 'That habit and its history remain.' : 'Those habits and their history remain.'}`;
    Alert.alert('Delete Habit', [message, anchorSummary].filter(Boolean).join('\n\n'), [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete Habit',
        style: 'destructive',
        onPress: () => {
          if (!canEdit()) return;
          void runAttempt({ kind: 'delete', input: { commandId: nextCommandId(), boardId } });
        },
      },
    ]);
  }, [boardId, canEdit, editing, nextCommandId, runAttempt, scope]);

  if (attempt || completed) return <View style={{ flex: 1, padding: spacing.lg, gap: spacing.md }}>
    <Stack.Screen options={{ title: editing ? 'Edit Habit' : 'Create Habit', headerLeft: () => null, headerRight: () => null }} />
    <AppText>{completed ? 'Your habit change was saved.' : saving ? 'Saving habit...' : 'Retry to confirm this saved result before making more changes.'}</AppText>
    {error ? <InlineError message={error.message} testID="board-form-error" /> : null}
    {completed ? <PrimaryButton title="Done" onPress={finish} />
      : <PrimaryButton title="Retry" onPress={save} disabled={saving || !scope.active} testID="board-form-retry" />}
  </View>;

  if (editing && existing.status === 'error') {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: spacing.xl, gap: spacing.lg }}>
        <AppText variant="title2" accessibilityRole="header">
          This board is not available.
        </AppText>
        <PrimaryButton title="Back to Boards" onPress={() => router.dismissTo('/')} />
      </View>
    );
  }

  // an archived board is read-only everywhere: a direct link to its edit
  // sheet lands on the restore path instead of an editable form
  if (editing && existing.status === 'ready' && existing.value?.archivedAt != null) {
    return (
      <View
        style={{ flex: 1, justifyContent: 'center', padding: spacing.xl, gap: spacing.lg }}
        testID="edit-archived-board"
      >
        <AppText variant="title2" accessibilityRole="header">
          This board is archived.
        </AppText>
        <AppText>Restore it from its habit page to edit it.</AppText>
        <PrimaryButton title="Back to Boards" onPress={() => router.dismissTo('/')} />
      </View>
    );
  }

  if (!draftMatches) {
    return <View testID="board-form-loading" style={{ flex: 1 }} />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: semanticColor('groupedBackground', scheme) }}>
      <Stack.Screen
        options={{
          title: editing ? 'Edit Habit' : 'Create Habit',
          headerLeft: () => (
            <ProductPressable
              onPress={() => router.back()}
              label="Cancel"
              testID="board-form-cancel"
              style={{ paddingHorizontal: spacing.md }}
            >
              <AppText selectable={false}>Cancel</AppText>
            </ProductPressable>
          ),
          headerRight: () => (
            <ProductPressable onPress={save} label="Save habit" testID="board-form-save" style={{ paddingHorizontal: spacing.md }}>
              <AppText variant="headline" selectable={false}>
                Save
              </AppText>
            </ProductPressable>
          ),
        }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: spacing.xl * 2, gap: spacing.lg }}
        keyboardShouldPersistTaps="handled"
      >
        {conflict ? (
          <FormRow>
            <AppText testID="board-form-conflict">
              This board changed elsewhere. The latest values are shown - review your changes and
              save again.
            </AppText>
          </FormRow>
        ) : null}

        {/* the face of the habit: its icon tile in its color, its name and its kind */}
        <View style={{ alignItems: 'center', gap: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.xs }}>
          <ProductPressable
            onPress={() => {
              if (!canEdit()) return;
              Keyboard.dismiss();
              setSymbolPickerOpen(true);
            }}
            label={`Choose icon, ${getBoardIcon(draft.symbol)?.label ?? 'current icon'}`}
            hint="Opens the icon picker"
            testID="open-symbol-picker"
          >
            <View
              style={{
                width: 96, height: 96, borderRadius: 28, borderCurve: radiusCurve,
                alignItems: 'center', justifyContent: 'center',
                backgroundColor: colors.tintedCardBackground,
                borderWidth: 1, borderColor: colors.cardBorder,
              }}
            >
              <BoardSymbol symbol={draft.symbol} color={colors.accent} size={46} testID="board-symbol-preview" />
              <View
                style={{
                  position: 'absolute', right: -4, bottom: -4, width: 30, height: 30,
                  borderRadius: radius.capsule, alignItems: 'center', justifyContent: 'center',
                  backgroundColor: colors.accent,
                  borderWidth: 3, borderColor: semanticColor('groupedBackground', scheme),
                }}
              >
                <Icon name="pencil" size={13} color={colors.onAccent} />
              </View>
            </View>
          </ProductPressable>
          <TextInput
            accessibilityLabel="Habit name"
            placeholder="Habit name"
            placeholderTextColor={semanticColor('secondaryLabel', scheme) as string}
            value={draft.title}
            onChangeText={(title) => updateDraft({ title })}
            textAlign="center"
            returnKeyType="done"
            style={{
              alignSelf: 'stretch',
              minHeight: minimumTouchTarget,
              color: semanticColor('label', scheme) as string,
              fontSize: 28,
              fontWeight: '700',
            }}
            testID="board-title-input"
          />
          <AppText variant="footnote" style={{ color: semanticColor('secondaryLabel', scheme) }} testID="board-kind-preview">
            {draft.kind === 'daily' ? 'Daily habit' : 'Count habit'}
          </AppText>
        </View>

        <FormSection title="Color">
          {/* one row that scrolls sideways, so the swatches never wrap */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
            style={{ marginHorizontal: -spacing.lg }}
            contentContainerStyle={{ paddingHorizontal: spacing.lg - 4, gap: 2 }}>
            <ProductPressable
              onPress={() => { if (canEdit()) setCustomColorOpen((current) => !current); }}
              label="Custom color"
              selected={customColorOpen || !boardPalette.some((entry) => entry.hex === draft.accentHex.toUpperCase())}
              testID="custom-color"
            >
              <ColorSwatch selected={customColorOpen || !boardPalette.some((entry) => entry.hex === draft.accentHex.toUpperCase())}><HueSwatch size={32} /></ColorSwatch>
            </ProductPressable>
            {boardPalette.map((entry) => (
              <ProductPressable
                key={entry.name}
                onPress={() => updateDraft({ accentHex: entry.hex })}
                label={`Color ${entry.name}`}
                selected={draft.accentHex.toUpperCase() === entry.hex}
                testID={`color-${entry.name}`}
              >
                <ColorSwatch color={entry.hex} selected={draft.accentHex.toUpperCase() === entry.hex} />
              </ProductPressable>
            ))}
          </ScrollView>
          {customColorOpen ? (
            <TextInput
              accessibilityLabel="Custom color hex"
              placeholder="#RRGGBB"
              autoCapitalize="characters"
              placeholderTextColor={semanticColor('secondaryLabel', scheme) as string}
              value={draft.accentHex}
              onChangeText={(accentHex) => updateDraft({ accentHex })}
              style={{ minHeight: minimumTouchTarget, color: semanticColor('label', scheme) as string, fontVariant: ['tabular-nums'] }}
              testID="custom-color-input"
            />
          ) : null}
          <ToggleRow
            label="Tinted Background"
            value={draft.usesTintedBackground}
            onValueChange={(usesTintedBackground) => updateDraft({ usesTintedBackground })}
            testID="tinted-toggle"
          />
        </FormSection>

        <FormSection title="Tracking"
          footer={draft.kind === 'daily' ? 'Mark each day complete once.' : 'Record each check-in, with optional amounts and times.'}>
          <BoardKindPicker kind={draft.kind} onChange={(kind) => updateDraft({ kind })} />
        </FormSection>

        <FormSection title="Routine">
          <BoardAnchorFields draft={draft} onChange={updateDraft} disabled={saving} />
        </FormSection>

        <FormSection title="Rewards">
          <CoinFields draft={draft} onChange={updateDraft} disabled={saving} />
        </FormSection>

        {draft.kind === 'count' ? <FormSection title="Amounts">
          <ToggleRow
            label="Track Amounts"
            value={draft.tracksAmount}
            onValueChange={(tracksAmount) => updateDraft({ tracksAmount })}
            testID="amounts-toggle"
          />
          <AppText variant="footnote">
            Attach additional value to every check-in (time, distance, weight, arbitrary number).
            Color of each cell will then be based on the total value for the day.
          </AppText>
          {draft.tracksAmount ? (
            <View style={{ gap: spacing.sm }} testID="amount-config">
              <TextInput
                accessibilityLabel="Unit"
                placeholder="Unit (optional)"
                placeholderTextColor={semanticColor('secondaryLabel', scheme) as string}
                value={draft.amountUnit}
                onChangeText={(amountUnit) => updateDraft({ amountUnit })}
                style={{ minHeight: minimumTouchTarget, color: semanticColor('label', scheme) as string }}
                testID="unit-input"
              />
              <TextInput
                accessibilityLabel="Quick check-in amount"
                placeholder="Quick check-in amount"
                keyboardType="decimal-pad"
                placeholderTextColor={semanticColor('secondaryLabel', scheme) as string}
                value={draft.quickAmountText}
                onChangeText={(quickAmountText) => updateDraft({ quickAmountText })}
                style={{ minHeight: minimumTouchTarget, color: semanticColor('label', scheme) as string }}
                testID="quick-amount-input"
              />
            </View>
          ) : null}
        </FormSection> : null}

        <FormSection title="Reminders">
          {scope.kind === 'sample' ? <AppText variant="footnote">Reminders are unavailable in Sample mode.</AppText> : <>
          {editing && boardId ? (
            <ExistingReminderRows boardId={boardId} onError={setError} />
          ) : (
            draft.reminders.map((entry, index) => (
              <ProductPressable
                key={index}
                onPress={() => router.push(`/boards/draft/reminders/new?index=${index}`)}
                label={`Reminder ${formatMinuteOfDay(entry.minuteOfDay)}, ${weekdaySummary(entry.weekdaysMask)}`}
                stretch
                testID={`draft-reminder-${index}`}
              >
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <AppText selectable={false}>{formatMinuteOfDay(entry.minuteOfDay)}</AppText>
                  <AppText variant="footnote" selectable={false}>
                    {weekdaySummary(entry.weekdaysMask)}
                  </AppText>
                </View>
              </ProductPressable>
            ))
          )}
          <ProductPressable
            onPress={() =>
              router.push(
                editing && boardId ? `/boards/${boardId}/reminders/new` : '/boards/draft/reminders/new',
              )
            }
            label="Add reminder"
            stretch
            testID="add-reminder-row"
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: minimumTouchTarget }}>
              <Icon name="add" size={17} color={colors.accent} />
              <AppText selectable={false} style={{ color: colors.accent }}>Add Reminder</AppText>
            </View>
          </ProductPressable>
          </>}
        </FormSection>

        <FormSection>
          <ProductPressable
            onPress={() =>
              router.push(editing && boardId ? `/boards/${boardId}/options` : '/boards/draft/options')
            }
            label="Options"
            stretch
            testID="open-options"
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: minimumTouchTarget }}>
              <AppText selectable={false}>Options</AppText>
              <Icon name="chevronRight" size={14} color={semanticColor('secondaryLabel', scheme) as string} />
            </View>
          </ProductPressable>
        </FormSection>

        {error ? <InlineError message={error.message} testID="board-form-error" /> : null}

        {editing ? (
          <View style={{ gap: spacing.md, marginTop: spacing.lg }}>
            <PrimaryButton title="Archive Habit" onPress={confirmArchive} testID="archive-board" />
            <PrimaryButton title="Delete Habit" destructive onPress={confirmDelete} testID="form-delete-board" />
          </View>
        ) : null}
      </ScrollView>
      <BoardIconPicker
        isPresented={symbolPickerOpen}
        symbol={draft.symbol}
        accent={colors.accent}
        onSelect={(symbol) => {
          if (!canEdit()) return;
          updateDraft({ symbol });
          setSymbolPickerOpen(false);
        }}
        onDismiss={() => { if (canEdit()) setSymbolPickerOpen(false); }}
      />
    </View>
  );
}
