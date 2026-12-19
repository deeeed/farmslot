import React, { useMemo } from 'react';

import { listAllQuickAskPresets } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { useQuickAsksStore } from '../../../store/quick-asks';
import { SettingsActionRow, SettingsRowGroup } from '../SettingsRowGroup';
import { SettingsSheetModal } from '../SettingsSheetModal';

import { QuickAsksSettingsSheetBody } from './QuickAsksSettingsSheetBody';

export interface QuickAsksSettingsSectionProps {
  sheetOpen: boolean;
  onOpenSheet: () => void;
  onCloseSheet: () => void;
}

export function QuickAsksSettingsSection({
  sheetOpen,
  onOpenSheet,
  onCloseSheet,
}: QuickAsksSettingsSectionProps) {
  const config = useQuickAsksStore((s) => s.config);
  const storageError = useQuickAsksStore((s) => s.storageError ?? s.syncError);

  const summary = useMemo(() => {
    const all = listAllQuickAskPresets(config);
    const activeCount = all.filter((item) => !item.hidden).length;
    const customCount = config.customPresets.length;
    return customCount > 0
      ? `${activeCount} active · ${customCount} custom`
      : `${activeCount} active`;
  }, [config]);

  return (
    <>
      <SettingsRowGroup
        title="Quick Asks"
        anchor="quick-asks"
        footer={
          storageError ??
          'Customize one-tap contextual prompts across Co-Pilot, Farmslot Chat, and Terminal Workers.'
        }
      >
        <SettingsActionRow
          testID="settings-row-quick-asks"
          icon="sparkles-outline"
          iconColor={colors.accent}
          title="Quick Asks"
          subtitle="Toggle built-ins, edit prompts, or add custom asks"
          value={summary}
          onPress={onOpenSheet}
          isLast
        />
      </SettingsRowGroup>

      <SettingsSheetModal
        visible={sheetOpen}
        testID="settings-sheet-quick-asks"
        title="Quick Asks"
        subtitle={summary}
        onClose={onCloseSheet}
      >
        <QuickAsksSettingsSheetBody />
      </SettingsSheetModal>
    </>
  );
}
