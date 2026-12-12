import type { ErrorBoundaryProps } from 'expo-router';
import { ScrollView, View } from 'react-native';

import { AppText } from '@/components/foundation/app-text';
import { semanticColor, spacing } from '@/theme';

import { PrimaryButton, useScheme } from './primitives';

// the root layout and its providers may have failed to mount.
export function AppErrorFallback({ retry }: ErrorBoundaryProps) {
  const scheme = useScheme();
  return (
    <ScrollView
      style={{ backgroundColor: semanticColor('background', scheme) }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: spacing.xl }}
    >
      <View style={{ width: '100%', maxWidth: 480, alignSelf: 'center', gap: spacing.lg }}>
        <AppText variant="title2" accessibilityRole="header">Something went wrong</AppText>
        <AppText>Flint couldn’t load this screen. Try again to reopen it.</AppText>
        <PrimaryButton title="Try again" onPress={() => void retry()} />
      </View>
    </ScrollView>
  );
}
