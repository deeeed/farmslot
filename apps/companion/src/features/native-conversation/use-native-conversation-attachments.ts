import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import type {
  NativeChatAttachmentRef,
  NativeMultimodalCapabilities,
  NativeSessionInfo,
  NativeSessionTargetParams,
} from '@farmslot/protocol';
import { nativeSendLabel } from '@farmslot/protocol/client-cache';

import {
  type CompanionDraftAttachment,
  createCompanionDraftAttachment,
  pruneSentAttachmentPreviews,
  uploadCompanionAttachment,
} from '../../lib/native-attachments';
import { mergeIncomingConversationDraft } from '../../lib/native-conversation';
import {
  isManagedSharedCacheUri,
  peekCopilotShares,
  removeCopilotShareById,
  stageSharedEntriesForComposer,
  subscribeCopilotShareQueue,
} from '../../lib/share-intake';
import {
  deleteLocalTempFile,
  getLocalFileSize,
  readLocalFileBase64,
} from '../../lib/share-intake-fs';

import type { NativeAttachmentPayloadInput } from './components/NativeAttachmentBar';
import {
  type ConversationSharedRefs,
  errorMessage,
  type GatewayClient,
  type NativeConversationParams,
  type PendingCommand,
  type PersistControlsFn,
} from './native-conversation-controller.types';
import { collectSentAttachmentPreviewPatch } from './native-conversation-controller-helpers';

interface SharedIntakeEffectInput {
  consumeSharedIntake: boolean | undefined;
  sessionId: string | undefined;
  authorityEpoch: number;
  ready: boolean;
  session: NativeSessionInfo | undefined;
  writable: boolean;
  pending: PendingCommand | undefined;
  busy: boolean;
  multimodal: NativeMultimodalCapabilities;
  refs: ConversationSharedRefs;
  attachmentsRef: MutableRefObject<CompanionDraftAttachment[]>;
  draftRef: MutableRefObject<string>;
  pendingRef: MutableRefObject<PendingCommand | undefined>;
  responsesRef: MutableRefObject<string[]>;
  setDraft: (value: string) => void;
  persist: PersistControlsFn;
  setError: (value: string) => void;
  addAttachment: (
    payload: NativeAttachmentPayloadInput,
    options?: { deferUpload?: boolean },
  ) => void;
}

function useSharedIntakeEffect(input: SharedIntakeEffectInput) {
  const {
    consumeSharedIntake,
    sessionId,
    authorityEpoch,
    ready,
    session,
    writable,
    pending,
    busy,
    multimodal,
    refs,
    attachmentsRef,
    draftRef,
    pendingRef,
    responsesRef,
    setDraft,
    persist,
    setError,
    addAttachment,
  } = input;
  const [shareQueueVersion, setShareQueueVersion] = useState(0);
  const stagingShareIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!consumeSharedIntake) return;
    return subscribeCopilotShareQueue(() => setShareQueueVersion((v) => v + 1));
  }, [consumeSharedIntake]);

  useEffect(() => {
    const canStage =
      consumeSharedIntake &&
      sessionId &&
      ready &&
      session &&
      writable &&
      nativeSendLabel(session.state) &&
      !pending &&
      !busy;
    if (!canStage) return;
    const queued = peekCopilotShares(authorityEpoch).filter(
      (entry) => !stagingShareIdsRef.current.has(entry.id),
    );
    if (queued.length === 0) return;
    for (const entry of queued) stagingShareIdsRef.current.add(entry.id);
    const keyAtStart = refs.currentStorageKey.current;
    const stillTargeted = () =>
      refs.alive.current &&
      refs.currentStorageKey.current === keyAtStart &&
      !refs.mutation.current &&
      !pendingRef.current;
    void stageSharedEntriesForComposer({
      entries: queued,
      capabilities: multimodal,
      existingAttachmentCount: attachmentsRef.current.length,
      getFileSize: getLocalFileSize,
      readAsBase64: readLocalFileBase64,
      deleteFile: deleteLocalTempFile,
      shouldContinue: stillTargeted,
      onAttach: (payload) => {
        // Keep externally shared attachments local until the user explicitly taps Send.
        addAttachment(payload, { deferUpload: true });
      },
      onApplyDraft: (text) => {
        const merged = mergeIncomingConversationDraft(draftRef.current, text, true);
        draftRef.current = merged;
        setDraft(merged);
        void persist(merged, pendingRef.current, responsesRef.current).catch((cause) => {
          if (stillTargeted()) setError(`Cannot save draft: ${errorMessage(cause)}`);
        });
      },
      onEntryAccepted: (entryId) => removeCopilotShareById(entryId),
      onNotice: (notice) => setError(notice),
    }).finally(() => {
      for (const entry of queued) stagingShareIdsRef.current.delete(entry.id);
    });
  }, [
    addAttachment,
    attachmentsRef,
    authorityEpoch,
    busy,
    consumeSharedIntake,
    draftRef,
    multimodal,
    pending,
    pendingRef,
    persist,
    ready,
    refs,
    responsesRef,
    session,
    sessionId,
    setDraft,
    setError,
    shareQueueVersion,
    writable,
  ]);
}

