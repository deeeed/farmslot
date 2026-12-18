import { Ionicons } from '@expo/vector-icons';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type {
  CompanionOpsDockDecisionItem,
  CompanionOpsDockRunItem,
} from '../../lib/copilot-ops-dock';
import { baseStyles, colors, spacing } from '../../lib/theme';
import { NativeConversation } from '../native-conversation/NativeConversation';

import {
  CopilotAlwaysOnControls,
  CopilotStatusPillBadge,
} from './components/CopilotAlwaysOnControls';
import { CopilotOpsDock } from './components/CopilotOpsDock';
import { CopilotPersonaEditor } from './components/CopilotPersonaEditor';
import { copilotStyles as styles } from './styles/copilot.styles';
import {
  copilotStatusLine,
  type CopilotTerminalNotice,
  copilotTerminalNotice,
} from './copilot-status';
import type { useCopilotController } from './use-copilot-controller';

function CopilotTerminalBanner({ notice }: { notice: CopilotTerminalNotice }) {
  const isError = notice.tone === 'error';
  const isWarn = notice.tone === 'warn';
  return (
    <View
      testID="companion-copilot-terminal-banner"
      accessibilityRole="alert"
      style={[
        styles.terminalBanner,
        isError
          ? styles.terminalBannerError
          : isWarn
            ? styles.terminalBannerWarn
            : styles.terminalBannerMuted,
      ]}
    >
      <Ionicons
        name={
          isError
            ? 'alert-circle-outline'
            : isWarn
              ? 'warning-outline'
              : 'information-circle-outline'
        }
        size={16}
        color={isError ? colors.statusFail : isWarn ? colors.statusWarn : colors.textSecondary}
        style={styles.terminalBannerIcon}
      />
      <View style={styles.terminalBannerBody}>
        <Text
          testID="companion-copilot-terminal-title"
          style={[
            styles.terminalBannerTitle,
            isError
              ? styles.terminalBannerTitleError
              : isWarn
                ? styles.terminalBannerTitleWarn
                : styles.terminalBannerTitleMuted,
          ]}
        >
          {notice.title}
        </Text>
        <ScrollView style={styles.terminalBannerScroll} nestedScrollEnabled>
          <Text testID="companion-copilot-terminal-reason" style={styles.terminalBannerReason}>
            {notice.reason}
          </Text>
        </ScrollView>
      </View>
    </View>
  );
}

function CopilotChatButton({ disabled, onPress }: { disabled: boolean; onPress: () => void }) {
  return (
    <Pressable
      testID="companion-copilot-native"
      accessibilityRole="button"
      disabled={disabled}
      style={[styles.button, disabled && styles.buttonDisabled]}
      onPress={onPress}
    >
      <Ionicons name="chatbubble-outline" size={15} color={colors.bgBase} />
      <Text style={styles.buttonText}>Chat</Text>
    </Pressable>
  );
}

type CopilotController = ReturnType<typeof useCopilotController>;

/** Always-On controls plus the persona editor, shown while the settings panel is open. */
function CopilotControlsPanel({
  vm,
  actions,
}: {
  vm: CopilotController['viewModel'];
  actions: CopilotController['actions'];
}) {
  return (
    <>
      <CopilotAlwaysOnControls
        embedded
        state={vm.alwaysOn}
        disabled={!vm.canConfigure}
        saving={vm.saving}
        error={vm.configError}
        onToggleAutostart={actions.setAutostart}
        onApplyLocalSparksPreset={actions.applyLocalSparksPreset}
        onSelectSafetyTier={actions.setSafetyTier}
        onSelectUnavailablePolicy={actions.setUnavailablePolicy}
      />
      <CopilotPersonaEditor
        key={`${vm.runtime?.displayName ?? ''}|${vm.runtime?.pinnedSkills?.join(' ') ?? ''}`}
        runtime={vm.runtime}
        disabled={!vm.canConfigure}
        saving={vm.saving}
        onSave={actions.savePersona}
      />
    </>
  );
}

