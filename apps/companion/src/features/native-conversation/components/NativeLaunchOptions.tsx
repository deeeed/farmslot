import type { NativeSessionCatalogResult, NativeSessionWorktree } from '@farmslot/protocol';

import { NativeWorktreeOption } from './NativeWorktreeOption';
import { ObservableWorkToggle } from './ObservableWorkToggle';

/** New Chat's opt-ins. */
export interface NativeLaunchOptionsValue {
  observableWork: boolean;
  /** Starts in a new worktree, not in the chosen folder itself. */
  workspace?: NativeSessionWorktree;
}

export function NativeLaunchOptions({
  value,
  catalog,
  disabled,
  onChange,
}: {
  value: NativeLaunchOptionsValue;
  catalog: NativeSessionCatalogResult | undefined;
  disabled: boolean;
  onChange: (value: NativeLaunchOptionsValue) => void;
}) {
  return (
    <>
      {catalog?.newWorktrees ? (
        <NativeWorktreeOption
          value={value.workspace}
          disabled={disabled}
          onChange={(workspace) => onChange({ ...value, workspace })}
        />
      ) : null}
      <ObservableWorkToggle
        value={value.observableWork}
        disabled={disabled}
        onChange={(observableWork) => onChange({ ...value, observableWork })}
      />
    </>
  );
}
