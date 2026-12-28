import React from 'react';

const mockRouterReplace = jest.fn();
const mockAlert = jest.fn();
const mockCaptureException = jest.fn();
const mockSendReport = jest.fn();

jest.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Alert: { alert: (...args: unknown[]) => mockAlert(...args) },
  StyleSheet: { create: (s: any) => s },
}));
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: 'GestureHandlerRootView',
}));
jest.mock('expo-router', () => ({
  Stack: Object.assign(() => null, { Screen: () => null }),
  router: { replace: (...args: unknown[]) => mockRouterReplace(...args) },
  useRouter: () => ({ replace: mockRouterReplace }),
  useSegments: () => [],
  useLocalSearchParams: () => ({}),
  useFocusEffect: () => {},
}));
jest.mock('react-native-paper', () => ({
  PaperProvider: 'PaperProvider',
  MD3LightTheme: { colors: {} },
  Button: 'Button',
}));
jest.mock('../core/db/client', () => ({
  db: {},
  expoDb: { getAllAsync: jest.fn(async () => []) },
}));
jest.mock('../core/db/coordinator', () => ({
  useDatabaseCoordinator: () => ({ isReady: true, error: null, retry: jest.fn() }),
}));
jest.mock('../core/fs/FileManager', () => ({
  FileManager: { deleteAllOwnFiles: jest.fn(async () => 0) },
}));
jest.mock('../components/uni/Toast', () => ({
  ToastProvider: 'ToastProvider',
  useToast: () => ({ show: jest.fn() }),
}));
jest.mock('@sentry/react-native', () => ({
  init: jest.fn(),
  mobileReplayIntegration: jest.fn(() => ({})),
  expoRouterIntegration: jest.fn(() => ({})),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  wrap: (c: any) => c,
}));
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-status-bar', () => ({
  StatusBar: 'StatusBar',
}));
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
}));
jest.mock('@expo-google-fonts/plus-jakarta-sans', () => ({}));
jest.mock('@expo-google-fonts/jetbrains-mono', () => ({}));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///tmp/',
  deleteAsync: jest.fn(async () => {}),
}));
jest.mock('../core/diagnostics', () => ({
  appVariant: () => 'test',
  installDiagnostics: jest.fn(),
  sendReport: (...args: unknown[]) => mockSendReport(...args),
}));

(globalThis as any).__DEV__ = false;

const { AppErrorBoundary } = require('../app/_layout');

/** Recursively collects React elements from a rendered element tree. */
function collectElements(node: any, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  out.push(node);
  if (node.props?.children !== undefined) {
    collectElements(node.props.children, out);
  }
  return out;
}

function textOf(node: any): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && node.props?.children !== undefined) {
    return textOf(node.props.children);
  }
  return '';
}

describe('AppErrorBoundary recovery behavior', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    mockRouterReplace.mockReset();
    mockAlert.mockReset();
    mockCaptureException.mockReset();
    mockSendReport.mockReset();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('renders children normally when no error has occurred', () => {
    const child = React.createElement('View', { testID: 'healthy-child' });
    const boundary = new AppErrorBoundary({ children: child });

    expect(boundary.state).toEqual({ hasError: false, error: null });
    expect(boundary.render()).toBe(child);
  });

  it('captures error state via getDerivedStateFromError and reports to Sentry in componentDidCatch', () => {
    const err = new Error('Unexpected null pointer');
    expect(AppErrorBoundary.getDerivedStateFromError(err)).toEqual({ hasError: true, error: err });

    const boundary = new AppErrorBoundary({ children: null });
    boundary.componentDidCatch(err, { componentStack: '\n  in BrokenScreen' });

    expect(consoleErrorSpy).toHaveBeenCalledWith('AppErrorBoundary caught:', err, {
      componentStack: '\n  in BrokenScreen',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(err, {
      extra: { componentStack: '\n  in BrokenScreen' },
    });
  });

  it('renders fallback UI with the error message and recovers to children when Try Again is pressed', () => {
    const child = React.createElement('View', { testID: 'recovered-child' });
    const boundary = new AppErrorBoundary({ children: child });
    boundary.state = AppErrorBoundary.getDerivedStateFromError(new Error('Render crash'));
    boundary.setState = ((partial: any) => {
      boundary.state = { ...boundary.state, ...(typeof partial === 'function' ? partial(boundary.state, boundary.props) : partial) };
    }) as any;

    const fallbackTree = boundary.render();
    expect(textOf(fallbackTree)).toContain('Something went wrong');
    expect(textOf(fallbackTree)).toContain('Render crash');

    const buttons = collectElements(fallbackTree).filter((el) => el.type === 'Button');
    const tryAgain = buttons.find((b) => textOf(b).includes('Try Again'));
    expect(tryAgain).toBeDefined();

    tryAgain.props.onPress();
    expect(boundary.state).toEqual({ hasError: false, error: null });
    expect(boundary.render()).toBe(child);
  });

  it('shows a default message when the thrown error has an empty message', () => {
    const boundary = new AppErrorBoundary({ children: null });
    boundary.state = AppErrorBoundary.getDerivedStateFromError(new Error(''));

    expect(textOf(boundary.render())).toContain('An unexpected error occurred.');
  });

  it('Reload App calls router.replace("/") and alerts the user if router throws', () => {
    const boundary = new AppErrorBoundary({ children: null });
    boundary.state = AppErrorBoundary.getDerivedStateFromError(new Error('Boom'));

    const buttons = collectElements(boundary.render()).filter((el) => el.type === 'Button');
    const reloadBtn = buttons.find((b) => textOf(b).includes('Reload App'));
    expect(reloadBtn).toBeDefined();

    reloadBtn.props.onPress();
    expect(mockRouterReplace).toHaveBeenCalledWith('/');
    expect(mockAlert).not.toHaveBeenCalled();

    mockRouterReplace.mockImplementationOnce(() => {
      throw new Error('Router not mounted');
    });
    reloadBtn.props.onPress();
    expect(mockAlert).toHaveBeenCalledWith('Restart Required', 'Please close and reopen the app.');
  });

  it('Send crash report invokes sendReport and alerts on both success and failure', async () => {
    const boundary = new AppErrorBoundary({ children: null });
    boundary.state = AppErrorBoundary.getDerivedStateFromError(new Error('Crash details'));

    const buttons = collectElements(boundary.render()).filter((el) => el.type === 'Button');
    const sendBtn = buttons.find((b) => textOf(b).includes('Send crash report'));
    expect(sendBtn).toBeDefined();

    mockSendReport.mockResolvedValueOnce(undefined);
    sendBtn.props.onPress();
    await new Promise((r) => setImmediate(r));
    expect(mockSendReport).toHaveBeenCalledWith('App crashed: Crash details', undefined, 'crash screen');
    expect(mockAlert).toHaveBeenCalledWith('Report sent', expect.stringMatching(/sent so it can be fixed/));

    mockAlert.mockClear();
    mockSendReport.mockRejectedValueOnce(new Error('offline'));
    sendBtn.props.onPress();
    await new Promise((r) => setImmediate(r));
    expect(mockAlert).toHaveBeenCalledWith('Could not send', expect.stringMatching(/internet connection/));
  });
});
