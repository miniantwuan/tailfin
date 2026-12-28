import { Ionicons } from '../../components/Icon';
import { BottomTabBar, Tabs } from 'expo-router/js-tabs';
import { View } from 'react-native';
import { MiniPlayer } from '../../components/MiniPlayer';
import { useToast } from '../../lib/toast';
import type { IconName } from '../../components/ui';
import { colors } from '../../lib/theme';

const icon =
  (name: IconName) =>
  ({ color, size }: { color: unknown; size: number }) => <Ionicons name={name} color={String(color ?? colors.textDim)} size={size} />;

export default function TabsLayout() {
  return (
    <Tabs
      tabBar={(props) => (
        // Measured so the Toast can sit just above the mini player, or the tab bar when nothing plays.
        <View onLayout={(e) => useToast.setState({ tabChrome: e.nativeEvent.layout.height })}>
          <MiniPlayer />
          <BottomTabBar {...props} />
        </View>
      )}
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textDim,
        tabBarStyle: { backgroundColor: colors.bg, borderTopColor: colors.border },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: icon('home') }} />
      <Tabs.Screen name="library" options={{ title: 'Library', tabBarIcon: icon('albums') }} />
      <Tabs.Screen name="watch" options={{ title: 'Watch', tabBarIcon: icon('tv') }} />
      <Tabs.Screen name="search" options={{ title: 'Search', tabBarIcon: icon('search') }} />
    </Tabs>
  );
}
