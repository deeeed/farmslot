import React, { type ComponentType, type ReactNode } from 'react';

import type { BottomSheetHeaderProps } from './BottomSheetHeader';

interface SheetPrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

interface SheetStubProps {
  visible: boolean;
  dismissible?: boolean;
  onCloseStart?: () => void;
  onClose?: () => void;
  onDismiss?: () => void;
  testID?: string;
  header?: ReactNode;
  children?: ReactNode;
}

/**
 * Platform stub for tests that render a sheet's content, not its motion: the same parts and test
 * ids as `BottomSheet.tsx`, drawn with the caller's own primitive.
 */
export function bottomSheetStub(
  Primitive: ComponentType<SheetPrimitiveProps>,
  onRender?: (props: SheetStubProps) => void,
) {
  const h = React.createElement;
  return {
    BottomSheet: (props: SheetStubProps) => {
      onRender?.(props);
      return props.visible
        ? h(Primitive, { testID: props.testID }, props.header, props.children)
        : null;
    },
    BottomSheetHeader: (props: BottomSheetHeaderProps) =>
      h(
        Primitive,
        {},
        props.title,
        props.subtitle,
        props.titleAccessory,
        props.actions,
        h(Primitive, { testID: props.closeTestID, onPress: props.onClose }, props.closeLabel),
      ),
    BottomSheetScrollView: ({ children, testID }: SheetPrimitiveProps) =>
      h(Primitive, { testID: testID ?? 'rows' }, children),
  };
}
