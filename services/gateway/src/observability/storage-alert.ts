import { reportGatewayWarning } from '../chat/copilot-observer.js';
import { gatewayStorageVolumeErrors } from '../core/storage-volume.js';

/** A check that alerts once for each change of the gateway's storage volume errors. */
export function createStorageAlert(): () => void {
  let lastError = '';
  return () => {
    const error = gatewayStorageVolumeErrors().join('\n');
    if (error && error !== lastError) reportGatewayWarning('storage.unavailable', error, 'error');
    lastError = error;
  };
}
