import path from 'node:path';

import { peerVersionCompatibility, type PeerVersionDeclaration } from '@farmslot/protocol';

import {
  RUNNER_OBSERVABILITY_SOURCE_FILES,
  supportVerificationProgram,
} from '../../../../scripts/lib/runner-observability-bundle.mjs';
import { farmNodeCommand } from '../core/farm-node.js';
import { shellQuote } from '../core/tmux.js';
import { gatewayPeerVersions } from '../fleet/peer-versions.js';

export interface WorkerSourceExpectation {
  cliVersion: string;
  protocolVersion: string;
  runtimeScript: string;
  taskDir: string | null;
  /** The launching run, named when its task's pin was released. */
  runId?: string;
  /** Checkout the worker launches in; frozen required skill paths resolve against it. */
  repoRoot?: string;
  runnerObservability?: { sourceDir: string | null; hash: string };
}

/** Verify retained templates/libraries through their existing provenance owner, never current main. */
export interface WorkerSourceProbeResult {
  status: 'verified' | 'mismatch' | 'unverified';
  detail: string;
  retry?: false;
  peerVersions?: PeerVersionDeclaration;
  runnerObservabilityHash?: string;
  /** The retained pin's bytes were hashed and match the task's receipt, whatever the status says. */
  taskVerified?: true;
}

/** The remote reports facts; range decisions always use the gateway's shared comparator. */
export function workerSourceCompatibility(
  result: WorkerSourceProbeResult,
): WorkerSourceProbeResult {
  if (result.status === 'mismatch') return result;
  const compatibility = peerVersionCompatibility(
    gatewayPeerVersions,
    result.peerVersions ?? {},
    'gateway',
    'worker source',
  );
  if (compatibility.compatible === false)
    return { ...result, status: 'mismatch', detail: compatibility.reason! };
  if (compatibility.compatible === undefined)
    return {
      ...result,
      status: 'unverified',
      retry: false,
      detail: `${compatibility.reason} ${result.detail}`,
    };
  return result;
}

