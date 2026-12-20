/**
 * The ignore-rule part of the parked-work program (`parked-work-program.ts` embeds it): which
 * ignored files a reset would hand to `git clean`, and which saved snapshots hold nothing else.
 */
export const PARKED_IGNORED_PROGRAM = String.raw`
const bare = entry => entry.replace(/\/+$/,'');
// Only paths an ignore rule matches. ls-files --directory also names an unignored parent whose
// untracked contents all happen to be ignored, and adding that parent saves every one of them.
function ignoredPaths() {
  return nul(git(['status','--porcelain','-z','--untracked-files=all','--ignored=matching','--no-renames','--ignore-submodules=all']).stdout).filter(entry => entry.startsWith('!! ')).map(entry => entry.slice(3));
}
function writeRules(directory, rules) {
  const blobs=readObjects(rules.map(rule => rule.sha));
  for(const [i,rule] of rules.entries()) {
    if(!blobs[i]||blobs[i].type!=='blob')fail('INVALID_METADATA','Target ignore rules are unreadable');
    const file=path.join(directory,rule.file); fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,blobs[i].body);
  }
}
// The given paths (a directory ends in /) that the .gitignore files under directory ignore. A
// directory is created and named without its slash: Git matches 'a/' against the rule 'a/*'.
function ignoredUnder(directory, paths, options) {
  if(!paths.length)return new Set();
  for(const entry of paths)if(entry.endsWith('/'))fs.mkdirSync(path.join(directory,entry),{recursive:true});
  const matched=new Set(nul(git([...options,'--work-tree='+directory,'-C',directory,'check-ignore','--no-index','-z','--stdin'],{input:Buffer.from(paths.map(bare).join('\0')+'\0'),allow:[1]}).stdout));
  return new Set(paths.filter(entry => matched.has(bare(entry))));
}
function exposedIgnoredPaths(targets) {
  const ignored=ignoredPaths();
  if(!ignored.length)return [];
  // Git evaluates its own rules, including the existing global and info exclusions.
  const options=['--git-dir='+text(['rev-parse','--absolute-git-dir'])], exposed=new Set();
  const trees=[...new Set(targets)].map(target => {
    const directory=fs.mkdtempSync(path.join(temporary,'ignore-rules-'));
    const tracked=nul(git(['ls-tree','-r','-z',target]).stdout).flatMap(line => {
      const tab=line.indexOf('\t'), file=line.slice(tab+1), fields=line.slice(0,tab).split(' ');
      return path.posix.basename(file)==='.gitignore' ? [{file,sha:fields[2],regular:['100644','100755'].includes(fields[0])}] : [];
    });
    writeRules(directory,tracked.filter(rule => rule.regular));
    return {directory,tracked};
  });
  // An untracked .gitignore that stays ignored (Husky's .husky/_/.gitignore ignores itself)
  // outlives a reset, so its rules still apply. One capture covers a sequence of targets, so that
  // holds only while no target tracks the path, in any letter case, or stops ignoring it.
  const folded=file => file.normalize().toLowerCase();
  const replaced=new Set(trees.flatMap(tree => tree.tracked.map(rule => folded(rule.file))));
  let carried=ignored.filter(file => {
    if(path.posix.basename(file)!=='.gitignore'||replaced.has(folded(file)))return false;
    const stat=exists(path.join(repo,file)); return !!stat && stat.isFile();
  });
  for(const {directory} of trees)for(const file of carried){ const copy=path.join(directory,file); fs.mkdirSync(path.dirname(copy),{recursive:true}); fs.copyFileSync(path.join(repo,file),copy); }
  const evaluate=() => { for(const tree of trees)tree.kept=ignoredUnder(tree.directory,ignored,options); };
  const survives=file => trees.every(tree => tree.kept.has(file));
  evaluate();
  while(!carried.every(survives)) {
    for(const file of carried)if(!survives(file))for(const {directory} of trees)fs.rmSync(path.join(directory,file));
    carried=carried.filter(survives);
    evaluate();
  }
  for(const {directory,kept} of trees) {
    const opened=ignored.filter(entry => !kept.has(entry) && entry.endsWith('/'));
    for(const entry of ignored)if(!kept.has(entry) && !entry.endsWith('/'))exposed.add(entry);
    // The target may still ignore part of a directory it no longer ignores whole. Past 500
    // directories (argv size) the whole directory is saved.
    const inside=opened.length && opened.length<=500 ? nul(git(['--literal-pathspecs','ls-files','--others','--ignored','--exclude-standard','-z','--',...opened]).stdout) : [];
    const still=ignoredUnder(directory,inside,options);
    for(const entry of opened) {
      const files=still.size ? inside.filter(file => file.startsWith(entry)) : [];
      if(files.some(file => still.has(file))) { for(const file of files)if(!still.has(file))exposed.add(file); }
      else exposed.add(entry);
    }
  }
  return [...exposed];
}
// Type, size and name of each object expression, or null when it does not resolve here.
function describeObjects(names) {
  if(!names.length)return [];
  return git(['cat-file','--batch-check'],{localOnly:true,input:Buffer.from(names.join('\n')+'\n')}).stdout.toString('utf8').split('\n').slice(0,names.length).map(line => { const p=line.split(' '); return p.length===3 && /^[a-f0-9]{40,64}$/.test(p[0]) ? {sha:p[0],type:p[1],size:Number(p[2])} : null; });
}
// Changes between each pair of trees as [{status,sha,file}], in one Git command.
function treeChanges(pairs, pathspecs) {
  const changes=new Map(pairs.map(pair => [pair,[]]));
  if(!pairs.length)return changes;
  const result=git(['diff-tree','--stdin','-r','-z','--raw','--no-renames','--no-abbrev','--',...pathspecs],{localOnly:true,allow:[128],input:Buffer.from([...changes.keys()].join('\n')+'\n')});
  if(result.status!==0)return null;
  const fields=result.stdout.toString('utf8').split('\0');
  let current=null;
  for(let i=0;i<fields.length-1;i++) {
    // Pair headers end in a newline and precede the pair's first change; equal trees leave only one.
    const lines=fields[i].split('\n'), p=lines.pop().split(' ');
    if(lines.length)current=changes.get(lines.pop());
    current.push({status:p[4],mode:p[1],sha:p[3],file:fields[++i]});
  }
  return changes;
}
// Snapshots that hold nothing but files an unignored parent directory dragged in, as a map from
// ref to the commit the snapshot was taken on. Only receipts older than ignoredPaths() above are
// candidates. The snapshot must only add files and change no index entry, and each added file must
// be ignored by the snapshot's own .gitignore files and by its base's, not collide with the base,
// and sit in an untracked directory that is not itself ignored. Info and global excludes do not
// count: they may have changed since. A tree or blob missing from a partial clone proves nothing.
// Those receipts do not name a reset target other than the base, so an ignored file saved only
// because another branch tracks it or stops ignoring it is not told apart.
function ignoredOnlySnapshots(records) {
  const found=new Map(), pair=(from,to) => from+' '+to, sha=/^[a-f0-9]{40,64}$/;
  const rows=records.filter(record => record.kind==='worktree' && !record.ignoredVerified && sha.test(record.headSha) && sha.test(record.baseSha));
  const objects=describeObjects(rows.flatMap(record => [...['^1','^{tree}','^1^{tree}','^2:stage0','^2:stage1','^2:stage2','^2:stage3'].map(part => record.headSha+part),record.baseSha+'^{tree}']));
  const groups=new Map();
  for(const [i,record] of rows.entries()) {
    const parts=objects.slice(i*8,i*8+8);
    if(parts.some(object => !object))continue;
    const [commit,saved,source,staged,...rest]=parts, base=rest.pop();
    if(staged.sha!==source.sha||rest.some(stage => stage.size!==0))continue;
    const key=[source.sha,saved.sha,base.sha].join(' ');
    if(!groups.has(key))groups.set(key,{empty:rest[0].sha,saved:saved.sha,source:source.sha,base:base.sha,refs:[]});
    groups.get(key).refs.push([record.ref,commit.sha]);
  }
  let open=[...groups.values()];
  const diffs=treeChanges(open.flatMap(group => [pair(group.source,group.saved),pair(group.base,group.saved)]),[]);
  if(!open.length||!diffs)return found;
  const parentsOf=file => file.split('/').slice(0,-1).map((_,i,all) => all.slice(0,i+1).join('/'));
  open=open.filter(group => {
    group.added=diffs.get(pair(group.source,group.saved));
    if(!group.added.length||group.added.some(change => change.status!=='A'||change.file.includes('\n')))return false;
    group.parents=[...new Set(group.added.flatMap(change => parentsOf(change.file)))];
    const fromBase=new Map(diffs.get(pair(group.base,group.saved)).map(change => [change.file,change.status]));
    return group.added.every(change => fromBase.get(change.file)==='A') && !group.parents.some(parent => fromBase.has(parent));
  });
  // The diff above read every one of these directories that exists, so null means untracked.
  const known=describeObjects(open.flatMap(group => group.parents.map(parent => group.source+':'+parent)));
  let offset=0;
  open=open.filter(group => {
    const tracked=known.slice(offset,offset+=group.parents.length), untracked=new Set(group.parents.filter((_,i) => !tracked[i]));
    // The outermost untracked directory of each file is what the old capture added whole.
    const roots=group.added.map(change => parentsOf(change.file).find(parent => untracked.has(parent)));
    group.roots=[...new Set(roots)].map(root => root+'/');
    return roots.every(Boolean);
  });
  const ruleSets=treeChanges(open.flatMap(group => [pair(group.empty,group.saved),pair(group.empty,group.base)]),[':(glob)**/.gitignore']);
  if(!open.length||!ruleSets)return found;
  const directory=fs.mkdtempSync(path.join(temporary,'saved-rules-')), worktree=path.join(directory,'rules');
  fs.mkdirSync(worktree);
  git(['init','-q','--template=',path.join(directory,'empty')]);
  const rules=[], queries=[];
  for(const [i,group] of open.entries()) {
    // A saved .gitignore no commit tracks stays on disk through a reset to the base.
    const own=group.added.filter(change => path.posix.basename(change.file)==='.gitignore');
    for(const [side,list] of [['saved',ruleSets.get(pair(group.empty,group.saved))],['base',[...ruleSets.get(pair(group.empty,group.base)),...own]]]) {
      for(const rule of list)if(rule.mode.startsWith('100'))rules.push({sha:rule.sha,file:i+'/'+side+'/'+rule.file});
      for(const change of group.added)queries.push(i+'/'+side+'/'+change.file);
    }
    for(const root of group.roots)queries.push(i+'/saved/'+root);
  }
  if(describeObjects(rules.map(rule => rule.sha)).some(object => !object))return found;
  writeRules(worktree,rules);
  const matched=ignoredUnder(worktree,queries,['-c','core.excludesFile=/dev/null','-c','core.ignoreCase='+(text(['config','--type=bool','--get','core.ignoreCase'],{allow:[1]})||'false'),'--git-dir='+path.join(directory,'empty','.git')]);
  for(const [i,group] of open.entries()) {
    if(group.roots.some(root => matched.has(i+'/saved/'+root)))continue;
    if(group.added.every(({file}) => matched.has(i+'/saved/'+file) && matched.has(i+'/base/'+file)))for(const [ref,commit] of group.refs)found.set(ref,commit);
  }
  return found;
}
`;
