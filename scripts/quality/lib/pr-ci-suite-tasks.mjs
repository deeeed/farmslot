const isNativeFile = (file) => /\.test\.[cm]js$/.test(file);

/** Keep each declared command and its selected files together when packing PR jobs. */
export function workspaceSuiteTasks(command, workspace, script, files) {
  const id = `tests-${workspace.name}`;
  const task = (name, run, tests) => ({
    ...command(
      name,
      ['yarn', 'exec', 'bash', '-e', '-o', 'pipefail', '-c', run],
      workspace.dir === 'packages/cli' ? 135 : 60,
      workspace.dir,
    ),
    tests,
  });
  if (workspace.name !== '@farmslot/agent-runtime') return [task(id, script, files)];

  // The native suite always runs. Only the tsx commands honor CI test selection.
  const [native, ...rest] = script.split(' && ');
  if (!native.startsWith('node --test ') || !rest.length)
    throw new Error(`${workspace.name} no longer has separate native and tsx tests`);
  return [
    task(`${id}-native`, native, files.filter(isNativeFile)),
    task(
      id,
      rest.join(' && '),
      files.filter((file) => !isNativeFile(file)),
    ),
  ];
}
