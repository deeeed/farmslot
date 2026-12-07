/** Allocator lock-chain traversal, dangling-lock recovery, and lock-protected operation pruning.
 * Concatenated into the node-side workspace script after root/operations/linkTarget bindings.
 */
export const REVIEW_WORKSPACE_LOCK_SCRIPT = String.raw`
function operationEntryExists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
function materializeDanglingOperation(missingPath, key, recoveryId) {
  const missingId = path.basename(missingPath);
  // Checks surviving Git supervisor processes (whose JSON argv embeds operations/<id>);
  // allocator processes themselves only hold locks on live operation dirs unless externally deleted.
  if (hasLiveOperationProcess(missingId)) throw pending({id:missingId, cacheKey:key, dangling:true});
  const tombstone = path.join(operations, '.dangling-' + recoveryId + '-' + crypto.randomUUID());
  directory(tombstone);
  let materialized = false;
  try {
    write(path.join(tombstone, 'operation.json'), {
      id: missingId,
      cacheKey: key,
      dangling: true,
      recoveredBy: recoveryId,
      recoveredAt: new Date().toISOString(),
    });
    write(path.join(tombstone, 'state.json'), {state:'complete'});
    fs.renameSync(tombstone, missingPath);
    syncDirectory(operations);
    materialized = true;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    if (!materialized) fs.rmSync(tombstone, {recursive:true, force:true});
  }
}
function protectedOperationIds() {
  const kept = new Set();
  for (const own of [operationPath, storageOperationPath]) {
    if (own) kept.add(path.basename(own));
  }
  const locksDir = path.join(root, 'locks');
  if (!fs.existsSync(locksDir)) return kept;
  const queue = [];
  for (const name of fs.readdirSync(locksDir)) {
    const file = path.join(locksDir, name);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isSymbolicLink()) continue;
    let target;
    try { target = linkTarget(file); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EINVAL' || error.message === 'Invalid allocator ownership link') continue;
      throw error;
    }
    queue.push(target);
  }
  while (queue.length) {
    const current = queue.pop();
    const id = path.basename(current);
    if (kept.has(id)) continue;
    kept.add(id);
    try { queue.push(linkTarget(path.join(current, 'next'))); }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    if (!operationEntryExists(current)) continue;
    const op = read(path.join(current, 'operation.json'));
    const st = read(path.join(current, 'state.json'));
    const rec = read(path.join(current, 'recovered.json'));
    if (op?.previousPath && st?.state !== 'complete' && !rec &&
        path.dirname(op.previousPath) === operations && /^[a-f0-9-]{36}$/.test(path.basename(op.previousPath))) {
      queue.push(op.previousPath);
    }
  }
  return kept;
}
const danglingTombstonePattern = /^\.dangling-[a-f0-9-]{36}-[a-f0-9-]{36}$/;
function pruneCompletedOperations(maxAgeMs = 24 * 60 * 60 * 1000) {
  const pruned = [];
  if (!fs.existsSync(operations)) return pruned;
  // The 24h default mtime floor also covers start-review-task (which holds only the cache lock,
  // not the storage lock); chaining a successor refreshes the parent operation directory's mtime.
  const ageFloor = typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : 24 * 60 * 60 * 1000;
  const kept = protectedOperationIds();
  const now = Date.now();
  const live = census();
  const commands = liveCommandLines();
  for (const name of fs.readdirSync(operations)) {
    const isUuid = /^[a-f0-9-]{36}$/.test(name);
    const isStaleTombstone = !isUuid && danglingTombstonePattern.test(name);
    if ((!isUuid && !isStaleTombstone) || kept.has(name)) continue;
    const entry = path.join(operations, name);
    let stat;
    try { stat = fs.lstatSync(entry); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (now - stat.mtimeMs < ageFloor) continue;
    if (isStaleTombstone) {
      fs.rmSync(entry, {recursive:true, force:true});
      pruned.push(name);
      continue;
    }
    let st, rec, op;
    try {
      st = read(path.join(entry, 'state.json'));
      rec = read(path.join(entry, 'recovered.json'));
      op = read(path.join(entry, 'operation.json'));
    } catch (error) {
      // Fail closed on corrupt or symlinked metadata: retain the entry without aborting cleanup.
      if (error instanceof SyntaxError || (error && typeof error.message === 'string' && error.message.startsWith('Invalid workspace identity file:'))) continue;
      throw error;
    }
    if (st?.state !== 'complete' && !rec) continue;
    if (op?.process && matches(live.get(op.process.pid), op.process)) continue;
    if (hasLiveOperationProcess(name, commands)) continue;
    if (protectedOperationIds().has(name)) continue;
    fs.rmSync(entry, {recursive:true, force:true});
    pruned.push(name);
  }
  return pruned;
}
`;
