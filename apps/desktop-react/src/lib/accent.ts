export type AccentColor =
  | 'signal'
  | 'azure'
  | 'violet'
  | 'rose'
  | 'orange'
  | 'amber'
  | 'teal'
  | 'crimson';

export interface AccentPalette {
  primary: string;
  dim: string;
  swatch: string;
  check: string;
}

export interface AccentColorOption {
  id: AccentColor;
  label: string;
  dark: AccentPalette;
  light: AccentPalette;
}

export const DEFAULT_ACCENT: AccentColor = 'signal';
export const ACCENT_STORAGE_KEY = 'htk-accent';

export const ACCENT_COLORS: AccentColorOption[] = [
  {
    id: 'signal',
    label: 'Signal lime',
    dark: {
      primary: '#c8f751',
      dim: '#2a3312',
      swatch: '#c8f751',
      check: '#0a0b0d',
    },
    light: {
      primary: '#4f7a00',
      dim: '#edf6d8',
      swatch: '#4f7a00',
      check: '#ffffff',
    },
  },
  {
    id: 'azure',
    label: 'Ocean blue',
    dark: {
      primary: '#6ea8fe',
      dim: '#14294a',
      swatch: '#6ea8fe',
      check: '#0a0b0d',
    },
    light: {
      primary: '#2563eb',
      dim: '#dbeafe',
      swatch: '#2563eb',
      check: '#ffffff',
    },
  },
  {
    id: 'violet',
    label: 'Ultra violet',
    dark: {
      primary: '#c4a5ff',
      dim: '#2c2145',
      swatch: '#c4a5ff',
      check: '#0a0b0d',
    },
    light: {
      primary: '#7c3aed',
      dim: '#ede9fe',
      swatch: '#7c3aed',
      check: '#ffffff',
    },
  },
  {
    id: 'rose',
    label: 'Rose pink',
    dark: {
      primary: '#ff86bd',
      dim: '#3d1a2c',
      swatch: '#ff86bd',
      check: '#0a0b0d',
    },
    light: {
      primary: '#db2777',
      dim: '#fce7f3',
      swatch: '#db2777',
      check: '#ffffff',
    },
  },
  {
    id: 'orange',
    label: 'Tangerine',
    dark: {
      primary: '#ff9f5a',
      dim: '#3b2414',
      swatch: '#ff9f5a',
      check: '#0a0b0d',
    },
    light: {
      primary: '#ea580c',
      dim: '#ffedd5',
      swatch: '#ea580c',
      check: '#ffffff',
    },
  },
  {
    id: 'amber',
    label: 'Amber gold',
    dark: {
      primary: '#f5b65c',
      dim: '#3a2b12',
      swatch: '#f5b65c',
      check: '#0a0b0d',
    },
    light: {
      primary: '#b45309',
      dim: '#fef3c7',
      swatch: '#b45309',
      check: '#ffffff',
    },
  },
  {
    id: 'teal',
    label: 'Teal tide',
    dark: {
      primary: '#2dd4bf',
      dim: '#11302f',
      swatch: '#2dd4bf',
      check: '#0a0b0d',
    },
    light: {
      primary: '#0d9488',
      dim: '#ccfbf1',
      swatch: '#0d9488',
      check: '#ffffff',
    },
  },
  {
    id: 'crimson',
    label: 'Crimson',
    dark: {
      primary: '#fb7185',
      dim: '#3b1b1f',
      swatch: '#fb7185',
      check: '#0a0b0d',
    },
    light: {
      primary: '#dc2626',
      dim: '#fee2e2',
      swatch: '#dc2626',
      check: '#ffffff',
    },
  },
];

export function isAccentColor(value: unknown): value is AccentColor {
  return (
    typeof value === 'string' &&
    ACCENT_COLORS.some((option) => option.id === value)
  );
}

export function accentColorOption(id: AccentColor): AccentColorOption {
  return (
    ACCENT_COLORS.find((option) => option.id === id) ?? ACCENT_COLORS[0]
  );
}

export function applyAccentColor(accent: AccentColor): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.accent = accent;
}

export function readStoredAccentColor(): AccentColor | null {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(ACCENT_STORAGE_KEY)
        : null;
    return isAccentColor(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function storeAccentColor(accent: AccentColor): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ACCENT_STORAGE_KEY, accent);
    }
  } catch {
    // Storage can be unavailable in private preview contexts.
  }
}
