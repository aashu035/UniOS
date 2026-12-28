export const colors = {
  light: {
    background: '#FFFFFF',
    surface: '#F8F9FA',
    surfaceElevated: '#FFFFFF',
    text: '#111827',
    textMuted: '#4B5563',
    primary: '#1D61E7',     // From Stitch mockups (was Apple/Linear #111827)
    onPrimary: '#FFFFFF',
    primaryMuted: '#60a5fa',
    accent: '#0066CC',
    border: '#737A86',
    danger: '#DC2626',
    onDanger: '#FFFFFF',
    success: '#156A34',
    warning: '#9A4D00',
    leave: '#0B6981',
    attendanceStatus: {
      present: { color: '#156A34', border: '#86EFAC', bg: '#F0FDF4' },
      absent: { color: '#DC2626', border: '#FCA5A5', bg: '#FFF7F7' },
      exempt: { color: '#9A4D00', border: '#FCD34D', bg: '#FFFBEB' },
      cancelled: { color: '#4B5563', border: '#D1D5DB', bg: '#F3F4F6' }
    },
    attendanceType: {
      theory: { color: '#1D5FD6', bg: '#EFF6FF' },
      lab: { color: '#9A4D00', bg: '#FEFCE8' }
    },
    calendar: {
      weekdayGroupA: '#F0FDF4',
      weekdayGroupB: '#F5F3FF'
    }
  },
  dark: {
    background: '#09090B',
    surface: '#18181B',
    surfaceElevated: '#27272A',
    text: '#FAFAFA',
    textMuted: '#A1A1AA',
    primary: '#60A5FA',
    onPrimary: '#09090B',
    primaryMuted: '#2563EB',
    accent: '#60A5FA',
    border: '#767680',
    danger: '#F87171',
    onDanger: '#09090B',
    success: '#22C55E',
    warning: '#F59E0B',
    leave: '#22D3EE',
    attendanceStatus: {
      present: { color: '#22C55E', border: '#14532D', bg: '#052E16' },
      absent: { color: '#F87171', border: '#7F1D1D', bg: '#450A0A' },
      exempt: { color: '#F59E0B', border: '#78350F', bg: '#451A03' },
      cancelled: { color: '#9CA3AF', border: '#374151', bg: '#1F2937' }
    },
    attendanceType: {
      theory: { color: '#60A5FA', bg: '#172554' },
      lab: { color: '#FCD34D', bg: '#713F12' }
    },
    calendar: {
      weekdayGroupA: '#052E16',
      weekdayGroupB: '#2E1065'
    }
  },
  subjects: [
    { base: '#1D5FD6', bg: '#EFF6FF' }, // Blue
    { base: '#047857', bg: '#ECFDF5' }, // Green
    { base: '#9A4D00', bg: '#FFFBEB' }, // Yellow/Orange
    { base: '#6D28D9', bg: '#F5F3FF' }, // Purple
    { base: '#DC2626', bg: '#FFF7F7' }, // Red
    { base: '#0E7490', bg: '#ECFEFF' }, // Cyan
    { base: '#BE123C', bg: '#FFF1F2' }, // Rose
  ]
};
