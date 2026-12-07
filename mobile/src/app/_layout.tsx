import '../../global.css';
import { useEffect, useState } from 'react';
import { FormKeyboardProvider } from '../components/KeyboardForm';
import { Stack } from 'expo-router';
import { ActivityIndicator, Animated, AppState, Image, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from '../context/AuthContext';
import { ThemeProvider } from '../context/ThemeContext';
import { subscribeMeetings, syncMeetings } from '../utils/offlineMeetings';
import { noteActivity, sessionExpired } from '../utils/sessionActivity';

const launchColor = '#0B2928';

function LaunchScreen() {
  const [progress] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const entrance = Animated.timing(progress, { toValue: 1, duration: 300, useNativeDriver: true });
    entrance.start();
    return () => entrance.stop();
  }, [progress]);
  return (
    <View style={{ flex: 1, backgroundColor: launchColor, justifyContent: 'center', alignItems: 'center' }}>
      <Animated.View style={{ alignItems: 'center', opacity: progress, transform: [
        { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.93, 1] }) },
      ] }}>
        <Image source={require('../../assets/splash-icon.png')} style={{ width: 150, height: 150 }} resizeMode="contain" />
        <Text style={{ color: '#EAF9F6', fontSize: 23, fontWeight: '700', marginTop: 12 }}>Vifani Jamii</Text>
        <ActivityIndicator style={{ marginTop: 20 }} color="#73D8C5" accessibilityLabel="Inapakia Vifani Jamii" />
      </Animated.View>
    </View>
  );
}

function Routes() {
  const { token, group, user, role, loading, needsGroupSelection, awaitingServerVerification } = useAuth();
  const [opening, setOpening] = useState(true);
  const scope = group?.id && user?.id && role ? group.id + '_' + user.id + '_' + role : '';
  useEffect(() => {
    const timer = setTimeout(() => setOpening(false), 360);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!scope || !token || awaitingServerVerification) return;
    const controller = new AbortController();
    const run = () => {
      if (AppState.currentState === 'active' && !sessionExpired()) void syncMeetings(scope, token, controller.signal).catch(() => {});
    };
    const unsubscribe = subscribeMeetings((changed, synced) => { if (changed === scope && !synced) run(); });
    const subscription = AppState.addEventListener('change', run);
    const timer = setInterval(run, 20000);
    run();
    return () => { controller.abort(); unsubscribe(); subscription.remove(); clearInterval(timer); };
  }, [awaitingServerVerification, scope, token]);

  if (loading || opening) return <LaunchScreen />;

  return (
    <View style={{ flex: 1 }} onTouchStart={noteActivity} onTouchMove={noteActivity}>
      <Stack key={group?.id ?? 'guest'} screenOptions={{ headerShown: false, animation: 'fade' }}>
        <Stack.Protected guard={!token}>
          <Stack.Screen name="login" />
          <Stack.Screen name="register" />
        </Stack.Protected>
        <Stack.Protected guard={Boolean(token) && needsGroupSelection}>
          <Stack.Screen name="groups" />
        </Stack.Protected>
        <Stack.Protected guard={Boolean(token) && !needsGroupSelection}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="settings" />
          <Stack.Screen name="transparency" />
        </Stack.Protected>
      </Stack>
    </View>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <AuthProvider>
          <FormKeyboardProvider>
            <Routes />
          </FormKeyboardProvider>
        </AuthProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
