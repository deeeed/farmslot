import React, { type ComponentType, type ReactNode } from 'react';

import type { CollapsibleHeaderScrollState } from './use-collapsible-header-scroll';

interface HeaderPrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

interface HeaderStubProps {
  title?: string;
  subtitle?: string;
  leftSlot?: ReactNode;
  rightSlot?: ReactNode;
  children?: ReactNode;
}

/**
 * Platform stub for screen tests that render a collapsible header's content, not its motion: the
 * same parts and test ids as `CollapsibleHeader.tsx`, drawn with the caller's own primitive.
 */
export function collapsibleHeaderStub(Primitive: ComponentType<HeaderPrimitiveProps>) {
  const h = React.createElement;
  return {
    CollapsibleHeaderBar: (props: HeaderStubProps) =>
      h(Primitive, { testID: 'collapsible-header-bar' }, props.leftSlot, props.rightSlot),
    CollapsibleLargeTitle: (props: HeaderStubProps) =>
      h(
        Primitive,
        { testID: 'companion-large-title' },
        props.title,
        props.subtitle ?? null,
        props.rightSlot ?? null,
      ),
    CollapsibleSubBar: (props: HeaderStubProps) => h(Primitive, {}, props.children),
  };
}

/** Scroll state with inert shared values and handlers, for screens rendered outside a runtime. */
export function collapsibleHeaderScrollStub() {
  const shared = (value: number) => ({ value }) as CollapsibleHeaderScrollState['scrollY'];
  const noop = () => undefined;
  const state = {
    scrollY: shared(0),
    subBarOffset: shared(0),
    titleHeight: shared(0),
    contentHeight: shared(0),
    viewportHeight: shared(0),
    scrollHandler: noop,
    onContentSizeChange: noop,
    onLayout: noop,
    onTitleLayout: noop,
    subBarLocked: false,
    search: { inputRef: { current: null }, onFocus: noop, onBlur: noop },
    searchTrigger: { hiddenProgress: shared(0), onPress: noop },
    reset: noop,
  };
  return { useCollapsibleHeaderScroll: () => state };
}
