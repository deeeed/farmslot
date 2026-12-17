import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking } from 'react-native';

import {
  type ConfigProjectsResult,
  type DispatchQueueListResult,
  isTerminalRunStatus,
  Methods,
  monitoredPRUrl,
  parseGitHubPullUrl,
  type PRMonitor,
  type PRProjectMonitorPolicy,
  type PRPushListResult,
  type PRReviewIntent,
  type PRReviewSubmission,
  prReviewWorkflow,
  type PRRulePreview,
  type PRRulePreviewResult,
  type PRRulesListResult,
  type PRTriggerRule,
  type PRWatchListResult,
  type Run,
  type RunGetResult,
  type RunListRow,
  type SlotStatus,
  viewChoiceField,
} from '@farmslot/protocol';
import {
  type CommandMethod,
  type ResourceQuery,
  resourceQuery,
} from '@farmslot/protocol/client-cache';
import { type ReviewDispatchViewModel, reviewLineagesForPR } from '@farmslot/review-dispatch';

import { useViewChoice, useViewToggle } from '../../components/view-state';
import { useConfigurationProjects } from '../../hooks/useConfigurationProjects';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { readConfiguration } from '../../lib/configuration-resources';
import type { GatewayClient, GatewayHttpAuthHeaders } from '../../lib/gateway-client';
import {
  buildCompanionZeroSlotActions,
  buildPRMonitorConfig,
  buildPRProjectPolicyPayload,
  buildPRRequest,
  effectivePRRequest,
  newPRExecution,
  newPRMonitorDraft,
  newPRRequestDraft,
  type PRMonitorDraft,
  type PRRequestDraft,
  qaRequestFromReview,
  validatePRRepair,
} from '../../lib/pr-automation';
import {
  prPushInstallation,
  registerPRPushDevice,
  usePRPushDeviceState,
} from '../../lib/pr-push-device';
import { getResourceCache } from '../../lib/resource-cache';
import { readErrorMessage } from '../../lib/resource-read-status';
import { useAttentionPrefsStore } from '../../store/attention-prefs';
import { useConnectionStore } from '../../store/connection';
import { useFleetStore } from '../../store/fleet';
import { heldConnectionCurrent } from '../../store/held-connection';
import { useRunStore } from '../../store/runs';

type Tab = 'monitors' | 'reviews' | 'rules' | 'policies' | 'attention';
const EMPTY_SLOTS: SlotStatus[] = [];
let requestSequence = 0;
type Editor =
  | { kind: 'monitor'; original?: PRMonitor }
  | { kind: 'policy'; original?: PRProjectMonitorPolicy }
  | { kind: 'repair'; original: PRMonitor }
  | { kind: 'request' };
interface Snapshot {
  client: GatewayClient;
  profileId: string;
  authHeaders: GatewayHttpAuthHeaders;
  generation: number;
  watches: PRWatchListResult;
  reviews: PRRulesListResult;
  queue: DispatchQueueListResult;
  push: PRPushListResult;
  farms: ConfigProjectsResult;
}

