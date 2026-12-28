import { dark, FILE_COLORS, hue, light, tint, type UniPalette } from '../theme';
import { colors } from '../../../tokens/colors';

type RGB = [number, number, number];
type RGBA = [number, number, number, number];

function parseColor(input: string): RGBA {
  const trimmed = input.trim();

  const shortHex = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (shortHex) {
    const [r, g, b] = shortHex[1].split('').map((ch) => parseInt(ch + ch, 16));
    return [r, g, b, 1];
  }

  const hex = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }

  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*((?:\d+\.?\d*|\.\d+))\s*)?\)$/i.exec(trimmed);
  if (rgba) {
    const alpha = rgba[4] !== undefined ? Number(rgba[4]) : 1;
    if (Number.isNaN(alpha) || alpha < 0 || alpha > 1) {
      throw new Error(`Invalid alpha value in color: ${input}`);
    }
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), alpha];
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

const PALETTES: ReadonlyArray<readonly ['light' | 'dark', UniPalette]> = [
  ['light', light],
  ['dark', dark],
];

const TEXT_TOKENS = ['text', 'muted', 'primary', 'success', 'warn', 'danger', 'leave', 'off'] as const;
const SURFACES = ['bg', 'elev', 'surface'] as const;

describe('WCAG 2.2 contrast helper edge cases', () => {
  test('supports 3-digit hex shorthand identically to 6-digit hex', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255, 1]);
    expect(parseColor('#000')).toEqual([0, 0, 0, 1]);
    expect(parseColor('#09c')).toEqual([0, 153, 204, 1]);
    expect(parseColor('#AbC')).toEqual(parseColor('#AABBCC'));
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#09c', '#fff')).toBeCloseTo(contrastRatio('#0099CC', '#FFFFFF'), 5);
  });

  test('returns 1:1 for identical colors and is symmetric for opaque pairs', () => {
    expect(contrastRatio('#111827', '#111827')).toBeCloseTo(1, 5);
    expect(contrastRatio('#fff', '#FFFFFF')).toBeCloseTo(1, 5);
    expect(contrastRatio(light.primary, light.elev)).toBeCloseTo(contrastRatio(light.elev, light.primary), 5);
    expect(contrastRatio(dark.danger, dark.surface)).toBeCloseTo(contrastRatio(dark.surface, dark.danger), 5);
  });

  test('composites translucent colors differently over light vs. dark surfaces', () => {
    const black50OnLight = compositeOver('rgba(0,0,0,0.5)', '#FFFFFF');
    const black50OnDark = compositeOver('rgba(0,0,0,0.5)', '#000000');
    expect(black50OnLight).toEqual([128, 128, 128]);
    expect(black50OnDark).toEqual([0, 0, 0]);

    const white50OnDark = compositeOver('rgba(255,255,255,0.5)', '#000000');
    const white50OnLight = compositeOver('rgba(255,255,255,0.5)', '#FFFFFF');
    expect(white50OnDark).toEqual([128, 128, 128]);
    expect(white50OnLight).toEqual([255, 255, 255]);

    const tintedOnLight = contrastRatio(light.primary, tint(light.primary, 14), light.elev);
    const tintedOnDark = contrastRatio(light.primary, tint(light.primary, 14), dark.bg);
    expect(tintedOnLight).not.toBeCloseTo(tintedOnDark, 1);
    expect(tintedOnLight).toBeGreaterThanOrEqual(AA_TEXT);
  });

  test('handles fully transparent (alpha=0), leading-dot alpha, and fully opaque (alpha=1) rgba()', () => {
    expect(contrastRatio('rgba(0, 0, 0, 0)', '#FFFFFF')).toBeCloseTo(1, 5);
    expect(contrastRatio('rgba(255, 255, 255, 0)', '#09090B')).toBeCloseTo(1, 5);
    expect(contrastRatio('rgba(0, 0, 0, 1)', '#fff')).toBeCloseTo(21, 5);
    expect(parseColor('rgba(10, 20, 30, .5)')).toEqual([10, 20, 30, 0.5]);
  });

  test('throws on unsupported color formats or non-opaque base backgrounds', () => {
    expect(() => parseColor('hsl(200, 50%, 50%)')).toThrow(/Unsupported color format/);
    expect(() => parseColor('#12345')).toThrow(/Unsupported color format/);
    expect(() => parseColor('rgba(0,0,0,1.5)')).toThrow(/Invalid alpha/);
    expect(() => compositeOver('#000', 'rgba(255,255,255,0.5)')).toThrow(/Base background must be opaque/);
  });
});

