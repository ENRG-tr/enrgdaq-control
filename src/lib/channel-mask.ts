// Helpers for the CAEN digitizer `channel_enable_mask` key in run templates.
// Templates may contain unquoted placeholders like {MV_THRESHOLD}, so they are
// not always valid TOML: read and rewrite the key with a line regex instead.

export const DEFAULT_CHANNEL_COUNT = 8;

/** Channel selection for a run type's CAEN digitizer templates. */
export interface ChannelMaskInfo {
  supported: boolean;
  mask: number | null;
  channelCount: number;
}

const MASK_LINE = /^(\s*channel_enable_mask\s*=\s*)([^#\n]*)/m;

export function hasChannelEnableMask(config: string): boolean {
  return MASK_LINE.test(config);
}

/** The literal mask in a config, or null if absent or not a number (e.g. a placeholder). */
export function parseChannelEnableMask(config: string): number | null {
  const match = config.match(MASK_LINE);
  if (!match) return null;
  const raw = match[2].trim().replace(/_/g, '').toLowerCase();
  let value: number;
  if (/^0b[01]+$/.test(raw)) value = parseInt(raw.slice(2), 2);
  else if (/^0x[0-9a-f]+$/.test(raw)) value = parseInt(raw.slice(2), 16);
  else if (/^\d+$/.test(raw)) value = parseInt(raw, 10);
  else return null;
  return Number.isSafeInteger(value) ? value : null;
}

export function formatChannelMask(mask: number, channelCount: number): string {
  return '0b' + mask.toString(2).padStart(channelCount, '0');
}

/** Replace the value of `channel_enable_mask`; configs without the key are returned unchanged. */
export function applyChannelEnableMask(config: string, mask: number): string {
  const width = Math.max(DEFAULT_CHANNEL_COUNT, mask.toString(2).length);
  return config.replace(
    MASK_LINE,
    // Keep the whitespace before an inline comment
    (_, prefix: string, value: string) =>
      `${prefix}${formatChannelMask(mask, width)}${value.match(/\s*$/)![0]}`,
  );
}

export function isValidChannelMask(mask: unknown): mask is number {
  return typeof mask === 'number' && Number.isSafeInteger(mask) && mask > 0;
}
