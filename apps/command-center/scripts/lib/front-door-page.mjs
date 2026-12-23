// What prove-front-door.mjs reads from the page.
export const FRONT_DOOR_STATE = `const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);const bar=id('command-bar');const inBar=n=>[...(bar?.querySelectorAll(n)??[])];
  const lead=id('lead-mode-button');const terminal=all.find(e=>e.tagName==='TERMINAL-VIEW'&&shown(e));
  const cards=n=>ids(n).map(e=>text(e));
  const choices=n=>[...(id(n)?.querySelectorAll('button')??[])].map(e=>e.dataset.choiceValue+(e.getAttribute('aria-pressed')==='true'?'*':''));
  return {
    focus:!at||at===document.body?'page':at.closest?.('.xterm')?'terminal':at.dataset?.testid??at.tagName.toLowerCase(),
    home:Boolean(id('progress-home')),needs:ids('needs-call-card').map(e=>e.dataset.needsKey),
    units:cards('active-work-unit'),work:cards('active-work-session').length+cards('active-work-run').length,
    inspector:Boolean(id('work-inspector')),queued:text(id('home-pending-dispatches')),
    ideas:Object.fromEntries(ids('idea-card').map(e=>[text(e.querySelector('.title')),e.dataset.ideaStage])),
    overlay:Boolean(id('command-bar')?.getRootNode().host?.closest('dialog')),bar:Boolean(bar),mode:bar?.dataset.mode??'',
    draft:inBar('textarea')[0]?.value??'',submit:text(id('command-bar-submit')),
    notice:text(id('command-bar-notice')),error:inBar('.error').map(text).join(' '),
    tickets:ids('dispatch-ticket').map(e=>e.dataset.ticket),ticketText:cards('dispatch-ticket'),
    dispatch:id('dispatch-card-submit')?{label:text(id('dispatch-card-submit')),ready:!id('dispatch-card-submit').disabled}:null,
    launcher:Boolean(id('new-chat-folder')),started:Boolean(id('new-chat-started')),runner:id('review-dispatch-runner')?.dataset.value??'',
    pill:text(id('fleet-pulse-pill')),fleet:id('fleet-popover')?text(id('fleet-popover')):'',nodes:ids('fleet-popover-node').length,
    lead:lead?.dataset.leadMode??'',leadText:text(lead),leadOpen:Boolean(id('lead-mode-popover')),
    copilot:Boolean(id('cc-copilot-overlay-drawer')),palette:Boolean(id('cc-command-palette')),
    composer:id('native-message')?.value??null,
    tab:all.find(e=>e.dataset?.testid?.startsWith('workbench-tab-')&&e.getAttribute('aria-selected')==='true'&&shown(e))?.dataset.testid??'',
    rail:Boolean(id('sessions-workbench-enable-btn')),
    shell:Boolean(id('quick-shell')),shellTarget:text(id('quick-shell-target')),shellStart:text(id('quick-shell-start')),
    shellNodes:choices('quick-shell-node'),shellFolders:choices('quick-shell-folder'),shellSelects:id('quick-shell')?.querySelectorAll('select,sleek-select').length??0,
   live:terminal?._attachPhase==='live',
    links:[...document.querySelectorAll('farm-app > nav > a[data-sidebar-group="primary"]')].map(a=>({route:a.dataset.sidebarSection,icon:Boolean(a.querySelector('svg'))})),
  };`;

/**
 * Makes the page read a delivered message as unconfirmed: in the answer to its send, as Claude Code
 * answers, or also in every later receipt. The chat itself still has the message.
 */
export const unconfirm = (
  receipts,
) => `(()=>{const parse=window.proofParse??=JSON.parse;window.proofUnconfirmed=0;
  const walk=v=>{if(!v||typeof v!=='object')return;
    if('commandId' in v&&'submitted' in v&&(${receipts}||!('generation' in v))){v.state='unknown';v.accepted=false;window.proofUnconfirmed++;}
    for(const each of Object.values(v))walk(each);};
  JSON.parse=(...a)=>{const v=parse(...a);walk(v);return v;};})()`;
export const CONFIRM = 'JSON.parse=window.proofParse;window.proofUnconfirmed';
