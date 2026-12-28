// The player's play state, position and length, kept current from expo-video's events (the phone's
// usePlayerState, which lives next to its controls and their Cast button, so it isn't imported here).
import type { VideoPlayer } from 'expo-video';
import { useEffect, useState } from 'react';

export function usePlayerClock(p: VideoPlayer) {
  const [playing, setPlaying] = useState(p.playing);
  const [loading, setLoading] = useState(p.status === 'loading' || p.status === 'idle');
  const [time, setTime] = useState(p.currentTime);
  const [duration, setDuration] = useState(p.duration);
  useEffect(() => {
    const subs = [
      p.addListener('playingChange', ({ isPlaying }) => setPlaying(isPlaying)),
      p.addListener('statusChange', ({ status }) => setLoading(status === 'loading' || status === 'idle')),
      p.addListener('timeUpdate', ({ currentTime }) => {
        setTime(currentTime);
        if (p.duration > 0) setDuration(p.duration);
      }),
      p.addListener('sourceLoad', ({ duration: d }) => d > 0 && setDuration(d)),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [p]);
  return { playing, loading, time, duration };
}
