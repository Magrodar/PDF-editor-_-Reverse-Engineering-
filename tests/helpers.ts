import { readFileSync } from 'node:fs';
import type { FontProvider } from '../src/lib/fonts';

const font = (f: string) => new Uint8Array(readFileSync(`src/assets/fonts/${f}`));
const files: Record<string, Uint8Array> = {
  cairo: font('Cairo_400Regular.ttf'),
  'cairo-bold': font('Cairo_700Bold.ttf'),
  amiri: font('Amiri_400Regular.ttf'),
  'amiri-bold': font('Amiri_700Bold.ttf'),
};

export const fonts: FontProvider = {
  async get(family, bold) {
    const key = `${family === 'amiri' ? 'amiri' : 'cairo'}${bold ? '-bold' : ''}`;
    return { key, bytes: files[key] };
  },
};
