// The TV player (DESIGN.md §9 "Player"). Everything about playing (Jellyfin, reporting, tracks, Next
// episode, resume) is the shared useVideoPlayback hook with the TV's own profile; this screen draws it
// and maps the remote:
// - Controls hidden: Select plays/pauses and shows them; Left/Right show them with the seek bar focused
//   (no skip, held or not); Up/Down show them.
// - Skip intro and the Next episode card take focus when they appear, so one Select skips or plays the
//   next episode (owner, 2026-12-18); Left/Right still go to the seek bar. Focus goes back when they leave.
// - Controls shown: title, seek bar (Left/Right 10 s, held 30 s steps, the jump happens on release),
//   times, then play/pause, Next episode (when there is one) and Subtitles & audio. They hide 5 s after the last key, never while paused,
//   loading, choosing tracks or with TalkBack on. The video's own subtitles move up above them.
// - Back: closes the panel, else hides the controls, else (while the Next episode card shows) acts as
//   "Watch credits", else closes the player (progress saved by the hook).
// - Up from the seek bar (the top control) hides the controls too, unless Skip intro or the Next episode
//   card is showing above it (owner, 2026-12-19).
// - When it can't play: what went wrong in plain words and fixes (owner, DECISIONS.md 2026-12-01).
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { router, useLocalSearchParams } from 'expo-router';
import { VideoView } from 'expo-video';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, AppState, BackHandler, Platform, Pressable, StyleSheet, Text, View, type HostInstance } from 'react-native';
import { videoTitles } from '../../components/VideoTile';
import { reportError } from '../../lib/crashLog';
import { tvPlaybackTarget, type VideoItem } from '../../lib/jellyfin';
import { player as music } from '../../lib/player';
import { colors, focus, radius, space, tvSafe, tvType } from '../../lib/theme';
import { setTrackPref } from '../../lib/trackPrefs';
import { useVideoPlayback, type PlaybackFailure } from '../../lib/useVideoPlayback';
import { activeSkip, creditsStart } from '../../lib/videoSegments';
import { hasTrackChoices, useVideoTracks } from '../../lib/videoTracks';
import { clock, episodeCode } from '../../lib/watch';
import { TvButton, useFocused } from '../components/Focus';
import { TvLoading, TvMessage } from '../components/States';
import { TracksPanel } from '../components/TracksPanel';
import { castLog, setTvVideoNow, useCastReporter } from '../lib/castPlay';
import { sendMessage as sendCastMessage } from '../lib/castReceiver';
import { handFocusBack, requestFocus } from '../lib/focus';
import { usePlayerClock } from '../lib/playerClock';
import { useRemote, type RemoteKey, type RemotePress } from '../lib/remote';
import { saveSubtitlesOff, trackPrefFor } from '../lib/trackChoice';
import { subtitleLabel } from '../lib/trackLabels';
import { useTvSettings } from '../lib/tvSettings';

const HIDE_AFTER_MS = 5000;
// Longer than a tap lasts (a held key starts repeating first), so the Up that moved focus onto the seek bar is told apart from the next one.
const UP_HIDES_AFTER_MS = 600;
const STEP = 10;
const HELD_STEP = 30;
/** A held key moves 10 s at a time for this many repeats, then 30 s. */
const HELD_SLOW_REPEATS = 3;
const HELD_REPEAT_MS = 300;
/** Taps add up; the video jumps this long after the last one. */
const TAP_SETTLE_MS = 600;
const COUNTDOWN = 10;
const CARD_MAX_WIDTH = 400;

/**
 * Why it couldn't play, in plain words (DESIGN §5: no codes), and which fixes make sense:
 * `retry` (Try again), `tracks` (play without subtitles / other subtitles or audio).
 */