/** Uploads what is not staged yet; a send needs every file there. */
export async function uploadAttachmentsForSend(
  currentAttachments: readonly CompanionDraftAttachment[],
  uploadOneAttachment: (attachmentId: string) => Promise<NativeChatAttachmentRef | undefined>,
): Promise<NativeChatAttachmentRef[]> {
  if (currentAttachments.some((item) => item.status === 'uploading')) {
    throw new Error('Wait for attachments to finish uploading before sending.');
  }
  const uploadedRefs: NativeChatAttachmentRef[] = [];
  for (const item of currentAttachments) {
    const ref =
      item.status === 'uploaded' && item.ref
        ? item.ref
        : await uploadOneAttachment(item.attachmentId);
    if (!ref) {
      throw new Error(`Attachment "${item.filename}" failed to upload. Retry or remove it.`);
    }
    uploadedRefs.push(ref);
  }
  return uploadedRefs;
}

function cleanupManagedAttachmentTempFiles(
  attachments: readonly CompanionDraftAttachment[],
  sentPreviews: Record<string, string>,
): void {
  for (const item of attachments) {
    if (item.previewUri && isManagedSharedCacheUri(item.previewUri)) {
      void deleteLocalTempFile(item.previewUri);
    }
  }
  for (const uri of Object.values(sentPreviews)) {
    if (isManagedSharedCacheUri(uri)) void deleteLocalTempFile(uri);
  }
}

function useSentAttachmentPreviewRecorder(
  sentAttachmentPreviewsRef: MutableRefObject<Record<string, string>>,
  setSentAttachmentPreviews: Dispatch<SetStateAction<Record<string, string>>>,
) {
  return useCallback(
    (sentAttachments: readonly CompanionDraftAttachment[]) => {
      const previewPatch = collectSentAttachmentPreviewPatch(sentAttachments);
      if (!Object.keys(previewPatch).length) return;
      setSentAttachmentPreviews((prev) => {
        const next = pruneSentAttachmentPreviews(prev, previewPatch);
        sentAttachmentPreviewsRef.current = next;
        const retainedUris = new Set(Object.values(next));
        for (const prevUri of Object.values(prev)) {
          if (!retainedUris.has(prevUri) && isManagedSharedCacheUri(prevUri)) {
            void deleteLocalTempFile(prevUri);
          }
        }
        return next;
      });
    },
    [sentAttachmentPreviewsRef, setSentAttachmentPreviews],
  );
}

function useAttachmentOperations(input: {
  client: GatewayClient;
  sessionId: string | undefined;
  target: NativeSessionTargetParams;
  multimodal: NativeMultimodalCapabilities;
  refs: ConversationSharedRefs;
  attachmentsRef: MutableRefObject<CompanionDraftAttachment[]>;
  setAttachments: Dispatch<SetStateAction<CompanionDraftAttachment[]>>;
  setError: (value: string) => void;
}) {
  const { client, sessionId, target, multimodal, refs, attachmentsRef, setAttachments, setError } =
    input;

  const updateAttachment = useCallback(
    (attachmentId: string, patch: Partial<CompanionDraftAttachment>) => {
      const next = attachmentsRef.current.map((item) =>
        item.attachmentId === attachmentId ? { ...item, ...patch } : item,
      );
      attachmentsRef.current = next;
      if (refs.alive.current) setAttachments(next);
    },
    [attachmentsRef, refs, setAttachments],
  );

  const uploadOneAttachment = useCallback(
    async (attachmentId: string): Promise<NativeChatAttachmentRef | undefined> => {
      const current = attachmentsRef.current.find((item) => item.attachmentId === attachmentId);
      if (!current || !client || !sessionId) return undefined;
      if (current.status === 'uploaded' && current.ref) return current.ref;
      const keyAtStart = refs.currentStorageKey.current;
      updateAttachment(attachmentId, { status: 'uploading', progress: 0, error: undefined });
      try {
        const ref = await uploadCompanionAttachment(client, target, current, (progress) => {
          if (refs.currentStorageKey.current === keyAtStart) {
            updateAttachment(attachmentId, { progress });
          }
        });
        if (refs.currentStorageKey.current === keyAtStart) {
          // Drop raw base64 bytes from React state once staged on the execution node.
          updateAttachment(attachmentId, { status: 'uploaded', progress: 1, ref, base64: '' });
        }
        return ref;
      } catch (cause) {
        if (refs.currentStorageKey.current === keyAtStart) {
          updateAttachment(attachmentId, { status: 'error', error: errorMessage(cause) });
        }
        return undefined;
      }
    },
    [attachmentsRef, client, refs, sessionId, target, updateAttachment],
  );

  const addAttachment = useCallback(
    (payload: NativeAttachmentPayloadInput, options?: { deferUpload?: boolean }) => {
      const created = createCompanionDraftAttachment({
        ...payload,
        existingCount: attachmentsRef.current.length,
        capabilities: multimodal,
      });
      if (created.error || !created.attachment) {
        setError(created.error ?? 'Could not attach file.');
        return;
      }
      setError('');
      const next = [...attachmentsRef.current, created.attachment];
      attachmentsRef.current = next;
      setAttachments(next);
      if (!options?.deferUpload) void uploadOneAttachment(created.attachment.attachmentId);
    },
    [attachmentsRef, multimodal, setAttachments, setError, uploadOneAttachment],
  );

  const removeAttachment = useCallback(
    (attachmentId: string) => {
      const removed = attachmentsRef.current.find((item) => item.attachmentId === attachmentId);
      const next = attachmentsRef.current.filter((item) => item.attachmentId !== attachmentId);
      attachmentsRef.current = next;
      setAttachments(next);
      if (removed?.previewUri && isManagedSharedCacheUri(removed.previewUri)) {
        void deleteLocalTempFile(removed.previewUri);
      }
    },
    [attachmentsRef, setAttachments],
  );

  const retryAttachment = useCallback(
    (attachmentId: string) => {
      void uploadOneAttachment(attachmentId);
    },
    [uploadOneAttachment],
  );

  return { uploadOneAttachment, addAttachment, removeAttachment, retryAttachment };
}

