import React from 'react';
import { Text } from 'react-native';

import { evalFamilyIdentityView, type FamilyObservabilitySnapshot } from '@farmslot/protocol';

import { baseStyles } from '../../../lib/theme';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

/** The family's work item and summary; a family of eval trials leads with its source title. */
export function FamilyHeading({
  snapshot,
}: {
  snapshot: Pick<FamilyObservabilitySnapshot, 'familyRootTicketOrPr' | 'runs' | 'summary'>;
}) {
  const source = evalFamilyIdentityView(snapshot.runs);
  return (
    <>
      <Text style={styles.title}>{source?.title ?? snapshot.familyRootTicketOrPr}</Text>
      <Text style={baseStyles.textSecondary}>
        {source ? snapshot.familyRootTicketOrPr : snapshot.summary}
      </Text>
    </>
  );
}
