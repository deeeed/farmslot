import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  FLEET_HEALTH_SEVERITY_LABELS,
  type FleetHealthFact,
  fleetNodeFacts,
  type FleetNodeHealth,
  fleetNodeStateLabel,
} from '@farmslot/protocol';

import { useCopyText } from '../native-conversation/use-copy-text';

import { fleetHealthStyles as styles } from './fleet-health.styles';
import { SEVERITY_COLORS, STATUS_COLORS } from './fleet-health-colors';

export function FactRow({ fact }: { fact: FleetHealthFact }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factLabel}>
        <Text style={{ color: STATUS_COLORS[fact.status] }}>{fact.status}</Text> {fact.label}
      </Text>
      <Text style={styles.muted}>{fact.detail}</Text>
      {fact.hint ? <Text style={styles.muted}>{fact.hint}</Text> : null}
    </View>
  );
}

function UpdateCommand({ machine, command }: { machine: string; command: string }) {
  const { copied, copy } = useCopyText(machine, command);
  return (
    <View style={styles.fact}>
      <Text style={styles.command} selectable>
        {command}
      </Text>
      <Pressable
        testID={`fleet-health-copy-${machine}`}
        accessibilityRole="button"
        style={styles.button}
        onPress={() => void copy()}
      >
        <Text style={styles.buttonText}>{copied ? 'Copied' : 'Copy update command'}</Text>
      </Pressable>
      {copied === false ? (
        <Text accessibilityRole="alert" style={styles.error}>
          Could not copy the command. Select it above instead.
        </Text>
      ) : null}
    </View>
  );
}

export function FleetHealthNodeCard({
  node,
  open,
  canCheck,
  onToggle,
  onRecheck,
}: {
  node: FleetNodeHealth;
  open: boolean;
  canCheck: boolean;
  onToggle: () => void;
  onRecheck: () => void;
}) {
  const { machine, severity, reasons } = node;
  const { updateCommand } = node.build;
  return (
    <View
      testID={`fleet-health-node-${machine}`}
      style={[styles.card, { borderLeftColor: SEVERITY_COLORS[severity] }]}
    >
      <Pressable
        testID={`fleet-health-toggle-${machine}`}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={styles.cardHeader}
        onPress={onToggle}
      >
        <View style={styles.titleRow}>
          <Text style={styles.title}>
            {open ? '▾' : '▸'} {machine}
          </Text>
          <Text style={[styles.severity, { color: SEVERITY_COLORS[severity] }]}>
            {FLEET_HEALTH_SEVERITY_LABELS[severity]}
          </Text>
        </View>
        <Text style={styles.muted}>{fleetNodeStateLabel(node)}</Text>
        {reasons.map(({ text }) => (
          <Text key={text} style={styles.reason}>
            {text}
          </Text>
        ))}
      </Pressable>
      {open ? (
        <View testID={`fleet-health-detail-${machine}`} style={styles.cardBody}>
          {updateCommand ? <UpdateCommand machine={machine} command={updateCommand} /> : null}
          {fleetNodeFacts(node).map((fact) => (
            <FactRow key={fact.id} fact={fact} />
          ))}
          <Pressable
            testID={`fleet-health-recheck-${machine}`}
            accessibilityRole="button"
            disabled={!canCheck || !node.connected}
            style={[styles.button, (!canCheck || !node.connected) && styles.disabled]}
            onPress={onRecheck}
          >
            <Text style={styles.buttonText}>Recheck {machine}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
