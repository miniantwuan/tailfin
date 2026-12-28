// What a remux does to one Jellyfin media source, and the ffmpeg command for it. No I/O here.
//
// The result is an MP4 an iPhone (AVPlayer) plays from disk: the video stream copied (HEVC tagged hvc1,
// Apple's rule), every audio track kept with its language, chapters kept, subtitles left out (the app
// saves them next to the file as WebVTT). Audio AVPlayer decodes in MP4 is copied (AAC, AC-3, E-AC-3,
// MP3, ALAC); anything else (DTS, TrueHD, Opus, Vorbis, FLAC, PCM...) becomes E-AC-3 640 kbps when it
// has more than 2 channels (7.1 folded to 5.1, the E-AC-3 encoder's limit) or AAC 256 kbps otherwise.
// The app (app/src/lib/jellyfin.ts, remuxable) applies the same rules; keep the two in step.
//
// Field names are Jellyfin's MediaSourceInfo / MediaStream (10.9-10.11). Codec names are ffprobe's
// codec_name (ProbeResultNormalizer copies it), and an embedded stream's Index is its ffprobe index,
// so "-map 0:<Index>" picks the same stream. External streams (separate subtitle/audio files) have
// IsExternal and indexes past the file's own; they're never mapped.

export interface JfStream {
  Index: number;
  Type: string; // 'Video' | 'Audio' | 'Subtitle' | 'EmbeddedImage' | 'Data' | 'Attachment'
  Codec?: string;
  Language?: string;
  Channels?: number;
  BitRate?: number;
  BitDepth?: number;
  Profile?: string;
  IsDefault?: boolean;
  IsExternal?: boolean;
  IsInterlaced?: boolean;
  VideoRangeType?: string;
}

export interface JfMediaSource {
  Id: string;
  Protocol?: string;
  IsRemote?: boolean;
  VideoType?: string;
  Container?: string;
  Size?: number;
  Bitrate?: number;
  RunTimeTicks?: number;
  DefaultAudioStreamIndex?: number;
  MediaStreams?: JfStream[];
}

export interface RemuxAudio {
  index: number;
  action: 'copy' | 'eac3' | 'aac';
  /** Channels to fold down to (7.1 to 5.1 for E-AC-3); undefined = as the source. */
  channels?: number;
  isDefault: boolean;
}

export interface RemuxPlan {
  video: number;
  hevc: boolean;
  audio: RemuxAudio[];
  /** Estimate of the finished file's size (bytes), for the free-space check and the phone's "About 2.3 GB". */
  expectedBytes: number;
}

/** Audio AVPlayer plays from an MP4 as it is (Jellyfin/ffprobe codec names). */
export const COPY_AUDIO = ['aac', 'ac3', 'eac3', 'mp3', 'alac'];
const EAC3_BITRATE = 640_000;
const AAC_BITRATE = 256_000;
/** Dolby Vision without a base layer AVPlayer can fall back to, or with an enhancement layer (profile 5, 7). */
const PURE_DV = ['dovi', 'doviinvalid', 'doviwithel', 'doviwithelhdr10plus'];
const H264_PROFILES = ['high', 'main', 'baseline', 'constrained baseline'];
const HEVC_PROFILES = ['main', 'main 10'];

export function remuxAudio(s: JfStream): Omit<RemuxAudio, 'index' | 'isDefault'> {
  const codec = (s.Codec ?? '').toLowerCase();
  if (COPY_AUDIO.includes(codec)) return { action: 'copy' };
  const ch = s.Channels ?? 0;
  if (ch > 2) return { action: 'eac3', ...(ch > 6 ? { channels: 6 } : {}) };
  return { action: 'aac' };
}

