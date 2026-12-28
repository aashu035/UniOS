import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import React from 'react';

// --- Lightweight synchronous React hook harness for testing function components in Node ---
type HookState = {
  slots: any[];
  effects: Array<{ deps?: readonly any[]; cb: () => void | (() => void); cleanup?: () => void }>;
};

let currentHooks: HookState | null = null;
let slotIndex = 0;

function resetHookState(): HookState {
  return { slots: [], effects: [] };
}

function flushEffects(state: HookState) {
  for (const eff of state.effects) {
    if (eff.cleanup) {
      eff.cleanup();
      eff.cleanup = undefined;
    }
    const res = eff.cb();
    if (typeof res === 'function') eff.cleanup = res;
  }
}

function depsChanged(prev?: readonly any[], next?: readonly any[]) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function mountComponent<P>(Component: (props: P) => any, initialProps: NoInfer<P>) {
  const hookState = resetHookState();
  let props = initialProps;
  let tree: any = null;

  let stateDirty = false;
  const stateSpy = jest.spyOn(React, 'useState').mockImplementation((init?: any) => {
    const target = currentHooks ?? hookState;
    const idx = slotIndex++;
    if (!(idx in target.slots)) {
      target.slots[idx] = typeof init === 'function' ? init() : init;
    }
    const setState = (val: any) => {
      const prev = target.slots[idx];
      const next = typeof val === 'function' ? val(prev) : val;
      target.slots[idx] = next;
      if (target === hookState && !Object.is(prev, next)) stateDirty = true;
    };
    return [target.slots[idx], setState] as any;
  });

  const refSpy = jest.spyOn(React, 'useRef').mockImplementation((init?: any) => {
    const target = currentHooks ?? hookState;
    const idx = slotIndex++;
    if (!(idx in target.slots)) {
      target.slots[idx] = { current: init };
    }
    return target.slots[idx];
  });

  const cbSpy = jest.spyOn(React, 'useCallback').mockImplementation((fn: any) => fn);
  const memoSpy = jest.spyOn(React, 'useMemo').mockImplementation((fn: any) => fn());

  const pendingEffects: Array<{ idx: number; cb: () => void | (() => void); deps?: readonly any[] }> = [];
  const effectSpy = jest.spyOn(React, 'useEffect').mockImplementation((cb: any, deps?: readonly any[]) => {
    if (currentHooks !== hookState) return;
    const idx = slotIndex++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      pendingEffects.push({ idx, cb, deps });
    }
  });

  const runPendingEffects = () => {
    const queue = pendingEffects.splice(0, pendingEffects.length);
    for (const item of queue) {
      const prev = hookState.effects[item.idx];
      if (prev?.cleanup) prev.cleanup();
      const cleanup = item.cb();
      hookState.effects[item.idx] = {
        deps: item.deps,
        cb: item.cb,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      };
    }
  };

  // Expand child function components (like Tap inside Sheet/MarkSheet/Card/Pill/RoundButton)
  const expand = (node: any): any => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') {
      const savedSlots = currentHooks;
      const savedIdx = slotIndex;
      const childState = resetHookState();
      currentHooks = childState;
      slotIndex = 0;
      const rendered = node.type(node.props);
      currentHooks = savedSlots;
      slotIndex = savedIdx;
      return expand(rendered);
    }
    if (node.props && 'children' in node.props) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  };

  const render = (nextProps?: P) => {
    if (nextProps !== undefined) props = nextProps;
    for (let pass = 0; pass < 5; pass++) {
      stateDirty = false;
      currentHooks = hookState;
      slotIndex = 0;
      const raw = Component(props);
      tree = expand(raw);
      runPendingEffects();
      if (!stateDirty) break;
    }
    return tree;
  };

  const unmount = () => {
    for (const eff of hookState.effects) {
      if (eff?.cleanup) eff.cleanup();
    }
    stateSpy.mockRestore();
    refSpy.mockRestore();
    cbSpy.mockRestore();
    memoSpy.mockRestore();
    effectSpy.mockRestore();
  };

  render(initialProps);
  return {
    getTree: () => tree,
    rerender: render,
    unmount,
  };
}

function findAll(node: any, predicate: (el: any) => boolean, acc: any[] = []): any[] {
  if (node == null || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  if (node.props?.children) findAll(node.props.children, predicate, acc);
  return acc;
}

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children);
  return '';
}

// --- Mocks for React Native and Expo dependencies ---
const backListeners: Array<() => boolean> = [];
const mockBackRemove = jest.fn();
const mockSetAccessibilityFocus = jest.fn();
const mockFindNodeHandle = jest.fn((_node?: any) => 4242);
const mockPush = jest.fn();
const mockBack = jest.fn();
let mockDueRows: Array<{ id: number }> = [];
let mockSuggestion: { text: string; route: string } | null = null;
let mockSearchParams: Record<string, string | undefined> = {};
let mockSemesters: Array<{ id: number; number: number; name?: string | null; type: 'odd' | 'even'; startDate?: string | null; endDate?: string | null; sgpa?: number | null; courseCount: number }> = [];

