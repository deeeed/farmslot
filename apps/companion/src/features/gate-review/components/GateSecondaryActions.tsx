import { type ReactNode, useState } from 'react';
import { Pressable, Text, useColorScheme, View } from 'react-native';

import type { PublicationGateAction, PublicationGateView } from '@farmslot/review-dispatch';
import { publicationGateColors } from '@farmslot/theme';

import { gateActionStyles as styles } from '../styles/gate-actions.styles';

/** The gate's less common actions: in the dock when there is one, else behind "More actions". */
export function GateSecondaryActions({
  view,
  attesting,
  onAttest,
  renderAction,
  adopt,
}: {
  view: Pick<PublicationGateView, 'attestation' | 'secondaryActions'>;
  attesting: boolean;
  onAttest: () => void;
  renderAction: (action: PublicationGateAction) => ReactNode;
  adopt: ReactNode;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  const [expanded, setExpanded] = useState(false);
  const actions = view.secondaryActions.map((action) => renderAction(action));
  if (!view.attestation && actions.length <= 1)
    return (
      <>
        {actions}
        {adopt}
      </>
    );
  return (
    <>
      <Pressable
        style={styles.button}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        testID="companion-gate-review-more-actions"
        onPress={() => setExpanded(!expanded)}
      >
        <Text style={{ color: palette.secondary }}>More actions</Text>
      </Pressable>
      {expanded ? (
        <View style={styles.section}>
          {view.attestation && !attesting ? (
            <Pressable
              accessibilityRole="button"
              accessibilityHint={view.attestation.description}
              style={styles.button}
              onPress={onAttest}
            >
              <Text style={{ color: palette.text }}>Attest and publish PR</Text>
            </Pressable>
          ) : null}
          {actions}
          {adopt}
        </View>
      ) : null}
    </>
  );
}
