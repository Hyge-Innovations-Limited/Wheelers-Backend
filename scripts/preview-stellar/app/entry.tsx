// The three driver screens for listed testers, as they are in the app, in a phone-sized frame in the browser.
import { AppRegistry, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ThemeProvider } from '@/lib/theme-context';
import DriverStellarScreen from '@/app/driver/stellar';
import DriverStellarSendScreen from '@/app/driver/stellar-send';
import DriverStellarTripScreen from '@/app/driver/stellar-trip';
import { useRoute } from 'expo-router';

function Screen() {
  const { pathname } = useRoute();
  if (pathname === '/driver/stellar-trip') return <DriverStellarTripScreen />;
  if (pathname === '/driver/stellar-send') return <DriverStellarSendScreen />;
  return <DriverStellarScreen />;
}
function Preview() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <View style={{ flex: 1 }}><Screen /></View>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
AppRegistry.registerComponent('preview', () => Preview);
// The stand-in hands this page a throwaway sign-in for its seeded test driver, then the screens start.
fetch('/preview/driver-token').then((r) => r.text()).then((token) => {
  window.localStorage.setItem('wheelers.local.accessToken', token);
  AppRegistry.runApplication('preview', { rootTag: document.getElementById('root') });
});
