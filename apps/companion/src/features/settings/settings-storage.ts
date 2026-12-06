import AsyncStorage from '@react-native-async-storage/async-storage';

import { VOICE_MODEL_STORAGE_KEY } from '../../lib/voice-copilot';
import {
  normalizeVoiceDictationEngine,
  notifyVoiceDictationEngineChanged,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
  type VoiceDictationEngine,
} from '../native-conversation/gateway-voice-dictation';

export async function readVoiceDictationEnginePreference(): Promise<VoiceDictationEngine> {
  const stored = await AsyncStorage.getItem(VOICE_DICTATION_ENGINE_STORAGE_KEY);
  return normalizeVoiceDictationEngine(stored);
}

export async function saveVoiceDictationEnginePreference(
  engine: VoiceDictationEngine,
): Promise<void> {
  await AsyncStorage.setItem(VOICE_DICTATION_ENGINE_STORAGE_KEY, engine);
  notifyVoiceDictationEngineChanged(engine);
}

export async function readStoredVoiceModelId(): Promise<string | null> {
  return AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY);
}

export async function saveStoredVoiceModelId(modelId: string): Promise<void> {
  await AsyncStorage.setItem(VOICE_MODEL_STORAGE_KEY, modelId);
}

export async function removeStoredVoiceModelId(): Promise<void> {
  await AsyncStorage.removeItem(VOICE_MODEL_STORAGE_KEY);
}