export function usePRAutomationController(
  params: { monitorId?: string; notificationId?: string; attentionId?: string } = {},
) {
  const router = useRouter();
  const client = useConnectionStore((state) => state.client);
  const connection = useConnectionStore((state) => state.status);
  const profileId = useConnectionStore((state) => state.activeProfileId);
  const authHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const pushError = usePRPushDeviceState((state) => state.error);
  const [installationId, setInstallationId] = useState('');
  useEffect(() => {
    void prPushInstallation().then(setInstallationId, (error) =>
      usePRPushDeviceState.getState().setError(String(error)),
    );
  }, []);
  const slots = useFleetStore((state) => state.fleet?.slots ?? EMPTY_SLOTS);
  const runs = useRunStore((state) => state.runs);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const configuration = useConfigurationProjects();
  const configurationRef = useRef(configuration);
  configurationRef.current = configuration;
  useEffect(() => {
    setSnapshot((current) =>
      current ? { ...current, farms: configuration.data ?? { projects: [] } } : current,
    );
  }, [configuration.data]);
  const watchesQuery = useMemo(() => resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST), []);
  const rulesQuery = useMemo(() => resourceQuery<PRRulesListResult>(Methods.PR_RULES_LIST), []);
  const queueQuery = useMemo(
    () => resourceQuery<DispatchQueueListResult>(Methods.DISPATCH_QUEUE_LIST),
    [],
  );
  const pushQuery = useMemo(() => resourceQuery<PRPushListResult>(Methods.PR_PUSH_LIST), []);
  const watchesState = useResourceQuery(watchesQuery);
  const rulesState = useResourceQuery(rulesQuery);
  const queueState = useResourceQuery(queueQuery);
  const pushState = useResourceQuery(pushQuery);
  const resourcesReady = [watchesState, rulesState, queueState, pushState].every(
    (state) => state.status === 'ready',
  );
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useViewChoice(
    viewChoiceField<Tab>(
      'prTab',
      params.attentionId ? 'attention' : params.notificationId ? 'rules' : 'monitors',
      ['monitors', 'reviews', 'rules', 'policies', 'attention'],
    ),
  );
  const [teamId, setTeamId] = useState('');
  const [history, setHistory] = useViewToggle('pr-history');
  const [editor, setEditor] = useState<Editor>();
  const [executionPicker, attachExecutionPicker] = useState<ReviewDispatchViewModel>();
  const [, refreshExecutionPicker] = useState(0);
  useEffect(
    () =>
      executionPicker?.subscribe(() => {
        refreshExecutionPicker((revision) => revision + 1);
      }),
    [executionPicker],
  );
  const [monitorDraft, setMonitorDraft] = useState(newPRMonitorDraft);
  const [requestDraft, setRequestDraft] = useState(newPRRequestDraft);
  const [preview, setPreview] = useState<PRRulePreview>();
  const [linkVisit, setLinkVisit] = useState(0);
  const requestKey = useRef<string | undefined>(undefined);
  const mutation = useRef<symbol | undefined>(undefined);
  const draftScope = useRef({ client, profileId, authHeaders });
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const scope = useRef({
    client,
    profileId,
    generation: client?.connectionGeneration,
    connected: connection === 'connected',
  });
  scope.current = {
    client,
    profileId,
    generation: client?.connectionGeneration,
    connected: connection === 'connected',
  };

  useEffect(() => {
    if (params.attentionId || params.notificationId || params.monitorId) setTeamId('');
    if (params.attentionId) setTab('attention');
    else if (params.notificationId) setTab('rules');
    else if (params.monitorId) setTab('monitors');
  }, [params.monitorId, params.notificationId, params.attentionId]);

  useEffect(() => {
    const subscription = Linking.addEventListener('url', ({ url }) => {
      if (!url.split('?')[0].endsWith('/pr-automation')) return;
      // A repeated tap on the same link must reveal its item even though route params are unchanged.
      setLinkVisit((visit) => visit + 1);
      if (url.includes('attentionId=')) {
        setTab('attention');
        setTeamId('');
      } else if (url.includes('notificationId=')) {
        setTab('rules');
        setTeamId('');
      } else if (url.includes('monitorId=')) {
        setTab('monitors');
        setTeamId('');
      }
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    draftScope.current = { client, profileId, authHeaders };
    setSnapshot(undefined);
    setActionError('');
    setEditor(undefined);
    setTeamId('');
    setMonitorDraft(newPRMonitorDraft());
    setRequestDraft(newPRRequestDraft());
    requestKey.current = undefined;
  }, [client, profileId, authHeaders]);

  useEffect(() => {
    setPreview(undefined);
    mutation.current = undefined;
    setBusy(false);
  }, [client, connection, profileId, authHeaders]);

  useEffect(() => {
    const states = [watchesState, rulesState, queueState, pushState];
    setLoading(states.some((state) => state.status === 'loading'));
    setError(
      states
        .map((state) => readErrorMessage(state, heldConnectionCurrent()))
        .filter((message): message is string => Boolean(message))
        .join('; '),
    );
    if (!client || !watchesState.data || !rulesState.data || !queueState.data || !pushState.data) {
      setSnapshot(undefined);
      return;
    }
    setSnapshot({
      client,
      profileId,
      authHeaders,
      generation: client.connectionGeneration,
      watches: watchesState.data,
      reviews: rulesState.data,
      queue: queueState.data,
      push: pushState.data,
      farms: configurationRef.current.data ?? { projects: [] },
    });
  }, [client, profileId, authHeaders, watchesState, rulesState, queueState, pushState]);

  useEffect(() => {
    const cache = getResourceCache();
    refreshRef.current = async () => {
      if (!cache || connection !== 'connected') return;
      const retryFailed = <T>(query: ResourceQuery<T>) =>
        cache.read(query).error ? cache.retry(query) : undefined;
      await Promise.all([
        retryFailed(watchesQuery),
        retryFailed(rulesQuery),
        retryFailed(queueQuery),
        retryFailed(pushQuery),
        configurationRef.current.error
          ? readConfiguration<ConfigProjectsResult>(Methods.CONFIG_PROJECTS, {})
          : undefined,
      ]);
    };
    return () => {
      refreshRef.current = async () => {};
    };
  }, [client, connection, profileId, watchesQuery, rulesQuery, queueQuery, pushQuery]);
  const data =
    snapshot?.client === client &&
    snapshot.profileId === profileId &&
    snapshot.authHeaders === authHeaders
      ? snapshot
      : undefined;
  const current =
    data?.generation === client?.connectionGeneration &&
    connection === 'connected' &&
    resourcesReady
      ? data
      : undefined;
  const disabled = busy || !current || !!error;
  const effectiveRequest = useMemo(
    () => effectivePRRequest(requestDraft, data?.reviews.teams ?? [], data?.farms.projects ?? []),
    [requestDraft, data?.reviews.teams, data?.farms.projects],
  );
  const requestReviewLineages = useMemo(() => {
    const pr = parseGitHubPullUrl(requestDraft.url);
    return pr
      ? reviewLineagesForPR(runs, { host: 'github.com', repo: pr.repo, number: pr.number })
      : [];
  }, [runs, requestDraft.url]);
  const mutate = useCallback(
    async <T>(method: CommandMethod, params: unknown): Promise<T | undefined> => {
      if (!client || mutation.current || client.connectionState !== 'connected' || !resourcesReady)
        return;
      const cache = getResourceCache();
      if (
        !cache ||
        [
          cache.read(watchesQuery),
          cache.read(rulesQuery),
          cache.read(queueQuery),
          cache.read(pushQuery),
        ].some((state) => state.status !== 'ready')
      )
        return;
      const captured = scope.current;
      const token = Symbol();
      mutation.current = token;
      setBusy(true);
      setActionError('');
      const stillCurrent = () =>
        scope.current.client === captured.client &&
        scope.current.profileId === captured.profileId &&
        scope.current.generation === captured.generation &&
        scope.current.connected;
      try {
        const result = await client.request<T>(method, params, 120_000);
        if (!stillCurrent()) return;
        return stillCurrent() ? result : undefined;
      } catch (error) {
        if (stillCurrent()) setActionError(error instanceof Error ? error.message : String(error));
        return undefined;
      } finally {
        if (mutation.current === token) {
          mutation.current = undefined;
          setBusy(false);
        }
      }
    },
    [client, resourcesReady, watchesQuery, rulesQuery, queueQuery, pushQuery],
  );
  const fail = (error: unknown) =>
    setActionError(error instanceof Error ? error.message : String(error));
  const openMonitor = (original?: PRMonitor) => {
    setMonitorDraft(newPRMonitorDraft(original));
    setEditor({ kind: 'monitor', original });
    setActionError('');
  };
  const openPolicy = (original?: PRProjectMonitorPolicy) => {
    setMonitorDraft(newPRMonitorDraft(undefined, original));
    setEditor({ kind: 'policy', original });
    setActionError('');
  };
  const openRepair = (original: PRMonitor) => {
    setMonitorDraft(newPRMonitorDraft(original));
    setEditor({ kind: 'repair', original });
    setActionError('');
  };
  const openRequest = () => {
    setRequestDraft(newPRRequestDraft());
    requestKey.current = undefined;
    setEditor({ kind: 'request' });
    setActionError('');
  };
  /**
   * Run QA links its source review from the detail of the intent's run, listed or not: a
   * run.list row leaves the review out. The stored run.get serves when it is at least as new
   * as the row or, without a row, when its run has finished; otherwise one run.get is read
   * through the shared cache. When the detail cannot be read, no draft opens.
   */
  const openQA = async (intent: PRReviewIntent, row?: RunListRow) => {
    if (mutation.current) return;
    let run: Run | undefined;
    if (intent.runId) {
      const captured = scope.current;
      const stillCurrent = () =>
        scope.current.client === captured.client &&
        scope.current.profileId === captured.profileId &&
        scope.current.generation === captured.generation;
      const token = Symbol();
      mutation.current = token;
      setBusy(true);
      setActionError('');
      try {
        const cache = getResourceCache();
        if (!cache) throw new Error('The offline store is not open yet');
        const query = resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: intent.runId });
        const held = (await cache.readStored?.(query, false))?.data?.run;
        const current =
          held &&
          (row
            ? Date.parse(held.updatedAt) >= Date.parse(row.updatedAt)
            : isTerminalRunStatus(held.status));
        if (held && current) run = held;
        else {
          const state = await cache.retry(query);
          if (!state.data || state.error)
            throw new Error(state.error?.message ?? 'The review run could not be read.');
          run = state.data.run;
        }
        if (!stillCurrent()) return;
      } catch (error) {
        // Shown as this controller shows every failed action; the Run QA button stays usable.
        if (stillCurrent()) fail(error);
        return;
      } finally {
        if (mutation.current === token) {
          mutation.current = undefined;
          setBusy(false);
        }
      }
    }
    setRequestDraft(qaRequestFromReview(intent, run, useConnectionStore.getState().principalId));
    requestKey.current = undefined;
    setEditor({ kind: 'request' });
    setActionError('');
  };
  const editRequest = (patch: Partial<PRRequestDraft>) => {
    setRequestDraft((draft) => {
      const effective = effectivePRRequest(
        draft,
        current?.reviews.teams ?? [],
        current?.farms.projects ?? [],
      );
      return {
        ...draft,
        ...(patch.overrideReview
          ? { review: { ...effective.review, publishReview: draft.review.publishReview } }
          : {}),
        ...(patch.review &&
        (patch.review.workflow !== effective.review.workflow ||
          patch.review.qaProfileId !== effective.review.qaProfileId)
          ? { qaInputsText: undefined }
          : {}),
        ...(patch.overrideExecution
          ? { execution: structuredClone(effective.execution ?? newPRExecution()) }
          : {}),
        ...patch,
      };
    });
    requestKey.current = undefined;
  };
  const saveEditor = async () => {
    if (!editor || disabled) return;
    try {
      if (executionPicker && !executionPicker.canInvoke('configure')) {
        throw new Error(executionPicker.errors.join(' ') || 'Review configuration is unavailable.');
      }
      let result: unknown;
      if (editor.kind === 'request') {
        requestKey.current ??= `companion-${Date.now()}-${++requestSequence}-${Math.random().toString(36).slice(2)}`;
        result = await mutate(Methods.PR_REVIEW_REQUEST, {
          request: buildPRRequest(requestDraft, requestKey.current, effectiveRequest),
        });
      } else if (editor.kind === 'repair') {
        result = await mutate(Methods.PR_WATCH_REPAIR, {
          id: editor.original.id,
          revision: editor.original.revision,
          ...validatePRRepair(monitorDraft.project, monitorDraft.execution),
        });
      } else {
        const config = buildPRMonitorConfig(
          monitorDraft,
          editor.kind === 'monitor' ? editor.original : undefined,
          editor.kind === 'policy',
        );
        if (editor.kind === 'policy') {
          if (
            !editor.original &&
            current?.watches.projectPolicies?.some((policy) => policy.project === config.project)
          )
            throw new Error('This project already has a policy. Reopen it before editing.');
          result = await mutate(
            Methods.PR_WATCH_PROJECT_POLICY_SET,
            buildPRProjectPolicyPayload(config, monitorDraft, editor.original),
          );
        } else
          result = await mutate(
            editor.original ? Methods.PR_WATCH_CONFIGURE : Methods.PR_WATCH_SUBSCRIBE,
            {
              config,
              ...(editor.original
                ? { id: editor.original.id, revision: editor.original.revision }
                : {}),
            },
          );
      }
      if (result) setEditor(undefined);
    } catch (error) {
      fail(error);
    }
  };
  const previewRule = async (rule: PRTriggerRule) => {
    const result = await mutate<PRRulePreviewResult>(Methods.PR_RULE_PREVIEW, { id: rule.id });
    if (result) setPreview(result.preview);
  };
  const toggleRule = async (rule: PRTriggerRule) => {
    if (
      !rule.enabled &&
      (!preview?.complete ||
        preview.ruleId !== rule.id ||
        preview.ruleRevision !== rule.revision ||
        preview.teamRevision !==
          current?.reviews.teams.find((team) => team.id === rule.config.teamId)?.revision)
    )
      return;
    if (
      await mutate(Methods.PR_RULE_SET_ENABLED, {
        id: rule.id,
        revision: rule.revision,
        enabled: !rule.enabled,
        backfill: false,
      })
    )
      setPreview(undefined);
  };
  const openRun = (id: string) => router.push({ pathname: '/run/[id]', params: { id } });
  const openURL = async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      fail(error);
    }
  };
  return {
    status: error ? ('error' as const) : !current ? ('loading' as const) : ('ready' as const),
    viewModel: {
      tab,
      teamId,
      history,
      editor:
        draftScope.current.client === client &&
        draftScope.current.profileId === profileId &&
        draftScope.current.authHeaders === authHeaders
          ? editor
          : undefined,
      monitorDraft,
      requestDraft,
      executionPickerValid: executionPicker?.canInvoke('configure') ?? true,
      effectiveRequest,
      requestQaProfileRequired:
        prReviewWorkflow(effectiveRequest.review) === 'qa' &&
        !effectiveRequest.qa?.profiles.some(
          (profile) => profile.id === effectiveRequest.review.qaProfileId,
        ),
      requestReviewLineages,
      watches: data?.watches ?? { monitors: [] },
      reviews: data?.reviews ?? { teams: [], rules: [], intents: [] },
      queue: data?.queue.items ?? [],
      runs,
      slots,
      projects: [...new Set(slots.map((slot) => slot.project))].sort(),
      disabled,
      loading,
      busy,
      error,
      actionError,
      connected: connection === 'connected',
      preview,
      push: data?.push ?? { attention: [], devices: [], deliveries: [] },
      pushDevice: data?.push.devices.find((device) => device.installationId === installationId),
      pushError,
      focusedAttentionId: params.attentionId,
      focusedMonitorId: params.monitorId,
      focusedNotificationId: params.notificationId,
      linkVisit,
    },
    actions: {
      registerPush: () => {
        if (!client || disabled || mutation.current) return;
        const captured = scope.current;
        const token = Symbol();
        mutation.current = token;
        const isCurrent = () =>
          scope.current.client === captured.client &&
          scope.current.profileId === captured.profileId &&
          scope.current.generation === captured.generation &&
          scope.current.connected &&
          draftScope.current.authHeaders === authHeaders;
        setBusy(true);
        void registerPRPushDevice(
          client,
          profileId,
          useAttentionPrefsStore.getState(),
          true,
          isCurrent,
        )
          .then(
            async () => {
              if (isCurrent()) {
                usePRPushDeviceState.getState().setError('');
                await refreshRef.current();
              }
            },
            (error) => {
              if (isCurrent())
                usePRPushDeviceState
                  .getState()
                  .setError(error instanceof Error ? error.message : String(error));
            },
          )
          .finally(() => {
            if (mutation.current === token) {
              mutation.current = undefined;
              setBusy(false);
            }
          });
      },
      disablePush: () => {
        void mutate(Methods.PR_PUSH_UNREGISTER, { installationId });
      },
      acknowledgeAttention: (sourceId: string) => {
        void mutate(Methods.PR_PUSH_ACKNOWLEDGE, { sourceId });
      },
      refresh: () => {
        void refreshRef.current();
      },
      setTab: (tab: Tab) => {
        setTab(tab);
        setEditor(undefined);
      },
      setTeamId,
      setHistory,
      openMonitor,
      openPolicy,
      openRepair,
      openRequest,
      openQA: (intent: PRReviewIntent, row?: RunListRow) => {
        void openQA(intent, row);
      },
      editMonitor: (patch: Partial<PRMonitorDraft>) =>
        setMonitorDraft((draft) => ({ ...draft, ...patch })),
      editRequest,
      attachExecutionPicker,
      closeEditor: () => setEditor(undefined),
      saveEditor: () => {
        void saveEditor();
      },
      previewRule: (rule: PRTriggerRule) => {
        void previewRule(rule);
      },
      toggleRule: (rule: PRTriggerRule) => {
        void toggleRule(rule);
      },
      monitorLifecycle: (monitor: PRMonitor, lifecycle: 'active' | 'paused' | 'stopped') => {
        void mutate(Methods.PR_WATCH_LIFECYCLE, {
          id: monitor.id,
          revision: monitor.revision,
          lifecycle,
        });
      },
      refreshMonitor: (monitor: PRMonitor) => {
        void mutate(Methods.PR_WATCH_REFRESH, { id: monitor.id });
      },
      ...buildCompanionZeroSlotActions({ mutate, slots, openRepair }),
      acknowledgeIncident: (monitor: PRMonitor, incidentId: string, snooze: boolean) => {
        void mutate(Methods.PR_WATCH_ACKNOWLEDGE, {
          id: monitor.id,
          revision: monitor.revision,
          incidentId,
          ...(snooze ? { snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() } : {}),
        });
      },
      decideReview: (intent: PRReviewIntent, accept: boolean) => {
        void mutate(accept ? Methods.PR_REVIEW_ACCEPT : Methods.PR_REVIEW_DEFER, { id: intent.id });
      },
      cancelRequest: (submission: PRReviewSubmission) => {
        void mutate(Methods.PR_REVIEW_REQUEST_CANCEL, {
          id: submission.id,
          revision: submission.revision,
        });
      },
      acknowledgeNotification: (id: string) => {
        void mutate(Methods.PR_RULE_ACTION_ACKNOWLEDGE, { id });
      },
      openRun,
      openPR: (monitor: PRMonitor) => {
        void openURL(monitoredPRUrl(monitor.config.pr));
      },
    },
  };
}
export type PRAutomationController = ReturnType<typeof usePRAutomationController>;
