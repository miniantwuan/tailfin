// Casting for useVideoPlayback on the phone: Google Cast (cast.ts / cast.native.ts), the TV's position
// (castFeed.ts) and the hand-over to videoCast.ts when the player closes while casting. Only the phone's
// player imports this file; the TV app passes no `casting` to the hook, so react-native-google-cast never
// enters the TV bundle through playback.
import { videoTitles } from '../components/VideoTile';
import { castNeedsVideoSession, endCasting, noteCast, onCastMessage, recastForVideo, sendCastMessage, useCastClient, useCastDevice, useCastStatus } from './cast';
import { useCastFeed } from './castFeed';
import { videoImageUrl } from './jellyfin';
import type { VideoCasting } from './useVideoPlayback';
import { adopt, take, tvMovedOn } from './videoCast';

export const phoneCasting: VideoCasting = {
  useDevice: useCastDevice,
  useClient: useCastClient,
  useStatus: useCastStatus,
  usePosition: () => useCastFeed((st) => st.position),
  end: endCasting,
  needsVideoSession: castNeedsVideoSession,
  recastForVideo,
  take,
  tvMovedOn,
  onTvMessage: onCastMessage,
  note: noteCast,
  askTv: () => void sendCastMessage({ type: 'video.state?' }).catch(() => false),
  handOver(item, v, fallbackArt, position, paused) {
    const t = item ? videoTitles(item) : undefined;
    adopt(
      {
        ...v,
        title: t?.title ?? v.cast.metadata.title,
        subtitle: t?.subtitle,
        art: videoImageUrl(item, 'poster', 200) ?? videoImageUrl(item, 'backdrop', 400) ?? fallbackArt,
      },
      position,
      paused,
    );
  },
};
