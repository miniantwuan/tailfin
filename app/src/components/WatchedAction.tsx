import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { video } from '../lib/jellyfin';
import { LabeledIcon } from './ui';

/** "Mark watched" / "Watched" toggle for a movie, show or episode. Updates right away, rolls back if Jellyfin refuses. */
export function WatchedAction({ itemId, played }: { itemId: string; played?: boolean }) {
  const qc = useQueryClient();
  const [on, setOn] = useState(Boolean(played));
  const pending = useRef(false);
  useEffect(() => setOn(Boolean(played)), [played]);
  const toggle = async () => {
    if (pending.current) return;
    pending.current = true;
    const next = !on;
    setOn(next);
    try {
      await video.setPlayed(itemId, next);
      qc.invalidateQueries({ queryKey: ['video'] });
    } catch {
      setOn(!next);
      Alert.alert("Couldn't change that", 'Check your connection and try again.');
    } finally {
      pending.current = false;
    }
  };
  return (
    <LabeledIcon
      icon={on ? 'checkmark-circle' : 'checkmark-circle-outline'}
      label={on ? 'Watched' : 'Mark watched'}
      checked={on}
      onPress={toggle}
    />
  );
}
