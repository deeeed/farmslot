// What prove-workspace-files.mjs reads from the page.
export const STATE = `const view=all.find(e=>e.tagName==='SLOT-VIEW');
  const dialog=id('file-quick-open');
  const menu=id('file-mention-list');
  const rowsOf=e=>e?[...e.querySelectorAll('.row')].map(r=>r.dataset.path):[];
  // What each editor of the slot, or pane of a session's workbench, shows: its tab, its editor and its message.
  const at=(pane)=>{
    const editor=ids('slot-editor-pane').find(e=>e.dataset.pane===pane&&shown(e));
    if(editor){
      const open=[...editor.querySelector('tab-bar').shadowRoot.querySelectorAll('.active[data-path]')][0];
      const inside=walk(editor);
      return {path:open?.dataset.path??'',viewer:inside.find(e=>e.tagName==='CODE-VIEWER'),
        message:text(inside.find(e=>e.matches('.message')))};}
    const tab=ids('workbench-tab').find(e=>e.closest('[data-pane]').dataset.pane===pane&&e.getAttribute('aria-selected')==='true');
    const body=ids('workbench-body').find(e=>e.dataset.pane===pane&&shown(e));
    const inside=body?walk(body):[];
    return {path:/^(file|diff)$/.test(tab?.dataset.kind)?tab.dataset.ref:'',viewer:inside.find(e=>e.tagName==='CODE-VIEWER'),
      message:text(inside.find(e=>e.matches('.message')))};};
  const main=at('0'),beside=at('1'),lines=beside.viewer?[...beside.viewer.querySelectorAll('.view-line')]:[];
  const caret=v=>v?._editor?.getPosition()?.toJSON?.()??v?._editor?.getPosition()??null;
  return {slot:view?.slotId??'',ready:Boolean(view?._isLive),
    chatId:all.find(e=>e.tagName==='NATIVE-SESSION-VIEW'&&!e.compact)?.session?.id??'',
    composer:ids('native-message').length===1,
    open:Boolean(dialog),query:dialog?.querySelector('input').value??'',rows:rowsOf(dialog),
    marks:dialog?[...(dialog.querySelector('.row')?.querySelectorAll('b')??[])].map(e=>e.textContent).join(''):'',
    notes:dialog?[...dialog.querySelectorAll('.row .note')].map(e=>e.textContent):[],
    status:text(dialog?.querySelector('.status')),
    mentions:rowsOf(menu),draft:id('native-message')?.value??'',
    main:main.path,mainCaret:caret(main.viewer),
    workspace:text(all.find(e=>e.tagName==='NATIVE-WORKSPACE'&&shown(e))).slice(0,4000),
    beside:beside.path,besideText:lines.map(e=>e.textContent).join('|').slice(0,200),
    besideLine:lines[0]?.getBoundingClientRect().height??0,
    besideCaret:caret(beside.viewer),paneMessage:beside.message,
    tabs:(view?._openFiles??[]).map(f=>f.type+':'+f.path)};`;
