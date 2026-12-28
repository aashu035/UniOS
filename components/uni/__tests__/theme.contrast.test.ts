import { dark, FILE_COLORS, hue, light, tint } from '../theme';
import { colors } from '../../../tokens/colors';

type RGB = [number, number, number];
type RGBA = [number, number, number, number];

function parseColor(input: string): RGBA {
  const hex = /^#([0-9a-f]{6})$/i.exec(input.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)$/i.exec(input.trim());
  if (rgba) {
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
  }
  throw new Error(`Unsupported color format: ${input}`);
}

/** Alpha-composite `fg` over an opaque `bg` in sRGB space. */
function compositeOver(fg: string, bg: string): RGB {
  const [fr, fgG, fb, fa] = parseColor(fg);
  const [br, bgG, bb, ba] = parseColor(bg);
  if (ba !== 1) throw new Error(`Base background must be opaque: ${bg}`);
  return [
    Math.round(fr * fa + br * (1 - fa)),
    Math.round(fgG * fa + bgG * (1 - fa)),
    Math.round(fb * fa + bb * (1 - fa)),
  ];
}

/** WCAG 2.2 relative luminance (https://www.w3.org/TR/WCAG22/#dfn-relative-luminance). */
function relativeLuminance([r, g, b]: RGB): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.2 contrast ratio between foreground and background (compositing translucent colors over `baseBg`). */
function contrastRatio(fg: string, bg: string, baseBg?: string): number {
  const bgRgb: RGB = baseBg ? compositeOver(bg, baseBg) : compositeOver(bg, '#000000');
  const [fr, fgG, fb, fa] = parseColor(fg);
  const fgRgb: RGB = fa < 1
    ? [
        Math.round(fr * fa + bgRgb[0] * (1 - fa)),
        Math.round(fgG * fa + bgRgb[1] * (1 - fa)),
        Math.round(fb * fa + bgRgb[2] * (1 - fa)),
      ]
    : [fr, fgG, fb];
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const AA_TEXT = 4.5;
const AA_UI = 3.0;

type ContrastCase = { label: string; fg: string; bg: string; base?: string };

describe('UniOS theme WCAG 2.2 Level AA contrast', () => {
  describe('Light palette (UniPalette)', () => {
    const textPairs: ContrastCase[] = [
      { label: 'text on bg', fg: light.text, bg: light.bg },
      { label: 'text on elev', fg: light.text, bg: light.elev },
      { label: 'text on surface', fg: light.text, bg: light.surface },
      { label: 'muted on bg', fg: light.muted, bg: light.bg },
      { label: 'muted on elev', fg: light.muted, bg: light.elev },
      { label: 'muted on surface', fg: light.muted, bg: light.surface },
      { label: 'primary on elev', fg: light.primary, bg: light.elev },
      { label: 'primary on primarySoft over elev', fg: light.primary, bg: light.primarySoft, base: light.elev },
      { label: 'onPrimary on primary', fg: light.onPrimary, bg: light.primary },
      { label: 'danger on elev', fg: light.danger, bg: light.elev },
      { label: 'onDanger on danger', fg: light.onDanger, bg: light.danger },
      { label: 'success on elev', fg: light.success, bg: light.elev },
      { label: 'success on 14% tint over elev', fg: light.success, bg: tint(light.success, 14), base: light.elev },
      { label: 'warn on elev', fg: light.warn, bg: light.elev },
      { label: 'warn on 14% tint over elev', fg: light.warn, bg: tint(light.warn, 14), base: light.elev },
      { label: 'leave on elev', fg: light.leave, bg: light.elev },
      { label: 'leave on 14% tint over elev', fg: light.leave, bg: tint(light.leave, 14), base: light.elev },
      { label: 'off on elev', fg: light.off, bg: light.elev },
      { label: 'off on 14% tint over elev', fg: light.off, bg: tint(light.off, 14), base: light.elev },
    ];

    test.each(textPairs)('$label meets WCAG 2.2 AA normal text (>= 4.5:1)', ({ fg, bg, base }) => {
      expect(contrastRatio(fg, bg, base)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const uiPairs: ContrastCase[] = [
      { label: 'border on elev', fg: light.border, bg: light.elev },
      { label: 'border on surface', fg: light.border, bg: light.surface },
      { label: 'border on bg', fg: light.border, bg: light.bg },
    ];

    test.each(uiPairs)('$label meets WCAG 2.2 SC 1.4.11 UI boundary (>= 3.0:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
    });
  });

  describe('Dark palette (UniPalette)', () => {
    const textPairs: ContrastCase[] = [
      { label: 'text on bg', fg: dark.text, bg: dark.bg },
      { label: 'text on elev', fg: dark.text, bg: dark.elev },
      { label: 'text on surface', fg: dark.text, bg: dark.surface },
      { label: 'muted on bg', fg: dark.muted, bg: dark.bg },
      { label: 'muted on elev', fg: dark.muted, bg: dark.elev },
      { label: 'muted on surface', fg: dark.muted, bg: dark.surface },
      { label: 'primary on elev', fg: dark.primary, bg: dark.elev },
      { label: 'primary on primarySoft over elev', fg: dark.primary, bg: dark.primarySoft, base: dark.elev },
      { label: 'onPrimary on primary', fg: dark.onPrimary, bg: dark.primary },
      { label: 'danger on elev', fg: dark.danger, bg: dark.elev },
      { label: 'danger on 14% tint over elev', fg: dark.danger, bg: tint(dark.danger, 14), base: dark.elev },
      { label: 'onDanger on danger', fg: dark.onDanger, bg: dark.danger },
      { label: 'success on elev', fg: dark.success, bg: dark.elev },
      { label: 'success on 14% tint over elev', fg: dark.success, bg: tint(dark.success, 14), base: dark.elev },
      { label: 'warn on elev', fg: dark.warn, bg: dark.elev },
      { label: 'warn on 14% tint over elev', fg: dark.warn, bg: tint(dark.warn, 14), base: dark.elev },
      { label: 'leave on elev', fg: dark.leave, bg: dark.elev },
      { label: 'leave on 14% tint over elev', fg: dark.leave, bg: tint(dark.leave, 14), base: dark.elev },
      { label: 'off on elev', fg: dark.off, bg: dark.elev },
      { label: 'off on 14% tint over elev', fg: dark.off, bg: tint(dark.off, 14), base: dark.elev },
    ];

    test.each(textPairs)('$label meets WCAG 2.2 AA normal text (>= 4.5:1)', ({ fg, bg, base }) => {
      expect(contrastRatio(fg, bg, base)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const uiPairs: ContrastCase[] = [
      { label: 'border on elev', fg: dark.border, bg: dark.elev },
      { label: 'border on surface', fg: dark.border, bg: dark.surface },
      { label: 'border on bg', fg: dark.border, bg: dark.bg },
    ];

    test.each(uiPairs)('$label meets WCAG 2.2 SC 1.4.11 UI boundary (>= 3.0:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
    });
  });

  describe('Category hues and file colors', () => {
    test.each(Object.entries(hue))('hue.%s (%s) meets 4.5:1 against #FFFFFF', (_name, hex) => {
      expect(contrastRatio(hex, '#FFFFFF')).toBeGreaterThanOrEqual(AA_TEXT);
    });

    test.each(Object.entries(FILE_COLORS))('FILE_COLORS.%s (%s) meets 4.5:1 against #FFFFFF', (_name, hex) => {
      expect(contrastRatio(hex, '#FFFFFF')).toBeGreaterThanOrEqual(AA_TEXT);
    });
  });

  describe('Mirrored tokens/colors.ts', () => {
    const lightMirrorPairs: Array<[string, string, string]> = [
      ['light.text on background', colors.light.text, colors.light.background],
      ['light.textMuted on background', colors.light.textMuted, colors.light.background],
      ['light.textMuted on surface', colors.light.textMuted, colors.light.surface],
      ['light.primary on background', colors.light.primary, colors.light.background],
      ['light.onPrimary on primary', colors.light.onPrimary, colors.light.primary],
      ['light.danger on background', colors.light.danger, colors.light.background],
      ['light.onDanger on danger', colors.light.onDanger, colors.light.danger],
      ['light.success on background', colors.light.success, colors.light.background],
      ['light.warning on background', colors.light.warning, colors.light.background],
      ['light.leave on background', colors.light.leave, colors.light.background],
      ['light.attendanceStatus.present on bg', colors.light.attendanceStatus.present.color, colors.light.attendanceStatus.present.bg],
      ['light.attendanceStatus.absent on bg', colors.light.attendanceStatus.absent.color, colors.light.attendanceStatus.absent.bg],
      ['light.attendanceStatus.exempt on bg', colors.light.attendanceStatus.exempt.color, colors.light.attendanceStatus.exempt.bg],
      ['light.attendanceStatus.cancelled on bg', colors.light.attendanceStatus.cancelled.color, colors.light.attendanceStatus.cancelled.bg],
      ['light.attendanceType.theory on bg', colors.light.attendanceType.theory.color, colors.light.attendanceType.theory.bg],
      ['light.attendanceType.lab on bg', colors.light.attendanceType.lab.color, colors.light.attendanceType.lab.bg],
    ];

    test.each(lightMirrorPairs)('%s meets >= 4.5:1', (_label, fg, bg) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const darkMirrorPairs: Array<[string, string, string]> = [
      ['dark.text on background', colors.dark.text, colors.dark.background],
      ['dark.textMuted on surface', colors.dark.textMuted, colors.dark.surface],
      ['dark.primary on surface', colors.dark.primary, colors.dark.surface],
      ['dark.onPrimary on primary', colors.dark.onPrimary, colors.dark.primary],
      ['dark.danger on surface', colors.dark.danger, colors.dark.surface],
      ['dark.onDanger on danger', colors.dark.onDanger, colors.dark.danger],
      ['dark.success on surface', colors.dark.success, colors.dark.surface],
      ['dark.warning on surface', colors.dark.warning, colors.dark.surface],
      ['dark.leave on surface', colors.dark.leave, colors.dark.surface],
      ['dark.attendanceStatus.present on bg', colors.dark.attendanceStatus.present.color, colors.dark.attendanceStatus.present.bg],
      ['dark.attendanceStatus.absent on bg', colors.dark.attendanceStatus.absent.color, colors.dark.attendanceStatus.absent.bg],
      ['dark.attendanceStatus.exempt on bg', colors.dark.attendanceStatus.exempt.color, colors.dark.attendanceStatus.exempt.bg],
      ['dark.attendanceStatus.cancelled on bg', colors.dark.attendanceStatus.cancelled.color, colors.dark.attendanceStatus.cancelled.bg],
      ['dark.attendanceType.theory on bg', colors.dark.attendanceType.theory.color, colors.dark.attendanceType.theory.bg],
      ['dark.attendanceType.lab on bg', colors.dark.attendanceType.lab.color, colors.dark.attendanceType.lab.bg],
    ];

    test.each(darkMirrorPairs)('%s meets >= 4.5:1', (_label, fg, bg) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    test('light and dark borders meet >= 3.0:1 UI boundary contrast', () => {
      expect(contrastRatio(colors.light.border, colors.light.background)).toBeGreaterThanOrEqual(AA_UI);
      expect(contrastRatio(colors.light.border, colors.light.surface)).toBeGreaterThanOrEqual(AA_UI);
      expect(contrastRatio(colors.dark.border, colors.dark.surface)).toBeGreaterThanOrEqual(AA_UI);
      expect(contrastRatio(colors.dark.border, colors.dark.surfaceElevated)).toBeGreaterThanOrEqual(AA_UI);
    });

    test.each(colors.subjects.map((s, i) => [`subjects[${i}] (${s.base})`, s.base, s.bg] as const))(
      '%s meets >= 4.5:1 against #FFFFFF and its tinted bg',
      (_label, base, bg) => {
        expect(contrastRatio(base, '#FFFFFF')).toBeGreaterThanOrEqual(AA_TEXT);
        expect(contrastRatio(base, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      },
    );
  });
});
