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

function mountComponent<P>(Component: (props: P) => any, initialProps: P) {
  const hookState = resetHookState();
  let props = initialProps;
  let tree: any = null;

  const stateSpy = jest.spyOn(React, 'useState').mockImplementation((init?: any) => {
    const idx = slotIndex++;
    if (!(idx in hookState.slots)) {
      hookState.slots[idx] = typeof init === 'function' ? init() : init;
    }
    const setState = (val: any) => {
      hookState.slots[idx] = typeof val === 'function' ? val(hookState.slots[idx]) : val;
    };
    return [hookState.slots[idx], setState] as any;
  });

  const refSpy = jest.spyOn(React, 'useRef').mockImplementation((init?: any) => {
    const idx = slotIndex++;
    if (!(idx in hookState.slots)) {
      hookState.slots[idx] = { current: init };
    }
    return hookState.slots[idx];
  });

  const cbSpy = jest.spyOn(React, 'useCallback').mockImplementation((fn: any) => fn);
  const memoSpy = jest.spyOn(React, 'useMemo').mockImplementation((fn: any) => fn());

  const pendingEffects: Array<{ idx: number; cb: () => void | (() => void); deps?: readonly any[] }> = [];
  const effectSpy = jest.spyOn(React, 'useEffect').mockImplementation((cb: any, deps?: readonly any[]) => {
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
    currentHooks = hookState;
    slotIndex = 0;
    const raw = Component(props);
    tree = expand(raw);
    runPendingEffects();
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

// --- Mocks for React Native and Expo dependencies ---
const backListeners: Array<() => boolean> = [];
const mockBackRemove = jest.fn();
const mockSetAccessibilityFocus = jest.fn();
const mockFindNodeHandle = jest.fn((_node?: any) => 4242);
const mockPush = jest.fn();
let mockDueRows: Array<{ id: number }> = [];
let mockSuggestion: { text: string; route: string } | null = null;

jest.mock('react-native', () => {
  const host = (name: string) => name;
  return {
    View: host('View'),
    Text: host('Text'),
    TextInput: host('TextInput'),
    Pressable: host('Pressable'),
    ScrollView: host('ScrollView'),
    Modal: host('Modal'),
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
  useRouter: () => ({ push: mockPush, back: jest.fn() }),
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

beforeEach(() => {
  backListeners.length = 0;
  mockBackRemove.mockClear();
  mockSetAccessibilityFocus.mockClear();
  mockFindNodeHandle.mockClear();
  mockPush.mockClear();
  mockDueRows = [];
  mockSuggestion = null;
});

describe('Shared UI primitives accessibility semantics', () => {
  test('Tap defaults to accessibilityRole="button" when onPress is provided and preserves explicit overrides', () => {
    const withPress = mountComponent(Tap, { onPress: () => {} });
    expect(withPress.getTree().props.accessibilityRole).toBe('button');
    withPress.unmount();

    const withoutPress = mountComponent(Tap, {});
    expect(withoutPress.getTree().props.accessibilityRole).toBeUndefined();
    withoutPress.unmount();

    for (const role of ['checkbox', 'radio', 'tab', 'link'] as const) {
      const custom = mountComponent(Tap, { onPress: () => {}, accessibilityRole: role });
      expect(custom.getTree().props.accessibilityRole).toBe(role);
      custom.unmount();
    }
  });

  test('Tap merges disabled into accessibilityState while preserving caller fields', () => {
    const disabledOnly = mountComponent(Tap, { onPress: () => {}, disabled: true });
    expect(disabledOnly.getTree().props.accessibilityState).toEqual({ disabled: true });
    disabledOnly.unmount();

    const merged = mountComponent(Tap, {
      onPress: () => {},
      disabled: true,
      accessibilityState: { selected: true },
    });
    expect(merged.getTree().props.accessibilityState).toEqual({ selected: true, disabled: true });
    merged.unmount();

    const enabledWithSelected = mountComponent(Tap, {
      onPress: () => {},
      disabled: false,
      accessibilityState: { selected: true },
    });
    expect(enabledWithSelected.getTree().props.accessibilityState).toEqual({ selected: true, disabled: false });
    enabledWithSelected.unmount();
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

  test('RoundButton includes badge count in accessibilityLabel and hides decorative badge view', () => {
    const withBadge = mountComponent(RoundButton, { icon: 'bell', label: 'Alerts', badge: 3, onPress: () => {} });
    expect(withBadge.getTree().props.accessibilityRole).toBe('button');
    expect(withBadge.getTree().props.accessibilityLabel).toBe('Alerts, 3');
    const hiddenViews = findAll(
      withBadge.getTree(),
      (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants',
    );
    expect(hiddenViews).toHaveLength(1);
    withBadge.unmount();

    const noBadge = mountComponent(RoundButton, { icon: 'bell', label: 'Alerts', badge: 0, onPress: () => {} });
    expect(noBadge.getTree().props.accessibilityLabel).toBe('Alerts');
    noBadge.unmount();
  });

  test('NoteInput defaults accessibilityLabel to placeholder and supports explicit override', () => {
    const fallback = mountComponent(NoteInput, { value: '', onChange: () => {}, placeholder: 'Room' });
    expect(fallback.getTree().type).toBe('TextInput');
    expect(fallback.getTree().props.accessibilityLabel).toBe('Room');
    fallback.unmount();

    const explicit = mountComponent(NoteInput, {
      value: '',
      onChange: () => {},
      placeholder: 'e.g. JCB-213',
      accessibilityLabel: 'Room number',
    });
    expect(explicit.getTree().props.accessibilityLabel).toBe('Room number');
    explicit.unmount();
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
  test('Sheet sets accessibilityViewIsModal, scrim button role, and hides decorative grip', () => {
    const sheet = mountComponent(Sheet, {
      visible: true,
      onClose: () => {},
      title: 'Confirm',
    });
    const modal = findAll(sheet.getTree(), (n) => n.type === 'Modal')[0];
    expect(modal.props.visible).toBe(true);
    const scrim = findAll(sheet.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close')[0];
    expect(scrim.props.accessibilityRole).toBe('button');

    const modalViews = findAll(sheet.getTree(), (n) => n.type === 'View' && n.props?.accessibilityViewIsModal === true);
    expect(modalViews).toHaveLength(1);

    const hiddenGrips = findAll(
      sheet.getTree(),
      (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants',
    );
    expect(hiddenGrips.length).toBeGreaterThanOrEqual(1);
    sheet.unmount();
  });

  test('MarkSheet sets accessibilityViewIsModal, scrim role, radiogroups, and disabled Save state', () => {
    const mark = mountComponent(MarkSheet, {
      visible: true,
      title: 'Operating Systems',
      current: null,
      onSave: () => {},
      onClose: () => {},
    });

    const scrim = findAll(mark.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close')[0];
    expect(scrim.props.accessibilityRole).toBe('button');

    const modalViews = findAll(mark.getTree(), (n) => n.type === 'View' && n.props?.accessibilityViewIsModal === true);
    expect(modalViews).toHaveLength(1);

    const groups = findAll(mark.getTree(), (n) => n.type === 'View' && n.props?.accessibilityRole === 'radiogroup');
    expect(groups).toHaveLength(1);
    expect(groups[0].props.accessibilityLabel).toBe('Attendance status');

    const saveBtn = findAll(mark.getTree(), (n) => n.type === 'Pressable' && n.props?.disabled === true)[0];
    expect(saveBtn.props.accessibilityRole).toBe('button');
    expect(saveBtn.props.accessibilityState).toEqual({ disabled: true });

    // Select "On leave" to reveal reason radiogroup and enable Save
    const leaveRadio = findAll(
      mark.getTree(),
      (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'radio' && String(n.props?.accessibilityLabel).startsWith('On leave'),
    )[0];
    leaveRadio.props.onPress();
    mark.rerender();

    const groupsAfter = findAll(mark.getTree(), (n) => n.type === 'View' && n.props?.accessibilityRole === 'radiogroup');
    expect(groupsAfter).toHaveLength(2);
    expect(groupsAfter[1].props.accessibilityLabel).toBe('Reason');

    const enabledSave = findAll(
      mark.getTree(),
      (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'button' && n.props?.disabled === false,
    )[0];
    expect(enabledSave.props.accessibilityState).toEqual({ disabled: false });
    mark.unmount();
  });

  test('UniTabBar exposes tablist, badge label, FAB expanded state, Modal containment, BackHandler dismissal, and focus restoration', async () => {
    mockDueRows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    mockSuggestion = { text: 'Mark OS lecture', route: '/attendance/mark' };

    const navProps: any = {
      state: {
        index: 0,
        routes: [
          { key: 'today-1', name: 'today' },
          { key: 'schedule-1', name: 'schedule' },
          { key: 'work-1', name: 'work' },
          { key: 'menu-1', name: 'menu' },
        ],
      },
      navigation: { emit: jest.fn(() => ({ defaultPrevented: false })), navigate: jest.fn() },
    };

    const bar = mountComponent(UniTabBar, navProps);
    // Wait for dueThisWeek() promise chain to resolve, then rerender
    await new Promise((r) => setImmediate(r));
    bar.rerender();

    // Tab bar container is a tablist
    const tablist = findAll(bar.getTree(), (n) => n.type === 'View' && n.props?.accessibilityRole === 'tablist');
    expect(tablist).toHaveLength(1);

    // Tasks tab announces due badge count and hides visual badge from AT
    const tasksTab = findAll(bar.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityRole === 'tab' && String(n.props?.accessibilityLabel).startsWith('Tasks'))[0];
    expect(tasksTab.props.accessibilityLabel).toBe('Tasks, 3 due');
    const hiddenBadge = findAll(tasksTab, (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true);
    expect(hiddenBadge).toHaveLength(1);

    // FAB starts collapsed and has a ref
    const fab = findAll(bar.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Create')[0];
    expect(fab.props.accessibilityRole).toBe('button');
    expect(fab.props.accessibilityState).toEqual({ expanded: false });
    // Simulate RN attaching the native node ref
    fab.props.ref.current = { _nativeTag: 4242 };

    // Modal is initially hidden
    const modalClosed = findAll(bar.getTree(), (n) => n.type === 'Modal')[0];
    expect(modalClosed.props.visible).toBe(false);
    expect(modalClosed.props.transparent).toBe(true);
    expect(modalClosed.props.statusBarTranslucent).toBe(true);
    expect(typeof modalClosed.props.onRequestClose).toBe('function');

    // Open create menu
    fab.props.onPress();
    bar.rerender();
    await new Promise((r) => setImmediate(r));
    bar.rerender();

    const fabOpen = findAll(bar.getTree(), (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close create menu' && n.props?.accessibilityState?.expanded === true);
    expect(fabOpen).toHaveLength(1);

    const modalOpen = findAll(bar.getTree(), (n) => n.type === 'Modal')[0];
    expect(modalOpen.props.visible).toBe(true);

    // Inside Modal: scrim has button role, sheet has accessibilityViewIsModal, grabber is hidden, suggested + grid + add-course all have button role
    const scrim = findAll(modalOpen, (n) => n.type === 'Pressable' && n.props?.accessibilityLabel === 'Close create menu')[0];
    expect(scrim.props.accessibilityRole).toBe('button');

    const modalSheet = findAll(modalOpen, (n) => n.props?.accessibilityViewIsModal === true);
    expect(modalSheet).toHaveLength(1);

    const hiddenGrabber = findAll(modalOpen, (n) => n.type === 'View' && n.props?.accessibilityElementsHidden === true && n.props?.importantForAccessibility === 'no-hide-descendants');
    expect(hiddenGrabber).toHaveLength(1);

    const modalButtons = findAll(modalOpen, (n) => n.type === 'Pressable');
    // 1 scrim + 1 suggested + 6 grid actions + 1 add-course = 9 buttons
    expect(modalButtons).toHaveLength(9);
    for (const btn of modalButtons) {
      expect(btn.props.accessibilityRole).toBe('button');
    }

    // Android hardware back press dismisses the menu and restores focus to FAB
    expect(backListeners).toHaveLength(1);
    const handled = backListeners[0]();
    expect(handled).toBe(true);
    bar.rerender();

    expect(findAll(bar.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);
    expect(mockBackRemove).toHaveBeenCalled();
    expect(mockFindNodeHandle).toHaveBeenCalledWith(fab.props.ref.current);
    expect(mockSetAccessibilityFocus).toHaveBeenCalledWith(4242);

    // Re-open and dismiss via Modal onRequestClose to verify focus restoration again
    mockSetAccessibilityFocus.mockClear();
    fab.props.onPress();
    bar.rerender();
    findAll(bar.getTree(), (n) => n.type === 'Modal')[0].props.onRequestClose();
    bar.rerender();
    expect(findAll(bar.getTree(), (n) => n.type === 'Modal')[0].props.visible).toBe(false);
    expect(mockSetAccessibilityFocus).toHaveBeenCalledWith(4242);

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
