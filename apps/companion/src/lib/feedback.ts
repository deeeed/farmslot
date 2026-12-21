import { confirmController, createConfirmApi } from './confirm';
import { createToastApi, toastController } from './toast';

/**
 * How Companion tells the operator something: `toast.*` / `showToast` for notices that hide on
 * their own, `showConfirm` / `confirmAction` for choices. Both draw through `<FeedbackOutlet>`.
 */
export const { showToast, dismissToast, toast } = createToastApi(toastController);
export const { showConfirm, confirmAction } = createConfirmApi(confirmController);

/**
 * Wraps a native `<Modal>`'s `onRequestClose`. Android sends Back there, not to `BackHandler`, so
 * an open confirmation drawn in that modal gets it first and the modal closes only on the next one.
 */
export function withConfirmBack(close: () => void): () => void {
  return () => {
    if (!confirmController.back()) close();
  };
}