/** Whether the video can be copied into an MP4 the iPhone plays: H.264 8-bit / HEVC, progressive, not pure Dolby Vision. */
export function videoCopyable(v: JfStream): boolean {
  const codec = (v.Codec ?? '').toLowerCase();
  const profile = (v.Profile ?? '').toLowerCase();
  if (v.IsInterlaced) return false;
  if (codec === 'h264') return (v.BitDepth ?? 8) <= 8 && (!profile || H264_PROFILES.includes(profile));
  if (codec === 'hevc') return (v.BitDepth ?? 8) <= 10 && (!profile || HEVC_PROFILES.includes(profile)) && !PURE_DV.includes((v.VideoRangeType ?? '').toLowerCase());
  return false;
}

/** The plan for one media source, or null when it can't be remuxed for the iPhone. */
export function remuxPlan(src: JfMediaSource): RemuxPlan | null {
  if ((src.Protocol && src.Protocol !== 'File') || src.IsRemote || ['Dvd', 'BluRay', 'Iso'].includes(src.VideoType ?? '')) return null;
  const streams = (src.MediaStreams ?? []).filter((s) => !s.IsExternal);
  const v = streams.find((s) => s.Type === 'Video');
  if (!v || !videoCopyable(v)) return null;
  const audioStreams = streams.filter((s) => s.Type === 'Audio');
  const def =
    audioStreams.find((s) => s.Index === src.DefaultAudioStreamIndex) ?? audioStreams.find((s) => s.IsDefault) ?? audioStreams[0];
  const audio = audioStreams.map((s) => ({ index: s.Index, isDefault: s === def, ...remuxAudio(s) }));
  return { video: v.Index, hevc: (v.Codec ?? '').toLowerCase() === 'hevc', audio, expectedBytes: expectedBytes(src, v, audioStreams, audio) };
}

function expectedBytes(src: JfMediaSource, v: JfStream, audioStreams: JfStream[], audio: RemuxAudio[]): number {
  const seconds = (src.RunTimeTicks ?? 0) / 10_000_000;
  const size = src.Size ?? 0;
  const inAudio = audioStreams.reduce((n, s) => n + (s.BitRate ?? 0), 0);
  const videoBits = v.BitRate || (src.Bitrate ? Math.max(0, src.Bitrate - inAudio) : 0);
  if (!seconds || !videoBits) return size;
  const outAudio = audio.reduce((n, a, i) => n + (a.action === 'copy' ? audioStreams[i].BitRate ?? 0 : a.action === 'eac3' ? EAC3_BITRATE : AAC_BITRATE), 0);
  // About 1% for the MP4 index and chapters.
  return Math.round(((videoBits + outAudio) * seconds) / 8 * 1.01);
}

/** ffmpeg arguments: read `input` (seekable http), write an MP4 with the index at the front to `output`. */
export function ffmpegArgs(plan: RemuxPlan, input: string, output: string): string[] {
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', input, '-map', `0:${plan.video}`];
  for (const a of plan.audio) args.push('-map', `0:${a.index}`);
  args.push('-map_metadata', '0', '-map_chapters', '0', '-c:v', 'copy');
  if (plan.hevc) args.push('-tag:v', 'hvc1');
  plan.audio.forEach((a, i) => {
    if (a.action === 'copy') args.push(`-c:a:${i}`, 'copy');
    else args.push(`-c:a:${i}`, a.action, `-b:a:${i}`, a.action === 'eac3' ? '640k' : '256k');
    if (a.channels) args.push(`-ac:a:${i}`, String(a.channels));
    args.push(`-disposition:a:${i}`, a.isDefault ? 'default' : '0');
  });
  args.push('-sn', '-dn', '-max_muxing_queue_size', '4096', '-movflags', '+faststart', '-f', 'mp4', output);
  return args;
}

/** One "bytes=" range against a file of `size` bytes: [start, end] inclusive, 'invalid' (416), or null (send it all). */
export function parseRange(header: string | undefined, size: number): [number, number] | 'invalid' | null {
  if (!header) return null;
  const m = header.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return header.includes(',') ? null : 'invalid'; // several ranges: send the whole file (allowed by RFC 9110)
  const [, a, b] = m;
  if (!a && !b) return 'invalid';
  let start: number, end: number;
  if (!a) {
    const n = Number(b);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b ? Math.min(Number(b), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return [start, end];
}