function failureCopy(
  e: PlaybackFailure | null,
  subtitlesOn: boolean,
  passthrough: boolean,
  // Other tracks are only suggested when the screen can offer them (the track list loaded).
  canChoose: boolean,
): { title: string; detail: string; retry: boolean; tracks: boolean } {
  if (e?.kind === 'offline')
    return { title: "Couldn't connect", detail: "The TV can't reach your server right now. Check the TV's internet connection, then try again.", retry: true, tracks: false };
  if (e?.code === 'NotAllowed')
    return { title: "Can't play this", detail: "Your account isn't allowed to play this. Ask whoever runs your Jellyfin server.", retry: false, tracks: false };
  if (e?.code === 'NoCompatibleStream')
    return {
      title: "Can't play this on this TV",
      detail: `This TV can't play the file as it is, and your account isn't allowed to have Jellyfin convert it. Ask whoever runs your Jellyfin server to allow it${canChoose ? ', or try other audio or subtitles' : ''}.`,
      retry: false,
      tracks: true,
    };
  if (e?.code === 'HTTP 404')
    return { title: "Couldn't find this video", detail: 'It may have been removed from Jellyfin.', retry: false, tracks: false };
  if (e?.kind === 'playbackInfo')
    return { title: "Couldn't play this", detail: "Jellyfin couldn't start this video. Check that the server is on, then try again.", retry: true, tracks: false };
  // The player or the stream failed while loading or playing.
  if (subtitlesOn)
    return { title: "Couldn't play this", detail: `It stopped with subtitles on. Some subtitle files stop a video from playing, so try it without them${canChoose ? ', or choose others' : ''}.`, retry: true, tracks: true };
  const dolby = !!e?.audioCodec && ['ac3', 'eac3', 'dts', 'dca', 'truehd'].includes(e.audioCodec.toLowerCase());
  return {
    title: "Couldn't play this",
    detail:
      dolby && passthrough
        ? "The TV couldn't play this sound. If your TV isn't connected to a receiver or soundbar, turn off \u201cMy TV or receiver plays Dolby/DTS\u201d in Settings${canChoose ? ', or choose other audio' : ''}."
        : `The TV stopped playing this video. Try again${canChoose ? ', or choose other audio or subtitles' : ''}.`,
    retry: true,
    tracks: true,
  };
}

export default function TvPlayerRoute() {
  // cast, castOffset: set when the phone cast this video here (tv/lib/castPlay.ts).
  // castFrom: the cast this playback came from, when the TV moved on from a cast episode by itself.
  const { id, start, cast, castOffset, castPaused, castFrom } = useLocalSearchParams<{ id: string; start?: string; cast?: string; castOffset?: string; castPaused?: string; castFrom?: string }>();
  // Keyed by the item: the next episode always starts a fresh player and Jellyfin session.
  // A video takes over from the music (one TV, one sound): the song pauses where it is.
  useEffect(() => {
    music.pause();
  }, []);
  // A cast is a fresh player each time the phone loads one, even for the same video (another moment).
  return <TvPlayer key={cast ? `${id}:${cast}:${start ?? ''}` : id} id={id} start={Number(start) || 0} cast={cast || undefined} castOffset={Number(castOffset) || 0} startPaused={!!cast && castPaused === '1'} castFrom={cast || castFrom || undefined} />;
}