export interface UseNativeConversationAttachmentsInput {
  params: NativeConversationParams;
  client: GatewayClient;
  authorityEpoch: number;
  storageKey: string;
  target: NativeSessionTargetParams;
  session: NativeSessionInfo | undefined;
  multimodal: NativeMultimodalCapabilities;
  writable: boolean;
  busy: boolean;
  refs: ConversationSharedRefs;
  drafts: {
    ready: boolean;
    pending: PendingCommand | undefined;
    draftRef: MutableRefObject<string>;
    pendingRef: MutableRefObject<PendingCommand | undefined>;
    responsesRef: MutableRefObject<string[]>;
    setDraft: (value: string) => void;
    persist: PersistControlsFn;
  };
  setError: (value: string) => void;
}

export function useNativeConversationAttachments(input: UseNativeConversationAttachmentsInput) {
  const { params, storageKey, authorityEpoch, drafts } = input;
  const [attachments, setAttachments] = useState<CompanionDraftAttachment[]>([]);
  const attachmentsRef = useRef<CompanionDraftAttachment[]>([]);
  const [sentAttachmentPreviews, setSentAttachmentPreviews] = useState<Record<string, string>>({});
  const sentAttachmentPreviewsRef = useRef<Record<string, string>>({});

  useEffect(() => {
    setAttachments([]);
    attachmentsRef.current = [];
    sentAttachmentPreviewsRef.current = {};
    setSentAttachmentPreviews({});
    return () => {
      cleanupManagedAttachmentTempFiles(attachmentsRef.current, sentAttachmentPreviewsRef.current);
    };
  }, [storageKey, params.draft, params.sessionId, authorityEpoch]);

  const ops = useAttachmentOperations({
    client: input.client,
    sessionId: params.sessionId,
    target: input.target,
    multimodal: input.multimodal,
    refs: input.refs,
    attachmentsRef,
    setAttachments,
    setError: input.setError,
  });
  const recordSentAttachmentPreviews = useSentAttachmentPreviewRecorder(
    sentAttachmentPreviewsRef,
    setSentAttachmentPreviews,
  );

  useSharedIntakeEffect({
    consumeSharedIntake: params.consumeSharedIntake,
    sessionId: params.sessionId,
    authorityEpoch,
    ready: drafts.ready,
    session: input.session,
    writable: input.writable,
    pending: drafts.pending,
    busy: input.busy,
    multimodal: input.multimodal,
    refs: input.refs,
    attachmentsRef,
    draftRef: drafts.draftRef,
    pendingRef: drafts.pendingRef,
    responsesRef: drafts.responsesRef,
    setDraft: drafts.setDraft,
    persist: drafts.persist,
    setError: input.setError,
    addAttachment: ops.addAttachment,
  });

  return {
    attachments,
    setAttachments,
    attachmentsRef,
    sentAttachmentPreviews,
    recordSentAttachmentPreviews,
    ...ops,
  };
}
