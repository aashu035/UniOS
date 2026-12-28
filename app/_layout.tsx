import { GestureHandlerRootView } from 'react-native-gesture-handler';
import React from 'react';
import { Stack, router } from 'expo-router';
import { PaperProvider, MD3LightTheme, Button } from 'react-native-paper';
import { expoDb } from '../core/db/client';
import { useDatabaseCoordinator } from '../core/db/coordinator';
import { colors } from '../tokens';
import { View, Text, Alert } from 'react-native';
import { useEffect, useState, useCallback } from 'react';
import { useRouter, useSegments } from 'expo-router';
import { ProfileContext } from '../core/context/ProfileContext';
import * as FileSystem from 'expo-file-system/legacy';
import { FileManager } from '../core/fs/FileManager';
import { Prefs } from '../core/settings/prefs';
import { ToastProvider } from '../components/uni/Toast';
import * as Sentry from '@sentry/react-native';
import { isRunningInExpoGo } from 'expo';
import { StatusBar } from 'expo-status-bar';
import { useFonts } from 'expo-font';
import { PlusJakartaSans_400Regular, PlusJakartaSans_500Medium, PlusJakartaSans_600SemiBold, PlusJakartaSans_700Bold, PlusJakartaSans_800ExtraBold } from '@expo-google-fonts/plus-jakarta-sans';
import { JetBrainsMono_500Medium, JetBrainsMono_700Bold } from '@expo-google-fonts/jetbrains-mono';
import { appVariant, installDiagnostics, sendReport } from '../core/diagnostics';

installDiagnostics();

Sentry.init({
  dsn: 'https://5af72a268f523c7adf67e0802a496136@o4511887364194304.ingest.us.sentry.io/4511887404367872',
  sendDefaultPii: false,
  // Split events by build so dev-client noise never mixes with the APK you use daily.
  environment: appVariant(),
  initialScope: { tags: { variant: appVariant() } },
  // Capture 100% of traces in dev/preview, reduce in production
  tracesSampleRate: __DEV__ ? 1.0 : 0.2,
  // Capture profiles for 100% of sampled traces
  profilesSampleRate: 1.0,
  // Replay 100% of errors, 10% of sessions
  replaysOnErrorSampleRate: 1.0,
  replaysSessionSampleRate: 0.1,
  integrations: [
    Sentry.mobileReplayIntegration(),
    // @ts-ignore
    Sentry.expoRouterIntegration ? Sentry.expoRouterIntegration({
      enableTimeToInitialDisplay: !isRunningInExpoGo(),
    }) : undefined,
  ].filter(Boolean) as any,
  enableNativeFramesTracking: !isRunningInExpoGo(),
  enableLogs: true,
});

const theme = {
  ...MD3LightTheme,
  colors: {
    ...MD3LightTheme.colors,
    primary: colors.light.primary,
    background: colors.light.background,
    surface: colors.light.surface,
    error: colors.light.danger,
  },
};

/**
 * Reload the app by navigating to root. In production builds with expo-updates,
 * you'd use Updates.reloadAsync(). For dev/preview builds without expo-updates,
 * we force a root navigation which re-runs the layout and re-triggers migrations.
 */
const reloadApp = () => {
  try {
    // Force the root layout to re-mount by navigating away
    router.replace('/');
  } catch {
    // If router isn't ready, alert the user to manually restart
    Alert.alert('Restart Required', 'Please close and reopen the app.');
  }
};


// ─── Top-Level Error Boundary (Runtime Rendering Crashes) ─────────────────────
class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('AppErrorBoundary caught:', error, errorInfo);
    Sentry.captureException(error, { extra: { componentStack: errorInfo.componentStack } });
  }

  render() {
    if (this.state.hasError) {
      return (
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.light.background }}>
          <Text style={{ fontSize: 22, fontWeight: 'bold', color: colors.light.danger, marginBottom: 8 }}>Something went wrong</Text>
          <Text style={{ textAlign: 'center', color: colors.light.textMuted, marginBottom: 16, paddingHorizontal: 16 }}>
            {this.state.error?.message || 'An unexpected error occurred.'}
          </Text>
          <Button mode="contained" onPress={() => this.setState({ hasError: false, error: null })} style={{ marginBottom: 8 }}>
            Try Again
          </Button>
          <Button mode="outlined" onPress={reloadApp} style={{ marginBottom: 8 }}>
            Reload App
          </Button>
          <Button
            mode="text"
            onPress={() => {
              sendReport(`App crashed: ${this.state.error?.message ?? 'unknown error'}`, undefined, 'crash screen')
                .then(() => Alert.alert('Report sent', 'Thanks. The error and app details were sent so it can be fixed.'))
                .catch(() => Alert.alert('Could not send', 'Check your internet connection and try again.'));
            }}
          >
            Send crash report
          </Button>
        </View>
      );
    }
    return this.props.children;
  }
}

