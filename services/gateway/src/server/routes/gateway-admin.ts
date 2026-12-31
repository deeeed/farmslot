// gateway-admin.ts: Gateway lifecycle, principals, credentials, pairing, sources, drop routes

import {
  type CredentialIssueParams,
  type CredentialListParams,
  type CredentialRevokeParams,
  type GatewayDoctorParams,
  type GatewayDrainParams,
  type GatewayStatusParams,
  type GatewayUpdateParams,
  Methods,
  type NodeDrainParams,
  type PackAutoUpdateStatusParams,
  type PairingCandidatesParams,
  type PairingCreateParams,
  type PrincipalBindNativeOwnerParams,
  type PrincipalCreateParams,
  type PrincipalGrantParams,
  type PrincipalRetireParams,
  type PrincipalReuseRetiredIdParams,
  type PrincipalRevokeRoleParams,
  type SourcesPinParams,
  type SourcesStatusParams,
  type SourcesSyncParams,
  type SourcesUnpinParams,
} from '@farmslot/protocol';
import { isClientPerformanceReport } from '@farmslot/protocol/performance';

import { GatewayMethodError } from '../../core/method-error.js';
import { pairingCandidates, pairingCreate } from '../../fleet/pairing.js';
import { assertMachineTakesFarmWork } from '../../fleet/registered-machines.js';
import {
  packAutoUpdateDoctorChecks,
  packsAutoUpdateStatus,
} from '../../host-services/pack-auto-update.js';
import { dropCompare, dropDelete, dropList } from '../../methods/clip.js';
import { gatewayDrain, nodeDrain } from '../../methods/drain.js';
import { gatewayDoctor } from '../../methods/gateway-doctor.js';
import { gatewayStatus } from '../../methods/gateway-status.js';
import { gatewayUpdate } from '../../methods/gateway-update.js';
import { nodeDeployArgs } from '../../methods/node-deploy.js';
import {
  credentialIssue,
  credentialList,
  credentialRevoke,
  principalBindNativeOwner,
  principalCreate,
  principalGrant,
  principalList,
  principalRetire,
  principalReuseRetiredId,
  principalRevokeRole,
} from '../../methods/principal.js';
import {
  runnerModelCatalog,
  runnerVisibleModelsGet,
  runnerVisibleModelsSet,
} from '../../methods/runner-models.js';
import { sourcesPin, sourcesStatus, sourcesSync, sourcesUnpin } from '../../methods/sources.js';
import { attributedDropPush } from '../../native-control/session-drop-push.js';
import {
  approveNodeEnrollment,
  listNodeEnrollments,
  revokeNodeEnrollment,
} from '../../node-enrollment/service.js';
import { gatewayPerformance } from '../../observability/performance.js';
import { farmslotRoot } from '../../projects/repo-root.js';
import { upstreamObservers } from '../../resources/upstream-observers.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';

import { type DomainRouteTable, sourceRpcCaller } from './types.js';

async function handleNodeDeploy(p: unknown): Promise<unknown> {
  const args = await nodeDeployArgs(p);
  const machine = args[0];
  // The deploy connects over SSH, and a member's machine is updated by its owner.
  assertMachineTakesFarmWork(machine);
  const { execFile } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const scriptPath = resolve(farmslotRoot(), 'scripts/deploy-node.sh');
  return new Promise((res) => {
    execFile('bash', [scriptPath, ...args], { timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) {
        res({ machine, success: false, output: (stderr || '') + '\n' + (err.message || '') });
      } else {
        res({ machine, success: true, output: stdout });
      }
    });
  });
}