jest.mock('react-native', () => {
  const host = (name: string) => name;
  return {
    View: host('View'),
    Text: host('Text'),
    TextInput: host('TextInput'),
    Pressable: host('Pressable'),
    ScrollView: host('ScrollView'),
    Modal: host('Modal'),
    ActivityIndicator: host('ActivityIndicator'),
    KeyboardAvoidingView: host('KeyboardAvoidingView'),
    StyleSheet: {
      create: (s: any) => s,
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    },
    Platform: { select: (m: any) => m.android ?? m.default },
    useColorScheme: () => 'light',
    Animated: {
      Value: class {
        constructor(public v: number) {}
        interpolate() { return 0; }
        setValue() {}
      },
      View: host('RNAnimatedView'),
      timing: () => ({ start: (cb?: () => void) => cb?.() }),
      spring: () => ({ start: (cb?: () => void) => cb?.() }),
      subtract: () => ({ interpolate: () => 0 }),
      multiply: () => 0,
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    BackHandler: {
      addEventListener: jest.fn((event: string, handler: () => boolean) => {
        if (event === 'hardwareBackPress') backListeners.push(handler);
        return {
          remove: () => {
            mockBackRemove();
            const i = backListeners.indexOf(handler);
            if (i >= 0) backListeners.splice(i, 1);
          },
        };
      }),
    },
    AccessibilityInfo: {
      setAccessibilityFocus: (...args: any[]) => mockSetAccessibilityFocus(...args),
    },
    findNodeHandle: (node: any) => mockFindNodeHandle(node),
  };
});

jest.mock('react-native-reanimated', () => {
  const chain = () => {
    const api: any = {
      delay: () => api,
      duration: () => api,
      easing: () => api,
    };
    return api;
  };
  return {
    __esModule: true,
    default: {
      View: 'AnimatedView',
      createAnimatedComponent: (c: any) => c,
    },
    FadeIn: chain(),
    FadeInDown: chain(),
    FadeOut: chain(),
    useSharedValue: (v: any) => ({ value: v }),
    useAnimatedStyle: (fn: any) => fn(),
    useAnimatedProps: (fn: any) => fn(),
    withTiming: (v: any) => v,
    withDelay: (_d: any, v: any) => v,
    Easing: { bezier: () => (x: number) => x },
  };
});

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 16, left: 0, right: 0 }),
}));

jest.mock('react-native-svg', () => ({
  __esModule: true,
  default: 'Svg',
  Circle: 'Circle',
  Line: 'Line',
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, back: mockBack }),
  useLocalSearchParams: () => mockSearchParams,
}));

jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: 'DateTimePicker',
}));

jest.mock('../components/uni/Toast', () => ({
  useToast: () => ({ show: jest.fn() }),
}));

jest.mock('../domains/semester/repository', () => ({
  SemesterRepository: {
    listWithCourseCounts: jest.fn(() => Promise.resolve(mockSemesters)),
    addSemester: jest.fn(() => Promise.resolve()),
    updateSemester: jest.fn(() => Promise.resolve()),
  },
}));

jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../components/uni/Icon', () => ({
  Icon: 'Icon',
}));

jest.mock('../core/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          all: () => mockDueRows,
        }),
      }),
    }),
  },
}));

jest.mock('../domains/academic/snapshot', () => ({
  loadSnapshot: jest.fn(() => Promise.resolve({})),
}));

jest.mock('../domains/academic/derive', () => ({
  suggestion: jest.fn(() => mockSuggestion),
}));

import { Card, Pill, RoundButton, SectionTitle, Segmented, Tap } from '../components/uni/primitives';
import { Sheet } from '../components/uni/Sheet';
import { MarkSheet } from '../components/uni/MarkSheet';
import { UniTabBar } from '../components/uni/TabBar';
import { AlertDeck } from '../components/uni/AlertDeck';
import { NoteInput } from '../components/schedule/parts';
import SemesterForm from '../app/semester/add';

beforeEach(() => {
  backListeners.length = 0;
  mockBackRemove.mockClear();
  mockSetAccessibilityFocus.mockClear();
  mockFindNodeHandle.mockClear();
  mockPush.mockClear();
  mockBack.mockClear();
  mockDueRows = [];
  mockSuggestion = null;
  mockSearchParams = {};
  mockSemesters = [];
});