function TvPlayer({ id, start, cast, castOffset, startPaused, castFrom }: { id: string; start: number; cast?: string; castOffset: number; startPaused: boolean; castFrom?: string }) {
  // Fixed for this player's life: changing the setting applies from the next video.
  const [passthrough] = useState(() => useTvSettings.getState().passthrough);
  const [target] = useState(() => tvPlaybackTarget({ passthrough }));
  const castFinishing = useRef(() => {});
  const v = useVideoPlayback({
    id,
    startSeconds: start,
    startPaused,
    target,
    // A cast never shares a session with the TV's own player for the same episode (see playbackKey).
    playbackKey: cast,
    onPlayNext: (next: VideoItem, s: number) => {
      // The phone that cast this follows to the next episode (lib/castRules.ts movesOnAfterCast).
      if (cast) void sendCastMessage({ type: 'video.next', session: cast, next: next.Id });
      castLog(`next episode: ${cast ? `cast session=${cast.slice(-6)} moves on, phone told` : 'own playback moves on'} to item=${next.Id.slice(-6)}`);
      castFinishing.current();
      // castFrom: a phone that was asleep can find the episode that followed its cast (tv/lib/castPlay.ts).
      router.replace({ pathname: '/player', params: { id: next.Id, start: String(Math.floor(s)), ...(castFrom ? { castFrom } : {}) } });
    },
    onExit: () => router.back(),
  });
  const p = v.player;
  // The app left the screen (Home, another app, or a phone stopping its cast, which sends the TV to its
  // home screen): the video pauses, so it never plays on as sound alone (owner's Shield, 2026-12-27).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st !== 'background') return;
      try {
        p.pause();
      } catch {
        // The player is already gone.
      }
    });
    return () => sub.remove();
  }, [p]);
  const c = usePlayerClock(p);
  const duration = c.duration || v.streamDuration;
  const titles = v.item ? videoTitles(v.item) : { title: '', subtitle: undefined };
  castFinishing.current = useCastReporter({
    cast,
    offset: castOffset,
    player: p,
    playing: c.playing,
    loading: c.loading,
    time: c.time,
    duration,
    title: titles.title,
    subtitle: titles.subtitle,
    failed: !!v.failed,
    seek: v.seek,
    exit: () => router.back(),
  }).finishing;
  // What plays here now, for a phone that asks after being asleep.
  const nowRef = useRef({ time: 0, playing: false });
  nowRef.current = { time: c.time, playing: c.playing };
  useEffect(() => {
    const get = () => ({ item: id, position: nowRef.current.time, paused: !nowRef.current.playing, session: cast, from: castFrom });
    setTvVideoNow(get);
    return () => setTvVideoNow(null, get);
  }, [id, cast, castFrom]);
  const tracks = useVideoTracks();
  const canChooseTracks = hasTrackChoices(tracks);
  const prefKey = v.item?.SeriesId ?? id;

  const [shown, setShown] = useState(true);
  const [panel, setPanel] = useState(false);
  const [pending, setPending] = useState<number | null>(null);
  const [keyAt, setKeyAt] = useState(() => Date.now());
  const [screenReader, setScreenReader] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(COUNTDOWN);
  const [topHeight, setTopHeight] = useState(0);
  const [bottomHeight, setBottomHeight] = useState(0);
  const [cornerHeight, setCornerHeight] = useState(0);

  const catcher = useRef<HostInstance>(null);
  const playRef = useRef<HostInstance>(null);
  const seekRef = useRef<HostInstance>(null);
  const tracksRef = useRef<HostInstance>(null);
  const cardRef = useRef<HostInstance>(null);
  const seekFocused = useRef(false);
  const seekFocusedAt = useRef(0);
  // A held Left/Right that only showed the controls: its repeats and its release are ignored too.
  const swallow = useRef<RemoteKey | null>(null);
  const held = useRef(0);
  const holdTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (Platform.OS === 'web') return; // the web preview always claims a screen reader (as in the phone's VideoUpNext)
    AccessibilityInfo.isScreenReaderEnabled().then(setScreenReader).catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('screenReaderChanged', setScreenReader);
    return () => sub.remove();
  }, []);

  // Next episode and Skip intro: the phone's rules (VideoUpNext), drawn for the TV. They take focus when
  // they appear (owner, 2026-12-18: one press, not Down then Select).
  const nextFrom = creditsStart(v.segments, duration);
  const showNext = v.isEpisode && !!v.nextUp && !dismissed && duration > 0 && c.time >= nextFrom && v.switching === null;
  const skip = showNext || !v.isEpisode || v.switching !== null ? undefined : activeSkip(v.segments, c.time);
  const counting = showNext && v.autoplay && !screenReader;
  useEffect(() => {
    if (c.time < nextFrom - 1) {
      setDismissed(false);
      setSecondsLeft(COUNTDOWN);
    }
  }, [c.time, nextFrom]);
  useEffect(() => {
    if (!counting || !c.playing) return;
    const t = setInterval(() => setSecondsLeft((n) => Math.max(0, n - 1)), 1000);
    return () => clearInterval(t);
  }, [counting, c.playing]);
  const playNext = useRef(v.playNext);
  playNext.current = v.playNext;
  useEffect(() => {
    if (counting && secondsLeft === 0) playNext.current();
  }, [counting, secondsLeft]);
  const announced = useRef(false);
  useEffect(() => {
    if (showNext && !announced.current && v.nextUp) {
      announced.current = true;
      const n = v.nextUp;
      AccessibilityInfo.announceForAccessibility(['Next episode', n.ParentIndexNumber != null && n.IndexNumber != null ? `S${n.ParentIndexNumber} E${n.IndexNumber}` : undefined, n.Name].filter(Boolean).join(', '));
    }
    if (!showNext) announced.current = false;
  }, [showNext, v.nextUp]);

  // Focus moves once the views exist (shown or hidden on the next render).
  // The catcher stays focusable until the control has taken focus. If it stopped being focusable the moment
  // the controls appeared, Android moved focus by itself to the first control (the seek bar) and the screen
  // then moved it again: a visible hop and two sounds for one press (owner's Shield, 2026-12-19).
  const [catcherOn, setCatcherOn] = useState(true);
  const show = useCallback((focusOn?: () => HostInstance | null) => {
    setShown(true);
    setKeyAt(Date.now());
    setTimeout(() => {
      requestFocus(focusOn?.() ?? playRef.current);
      setCatcherOn(false);
    }, 50);
  }, []);
  const hide = useCallback(() => {
    setCatcherOn(true);
    // Skip intro / Play now keeps focus while it's on screen; otherwise the catcher (Select plays/pauses).
    // Focus moves there before the controls leave, so it never falls to a default in between.
    handFocusBack(() => cardRef.current ?? catcher.current, () => setShown(false));
  }, []);
  // Skip intro or the Next episode card appeared: it takes focus (not in the middle of a seek, and not
  // from the Subtitles & audio panel). When it goes, focus returns to play/pause or the catcher.
  const cornerKind = showNext ? 'next' : (skip?.type ?? null);
  const lastCorner = useRef<string | null>(null);
  const shownNow = useRef(shown);
  shownNow.current = shown;
  useLayoutEffect(() => {
    const before = lastCorner.current;
    lastCorner.current = cornerKind;
    if (before === cornerKind || panel || seekFocused.current) return;
    // At once (the card that had focus has just gone), and again once the views have settled.
    const to = () => requestFocus(cornerKind ? cardRef.current : shownNow.current ? playRef.current : catcher.current);
    to();
    const t = setTimeout(to, 50);
    return () => clearTimeout(t);
  }, [cornerKind, panel]);
  // First landing (§9): play/pause, once the video is ready.
  const landed = useRef(false);
  useEffect(() => {
    // After a failure, a successful Try again counts as a new landing.
    if (v.failed) landed.current = false;
    if (landed.current || v.waiting || v.failed) return;
    landed.current = true;
    show();
  }, [v.waiting, v.failed, show]);

  // Hide 5 s after the last key, except while paused, loading, choosing tracks or with TalkBack on.
  useEffect(() => {
    if (!shown || !c.playing || c.loading || panel || screenReader || v.waiting || v.failed) return;
    const t = setTimeout(hide, Math.max(0, keyAt + HIDE_AFTER_MS - Date.now()));
    return () => clearTimeout(t);
  }, [shown, c.playing, c.loading, panel, screenReader, keyAt, hide, v.waiting, v.failed]);

  const togglePlay = useCallback(() => (p.playing ? p.pause() : p.play()), [p]);

  const commitSeek = useCallback(() => {
    clearTimeout(settle.current);
    settle.current = undefined;
    held.current = 0;
    setPending((to) => {
      if (to !== null) v.seek(to);
      return null;
    });
  }, [v]);

  const nudge = useCallback(
    (dir: 1 | -1, step: number) =>
      setPending((cur) => Math.max(0, Math.min((cur ?? p.currentTime) + dir * step, Math.max(0, duration - 1)))),
    [p, duration],
  );
  const seekBy = useCallback(
    (dir: 1 | -1, press: RemotePress) => {
      clearTimeout(settle.current);
      if (!press.held) {
        // Taps add up and jump once they settle.
        nudge(dir, STEP);
        settle.current = setTimeout(commitSeek, TAP_SETTLE_MS);
        return;
      }
      // A held key: Android TV tells us once when the hold starts and once on release, with nothing in
      // between (react-native-tvos 0.88.1-0), so the repeats are ours. The jump happens on release.
      clearInterval(holdTimer.current);
      if (press.released) return commitSeek();
      held.current = 0;
      const tick = () => {
        nudge(dir, held.current >= HELD_SLOW_REPEATS ? HELD_STEP : STEP);
        held.current += 1;
        setKeyAt(Date.now()); // keeps the controls up through a long hold
      };
      tick();
      holdTimer.current = setInterval(tick, HELD_REPEAT_MS);
    },
    [nudge, commitSeek],
  );
  // The release can go missing (a menu opens, the video stalls, the controls go): never keep stepping then.
  useEffect(() => {
    if (!shown || panel || v.waiting || v.failed) clearInterval(holdTimer.current);
    return () => clearInterval(holdTimer.current);
  }, [shown, panel, v.waiting, v.failed]);
  useEffect(() => () => clearTimeout(settle.current), []);

  useRemote((press) => {
    if (v.waiting || v.failed || panel) return;
    setKeyAt(Date.now());
    const { key } = press;
    if (swallow.current) {
      if (key === swallow.current && press.held) {
        if (press.released) swallow.current = null;
        return;
      }
      swallow.current = null; // another key: that press is over
    }
    // Media keys work whatever has focus (Google TV-PP). On Android the video's own media session already
    // acts on Play/Pause, Play and Pause when the key goes down; doing it here too undid it on release (the
    // owner's Shield, 2026-12-19: paused only while the button was held). The web preview has no session.
    if (key === 'playPause' || key === 'play' || key === 'pause') {
      if (Platform.OS === 'android') return;
      if (key === 'playPause') return press.released && !press.held ? togglePlay() : undefined;
      if (press.released) return key === 'play' ? p.play() : p.pause();
      return;
    }
    if (key === 'rewind' || key === 'fastForward') {
      if (!shown) show(() => seekRef.current);
      return seekBy(key === 'rewind' ? -1 : 1, press);
    }
    if (!shown) {
      // Select is the catcher's onPress (below), so it isn't handled twice.
      // The first Left/Right only shows the controls, with the seek bar focused (owner, 2026-12-05);
      // the next presses skip. A tap arrives once, on release; a held key's first repeat shows them and
      // the rest of that press (repeats, release) does nothing.
      if (key === 'left' || key === 'right') {
        if (press.held && !press.released) swallow.current = key;
        return show(() => seekRef.current);
      }
      if ((key === 'up' || key === 'down') && press.released) return show(() => cardRef.current ?? playRef.current);
      return;
    }
    if ((key === 'left' || key === 'right') && seekFocused.current) return seekBy(key === 'left' ? -1 : 1, press);
    // Up from the seek bar, the top control, hides the controls (owner, 2026-12-19), unless Skip intro or
    // the Next episode card is above it. A tap only arrives on release, after Android has moved focus, so
    // an Up that has just brought focus to the bar from the buttons doesn't count.
    if (key === 'up' && press.released && !press.held && seekFocused.current && !cardRef.current && Date.now() - seekFocusedAt.current > UP_HIDES_AFTER_MS) hide();
  });

  // Back (registered after the stack's own, so it's asked first). The panel handles its own Back.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (panel) return false;
      if (v.waiting || v.failed) return false;
      if (shown) {
        hide();
        return true;
      }
      if (showNext) {
        setDismissed(true); // "Watch credits"
        return true;
      }
      return false; // the stack closes the player; the hook saves where we are
    });
    return () => sub.remove();
  }, [panel, shown, showNext, hide, v.waiting, v.failed]);

  // ---------- Can't play: plain words and fixes (owner, DECISIONS.md 2026-12-01; §5 copy, no codes) ----------
  const subOn = tracks.subtitleIndex !== undefined && tracks.subtitleIndex >= 0;
  const subTrack = subOn ? tracks.subtitles.find((t) => t.index === tracks.subtitleIndex) : undefined;
  const [errorPanel, setErrorPanel] = useState(false);
  const chooseOtherRef = useRef<HostInstance>(null);
  const reported = useRef(false);
  useEffect(() => {
    if (!v.failed) return void (reported.current = false);
    if (reported.current) return;
    reported.current = true;
    // For the automatic problem report: what failed and what was playing, never addresses or keys.
    const e = v.error;
    reportError(
      new Error(
        `TV playback failed: ${e?.kind ?? '?'}${e?.code ? ` ${e.code}` : ''}, ${v.item?.Type ?? 'video'}, ${v.playMethod ?? 'no stream'}` +
          `${v.transcodeReasons?.length ? ` (${v.transcodeReasons.join('+')})` : ''}, subtitles ${e?.subtitleCodec ?? (subTrack ? subTrack.codec ?? '?' : 'off')}` +
          `, audio ${e?.audioCodec ?? '?'}, passthrough ${passthrough ? 'on' : 'off'}`,
      ),
    );
  }, [v.failed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (v.waiting) {
    return (
      <View style={styles.screen}>
        <TvLoading label="Starting the video" />
      </View>
    );
  }

  if (v.failed) {
    const retryWith = async (save: Promise<void>) => {
      await save.catch(() => undefined);
      v.retry();
    };
    const why = failureCopy(v.error, Boolean(v.error?.subtitleCodec || subTrack), passthrough, canChooseTracks);
    const offerNoSubs = why.tracks && Boolean(subTrack);
    const offerOther = why.tracks && canChooseTracks;
    return (
      <View style={[styles.screen, { backgroundColor: colors.bg }]}>
        <TvMessage title={why.title} detail={why.detail}>
          {/* A subtitle at the time of failure: playing without them is the likeliest fix, so it comes first. */}
          {offerNoSubs ? <TvButton title="Play without subtitles" variant="primary" preferred onPress={() => retryWith(saveSubtitlesOff(prefKey))} /> : null}
          {why.retry ? <TvButton title="Try again" preferred={!offerNoSubs} loading={v.retrying} onPress={v.retry} /> : null}
          {offerOther ? <TvButton ref={chooseOtherRef} title="Choose other subtitles or audio" onPress={() => setErrorPanel(true)} /> : null}
          <TvButton title="Close" preferred={!offerNoSubs && !why.retry} onPress={() => router.back()} />
        </TvMessage>
        {errorPanel ? (
          <TracksPanel
            audio={tracks.audio}
            subtitles={tracks.subtitles}
            audioIndex={tracks.audioIndex}
            subtitleIndex={tracks.subtitleIndex}
            note={v.isEpisode ? 'Remembered for every episode of this show.' : 'Remembered for this movie.'}
            // It failed with subtitles on: start on the subtitles, the likeliest thing to change.
            focusOn={v.error?.subtitleCodec ? 'subtitle' : undefined}
            onChoose={(kind, index) => void retryWith(setTrackPref(prefKey, trackPrefFor({ audioTracks: tracks.audio, subtitleTracks: tracks.subtitles }, tracks.audioIndex, tracks.subtitleIndex, kind, index)))}
            onClose={() => handFocusBack(() => chooseOtherRef.current, () => setErrorPanel(false))}
          />
        ) : null}
      </View>
    );
  }

  const time = pending ?? c.time;
  // The video's own subtitles (drawn by Media3 inside VideoView) stay above whatever sits at the bottom:
  // the controls, and Skip intro / the Next episode card above them. Hidden: Media3's normal place.
  const corner = showNext || !!skip;
  const cornerBottom = tvSafe.vertical + (shown ? bottomHeight + space.md : 0);
  const subtitleInset = corner ? cornerBottom + cornerHeight + space.sm : shown ? tvSafe.vertical + bottomHeight + space.sm : 0;
  const episode = v.nextUp ? [episodeCode(v.nextUp), v.nextUp.Name].filter(Boolean).join(' · ') : '';
  return (
    <View style={styles.screen}>
      <VideoView
        player={p}
        style={StyleSheet.absoluteFill}
        nativeControls={false}
        contentFit="contain"
        fullscreenOptions={{ enable: false }}
        // Media3's own black cover until the first frame, not expo-video's (which keeps the picture invisible
        // until the surface's shape matches the video's; on the owner's Shield, 2026-12-19, a 2:1 episode
        // decoded at full speed behind it and never showed: black screen with sound).
        useExoShutter
        // Android only, from app/patches/expo-video+58.0.14.patch.
        subtitleBottomInset={subtitleInset}
      />
      {/* Holds focus while the controls are hidden (the one time no focus shows, §9); Select plays/pauses. */}
      <Pressable android_disableSound
        ref={catcher}
        style={StyleSheet.absoluteFill}
        focusable={catcherOn}
        hasTVPreferredFocus={false}
        onPress={() => {
          togglePlay();
          show();
        }}
        accessibilityLabel={`${titles.title}${titles.subtitle ? `, ${titles.subtitle}` : ''}. Select plays or pauses, Up or Down shows the controls.`}
      />
      {v.switching !== null ? (
        <View style={styles.busy} pointerEvents="none" accessibilityLabel={v.switching} accessibilityLiveRegion="polite">
          <ActivityIndicator color={colors.text} size="large" />
          <Text style={[tvType.body, { marginTop: space.sm }]}>{v.switching}</Text>
        </View>
      ) : c.loading && !shown ? (
        <View style={styles.busy} pointerEvents="none">
          <ActivityIndicator color={colors.text} size="large" />
        </View>
      ) : null}

      {shown ? (
        <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
          {/* Legibility (DESIGN Watch › Player): the whole picture dims, and full scrim sits behind the top and bottom text. */}
          <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.videoDim }]} pointerEvents="none" />
          <LinearGradient colors={[colors.scrim, colors.scrim, 'transparent']} locations={[0, 0.6, 1]} style={[styles.topScrim, { height: topHeight + tvSafe.vertical * 2 }]} pointerEvents="none" />
          <LinearGradient colors={['transparent', colors.scrim, colors.scrim]} locations={[0, 0.3, 1]} style={[styles.bottomScrim, { height: bottomHeight + tvSafe.vertical * 2 }]} pointerEvents="none" />
          <View style={styles.top} onLayout={(e) => setTopHeight(e.nativeEvent.layout.height)}>
            <Text style={tvType.heading} numberOfLines={1}>
              {titles.title}
            </Text>
            {titles.subtitle ? (
              <Text style={[tvType.body, { marginTop: space.xs }]} numberOfLines={1}>
                {titles.subtitle}
              </Text>
            ) : null}
          </View>
          <View style={styles.bottom} onLayout={(e) => setBottomHeight(e.nativeEvent.layout.height)}>
            <SeekBar
              ref={seekRef}
              time={time}
              duration={duration}
              preview={pending !== null}
              onFocus={() => {
                seekFocused.current = true;
                seekFocusedAt.current = Date.now();
              }}
              onBlur={() => {
                seekFocused.current = false;
                commitSeek();
              }}
              onPress={togglePlay}
            />
            <View style={styles.buttons}>
              <TvButton
                ref={playRef}
                title={c.playing ? 'Pause' : 'Play'}
                icon={c.playing ? 'pause' : 'play'}
                onPress={() => {
                  togglePlay();
                  setKeyAt(Date.now());
                }}
              />
              {v.isEpisode && v.nextUp && v.switching === null ? <TvButton title="Next episode" icon="play-skip-forward" onPress={v.playNext} /> : null}
              {canChooseTracks ? <TvButton ref={tracksRef} title="Subtitles & audio" icon="chatbox-ellipses-outline" onPress={() => setPanel(true)} /> : null}
            </View>
          </View>
        </View>
      ) : null}

      {/* Bottom right, inside tvSafe; above the controls when they show. Takes focus when it appears (§9). */}
      {corner ? (
        <View style={[styles.corner, { bottom: cornerBottom }]} pointerEvents="box-none" onLayout={(e) => setCornerHeight(e.nativeEvent.layout.height)}>
          {showNext ? (
            <View style={styles.card} accessibilityRole="summary">
              <Text style={tvType.label}>Next episode</Text>
              <Text style={tvType.rowTitle} numberOfLines={1}>
                {episode}
              </Text>
              {counting ? <Text style={tvType.label}>Playing in {secondsLeft}</Text> : null}
              <View style={{ flexDirection: 'row', gap: space.md, marginTop: space.sm }}>
                <TvButton ref={cardRef} title="Play now" icon="play" variant="primary" onPress={v.playNext} />
                <TvButton title="Watch credits" onPress={() => setDismissed(true)} />
              </View>
            </View>
          ) : skip ? (
            <TvButton ref={cardRef} title={skip.type === 'Recap' ? 'Skip recap' : 'Skip intro'} icon="play-skip-forward" onPress={() => v.seek(skip.end)} />
          ) : null}
        </View>
      ) : null}

      {panel ? (
        <TracksPanel
          audio={tracks.audio}
          subtitles={tracks.subtitles}
          audioIndex={tracks.audioIndex}
          subtitleIndex={tracks.subtitleIndex}
          note={v.isEpisode ? 'Remembered for every episode of this show.' : 'Remembered for this movie.'}
          onChoose={(kind, index) => tracks.choose?.(kind, index)}
          onClose={() => {
            setKeyAt(Date.now());
            handFocusBack(() => tracksRef.current, () => setPanel(false));
          }}
        />
      ) : null}
    </View>
  );
}

