import { Linking } from 'react-native';

import { toast } from './feedback';

/** Opens an acceptance source outside the app; a refusal becomes an error toast. */
export function openSourceLink(url: string): void {
  void Linking.openURL(url).catch((error: Error) =>
    toast.error('Cannot open source', error.message),
  );
}
