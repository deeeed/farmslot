import type { ImageSourcePropType } from 'react-native';

import claude from '../../../../assets/providers/claude.png';
import cursor from '../../../../assets/providers/cursor.png';
import deepseek from '../../../../assets/providers/deepseek.png';
import gemini from '../../../../assets/providers/gemini.png';
import openai from '../../../../assets/providers/openai.png';
import pi from '../../../../assets/providers/pi.png';
import type { NativeProviderIcon } from '../../../lib/native-provider-icon';

/** Bundled provider marks, rendered with the built-in `Image`, so they ship in an OTA update. */
export const PROVIDER_ICON_SOURCES: Readonly<Record<NativeProviderIcon, ImageSourcePropType>> = {
  claude,
  cursor,
  deepseek,
  gemini,
  openai,
  pi,
};