export function CopilotScreen({
  viewModel: vm,
  actions,
  draft,
  openNative,
  openDecision,
  openRun,
}: ReturnType<typeof useCopilotController> & {
  draft?: string;
  openNative: () => void;
  openDecision?: (decision: CompanionOpsDockDecisionItem) => void;
  openRun?: (run: CompanionOpsDockRunItem) => void;
}) {
  const insets = useSafeAreaInsets();
  const native = vm.runtime?.nativeSession;
  const terminalNotice = copilotTerminalNotice(vm.runtime);
  const effectiveDraft = vm.draftRequest?.text || draft;
  if (native)
    return (
      <View testID="companion-screen-copilot" style={baseStyles.container}>
        <View style={styles.embeddedBar}>
          {vm.statusPill ? <CopilotStatusPillBadge pill={vm.statusPill} embedded /> : <View />}
          <Pressable
            testID="companion-copilot-toggle-controls"
            accessibilityRole="button"
            style={[styles.embeddedToggle, vm.controlsOpen && styles.embeddedToggleActive]}
            onPress={actions.toggleControls}
          >
            <Ionicons
              name="options-outline"
              size={14}
              color={vm.controlsOpen ? colors.accent : colors.textSecondary}
            />
            <Text
              style={[
                styles.embeddedToggleText,
                vm.controlsOpen && styles.embeddedToggleTextActive,
              ]}
            >
              {vm.alwaysOn.autostart ? 'Always-On' : 'Orchestrator'}
            </Text>
          </Pressable>
        </View>
        {terminalNotice ? <CopilotTerminalBanner notice={terminalNotice} /> : null}
        {vm.opsDock && !vm.opsDock.isEmpty ? (
          <CopilotOpsDock
            embedded
            dock={vm.opsDock}
            expanded={vm.opsDockOpen}
            onToggle={actions.toggleOpsDock}
            onOpenDecision={(decision) => openDecision?.(decision)}
            onAskDecision={actions.askAboutDecision}
            onOpenRun={(run) => openRun?.(run)}
            onAskRun={actions.askAboutRun}
          />
        ) : null}
        {vm.controlsOpen ? <CopilotControlsPanel vm={vm} actions={actions} /> : null}
        <NativeConversation
          embedded
          hideWatchToggle
          quickAskContext="copilot"
          params={{
            sessionId: native.sessionId,
            executionNodeId: native.executionNodeId,
            consumeSharedIntake: true,
            ...(draft ? { draft } : {}),
            ...(vm.draftRequest ? { draftRequest: vm.draftRequest } : {}),
          }}
        />
      </View>
    );
  return (
    <ScrollView
      testID="companion-screen-copilot"
      style={baseStyles.container}
      contentContainerStyle={[
        styles.scrollContent,
        { paddingTop: insets.top + spacing.xl, paddingBottom: insets.bottom + spacing.xxl },
      ]}
    >
      <View style={styles.icon}>
        <Ionicons name="terminal-outline" size={28} color={colors.accent} />
      </View>
      <Text style={styles.title}>Operator Co-Pilot</Text>
      <Text style={styles.status}>{copilotStatusLine(vm.runtime, vm.connected, vm.loading)}</Text>
      {vm.statusPill ? <CopilotStatusPillBadge pill={vm.statusPill} /> : null}
      <Text style={styles.hint}>
        Start the configured Co-Pilot in Command Center, then follow its Farmslot Chat conversation
        here. Existing terminals remain on the Sessions page.
      </Text>
      {vm.opsDock && !vm.opsDock.isEmpty ? (
        <CopilotOpsDock
          embedded={false}
          dock={vm.opsDock}
          expanded={vm.opsDockOpen}
          onToggle={actions.toggleOpsDock}
          onOpenDecision={(decision) => openDecision?.(decision)}
          onAskDecision={actions.askAboutDecision}
          onOpenRun={(run) => openRun?.(run)}
          onAskRun={actions.askAboutRun}
        />
      ) : null}
      {vm.runtime ? (
        <CopilotAlwaysOnControls
          state={vm.alwaysOn}
          disabled={!vm.canConfigure}
          saving={vm.saving}
          error={vm.configError}
          onToggleAutostart={actions.setAutostart}
          onApplyLocalSparksPreset={actions.applyLocalSparksPreset}
          onSelectSafetyTier={actions.setSafetyTier}
          onSelectUnavailablePolicy={actions.setUnavailablePolicy}
        />
      ) : null}
      {effectiveDraft ? (
        <View style={styles.pendingDraft}>
          <Text style={styles.pendingDraftLabel}>Pending instruction</Text>
          <Text style={styles.pendingDraftText}>{effectiveDraft}</Text>
        </View>
      ) : null}
      {vm.pendingShareSummary ? (
        <View testID="companion-copilot-pending-share" style={styles.pendingDraft}>
          <Text style={styles.pendingDraftLabel}>Pending share</Text>
          <Text style={styles.pendingDraftText}>{vm.pendingShareSummary}</Text>
          <Pressable
            testID="companion-copilot-dismiss-share"
            accessibilityRole="button"
            onPress={actions.dismissPendingShares}
          >
            <Text style={styles.pendingDraftLabel}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}
      {vm.saved ? (
        <Text style={styles.hint}>
          Saved{vm.observedAt ? ` · ${new Date(vm.observedAt).toLocaleString()}` : ''}
        </Text>
      ) : null}
      {vm.error ? <Text style={styles.error}>{vm.error}</Text> : null}
      {vm.runtime?.terminalReason ? (
        <Text style={styles.hint}>{vm.runtime.terminalReason}</Text>
      ) : null}
      <CopilotChatButton disabled={!vm.connected} onPress={openNative} />
      {vm.error ? (
        <Pressable
          testID="companion-copilot-retry"
          accessibilityRole="button"
          disabled={vm.loading || !vm.connected}
          style={[styles.button, (vm.loading || !vm.connected) && styles.buttonDisabled]}
          onPress={() => void actions.refresh()}
        >
          <Text style={styles.buttonText}>{vm.loading ? 'Checking…' : 'Retry status'}</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}
