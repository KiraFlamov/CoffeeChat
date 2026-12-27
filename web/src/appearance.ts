export const palettes = ['espresso', 'latte', 'filter'] as const;
export type Palette = (typeof palettes)[number];
export type Appearance = {
  version: 1;
  palette: Palette;
  compact: boolean;
  feed: boolean;
  dense: boolean;
  size: number;
  radius: number;
  motion: boolean;
  avatars: boolean;
};
export function profile(palette: Palette): Appearance {
  return {
    version: 1,
    palette,
    compact: palette === 'espresso',
    feed: palette === 'filter',
    dense: palette === 'filter',
    size: 15,
    radius: palette === 'latte' ? 20 : 14,
    motion: true,
    avatars: true,
  };
}
export const appearanceKey = 'coffeechat.appearance';
export function readAppearance(): Appearance {
  try {
    const { version, palette, compact, feed, dense, size, radius, motion, avatars } = JSON.parse(
      localStorage.getItem(appearanceKey) ?? 'null',
    ) as Appearance;
    if (
      version === 1 &&
      palettes.includes(palette) &&
      [compact, feed, dense, motion, avatars].every((x) => typeof x === 'boolean') &&
      Number.isInteger(size) &&
      size >= 12 &&
      size <= 22 &&
      Number.isInteger(radius) &&
      radius >= 0 &&
      radius <= 26
    )
      return { version, palette, compact, feed, dense, size, radius, motion, avatars };
  } catch {
    /* Invalid or unavailable storage. */
  }
  return profile('espresso');
}
