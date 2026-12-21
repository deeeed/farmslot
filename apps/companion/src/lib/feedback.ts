import { confirmController, createConfirmApi } from './confirm';
import { createToastApi, toastController } from './toast';

/**
 * How Companion tells the operator something: `toast.*` / `showToast` for notices that hide on
 * their own, `showConfirm` / `confirmAction` for choices. Both draw through `<FeedbackOutlet>`.
 */
export const { showToast, dismissToast, toast } = createToastApi(toastController);
export const { showConfirm, confirmAction } = createConfirmApi(confirmController);