// ─── Migration Error Screen (Database Startup Failures) ──────────────────────
function DatabaseErrorScreen({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const handleResetDatabase = () => {
    Alert.alert(
      'Reset Database',
      'This will delete ALL your data (courses, attendance, tasks, resources) and restart the app. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reset & Restart',
          style: 'destructive',
          onPress: async () => {
            try {
              const dbPath = `${FileSystem.documentDirectory}SQLite/unios.db`;
              for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) await FileSystem.deleteAsync(f, { idempotent: true });
              await FileManager.deleteAllOwnFiles().catch(() => 0); // uploads and photo go too, as the dialog says
              Prefs.clearAll();
              reloadApp();
            } catch (e) {
              console.error('Failed to reset database:', e);
              Alert.alert('Reset Failed', 'Could not delete the database file. Please reinstall the app.');
            }
          },
        },
      ]
    );
  };

  return (
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.light.background }}>
      <Text style={{ fontSize: 20, fontWeight: 'bold', color: colors.light.danger, marginBottom: 12 }}>Database Initialization Failed</Text>
      <Text style={{ textAlign: 'center', marginBottom: 8, color: colors.light.text }}>{error.message}</Text>
      <Text style={{ textAlign: 'center', marginBottom: 24, color: colors.light.textMuted, fontSize: 13 }}>
        This usually happens after an app update. Try retrying first. If the problem persists, resetting the database will fix it but erase all local data.
      </Text>
      <Button mode="contained" onPress={onRetry} style={{ marginBottom: 12, width: '80%' }}>
        Retry
      </Button>
      <Button mode="outlined" onPress={handleResetDatabase} style={{ width: '80%' }} textColor={colors.light.danger}>
        Reset Database (lose all data)
      </Button>
    </View>
  );
}

// ─── Root Layout ─────────────────────────────────────────────────────────────
function RootLayout() {
  const { isReady, error, retry } = useDatabaseCoordinator();
  const [fontsLoaded, fontError] = useFonts({
    PlusJakartaSans_400Regular, PlusJakartaSans_500Medium, PlusJakartaSans_600SemiBold, PlusJakartaSans_700Bold, PlusJakartaSans_800ExtraBold,
    JetBrainsMono_500Medium, JetBrainsMono_700Bold,
  });
  // A font load failure falls back to the system font rather than blocking the app.
  const fontsReady = fontsLoaded || !!fontError;
  const [hasProfile, setHasProfile] = useState<boolean | null>(null);
  const navRouter = useRouter();
  const segments = useSegments();

  useEffect(() => {
    if (isReady) {
      expoDb.getAllAsync(`SELECT id FROM students LIMIT 1`)
        .then((result) => {
          setHasProfile(result.length > 0);
        })
        .catch((e) => {
          console.error("Failed to check profile", e);
          setHasProfile(false);
        });
    }
  }, [isReady]);

  useEffect(() => {
    if (isReady && hasProfile !== null) {
      const onOnboarding = segments[0] === 'onboarding';

      if (!hasProfile && !onOnboarding) {
        expoDb.getAllAsync(`SELECT id FROM students LIMIT 1`).then((result) => {
          if (result.length > 0) {
            setHasProfile(true);
          } else {
            navRouter.replace('/onboarding');
          }
        }).catch(() => {
          navRouter.replace('/onboarding');
        });
      } else if (hasProfile && onOnboarding) {
        navRouter.replace('/(main)/today');
      }
    }
  }, [isReady, hasProfile, segments]);

  if (error) {
    return <DatabaseErrorScreen error={error} onRetry={retry} />;
  }

  if (!isReady || hasProfile === null || !fontsReady) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
        <Text>Loading UniOS...</Text>
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
    <AppErrorBoundary>
      <ProfileContext.Provider value={{ hasProfile, setHasProfile }}>
        <PaperProvider theme={theme}>
          {/* Dark clock and icons on the light app background ("auto" follows the colour scheme). */}
          <StatusBar style="auto" />
          <ToastProvider>
            <Stack screenOptions={{ headerShown: false }}>
              <Stack.Screen name="(main)" />
              <Stack.Screen name="onboarding" />
              <Stack.Screen name="search" options={{ presentation: 'modal' }} />
              <Stack.Screen name="resource/viewer" options={{ animation: 'fade' }} />
              <Stack.Screen name="add" options={{ presentation: 'transparentModal', animation: 'fade', contentStyle: { backgroundColor: 'transparent' } }} />
              <Stack.Screen name="course/edit" />
            </Stack>
          </ToastProvider>
        </PaperProvider>
      </ProfileContext.Provider>
    </AppErrorBoundary>
    </GestureHandlerRootView>
  );
}

export default Sentry.wrap(RootLayout);
