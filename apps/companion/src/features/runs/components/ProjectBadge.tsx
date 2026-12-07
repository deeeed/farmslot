import React from 'react';
import { Text } from 'react-native';

import { projectColor } from '@farmslot/theme';

import { runsFamilyStyles as styles } from '../styles/runs-family.styles';

export const ProjectBadge = React.memo(function ProjectBadge({ project }: { project: string }) {
  const color = projectColor(project);
  return (
    <Text
      style={[
        styles.projectBadge,
        { backgroundColor: color + '22', borderColor: color + '88', color },
      ]}
    >
      {project}
    </Text>
  );
});
