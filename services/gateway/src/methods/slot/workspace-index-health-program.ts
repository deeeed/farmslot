/**
 * Inspection time for one host, spent on every slot's own index before any scratch worktree's.
 * An unread slot index is a warning; unread scratch indexes are only counted in a note.
 */
export const WORKSPACE_INDEX_BUDGET_SECONDS = 8;

/**
 * Doctor-only read. No Git processes, object traversal, network, or index writes.
 * The caller defines `index_budget`, in seconds.
 */
export const WORKSPACE_INDEX_HEALTH_PROGRAM = String.raw`
import hashlib,mmap,struct,time
object_results={}
index_results={}
live_indexes=set()
index_stores={}
index_deadline=time.monotonic()+index_budget
class OutOfTime(Exception): pass

def pack_has(data,oid,low,high):
 # Object names are sorted: halve a large range, then let one native scan finish it.
 while high-low>256:
  middle=(low+high)//2
  if data[1032+middle*20:1052+middle*20]<=oid: low=middle
  else: high=middle
 base,end=1032+low*20,1032+high*20
 at=data.find(oid,base,end)
 while at>=0 and (at-base)%20: at=data.find(oid,at+1,end)
 return at>=0

def missing_objects(objects,oids,seen=None):
 objects=objects.resolve();store=str(objects)
 missing={oid for oid in oids if not object_results.get((store,oid),False)}
 unknown={oid for oid in missing if (store,oid) not in object_results}
 visited=set() if seen is None else seen
 if store in visited: return missing
 visited.add(store)
 for oid in list(unknown):
  if time.monotonic()>=index_deadline: raise OutOfTime()
  hexid=oid.hex()
  if (objects/hexid[:2]/hexid[2:]).is_file(): unknown.remove(oid);missing.remove(oid)
 if unknown:
  pack=objects/'pack'
  # Largest first: most objects live there, which leaves few to look up in the small packs.
  files=sorted(pack.glob('*.idx'),key=lambda file:(-file.stat().st_size,file))
  for file in files:
   if time.monotonic()>=index_deadline: raise OutOfTime()
   if not file.with_suffix('.pack').is_file(): raise ValueError('missing pack for index: '+str(file))
   # Bound descriptors even when a repository has hundreds of pack files.
   with file.open('rb') as stream, mmap.mmap(stream.fileno(),0,access=mmap.ACCESS_READ) as data:
    if data[:8]!=b'\xfftOc\x00\x00\x00\x02': raise ValueError('unsupported pack index: '+str(file))
    fanout=(0,)+struct.unpack_from('>256I',data,8)
    total=fanout[256]
    if len(data)<1032+total*28+40: raise ValueError('truncated pack index: '+str(file))
    for oid in list(unknown):
     if pack_has(data,oid,fanout[oid[0]],fanout[oid[0]+1]): unknown.remove(oid);missing.remove(oid)
   if not unknown: break
 alternates=objects/'info/alternates'
 if unknown and alternates.exists():
  for line in alternates.read_text().splitlines():
   if not line: continue
   alternate=pathlib.Path(line)
   if not alternate.is_absolute(): alternate=objects/alternate
   remaining=missing_objects(alternate,unknown,visited)
   missing.difference_update(unknown-remaining);unknown=remaining
   if not unknown: break
 for oid in oids: object_results[(store,oid)]=oid not in missing
 return missing

def cache_tree_oids(data):
 if len(data)<32 or data[:4]!=b'DIRC': raise ValueError('invalid index header')
 if hashlib.sha1(data[:-20]).digest()!=data[-20:]: raise ValueError('invalid or unsupported index checksum')
 version,count=struct.unpack_from('>II',data,4)
 if version not in (2,3,4): raise ValueError('unsupported index version '+str(version))
 offset=12
 for _ in range(count):
  start=offset
  flags=struct.unpack_from('>H',data,start+60)[0]
  offset=start+62+(2 if flags&0x4000 else 0)
  if version==4:
   while data[offset]&0x80: offset+=1
   offset+=1
  offset=data.index(b'\0',offset)+1
  if version!=4: offset=start+((offset-start+7)//8)*8
 trees=[]
 while offset<len(data)-20:
  kind=data[offset:offset+4];size=struct.unpack_from('>I',data,offset+4)[0]
  end=offset+8+size
  if end>len(data)-20: raise ValueError('truncated index extension')
  if kind==b'TREE':
   tree=data[offset+8:end];cursor=0
   while cursor<len(tree):
    cursor=tree.index(b'\0',cursor)+1
    newline=tree.index(b'\n',cursor)
    entries,children=map(int,tree[cursor:newline].split(b' '))
    cursor=newline+1
    if children<0: raise ValueError('invalid cache-tree child count')
    if entries>=0:
     if cursor+20>len(tree): raise ValueError('truncated cache-tree object')
     trees.append(tree[cursor:cursor+20]);cursor+=20
  offset=end
 if offset!=len(data)-20: raise ValueError('invalid index extension boundary')
 return trees

def inspect_index(index,common):
 # Errors and warnings of one index, or None when the time limit left it unread.
 if index in index_results: return index_results[index]
 if time.monotonic()>=index_deadline: return None if index.exists() else ([],[])
 errors=[];warnings=[]
 try:
  for oid in sorted(missing_objects(common/'objects',set(cache_tree_oids(index.read_bytes())))):
   errors.append(str(index)+': missing cache-tree object '+oid.hex())
 except OutOfTime: return None
 except FileNotFoundError as error:
  # An absent index is healthy; any other missing file is a store that changed under the read.
  if error.filename!=str(index): warnings.append(str(index)+': '+str(error))
 except (ValueError,IndexError,struct.error,OSError) as error:
  warnings.append(str(index)+': '+str(error))
 index_results[index]=(errors,warnings)
 return index_results[index]

def live_index_health(gitdir,common):
 # Pass 1: a slot's own index. The caller runs it for every slot before scratch_index_health.
 index=gitdir.resolve()/'index';common=common.resolve()
 live_indexes.add(index)
 found=inspect_index(index,common)
 value=dict(indexErrors=list(found[0]) if found else [],indexWarnings=list(found[1]) if found else [],indexNotes=[])
 if found is None: value['indexWarnings'].append('slot Git index not inspected: this host reached its %g s limit'%index_budget)
 index_stores.setdefault(common,value)
 return value

def scratch_index_health():
 # Pass 2: every other index of each store, reported once, on the first slot that uses the store.
 # Include registered scratch/prunable worktrees. Git fsck checks their indexes too.
 for common,value in index_stores.items():
  try:
   worktrees=common/'worktrees'
   indexes={common/'index'}
   if worktrees.exists(): indexes.update(entry/'index' for entry in worktrees.iterdir() if entry.is_dir())
   indexes=sorted(index for index in indexes-live_indexes if index.exists())
  except OSError as error:
   value['indexWarnings'].append(str(common)+': '+str(error));continue
  unread=0
  for index in indexes:
   found=inspect_index(index,common)
   if found is None: unread+=1;continue
   value['indexErrors'].extend(found[0]);value['indexWarnings'].extend(found[1])
  if unread: value['indexNotes'].append('%d of %d scratch worktree index(es) not inspected: this host reached its %g s limit'%(unread,len(indexes),index_budget))
`;