describe('UniOS theme WCAG 2.2 Level AA exhaustive combinatorial matrix', () => {
  describe.each(PALETTES)('%s palette (UniPalette)', (_mode, palette) => {
    type MatrixCase = { label: string; fg: string; bg: string; base?: string };

    const matrixCases: MatrixCase[] = [];
    for (const fgKey of TEXT_TOKENS) {
      const fg = palette[fgKey];
      for (const surfaceKey of SURFACES) {
        const surface = palette[surfaceKey];
        matrixCases.push(
          { label: `${fgKey} on ${surfaceKey}`, fg, bg: surface },
          { label: `${fgKey} on tint(${fgKey}, 14) over ${surfaceKey}`, fg, bg: tint(fg, 14), base: surface },
          { label: `${fgKey} on primarySoft over ${surfaceKey}`, fg, bg: palette.primarySoft, base: surface },
        );
      }
    }

    test.each(matrixCases)('$label meets WCAG 2.2 SC 1.4.3 normal text (>= 4.5:1)', ({ fg, bg, base }) => {
      expect(contrastRatio(fg, bg, base)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const buttonCases: MatrixCase[] = [
      { label: 'onPrimary on primary', fg: palette.onPrimary, bg: palette.primary },
      { label: 'onDanger on danger', fg: palette.onDanger, bg: palette.danger },
    ];

    test.each(buttonCases)('button foreground $label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const borderCases: MatrixCase[] = SURFACES.map((surfaceKey) => ({
      label: `border on ${surfaceKey}`,
      fg: palette.border,
      bg: palette[surfaceKey],
    }));

    test.each(borderCases)('UI boundary $label meets WCAG 2.2 SC 1.4.11 (>= 3.0:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
    });
  });

  describe('Category hues and FILE_COLORS matrix', () => {
    const lightBackgrounds = [
      ['#FFFFFF', '#FFFFFF'],
      ['light.bg', light.bg],
      ['light.elev', light.elev],
      ['light.surface', light.surface],
    ] as const;

    const darkBackgrounds = [
      ['dark.bg', dark.bg],
      ['dark.elev', dark.elev],
    ] as const;

    const hueLightCases = Object.entries(hue).flatMap(([name, hex]) =>
      lightBackgrounds.map(([bgName, bgHex]) => ({
        label: `hue.${name} (${hex}) on ${bgName}`,
        fg: hex,
        bg: bgHex,
      })),
    );

    test.each(hueLightCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const hueDarkCases = Object.entries(hue).flatMap(([name, hex]) =>
      darkBackgrounds.map(([bgName, bgHex]) => ({
        label: `hue.${name} (${hex}) on ${bgName}`,
        fg: hex,
        bg: bgHex,
      })),
    );

    test.each(hueDarkCases)('$label meets WCAG 2.2 SC 1.4.11 graphical/UI (>= 3.0:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
    });

    const fileColorLightCases = Object.entries(FILE_COLORS).flatMap(([name, hex]) =>
      lightBackgrounds.map(([bgName, bgHex]) => ({
        label: `FILE_COLORS.${name} (${hex}) on ${bgName}`,
        fg: hex,
        bg: bgHex,
      })),
    );

    test.each(fileColorLightCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
    });

    const fileColorDarkCases = Object.entries(FILE_COLORS).flatMap(([name, hex]) =>
      darkBackgrounds.map(([bgName, bgHex]) => ({
        label: `FILE_COLORS.${name} (${hex}) on ${bgName}`,
        fg: hex,
        bg: bgHex,
      })),
    );

    test.each(fileColorDarkCases)('$label meets WCAG 2.2 SC 1.4.11 graphical/UI (>= 3.0:1)', ({ fg, bg }) => {
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
    });
  });

  describe('Mirrored tokens/colors.ts full matrix', () => {
    const tokenModes = [
      ['light', colors.light],
      ['dark', colors.dark],
    ] as const;

    const tokenForegrounds = ['text', 'textMuted', 'primary', 'accent', 'danger', 'success', 'warning', 'leave'] as const;
    const tokenSurfaces = ['background', 'surface', 'surfaceElevated'] as const;

    describe.each(tokenModes)('colors.%s', (mode, palette) => {
      const surfaceCases = tokenForegrounds.flatMap((fgKey) =>
        tokenSurfaces.map((surfaceKey) => ({
          label: `${mode}.${fgKey} on ${surfaceKey}`,
          fg: palette[fgKey],
          bg: palette[surfaceKey],
        })),
      );

      test.each(surfaceCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      const buttonCases = [
        { label: `${mode}.onPrimary on primary`, fg: palette.onPrimary, bg: palette.primary },
        { label: `${mode}.onDanger on danger`, fg: palette.onDanger, bg: palette.danger },
      ];

      test.each(buttonCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      const borderCases = tokenSurfaces.map((surfaceKey) => ({
        label: `${mode}.border on ${surfaceKey}`,
        fg: palette.border,
        bg: palette[surfaceKey],
      }));

      test.each(borderCases)('$label meets WCAG 2.2 SC 1.4.11 (>= 3.0:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_UI);
      });

      const statusCases = Object.entries(palette.attendanceStatus).map(([status, cfg]) => ({
        label: `${mode}.attendanceStatus.${status} color on bg`,
        fg: cfg.color,
        bg: cfg.bg,
      }));

      test.each(statusCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      const typeCases = Object.entries(palette.attendanceType).map(([kind, cfg]) => ({
        label: `${mode}.attendanceType.${kind} color on bg`,
        fg: cfg.color,
        bg: cfg.bg,
      }));

      test.each(typeCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });
    });

    describe('Error and fallback screens (app/_layout.tsx)', () => {
      const fallbackTextCases = [
        { label: 'AppErrorBoundary heading (danger on background)', fg: colors.light.danger, bg: colors.light.background },
        { label: 'AppErrorBoundary message (textMuted on background)', fg: colors.light.textMuted, bg: colors.light.background },
        { label: 'DatabaseErrorScreen error text (text on background)', fg: colors.light.text, bg: colors.light.background },
        { label: 'Error screen primary action text (primary on background)', fg: colors.light.primary, bg: colors.light.background },
        { label: 'Error screen contained button (onPrimary on primary)', fg: colors.light.onPrimary, bg: colors.light.primary },
        { label: 'Error screen destructive button (onDanger on danger)', fg: colors.light.onDanger, bg: colors.light.danger },
      ];

      test.each(fallbackTextCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      test('Error screen outlined button border meets WCAG 2.2 SC 1.4.11 (>= 3.0:1)', () => {
        expect(contrastRatio(colors.light.border, colors.light.background)).toBeGreaterThanOrEqual(AA_UI);
      });
    });

    describe('Subject tokens matrix', () => {
      const subjectCases = colors.subjects.flatMap((subject, i) => [
        { label: `subjects[${i}] (${subject.base}) on #FFFFFF`, fg: subject.base, bg: '#FFFFFF' },
        { label: `subjects[${i}] (${subject.base}) on tinted bg (${subject.bg})`, fg: subject.base, bg: subject.bg },
        { label: `subjects[${i}] (${subject.base}) on light.background`, fg: subject.base, bg: colors.light.background },
        { label: `subjects[${i}] (${subject.base}) on light.surface`, fg: subject.base, bg: colors.light.surface },
        { label: `subjects[${i}] (${subject.base}) on light.surfaceElevated`, fg: subject.base, bg: colors.light.surfaceElevated },
      ]);

      test.each(subjectCases)('$label meets WCAG 2.2 SC 1.4.3 (>= 4.5:1)', ({ fg, bg }) => {
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(AA_TEXT);
      });
    });
  });
});