export function workerSourceProbeCommand(expected: WorkerSourceExpectation): string {
  const runtimeModule = path.posix.join(
    path.posix.dirname(expected.runtimeScript),
    '../dist/index.js',
  );
  const program = String.raw`
${supportVerificationProgram()}
const fs=require('node:fs'),{createRequire}=require('node:module'),{pathToFileURL}=require('node:url');let peerVersions,runnerObservabilityHash,taskVerified;
(async()=>{
 const expected=JSON.parse(process.argv[1]),cliPath=process.argv[2];
 const warnings=[];
 const result=(status,detail,retry)=>{
  if(warnings.length){detail='Package version warning: '+warnings.join('; ')+'. '+detail;}
  process.stdout.write(JSON.stringify({status,detail,...(peerVersions?{peerVersions}:{}),...(runnerObservabilityHash?{runnerObservabilityHash}:{}),...(taskVerified?{taskVerified}:{}),...(retry===false?{retry:false}:{})}));
 };
 if(expected.runnerObservability){
  const bundle=expected.runnerObservability;
  try{const verified=await verifySupportBundle(bundle.sourceDir,bundle.hash,bundle.files);runnerObservabilityHash=verified.hash}
  catch(error){result('mismatch',error.message);return}
 }
 if(!cliPath){result('mismatch','Worker farmslot CLI is missing. Install the matching CLI through the supported update route and retry this run.');return}
 const cli=fs.realpathSync(cliPath);
 const manifest=(file,name)=>{let root=path.dirname(file);for(;;){const p=path.join(root,'package.json');if(fs.existsSync(p)){const v=JSON.parse(fs.readFileSync(p,'utf8'));if(v.name===name)return v}const parent=path.dirname(root);if(parent===root)return null;root=parent}};
 const cliPackage=manifest(cli,'@farmslot/cli');
 if(!cliPackage){result('unverified','Selected CLI has no readable package identity.');return}
 const requireCLI=createRequire(cli),protocolEntry=requireCLI.resolve('@farmslot/protocol');
 const protocolPackage=manifest(protocolEntry,'@farmslot/protocol'),protocol=await import(pathToFileURL(protocolEntry).href);
 if(!protocolPackage){result('mismatch','Selected protocol has no readable package identity. Install the CLI/helpers through the supported update route and retry this run.');return}
 for(const [name,actual,wanted] of [['CLI',cliPackage.version,expected.cliVersion],['protocol package',protocolPackage?.version,expected.protocolVersion]]){
  if(actual!==wanted)warnings.push(name+' resolved '+actual+'; expected '+wanted);
 }
 const runtimePackage=manifest(expected.runtimeModule,'@farmslot/agent-runtime');
 peerVersions={protocolVersion:protocol.PROTOCOL_VERSION,minimumProtocolVersion:protocol.MINIMUM_PROTOCOL_VERSION,runtimeVersion:runtimePackage?.version,minimumRuntimeVersion:runtimePackage?.minimumRuntimeVersion};
 if(!expected.taskDir){result('unverified','No retained task source receipt is bound to this launch.',false);return}
 const receiptFile=path.join(expected.taskDir,'artifacts/harness-provenance.json');
 if(!fs.existsSync(receiptFile)){result('unverified','This task has no retained source receipt; existing source admission still applies.',false);return}
 const receipt=JSON.parse(fs.readFileSync(receiptFile,'utf8'));
 const runtime=await import(pathToFileURL(expected.runtimeModule).href);
 // ADR-039 Amendment 12: retention released the pin with its run. A runtime that knows the case
 // decides it (store containment first, legacy receipts first); for an older node runtime the
 // probe names it itself instead of a bare ENOENT. Either way: refused by name, never retried.
 if(typeof runtime.taskPinReleasedMessage!=='function'&&receipt&&'bindingIdentity' in receipt&&typeof receipt.pin==='string'&&!fs.existsSync(receipt.pin)){result('mismatch','TASK_PIN_RELEASED: '+(expected.runId?'Run '+expected.runId+': this':'This')+" task's installation pin "+receipt.pin+' is missing: run retention released it after its run settled, or it was removed. Its recorded tooling no longer exists, so the task cannot run again. Author a fresh task; a new run pins the current tooling.',false);return}
 // An older node runtime exports only the synchronous check.
 try{await (runtime.verifyTaskExecutionProvenanceAsync??runtime.verifyTaskExecutionProvenance)(expected.taskDir,receipt.bindingIdentity??null,{runId:expected.runId});taskVerified=true}catch(e){
  if(e.code==='TASK_PROVENANCE_LEGACY'){result('unverified',e.message,false);return}
  if(e.code==='TASK_PIN_RELEASED'){result('mismatch','TASK_PIN_RELEASED: '+e.message,false);return}
  if((e.exitCode===5 && typeof e.code==='string') || e.code==='ENOENT'){result('mismatch',e.code+': '+e.message+' Repair the retained input through its supported source owner, then retry this same run.');return}
  throw e;
 }
 const handoffFile=path.join(expected.taskDir,'inputs/handoff.json');
 const requiredSkills=fs.existsSync(handoffFile)?JSON.parse(fs.readFileSync(handoffFile,'utf8')).requiredSkills:undefined;
 if(requiredSkills!==undefined){
  if(typeof protocol.isRequiredSkillSet!=='function'||typeof runtime.checkRequiredSkills!=='function'||!expected.repoRoot){result('unverified','This worker runtime cannot check the frozen required skill set; update the node runtime through its supported route.',false);return}
  if(!protocol.isRequiredSkillSet(requiredSkills)){result('mismatch','The task handoff has an invalid requiredSkills record. Prepare the run again.');return}
  const check=runtime.checkRequiredSkills(expected.repoRoot,requiredSkills);
  if(check.status==='missing'){result('mismatch',check.missing.map(gap=>'Required skill '+gap.skill+': '+gap.path+' is '+(gap.reason==='missing'?'missing':'changed since task init')).join('; ')+'. Refresh the slot skills, then prepare again.');return}
 }
 result('verified','Selected CLI/protocol and retained pack/template/library bytes match their receipts.'+(requiredSkills!==undefined?' Required skills match their frozen digests.':''));
})().catch(e=>{process.stdout.write(JSON.stringify({status:'unverified',detail:e.message,...(peerVersions?{peerVersions}:{}),...(runnerObservabilityHash?{runnerObservabilityHash}:{}),...(taskVerified?{taskVerified}:{})}));});`;
  const packet = JSON.stringify({
    ...expected,
    runtimeModule,
    ...(expected.runnerObservability
      ? {
          runnerObservability: {
            ...expected.runnerObservability,
            files: RUNNER_OBSERVABILITY_SOURCE_FILES,
          },
        }
      : {}),
  });
  return farmNodeCommand(
    `-e ${shellQuote(program)} ${shellQuote(packet)} "\${FARMSLOT_CLI:-$(command -v farmslot)}"`,
  );
}