describe('Shared UI primitives accessibility semantics', () => {
  test('Tap handles onPress presence, explicit role overrides, and dynamic prop transitions', () => {
    const onPress = jest.fn();
    // Start without onPress: no forced button role
    const tap = mountComponent(Tap, {});
    expect(tap.getTree().props.accessibilityRole).toBeUndefined();

    // Transition to interactive with no explicit role: defaults to "button"
    tap.rerender({ onPress });
    expect(tap.getTree().props.accessibilityRole).toBe('button');

    // Explicit role overrides must be preserved across transitions
    for (const role of ['checkbox', 'radio', 'tab', 'link'] as const) {
      tap.rerender({ onPress, accessibilityRole: role });
      expect(tap.getTree().props.accessibilityRole).toBe(role);
    }

    // Explicit role preserved even if onPress is removed
    tap.rerender({ accessibilityRole: 'link' });
    expect(tap.getTree().props.accessibilityRole).toBe('link');

    // Removing both explicit role and onPress returns to undefined (no forced button role)
    tap.rerender({});
    expect(tap.getTree().props.accessibilityRole).toBeUndefined();
    tap.unmount();
  });

  test('Tap merges disabled with/without caller accessibilityState and toggles disabled back to false', () => {
    const onPress = jest.fn();
    // disabled={true} without caller accessibilityState
    const tap = mountComponent(Tap, { onPress, disabled: true });
    expect(tap.getTree().props.accessibilityRole).toBe('button');
    expect(tap.getTree().props.accessibilityState).toEqual({ disabled: true });

    // Toggle disabled back to false without caller accessibilityState
    tap.rerender({ onPress, disabled: false });
    expect(tap.getTree().props.accessibilityState).toEqual({ disabled: false });

    // disabled={true} + caller-supplied accessibilityState={{ selected: true }} preserves both
    tap.rerender({ onPress, disabled: true, accessibilityState: { selected: true } });
    expect(tap.getTree().props.accessibilityState).toEqual({ selected: true, disabled: true });

    // Toggle disabled back to false while keeping selected: true
    tap.rerender({ onPress, disabled: false, accessibilityState: { selected: true } });
    expect(tap.getTree().props.accessibilityState).toEqual({ selected: true, disabled: false });

    // Press-in / press-out interaction preserves accessibility semantics
    tap.getTree().props.onPressIn({});
    tap.rerender({ onPress, disabled: false, accessibilityState: { selected: true } });
    expect(tap.getTree().props.accessibilityRole).toBe('button');
    expect(tap.getTree().props.accessibilityState).toEqual({ selected: true, disabled: false });
    tap.getTree().props.onPressOut({});
    tap.rerender({ onPress, disabled: false, accessibilityState: { selected: true } });
    expect(tap.getTree().props.accessibilityState).toEqual({ selected: true, disabled: false });

    // Clearing disabled (undefined) leaves caller accessibilityState intact without forcing disabled
    tap.rerender({ onPress, accessibilityState: { selected: true } });
    expect(tap.getTree().props.accessibilityState).toEqual({ selected: true });
    tap.unmount();
  });

  test('Card and SectionTitle forward accessibility props and expose button role when interactive', () => {
    const clickableCard = mountComponent(Card, {
      onPress: () => {},
      accessibilityLabel: 'Open schedule',
      accessibilityHint: 'Shows weekly timetable',
      children: null,
    });
    expect(clickableCard.getTree().type).toBe('Pressable');
    expect(clickableCard.getTree().props.accessibilityRole).toBe('button');
    expect(clickableCard.getTree().props.accessibilityLabel).toBe('Open schedule');
    expect(clickableCard.getTree().props.accessibilityHint).toBe('Shows weekly timetable');
    clickableCard.unmount();

    const staticCard = mountComponent(Card, { children: null });
    expect(staticCard.getTree().type).toBe('View');
    staticCard.unmount();

    const sectionWithAction = mountComponent(SectionTitle, {
      title: 'Countdowns',
      action: 'All tasks',
      onAction: () => {},
      accessibilityHint: 'Opens tasks tab',
    });
    const pressables = findAll(sectionWithAction.getTree(), (n) => n.type === 'Pressable');
    expect(pressables).toHaveLength(1);
    expect(pressables[0].props.accessibilityRole).toBe('button');
    expect(pressables[0].props.accessibilityHint).toBe('Opens tasks tab');
    sectionWithAction.unmount();
  });

  test('Pill exposes button role and selected state when interactive', () => {
    const pill = mountComponent(Pill, {
      label: 'Exams',
      bg: '#000',
      fg: '#fff',
      selected: true,
      onPress: () => {},
    });
    expect(pill.getTree().type).toBe('Pressable');
    expect(pill.getTree().props.accessibilityRole).toBe('button');
    expect(pill.getTree().props.accessibilityLabel).toBe('Exams');
    expect(pill.getTree().props.accessibilityState).toEqual({ selected: true });
    pill.unmount();
  });

  test('Segmented exposes tablist container and tab items with selected state', () => {
    const seg = mountComponent(Segmented<'week' | 'month'>, {
      items: [['week', 'Week'], ['month', 'Month']] as Array<['week' | 'month', string]>,
      value: 'month',
      onChange: () => {},
    });
    expect(seg.getTree().props.accessibilityRole).toBe('tablist');
    const tabs = findAll(seg.getTree(), (n) => n.type === 'Pressable');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].props.accessibilityRole).toBe('tab');
    expect(tabs[0].props.accessibilityState).toEqual({ selected: false });
    expect(tabs[1].props.accessibilityRole).toBe('tab');
    expect(tabs[1].props.accessibilityState).toEqual({ selected: true });
    seg.unmount();
  });

  test('RoundButton handles undefined, 0, 1, and 99 badge states and hides decorative badge from AT', () => {
    const btn = mountComponent(RoundButton, { icon: 'bell', label: 'Alerts', onPress: () => {} });
    expect(btn.getTree().props.accessibilityRole).toBe('button');
    expect(btn.getTree().props.accessibilityLabel).toBe('Alerts');
    expect(findAll(btn.getTree(), (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true)).toHaveLength(0);

    // badge={0}: no badge rendered, label unchanged
    btn.rerender({ icon: 'bell', label: 'Alerts', badge: 0, onPress: () => {} });
    expect(btn.getTree().props.accessibilityLabel).toBe('Alerts');
    expect(findAll(btn.getTree(), (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true)).toHaveLength(0);

    // badge={1}: label announces count, visual badge hidden from AT and displays "1"
    btn.rerender({ icon: 'bell', label: 'Alerts', badge: 1, onPress: () => {} });
    expect(btn.getTree().props.accessibilityLabel).toBe('Alerts, 1');
    const badge1 = findAll(
      btn.getTree(),
      (n) => n.type === 'View' && n.props?.accessible === false && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants',
    );
    expect(badge1).toHaveLength(1);
    expect(textOf(badge1[0])).toBe('1');

    // badge={99}: label announces exact count 99 while visual badge caps at "9+"
    btn.rerender({ icon: 'bell', label: 'Alerts', badge: 99, onPress: () => {} });
    expect(btn.getTree().props.accessibilityLabel).toBe('Alerts, 99');
    const badge99 = findAll(
      btn.getTree(),
      (n) => n.type === 'View' && n.props?.accessible === false && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants',
    );
    expect(badge99).toHaveLength(1);
    expect(textOf(badge99[0])).toBe('9+');

    // Transition back to badge={0} clears badge
    btn.rerender({ icon: 'bell', label: 'Alerts', badge: 0, onPress: () => {} });
    expect(btn.getTree().props.accessibilityLabel).toBe('Alerts');
    expect(findAll(btn.getTree(), (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true)).toHaveLength(0);
    btn.unmount();
  });

  test('NoteInput transitions between fallback placeholder label and custom accessibilityLabel', () => {
    const onChange = jest.fn();
    const input = mountComponent(NoteInput, { value: '', onChange, placeholder: 'Room' });
    expect(input.getTree().type).toBe('TextInput');
    expect(input.getTree().props.accessibilityLabel).toBe('Room');

    // Custom accessibilityLabel overrides placeholder
    input.rerender({ value: 'JCB', onChange, placeholder: 'e.g. JCB-213', accessibilityLabel: 'Room number' });
    expect(input.getTree().props.accessibilityLabel).toBe('Room number');
    input.getTree().props.onChangeText('JCB-213');
    expect(onChange).toHaveBeenCalledWith('JCB-213');

    // Removing custom accessibilityLabel falls back to placeholder again
    input.rerender({ value: 'JCB-213', onChange, placeholder: 'Room or note' });
    expect(input.getTree().props.accessibilityLabel).toBe('Room or note');
    input.unmount();
  });

  test('SemesterForm (app/semester/add.tsx) labels every TextInput in Add and Edit modes', async () => {
    // Add mode
    mockSearchParams = {};
    mockSemesters = [{ id: 1, number: 5, name: 'Fall', type: 'odd', startDate: '2026-08-01', endDate: '2026-12-01', sgpa: null, courseCount: 4 }];
    const addForm = mountComponent(SemesterForm, {});
    await new Promise((r) => setImmediate(r));
    addForm.rerender({});

    const addInputs = findAll(addForm.getTree(), (n) => n.type === 'TextInput');
    expect(addInputs).toHaveLength(3);
    const addLabels = addInputs.map((i) => i.props.accessibilityLabel);
    expect(addLabels).toEqual(['Semester number', 'Semester name (optional)', 'SGPA']);
    for (const label of addLabels) {
      expect(typeof label).toBe('string');
      expect(label.trim().length).toBeGreaterThan(0);
    }

    // Typing into the optional semester name input updates value while preserving accessibilityLabel
    addInputs[1].props.onChangeText('Summer term');
    addForm.rerender({});
    const updatedNameInput = findAll(addForm.getTree(), (n) => n.type === 'TextInput')[1];
    expect(updatedNameInput.props.value).toBe('Summer term');
    expect(updatedNameInput.props.accessibilityLabel).toBe('Semester name (optional)');
    addForm.unmount();

    // Edit mode
    mockSearchParams = { id: '1' };
    const editForm = mountComponent(SemesterForm, {});
    await new Promise((r) => setImmediate(r));
    editForm.rerender({});
    const editInputs = findAll(editForm.getTree(), (n) => n.type === 'TextInput');
    expect(editInputs).toHaveLength(3);
    expect(editInputs.map((i) => i.props.accessibilityLabel)).toEqual([
      'Semester number',
      'Semester name (optional)',
      'SGPA',
    ]);
    expect(editInputs[1].props.value).toBe('Fall');
    editForm.unmount();
  });

  test('AlertDeck pagination dots expose button role and selected state', () => {
    const deck = mountComponent(AlertDeck, {
      cards: [
        { key: 'a', color: '#f00', tint: '#fee', icon: 'bell', eyebrow: 'E1', cta: 'Open', title: 'T1', body: 'B1' },
        { key: 'b', color: '#0f0', tint: '#efe', icon: 'bell', eyebrow: 'E2', cta: 'Open', title: 'T2', body: 'B2' },
      ],
      onOpen: () => {},
    });
    const dots = findAll(deck.getTree(), (n) => n.type === 'Pressable');
    expect(dots).toHaveLength(2);
    expect(dots[0].props.accessibilityRole).toBe('button');
    expect(dots[0].props.accessibilityState).toEqual({ selected: true });
    expect(dots[1].props.accessibilityRole).toBe('button');
    expect(dots[1].props.accessibilityState).toEqual({ selected: false });
    deck.unmount();
  });
});

describe('Overlay modal containment and accessibility semantics', () => {
  test('Sheet multi-step lifecycle: open -> modal/scrim checks -> dismiss via scrim -> reopen -> dismiss via onRequestClose -> rapid open/close/unmount', () => {
    let visible = false;
    const onClose = jest.fn(() => { visible = false; });

    const sheet = mountComponent(Sheet, { visible, onClose, title: 'Confirm' });
    expect(findAll(sheet.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);

    // Open
    visible = true;
    sheet.rerender({ visible, onClose, title: 'Confirm' });
    const modalOpen = findAll(sheet.getTree(), (n) => n.type === 'Modal')[0];
    expect(modalOpen.props.visible).toBe(true);
    const scrim = findAll(sheet.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close')[0];
    expect(scrim.props.accessibilityRole).toBe('button');
    expect(findAll(sheet.getTree(), (n) => n.type === 'View' && n.props?.accessibilityViewIsModal === true)).toHaveLength(1);
    expect(
      findAll(
        sheet.getTree(),
        (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants',
      ).length,
    ).toBeGreaterThanOrEqual(1);

    // Dismiss via scrim press
    scrim.props.onPress();
    expect(onClose).toHaveBeenCalledTimes(1);
    sheet.rerender({ visible, onClose, title: 'Confirm' });
    expect(findAll(sheet.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);

    // Reopen -> dismiss via Android BackHandler / Modal onRequestClose
    visible = true;
    sheet.rerender({ visible, onClose, title: 'Confirm' });
    expect(findAll(sheet.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(true);
    findAll(sheet.getTree(), (n) => n.type === 'Modal')[0].props.onRequestClose();
    expect(onClose).toHaveBeenCalledTimes(2);
    sheet.rerender({ visible, onClose, title: 'Confirm' });
    expect(findAll(sheet.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);

    // Rapid open/close/open/unmount without leaking BackHandler listeners
    for (let i = 0; i < 4; i++) {
      sheet.rerender({ visible: true, onClose, title: 'Confirm' });
      sheet.rerender({ visible: false, onClose, title: 'Confirm' });
    }
    sheet.rerender({ visible: true, onClose, title: 'Confirm' });
    sheet.unmount();
    expect(backListeners).toHaveLength(0);
  });

  test('MarkSheet multi-step modal lifecycle: open -> scrim dismiss -> reopen -> onRequestClose -> rapid open/close/unmount', () => {
    let visible = true;
    const onClose = jest.fn(() => { visible = false; });
    const onSave = jest.fn();

    const mark = mountComponent(MarkSheet, {
      visible,
      title: 'Operating Systems',
      current: null,
      onSave,
      onClose,
    });

    // Verify modal containment and scrim role while open
    expect(findAll(mark.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(true);
    const scrim = findAll(mark.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close')[0];
    expect(scrim.props.accessibilityRole).toBe('button');
    expect(findAll(mark.getTree(), (n) => n.type === 'View' && n.props?.accessibilityViewIsModal === true)).toHaveLength(1);

    // Dismiss via scrim press
    scrim.props.onPress();
    expect(onClose).toHaveBeenCalledTimes(1);
    mark.rerender({ visible, title: 'Operating Systems', current: null, onSave, onClose });
    expect(findAll(mark.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);

    // Reopen -> dismiss via onRequestClose
    visible = true;
    mark.rerender({ visible, title: 'Operating Systems', current: null, onSave, onClose });
    expect(findAll(mark.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(true);
    findAll(mark.getTree(), (n) => n.type === 'Modal')[0].props.onRequestClose();
    expect(onClose).toHaveBeenCalledTimes(2);
    mark.rerender({ visible, title: 'Operating Systems', current: null, onSave, onClose });
    expect(findAll(mark.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);

    // Rapid open/close/unmount
    for (let i = 0; i < 4; i++) {
      mark.rerender({ visible: true, title: 'Operating Systems', current: null, onSave, onClose });
      mark.rerender({ visible: false, title: 'Operating Systems', current: null, onSave, onClose });
    }
    mark.rerender({ visible: true, title: 'Operating Systems', current: null, onSave, onClose });
    mark.unmount();
    expect(backListeners).toHaveLength(0);
  });

  test('MarkSheet multi-branching transitions: initial disabled Save -> select status -> pick reason -> switch status -> clear -> reselect', () => {
    const onSave = jest.fn();
    const onClose = jest.fn();
    const getStatusRadios = (tree: any) => {
      const group = findAll(tree, (n) => n.type === 'View' && n.props?.accessibilityRole === 'radiogroup' && n.props?.accessibilityLabel === 'Attendance status')[0];
      return findAll(group, (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio');
    };
    const getReasonGroup = (tree: any) =>
      findAll(tree, (n) => n.type === 'View' && n.props?.accessibilityRole === 'radiogroup' && n.props?.accessibilityLabel === 'Reason')[0];
    const getSaveButton = (tree: any) =>
      findAll(tree, (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'button' && ['Pick an option', 'Save', 'Done'].includes(textOf(n)))[0];

    const mark = mountComponent(MarkSheet, {
      visible: true,
      title: 'Operating Systems',
      current: null,
      onSave,
      onClose,
    });

    // 1. Initial state: Save disabled, 1 radiogroup, all 4 status radios unselected
    const initialGroups = findAll(mark.getTree(), (n) => n.type === 'View' && n.props?.accessibilityRole === 'radiogroup');
    expect(initialGroups).toHaveLength(1);
    expect(initialGroups[0].props.accessibilityLabel).toBe('Attendance status');
    expect(getStatusRadios(mark.getTree()).map((r) => r.props.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
      { selected: false },
      { selected: false },
    ]);
    const initialSave = getSaveButton(mark.getTree());
    expect(initialSave.props.disabled).toBe(true);
    expect(initialSave.props.accessibilityState).toEqual({ disabled: true });
    expect(textOf(initialSave)).toBe('Pick an option');
    // Pressing disabled Save handler does not invoke onSave
    initialSave.props.onPress();
    expect(onSave).not.toHaveBeenCalled();

    // 2. Select "On leave" -> reveals Reason radiogroup with Medical selected, enables Save
    getStatusRadios(mark.getTree())[1].props.onPress();
    mark.rerender();
    expect(getStatusRadios(mark.getTree()).map((r) => r.props.accessibilityState)).toEqual([
      { selected: false },
      { selected: true },
      { selected: false },
      { selected: false },
    ]);
    const leaveReasonGroup = getReasonGroup(mark.getTree());
    expect(leaveReasonGroup).toBeDefined();
    const leaveReasonRadios = findAll(leaveReasonGroup, (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio');
    expect(leaveReasonRadios.map((r) => [textOf(r), r.props.accessibilityState])).toEqual([
      ['Medical', { selected: true }],
      ['Duty', { selected: false }],
    ]);
    expect(getSaveButton(mark.getTree()).props.disabled).toBe(false);
    expect(getSaveButton(mark.getTree()).props.accessibilityState).toEqual({ disabled: false });
    expect(textOf(getSaveButton(mark.getTree()))).toBe('Save');

    // 3. Pick reason chip "Duty" -> switches selected chip within Reason radiogroup
    leaveReasonRadios[1].props.onPress();
    mark.rerender();
    const leaveReasonAfter = findAll(getReasonGroup(mark.getTree()), (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio');
    expect(leaveReasonAfter.map((r) => [textOf(r), r.props.accessibilityState])).toEqual([
      ['Medical', { selected: false }],
      ['Duty', { selected: true }],
    ]);

    // 4. Switch status to "Off · class not held" -> updates both radiogroups; pick "Holiday"
    getStatusRadios(mark.getTree())[3].props.onPress();
    mark.rerender();
    expect(getStatusRadios(mark.getTree()).map((r) => r.props.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
      { selected: false },
      { selected: true },
    ]);
    const offReasonRadios = findAll(getReasonGroup(mark.getTree()), (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio');
    expect(offReasonRadios.map((r) => [textOf(r), r.props.accessibilityState])).toEqual([
      ['Cancelled', { selected: true }],
      ['Holiday', { selected: false }],
      ['Event', { selected: false }],
    ]);
    offReasonRadios[1].props.onPress();
    mark.rerender();
    const offReasonAfter = findAll(getReasonGroup(mark.getTree()), (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio');
    expect(offReasonAfter.map((r) => [textOf(r), r.props.accessibilityState])).toEqual([
      ['Cancelled', { selected: false }],
      ['Holiday', { selected: true }],
      ['Event', { selected: false }],
    ]);
    getSaveButton(mark.getTree()).props.onPress();
    expect(onSave).toHaveBeenLastCalledWith('holiday', 'Holiday');

    // 5. Switch status to "Present" -> hides Reason radiogroup, keeps Save enabled
    getStatusRadios(mark.getTree())[0].props.onPress();
    mark.rerender();
    expect(getReasonGroup(mark.getTree())).toBeUndefined();
    expect(getStatusRadios(mark.getTree())[0].props.accessibilityState).toEqual({ selected: true });
    expect(getSaveButton(mark.getTree()).props.accessibilityState).toEqual({ disabled: false });
    getSaveButton(mark.getTree()).props.onPress();
    expect(onSave).toHaveBeenLastCalledWith('present', null);

    // 6. Clear existing mark & reselect flow
    mark.rerender({
      visible: true,
      title: 'Operating Systems',
      current: 'exempt',
      currentNote: 'Medical',
      onSave,
      onClose,
    });
    expect(getStatusRadios(mark.getTree())[1].props.accessibilityState).toEqual({ selected: true });
    expect(textOf(getSaveButton(mark.getTree()))).toBe('Done');
    const removeBtn = findAll(mark.getTree(), (n) => n.type === 'Pressable' && textOf(n).includes('Remove mark'))[0];
    expect(removeBtn.props.accessibilityRole).toBe('button');
    removeBtn.props.onPress();
    expect(onSave).toHaveBeenLastCalledWith(null, null);

    // Parent clears current -> null; sheet resets to unselected + disabled Save
    mark.rerender({
      visible: true,
      title: 'Operating Systems',
      current: null,
      currentNote: null,
      onSave,
      onClose,
    });
    expect(getStatusRadios(mark.getTree()).every((r) => r.props.accessibilityState.selected === false)).toBe(true);
    expect(getReasonGroup(mark.getTree())).toBeUndefined();
    expect(getSaveButton(mark.getTree()).props.disabled).toBe(true);
    expect(getSaveButton(mark.getTree()).props.accessibilityState).toEqual({ disabled: true });

    // Reselect "Absent" -> Save enabled again and saves 'absent'
    getStatusRadios(mark.getTree())[2].props.onPress();
    mark.rerender();
    expect(getStatusRadios(mark.getTree())[2].props.accessibilityState).toEqual({ selected: true });
    expect(getSaveButton(mark.getTree()).props.disabled).toBe(false);
    expect(getSaveButton(mark.getTree()).props.accessibilityState).toEqual({ disabled: false });
    getSaveButton(mark.getTree()).props.onPress();
    expect(onSave).toHaveBeenLastCalledWith('absent', null);

    mark.unmount();
  });

  test('UniTabBar multi-branching modal lifecycle: scrim, BackHandler, onRequestClose, focus restoration, and rapid open/close/unmount without leaking listeners', async () => {
    mockDueRows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    mockSuggestion = { text: 'Mark OS lecture', route: '/attendance/mark' };

    const makeNavProps = (index = 0): any => ({
      state: {
        index,
        routes: [
          { key: 'today-1', name: 'today' },
          { key: 'schedule-1', name: 'schedule' },
          { key: 'work-1', name: 'work' },
          { key: 'menu-1', name: 'menu' },
        ],
      },
      navigation: { emit: jest.fn(() => ({ defaultPrevented: false })), navigate: jest.fn() },
    });

    const getFab = (tree: any) =>
      findAll(tree, (n) => n.type === 'Pressable' && (n.props?.accessibilityLabel === 'Create' || n.props?.accessibilityLabel === 'Close create menu') && n.props?.accessibilityState?.expanded !== undefined)[0];
    const getModal = (tree: any) => findAll(tree, (n) => n.type === 'Modal')[0];

    const bar = mountComponent(UniTabBar, makeNavProps(0));
    await new Promise((r) => setImmediate(r));
    bar.rerender();

    // Initial closed state: tablist present, FAB collapsed, no BackHandler listener, no premature focus restoration
    expect(findAll(bar.getTree(), (n) => n.type === 'View' && n.props?.accessibilityRole === 'tablist')).toHaveLength(1);
    const fabClosed = getFab(bar.getTree());
    expect(fabClosed.props.accessibilityRole).toBe('button');
    expect(fabClosed.props.accessibilityLabel).toBe('Create');
    expect(fabClosed.props.accessibilityState).toEqual({ expanded: false });
    expect(getModal(bar.getTree()).props.visible).toBe(false);
    expect(backListeners).toHaveLength(0);
    expect(mockSetAccessibilityFocus).not.toHaveBeenCalled();

    // Simulate RN attaching the native node ref to the FAB
    fabClosed.props.ref.current = { _nativeTag: 4242 };

    // 1. Open -> verify accessibilityViewIsModal, scrim role, hidden grabber, FAB expanded, 1 BackHandler listener
    fabClosed.props.onPress();
    bar.rerender();
    await new Promise((r) => setImmediate(r));
    bar.rerender();

    expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: true });
    expect(getFab(bar.getTree()).props.accessibilityLabel).toBe('Close create menu');
    const modalOpen = getModal(bar.getTree());
    expect(modalOpen.props.visible).toBe(true);
    expect(modalOpen.props.transparent).toBe(true);
    expect(modalOpen.props.statusBarTranslucent).toBe(true);
    expect(findAll(modalOpen, (n) => n.props?.accessibilityViewIsModal === true)).toHaveLength(1);
    expect(findAll(modalOpen, (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants')).toHaveLength(1);
    const scrim = findAll(modalOpen, (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close create menu')[0];
    expect(scrim.props.accessibilityRole).toBe('button');
    const modalButtons = findAll(modalOpen, (n) => n.type === 'Pressable');
    expect(modalButtons).toHaveLength(9);
    for (const btn of modalButtons) expect(btn.props.accessibilityRole).toBe('button');
    expect(backListeners).toHaveLength(1);

    // 2. Dismiss via scrim press -> verify closed, listener removed, focus restored, FAB collapsed
    scrim.props.onPress();
    bar.rerender();
    expect(getModal(bar.getTree()).props.visible).toBe(false);
    expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: false });
    expect(backListeners).toHaveLength(0);
    expect(mockFindNodeHandle).toHaveBeenCalledWith(fabClosed.props.ref.current);
    expect(mockSetAccessibilityFocus).toHaveBeenCalledWith(4242);

    // 3. Reopen -> dismiss via Android BackHandler -> verify closed, listener removed, focus restored
    mockSetAccessibilityFocus.mockClear();
    getFab(bar.getTree()).props.onPress();
    bar.rerender();
    expect(getModal(bar.getTree()).props.visible).toBe(true);
    expect(backListeners).toHaveLength(1);
    expect(backListeners[0]()).toBe(true);
    bar.rerender();
    expect(getModal(bar.getTree()).props.visible).toBe(false);
    expect(backListeners).toHaveLength(0);
    expect(mockSetAccessibilityFocus).toHaveBeenCalledWith(4242);

    // 4. Reopen -> dismiss via Modal onRequestClose -> verify closed, listener removed, focus restored
    mockSetAccessibilityFocus.mockClear();
    getFab(bar.getTree()).props.onPress();
    bar.rerender();
    expect(backListeners).toHaveLength(1);
    getModal(bar.getTree()).props.onRequestClose();
    bar.rerender();
    expect(getModal(bar.getTree()).props.visible).toBe(false);
    expect(backListeners).toHaveLength(0);
    expect(mockSetAccessibilityFocus).toHaveBeenCalledWith(4242);

    // 5. Rapid open/close toggles -> never leaks duplicate BackHandler listeners
    for (let i = 0; i < 5; i++) {
      getFab(bar.getTree()).props.onPress();
      bar.rerender();
      expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: true });
      expect(backListeners).toHaveLength(1);

      getFab(bar.getTree()).props.onPress();
      bar.rerender();
      expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: false });
      expect(backListeners).toHaveLength(0);
    }

    // 6. Open and unmount while still open -> cleanup removes BackHandler listener without leaking
    getFab(bar.getTree()).props.onPress();
    bar.rerender();
    expect(backListeners).toHaveLength(1);
    bar.unmount();
    expect(backListeners).toHaveLength(0);
  });

  test('UniTabBar Tasks badge transitions across 0, 1, and 99 due tasks and FAB collapsed -> expanded -> collapsed', async () => {
    const makeNavProps = (index: number): any => ({
      state: {
        index,
        routes: [
          { key: 'today-1', name: 'today' },
          { key: 'schedule-1', name: 'schedule' },
          { key: 'work-1', name: 'work' },
          { key: 'menu-1', name: 'menu' },
        ],
      },
      navigation: { emit: jest.fn(() => ({ defaultPrevented: false })), navigate: jest.fn() },
    });

    const getTasksTab = (tree: any) =>
      findAll(tree, (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'tab' && String(n.props?.accessibilityLabel).startsWith('Tasks'))[0];
    const getFab = (tree: any) =>
      findAll(tree, (n) => n.type === 'Pressable' && (n.props?.accessibilityLabel === 'Create' || n.props?.accessibilityLabel === 'Close create menu') && n.props?.accessibilityState?.expanded !== undefined)[0];

    // badge = 0
    mockDueRows = [];
    const bar = mountComponent(UniTabBar, makeNavProps(0));
    await new Promise((r) => setImmediate(r));
    bar.rerender(makeNavProps(0));
    expect(getTasksTab(bar.getTree()).props.accessibilityLabel).toBe('Tasks');
    expect(findAll(getTasksTab(bar.getTree()), (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true)).toHaveLength(0);

    // badge = 1 (tab index change triggers dueThisWeek refresh)
    mockDueRows = [{ id: 1 }];
    bar.rerender(makeNavProps(1));
    await new Promise((r) => setImmediate(r));
    bar.rerender(makeNavProps(1));
    const tab1 = getTasksTab(bar.getTree());
    expect(tab1.props.accessibilityLabel).toBe('Tasks, 1 due');
    const badge1 = findAll(tab1, (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true);
    expect(badge1).toHaveLength(1);
    expect(textOf(badge1[0])).toBe('1');

    // badge = 99
    mockDueRows = Array.from({ length: 99 }, (_, i) => ({ id: i + 1 }));
    bar.rerender(makeNavProps(2));
    await new Promise((r) => setImmediate(r));
    bar.rerender(makeNavProps(2));
    const tab99 = getTasksTab(bar.getTree());
    expect(tab99.props.accessibilityLabel).toBe('Tasks, 99 due');
    const badge99 = findAll(tab99, (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true);
    expect(badge99).toHaveLength(1);
    expect(textOf(badge99[0])).toBe('9+');

    // Back to badge = 0
    mockDueRows = [];
    bar.rerender(makeNavProps(3));
    await new Promise((r) => setImmediate(r));
    bar.rerender(makeNavProps(3));
    expect(getTasksTab(bar.getTree()).props.accessibilityLabel).toBe('Tasks');
    expect(findAll(getTasksTab(bar.getTree()), (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true)).toHaveLength(0);

    // FAB collapsed -> expanded -> collapsed
    expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: false });
    getFab(bar.getTree()).props.onPress();
    bar.rerender(makeNavProps(3));
    expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: true });
    getFab(bar.getTree()).props.onPress();
    bar.rerender(makeNavProps(3));
    expect(getFab(bar.getTree()).props.accessibilityState).toEqual({ expanded: false });

    bar.unmount();
  });
});

describe('Static WCAG 2.2 Level A audit across app/ and components/', () => {
  function walkTsx(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTsx(full));
      else if (/\.(tsx|jsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  test('all raw Pressable/Touchable controls have accessibilityRole and all TextInput/Input controls have programmatic labels', () => {
    const root = path.resolve(__dirname, '..');
    const files = [...walkTsx(path.join(root, 'app')), ...walkTsx(path.join(root, 'components'))].sort();
    expect(files.length).toBeGreaterThanOrEqual(49);

    const missingRoles: string[] = [];
    const missingInputLabels: string[] = [];

    for (const file of files) {
      const rel = path.relative(root, file);
      const src = fs.readFileSync(file, 'utf8');
      const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const name = node.tagName.getText(sf);
          const attrs = node.attributes.properties;
          const hasAttr = (attr: string) => attrs.some((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === attr);
          const hasSpread = attrs.some((a) => ts.isJsxSpreadAttribute(a));
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

          if (['Pressable', 'TouchableOpacity', 'TouchableHighlight', 'TouchableWithoutFeedback'].includes(name)) {
            if (!hasAttr('accessibilityRole') && !hasSpread) {
              missingRoles.push(`${rel}:${line} <${name}>`);
            }
          }
          if (['TextInput', 'Input'].includes(name)) {
            if (!hasAttr('accessibilityLabel') && !hasAttr('accessibilityLabelledBy') && !hasSpread) {
              missingInputLabels.push(`${rel}:${line} <${name}>`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(missingRoles).toEqual([]);
    expect(missingInputLabels).toEqual([]);
  });
});