/** The seek bar (focusable; the screen moves it with Left/Right). While moving, the time shown is where it will jump to. */
const SeekBar = ({
  ref,
  time,
  duration,
  preview,
  onFocus,
  onBlur,
  onPress,
}: {
  ref: React.Ref<HostInstance>;
  time: number;
  duration: number;
  preview: boolean;
  onFocus: () => void;
  onBlur: () => void;
  onPress: () => void;
}) => {
  const f = useFocused();
  const at = duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0;
  return (
    <Pressable android_disableSound
      ref={ref}
      onPress={onPress}
      onFocus={() => {
        f.onFocus();
        onFocus();
      }}
      onBlur={() => {
        f.onBlur();
        onBlur();
      }}
      accessibilityRole="adjustable"
      accessibilityLabel="Position"
      accessibilityValue={{ text: `${clock(time)} of ${clock(duration)}` }}
      style={[styles.seek, { borderColor: f.focused ? colors.text : 'transparent' }]}
    >
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${at * 100}%` }]} />
        {f.focused ? <View style={[styles.knob, { left: `${at * 100}%` }]} /> : null}
      </View>
      {/* The times, with the Left/Right hint between them while the bar has focus. In the row, not placed
          over the bar: on the Shield (2026-12-19) a hint positioned above the bar drew on top of it. */}
      <View style={styles.times}>
        <Text style={[tvType.label, { color: colors.text, fontWeight: preview ? '700' : '400' }]}>{clock(time)}</Text>
        {f.focused ? (
          <View style={styles.seekHint} accessible={false}>
            <Ionicons name="play-back" size={space.md} color={colors.text} />
            <Text style={[tvType.label, { color: colors.text }]}>10 s</Text>
            <Ionicons name="play-forward" size={space.md} color={colors.text} />
          </View>
        ) : null}
        <Text style={[tvType.label, { color: colors.text }]}>{duration > 0 ? `\u2212${clock(Math.max(0, duration - time))}` : ''}</Text>
      </View>
    </Pressable>
  );
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.black },
  busy: { ...{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }, alignItems: 'center', justifyContent: 'center' },
  top: { position: 'absolute', top: tvSafe.vertical, left: tvSafe.horizontal, right: tvSafe.horizontal },
  bottom: { position: 'absolute', left: tvSafe.horizontal, right: tvSafe.horizontal, bottom: tvSafe.vertical },
  buttons: { flexDirection: 'row', gap: space.md, marginTop: space.sm },
  seek: { borderWidth: focus.ring, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm },
  // The phone's seek bar colours: `border` track, `accent` fill.
  track: { height: space.xs, borderRadius: radius.pill, backgroundColor: colors.border, justifyContent: 'center' },
  fill: { height: space.xs, borderRadius: radius.pill, backgroundColor: colors.accent },
  knob: { position: 'absolute', width: space.lg, height: space.lg, marginLeft: -space.sm, borderRadius: radius.pill, backgroundColor: colors.text },
  times: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: space.sm },
  seekHint: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  corner: { position: 'absolute', right: tvSafe.horizontal, alignItems: 'flex-end' },
  // The card's width: about the right 40% of the canvas, so the picture stays visible.
  card: { backgroundColor: colors.surface, borderRadius: radius.md, padding: space.lg, gap: space.xs, maxWidth: CARD_MAX_WIDTH },
  topScrim: { position: 'absolute', top: 0, left: 0, right: 0 },
  bottomScrim: { position: 'absolute', bottom: 0, left: 0, right: 0 },
});

export { TvScreenError as ErrorBoundary } from '../components/TvScreenError';
