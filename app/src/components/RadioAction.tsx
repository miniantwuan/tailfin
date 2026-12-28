import { useState } from 'react';
import { Alert } from 'react-native';
import { EmptyMixError, startRadio } from '../lib/radio';
import { LabeledIcon } from './ui';

/** "Radio": Jellyfin's instant mix seeded from an album or artist. Opens Now Playing when it starts. */
export function RadioAction({ itemId, name }: { itemId: string; name: string }) {
  const [loading, setLoading] = useState(false);
  const start = async () => {
    setLoading(true);
    try {
      await startRadio({ id: itemId, name });
    } catch (err) {
      if (err instanceof EmptyMixError) Alert.alert('No radio for this yet', 'Try another album or artist.');
      else Alert.alert("Couldn't start playback", 'Check your connection to Jellyfin and try again.');
    } finally {
      setLoading(false);
    }
  };
  return <LabeledIcon icon="radio" label="Radio" loading={loading} onPress={start} />;
}
