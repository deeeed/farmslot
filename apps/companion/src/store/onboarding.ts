import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

const STORAGE_KEY = 'farmslot.onboarding.seen.v1';

interface OnboardingStore {
  /** Null until the saved answer is read. */
  seen: boolean | null;
  hydrate: () => Promise<void>;
  markSeen: () => Promise<void>;
}

export const useOnboardingStore = create<OnboardingStore>((set, get) => ({
  seen: null,
  hydrate: async () => {
    if (get().seen !== null) return;
    let seen = false;
    try {
      seen = (await AsyncStorage.getItem(STORAGE_KEY)) === 'true';
    } catch (error) {
      // Safe to recover: an unreadable answer only shows the intro once more.
      console.warn('[onboarding] Could not read whether the intro was shown.', error);
    }
    // Leaving the intro while the read ran already answered it.
    if (get().seen === null) set({ seen });
  },
  markSeen: async () => {
    if (get().seen) return;
    set({ seen: true });
    try {
      await AsyncStorage.setItem(STORAGE_KEY, 'true');
    } catch (error) {
      // Safe to recover: this session moves on and the next launch shows the intro again.
      console.warn('[onboarding] Could not remember that the intro was shown.', error);
    }
  },
}));
