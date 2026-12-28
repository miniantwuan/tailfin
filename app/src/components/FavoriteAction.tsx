import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { saveFavorite } from '../lib/favorites';
import { LabeledIcon } from './ui';

/** "Favorite" toggle for an album or artist page. Updates right away and rolls back if Jellyfin refuses. */
export function FavoriteAction({ itemId, isFavorite }: { itemId: string; isFavorite?: boolean }) {
  const qc = useQueryClient();
  const [on, setOn] = useState(Boolean(isFavorite));
  const pending = useRef(false);
  useEffect(() => setOn(Boolean(isFavorite)), [isFavorite]);

  const toggle = async () => {
    if (pending.current) return;
    pending.current = true;
    const next = !on;
    setOn(next);
    try {
      await saveFavorite(qc, itemId, next);
    } catch {
      setOn(!next);
      Alert.alert("Couldn't update favorites", 'Check your connection to Jellyfin and try again.');
    } finally {
      pending.current = false;
    }
  };

  return <LabeledIcon icon={on ? 'heart' : 'heart-outline'} label={on ? 'Favorited' : 'Favorite'} checked={on} onPress={toggle} />;
}