export const gatewayAdminRoutes: DomainRouteTable = {
  // Gateway self-status
  [Methods.GATEWAY_UPDATE]: (p) => gatewayUpdate(p as GatewayUpdateParams),
  [Methods.GATEWAY_STATUS]: (p, { state }) =>
    gatewayStatus(p as GatewayStatusParams, {
      legacyClientId: state.id,
      legacyInterest: !upstreamObservers.manages(state, Methods.GATEWAY_STATUS),
    }),
  [Methods.GATEWAY_PERFORMANCE_GET]: () => gatewayPerformance.snapshot(),
  [Methods.GATEWAY_PERFORMANCE_REPORT]: (_p, { authRuntime, method, rawParams, state }) => {
    if (!isClientPerformanceReport(rawParams))
      throw new GatewayMethodError('INVALID_PARAMS', 'Invalid performance report');
    return gatewayPerformance.mergeReport(
      authorizeGatewayMethod(authRuntime, state, method).id,
      rawParams,
    );
  },
  [Methods.GATEWAY_DOCTOR]: async (p, { authRuntime }) => {
    const res = await gatewayDoctor(p as GatewayDoctorParams, authRuntime);
    const gw = res.sections.find((s) => s.id === 'gateway');
    if (gw) {
      const extra = packAutoUpdateDoctorChecks();
      gw.checks.push(...extra);
      for (const c of extra) {
        if (!c.ok) res.summary.fail += 1;
        else if (c.warn) res.summary.warn += 1;
        else res.summary.ok += 1;
      }
    }
    return res;
  },
  [Methods.GATEWAY_DRAIN]: (p) => gatewayDrain(p as GatewayDrainParams),
  [Methods.PACKS_AUTO_UPDATE_STATUS]: (p) => packsAutoUpdateStatus(p as PackAutoUpdateStatusParams),
  [Methods.RUNNER_MODEL_CATALOG]: (p, { state }) =>
    runnerModelCatalog(p, {
      legacyInterest: !upstreamObservers.manages(state, Methods.RUNNER_MODEL_CATALOG),
    }),
  [Methods.RUNNER_VISIBLE_MODELS_GET]: (p) => runnerVisibleModelsGet(p),
  [Methods.RUNNER_VISIBLE_MODELS_SET]: (p) => runnerVisibleModelsSet(p),
  [Methods.DROP_PUSH]: (_p, { authRuntime, method, rawParams, state }) =>
    attributedDropPush(authorizeGatewayMethod(authRuntime, state, method), rawParams),
  [Methods.DROP_LIST]: () => dropList(),
  [Methods.DROP_DELETE]: (p, { authRuntime, method, state }) => {
    authorizeGatewayMethod(authRuntime, state, method);
    return dropDelete(p);
  },
  // Reads the drops `drop.list` names, so it needs that method's authorization as well as its own.
  [Methods.DROP_COMPARE]: (p, { authRuntime, state }) => {
    authorizeGatewayMethod(authRuntime, state, Methods.DROP_LIST);
    return dropCompare(p);
  },

  // Members' machines (ADR-084)
  [Methods.NODE_ENROLLMENT_LIST]: (_p, { authRuntime }) => listNodeEnrollments(authRuntime),
  [Methods.NODE_ENROLLMENT_APPROVE]: (p, { authRuntime, state }) =>
    approveNodeEnrollment(
      p,
      authRuntime,
      authorizeGatewayMethod(authRuntime, state, Methods.NODE_ENROLLMENT_APPROVE),
    ),
  [Methods.NODE_ENROLLMENT_REVOKE]: (p, { authRuntime }) => revokeNodeEnrollment(p, authRuntime),

  // Principal and credential management
  [Methods.PRINCIPAL_CREATE]: (p, { authRuntime }) =>
    principalCreate(p as PrincipalCreateParams, authRuntime),
  [Methods.PRINCIPAL_REUSE_RETIRED_ID]: (p, { authRuntime }) =>
    principalReuseRetiredId(p as PrincipalReuseRetiredIdParams, authRuntime),
  [Methods.PRINCIPAL_BIND_NATIVE_OWNER]: (p, { authRuntime }) =>
    principalBindNativeOwner(p as PrincipalBindNativeOwnerParams, authRuntime),
  [Methods.PRINCIPAL_LIST]: (_p, { authRuntime }) => principalList(authRuntime),
  [Methods.PRINCIPAL_GRANT]: (p, { authRuntime }) =>
    principalGrant(p as PrincipalGrantParams, authRuntime),
  [Methods.PRINCIPAL_REVOKE_ROLE]: (p, { authRuntime }) =>
    principalRevokeRole(p as PrincipalRevokeRoleParams, authRuntime),
  [Methods.PRINCIPAL_RETIRE]: (p, { authRuntime }) =>
    principalRetire(p as PrincipalRetireParams, authRuntime),
  [Methods.CREDENTIAL_ISSUE]: (p, { authRuntime }) =>
    credentialIssue(p as CredentialIssueParams, authRuntime),
  [Methods.CREDENTIAL_LIST]: (p, { authRuntime }) =>
    credentialList(p as CredentialListParams, authRuntime),
  [Methods.CREDENTIAL_REVOKE]: (p, { authRuntime }) =>
    credentialRevoke(p as CredentialRevokeParams, authRuntime),

  // Pairing, node deploy, and sources
  [Methods.PAIRING_CANDIDATES]: (p) => pairingCandidates(p as PairingCandidatesParams),
  [Methods.PAIRING_CREATE]: (p, { authRuntime }) =>
    pairingCreate(p as PairingCreateParams, authRuntime),
  [Methods.NODE_DEPLOY]: (p) => handleNodeDeploy(p),
  [Methods.NODE_DRAIN]: (p) => nodeDrain(p as NodeDrainParams),
  [Methods.SOURCES_STATUS]: async (p, { authRuntime, method, state }) => {
    const caller = sourceRpcCaller(authRuntime, state, method);
    const result = await sourcesStatus(p as SourcesStatusParams);
    caller.authorize();
    return result;
  },
  [Methods.SOURCES_SYNC]: (p, { authRuntime, method, state }) =>
    sourcesSync(p as SourcesSyncParams, sourceRpcCaller(authRuntime, state, method)),
  [Methods.SOURCES_PIN]: (p, { authRuntime, method, state }) =>
    sourcesPin(p as SourcesPinParams, sourceRpcCaller(authRuntime, state, method)),
  [Methods.SOURCES_UNPIN]: (p, { authRuntime, method, state }) =>
    sourcesUnpin(p as SourcesUnpinParams, sourceRpcCaller(authRuntime, state, method)),
};
