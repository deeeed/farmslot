import { Platform, Text, type TextProps } from 'react-native';

import { taskTitleText } from '@farmslot/protocol';

interface RunTitleProps extends Omit<TextProps, 'children'> {
  title: string;
  /** The title is already plain text: tags such as `<Button>` are its author's code. */
  verbatim?: boolean;
}
interface HoverTitleNode {
  setAttribute?: (name: string, value: string) => void;
}

export function RunTitle({ title, verbatim = false, ...props }: RunTitleProps) {
  const fullTitle = verbatim ? title : taskTitleText(title, Infinity);
  return (
    <Text
      {...props}
      numberOfLines={2}
      accessibilityLabel={fullTitle}
      ref={(node) => {
        if (Platform.OS === 'web') {
          (node as unknown as HoverTitleNode | null)?.setAttribute?.('title', fullTitle);
        }
      }}
    >
      {verbatim ? title : taskTitleText(title)}
    </Text>
  );
}
