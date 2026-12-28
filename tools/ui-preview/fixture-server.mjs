import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
// Serves the web build of the app plus fake Jellyfin + Twuanflix APIs on one origin.
// Usage: node fixture-server.mjs <web-build-dir> [port]
const root = process.argv[2];
// A preview server, not production: log unexpected errors and keep serving.
process.on('uncaughtException', (err) => console.error('fixture error:', err));
const PORT = Number(process.argv[3] ?? 8100);
const palette = ['#7C3AED','#DB2777','#0EA5E9','#F59E0B','#10B981','#EF4444','#6366F1','#14B8A6'];
// Album genres = the union of their songs' genres (Jellyfin's AlbumMetadataService), specific like
// beets tags. Main family per album (app/src/lib/genres.ts mainFamily):
//   Alternative & Indie al0 al6 al21 · Electronic al1 al7 · R&B & Soul al2 · Rock al3 al4 al11 al12 ·
//   Hip-Hop al5 al16 al17 · Metal al8 al9 al10 · Country & Folk al13 al14 al15 · Other al18 al19 al20.
// al9 has no tags and inherits Metal from its artist's other album (al8); al13 is a country singer's
// gospel album (country gospel + country = Country); al11 is a latin-rock album (latin rock = Rock);
// al18 has no tags and no other albums, al19/al20 only "experimental"-style tags, so they're Other.
// Rows: [name, album artist, year, tags, artist id when the artist already has an album here].
const albumRows = [
  ['In Rainbows','Radiohead',2007,['alternative rock','art rock']],
  ['Random Access Memories','Daft Punk',2013,['electronic','disco','nu-disco']],
  ['Blonde','Frank Ocean',2016,['alternative r&b','neo soul']],
  ['Currents','Tame Impala',2015,['psychedelic rock','indie pop','synth-pop']],
  ['Rumours','Fleetwood Mac',1977,['soft rock','rock']],
  ['To Pimp a Butterfly','Kendrick Lamar',2015,['hip hop','jazz rap']],
  ['Folklore','Taylor Swift',2020,['indie pop','alternative']],
  ['Discovery','Daft Punk',2001,['french house','electronic']],
  // Invented artists and albums from here on.
  ['Iron Harvest','Coldforge',1986,['thrash metal','heavy metal']],
  ['Second Furnace','Coldforge',1996,[],'ar8'],
  ['Glass Cathedral','Nightveil',2004,['alternative metal','gothic metal','nu metal']],
  ['Sol y Cuerdas','Marisol Vega Band',2000,['latin rock','rock','latin']],
  ['Thunder Road Sessions','The Ridgebacks',1973,['hard rock','blues rock','folk rock']],
  ['Hymns from the Porch','Walt Harlan',2003,['country gospel','country']],
  ['Live at Cedar Creek','Walt Harlan',1969,['country','outlaw country'],'ar13'],
  ['Paper Rivers','June Calloway',2014,['indie folk','singer-songwriter','folk']],
  ['City Lines','Dre Ellison',2012,['hip hop','west coast hip hop','conscious hip hop']],
  ['Boom Box Diaries','MC Lark',1995,['east coast hip hop','boom bap','hip hop']],
  ['Untitled Tape','Unknown Collective',2019,[]],
  ['Sound Studies','Field Recordings Ensemble',2021,['experimental','field recordings']],
  ['Noise Diary','Static Choir',2022,['experimental','noise']],
  ['Lantern Static','The Pale Hours',2018,['indie rock','dream pop','shoegaze']],
];
// beets lastgenre writes Title Case by default (title_case: yes): "Alternative Rock", "Alternative R&B".
const titleCase = (t) => t.replace(/(^|[\s-])([a-z])/g, (m, sep, c) => sep + c.toUpperCase()).replace(/R&b/g, 'R&B');
const albums = albumRows.map(([n,a,y,rawTags,artistId],i,_,tags=rawTags.map(titleCase))=>({Id:'al'+i,Name:n,Type:'MusicAlbum',AlbumArtist:a,AlbumArtists:[{Id:artistId??'ar'+i,Name:a}],ProductionYear:y,ImageTags:{Primary:'t'},Genres:tags,GenreItems:tags.map(g=>({Name:g,Id:'genre-'+g.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()}))}));
const tracks = (al) => ['Intro','Weird Fishes','Nude','Reckoner','House of Cards','Videotape','All I Need','Jigsaw'].map((n,i)=>({Id:al.Id+'t'+i,Name:n,Type:'Audio',Album:al.Name,AlbumId:al.Id,AlbumPrimaryImageTag:'t',AlbumArtist:al.AlbumArtist,ArtistItems:al.AlbumArtists,RunTimeTicks:(180+i*17)*1e7,IndexNumber:i+1,ParentIndexNumber:1,UserData:{IsFavorite:i===3},HasLyrics:i<=3}));
const all = albums.flatMap(tracks);
const artists = albums.filter((a,i)=>a.AlbumArtists[0].Id==='ar'+i).map((a,i)=>({Id:a.AlbumArtists[0].Id,Name:a.AlbumArtist,Type:'MusicArtist',ImageTags:{Primary:'t'},ProviderIds:{MusicBrainzArtist:`5d5e1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a${i < 10 ? '2' + i : String(i).padStart(2, '0')}`}, Overview:'An English rock band formed in Abingdon, Oxfordshire, in 1985.'}));
// Favorites the preview user has toggled (starts with one artist favorited).
const favorites = new Set(['ar1', ...all.filter(t => t.UserData?.IsFavorite).map(t => t.Id)]);
const clean = (v) => v.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
const withUserData = (i) => i && ({ ...i, UserData: { ...(i.UserData ?? {}), IsFavorite: favorites.has(i.Id) } });
// Downloads. FIXTURE_NO_DOWNLOAD=1 previews a user without "Allow media downloading" (Policy
// EnableContentDownloading false; /Items/{id}/Download then answers 403 with no body, like Jellyfin).
let downloadCount = 0;
const canDownload = process.env.FIXTURE_NO_DOWNLOAD !== '1';
// 3 s of silent MP3 (MPEG-1 Layer III, 128 kbps, 44.1 kHz, mono): 115 frames of 417 bytes, each a
// header plus zeroed side info and data, which decoders play as silence. Served for every download.
const silentMp3 = (() => { const frame = Buffer.alloc(417); frame.set([0xff, 0xfb, 0x90, 0xc4]); return Buffer.concat(Array(115).fill(frame)); })();
// MediaSourceInfo for a song (GET /Items?Fields=MediaSources). Album 0 is FLAC (~1000 kbps), the rest
// 320 kbps MP3, so the preview shows both "original" and transcode sizes. The bytes served are the MP3 above.
const mediaSources = (t) => { const flac = t.AlbumId === 'al0', ext = flac ? 'flac' : 'mp3', br = flac ? 1_000_000 : 320_000;
  return [{ Protocol:'File', Id:t.Id, Path:`/music/${t.AlbumArtist}/${t.Album}/${String(t.IndexNumber).padStart(2,'0')} ${t.Name}.${ext}`, Type:'Default', Container:ext, Size:Math.round(br/8*t.RunTimeTicks/1e7), Name:t.Name, IsRemote:false, RunTimeTicks:t.RunTimeTicks, SupportsTranscoding:true, SupportsDirectStream:true, SupportsDirectPlay:true, Bitrate:br,
    MediaStreams:[{ Codec:ext, Type:'Audio', Index:0, BitRate:br, Channels:2, SampleRate:44100, ChannelLayout:'stereo', IsDefault:false }] }]; };
let musicReqs = [{id:1,kind:'album',foreignId:'x',title:'Kid A',artistName:'Radiohead',requestedBy:'Sam',status:'pending',createdAt:'now'},{id:2,kind:'artist',foreignId:'y',title:'Phoebe Bridgers',artistName:'Phoebe Bridgers',requestedBy:'Alex',status:'searching',createdAt:'now'},{id:4,kind:'album',foreignId:'w',title:'The Bends',artistName:'Radiohead',requestedBy:'Sam',status:'downloading',createdAt:'now'},{id:5,kind:'album',foreignId:'v',title:'Amnesiac',artistName:'Radiohead',requestedBy:'Sam',status:'stuck',createdAt:'now'},{id:6,kind:'album',foreignId:'u',title:'Vana',artistName:'Vana',requestedBy:'Alex',status:'notFound',createdAt:'now'},{id:3,kind:'album',foreignId:'z',title:'Hounds of Love',artistName:'Kate Bush',requestedBy:'Alex',status:'available',createdAt:'now'}];
// ---------- Video (movies and TV): Jellyfin shapes from the 10.9-12.2 source ----------
// Libraries lib2 (Movies) and lib3 (TV Shows), same ids as /api/admin/libraries. Titles are made up.
// Every item plays the same generated 10-minute clip (320x180 test pattern with a clock, 440 Hz tone),
// made with ffmpeg on first start and cached in the OS temp folder; without ffmpeg the stream
// endpoints answer 404 and the rest still works.
// Like a real SystemId: Guid.NewGuid().ToString("N"), 32 lowercase hex (DeviceId.cs).
const SERVER_ID = 'f1a7b4e5e4f04a1b9c2d3e4f5a6b7c8d';
const BLUR = 'LEHV6nWB2yk8pyo0adR*.7kCMdnj';
const MIN = 60 * 1e7;
const vlibs = [
  { Name:'Music', ServerId:SERVER_ID, Id:'lib1', Etag:'e1', DateCreated:'2025-01-02T10:00:00.0000000Z', CanDelete:false, CanDownload:false, SortName:'music', ExternalUrls:[], Path:'/config/root/default/Music', IsFolder:true, ParentId:'e9d5075a555c1cbc394eec4cef295274', Type:'CollectionFolder', CollectionType:'music', ImageTags:{Primary:'v1'}, BackdropImageTags:[], ImageBlurHashes:{Primary:{v1:BLUR}}, LocationType:'FileSystem', MediaType:'Unknown', PrimaryImageAspectRatio:1.7777777777777777, UserData:{PlaybackPositionTicks:0,PlayCount:0,IsFavorite:false,Played:false,Key:'lib1',ItemId:'lib1'}, ChildCount:8 },
  { Name:'Movies', ServerId:SERVER_ID, Id:'lib2', Etag:'e2', DateCreated:'2025-01-02T10:00:00.0000000Z', CanDelete:false, CanDownload:false, SortName:'movies', ExternalUrls:[], Path:'/config/root/default/Movies', IsFolder:true, ParentId:'e9d5075a555c1cbc394eec4cef295274', Type:'CollectionFolder', CollectionType:'movies', ImageTags:{Primary:'v2'}, BackdropImageTags:[], ImageBlurHashes:{Primary:{v2:BLUR}}, LocationType:'FileSystem', MediaType:'Unknown', PrimaryImageAspectRatio:1.7777777777777777, UserData:{PlaybackPositionTicks:0,PlayCount:0,IsFavorite:false,Played:false,Key:'lib2',ItemId:'lib2'}, ChildCount:6 },
  { Name:'TV Shows', ServerId:SERVER_ID, Id:'lib3', Etag:'e3', DateCreated:'2025-01-02T10:00:00.0000000Z', CanDelete:false, CanDownload:false, SortName:'tv shows', ExternalUrls:[], Path:'/config/root/default/TV Shows', IsFolder:true, ParentId:'e9d5075a555c1cbc394eec4cef295274', Type:'CollectionFolder', CollectionType:'tvshows', ImageTags:{Primary:'v3'}, BackdropImageTags:[], ImageBlurHashes:{Primary:{v3:BLUR}}, LocationType:'FileSystem', MediaType:'Unknown', PrimaryImageAspectRatio:1.7777777777777777, UserData:{PlaybackPositionTicks:0,PlayCount:0,IsFavorite:false,Played:false,Key:'lib3',ItemId:'lib3'}, ChildCount:2 },
];
const imgs = (id, { primary = true, backdrop = true, thumb = false, logo = false } = {}) => {
  const ImageTags = {}, ImageBlurHashes = {};
  for (const [k, on] of [['Primary', primary], ['Thumb', thumb], ['Logo', logo]]) if (on) { ImageTags[k] = `${k[0].toLowerCase()}${id}`; ImageBlurHashes[k] = { [ImageTags[k]]: BLUR }; }
  const BackdropImageTags = backdrop ? [`b${id}`] : [];
  if (backdrop) ImageBlurHashes.Backdrop = { [`b${id}`]: BLUR };
  return { ImageTags, BackdropImageTags, ImageBlurHashes };
};
const base = (o) => ({ ServerId:SERVER_ID, Etag:'x', CanDelete:false, CanDownload:true, ExternalUrls:[], PlayAccess:'Full', ProviderIds:{}, LocationType:'FileSystem', LockData:false, ...o });
// [id, name, year, rating, community, minutes, genres, resumeMinutes, played, images, overview, container]
const movieRows = [
  ['mv1','The Lantern Keeper',2019,'PG-13',7.4,107,['Drama','Mystery'],62,false,{thumb:true,logo:true},'A lighthouse keeper on a remote island starts receiving letters addressed to someone who left decades ago.','mp4'],
  ['mv2','Saltwater Roads',2021,'R',6.8,124,['Thriller','Crime'],0,false,{logo:true},'Two cousins drive a borrowed truck along the coast and soon realise what is in the back is not theirs to deliver. The man who hired them wants it by Friday, the woman following them wants it sooner, and the truck itself has opinions about hills. Over four days and six hundred miles of salt flats, ferry queues and closed petrol stations they argue about their grandmother, a wedding neither of them was invited to, and whether to open the crate. A slow, funny, sunburnt thriller about family, bad directions and the difference between a favour and a job. (Long on purpose: the TV cuts it at four lines and opens it in full.)','mkv'],
  ['mv3','Paper Moons',2016,'PG',7.9,96,['Animation','Family'],0,true,{},'A girl who folds paper animals discovers that one of them refuses to stay still.','mp4'],
  ['mv4','Northbound',2023,'PG-13',6.1,111,['Adventure'],0,false,{thumb:true},'A retired train conductor takes one last trip to the end of the line.','mp4'],
  ['mv5','A Quiet Orchard',2018,'G',8.2,95,['Drama','Family'],6,false,{},'Three generations spend a summer bringing an old apple orchard back to life.','mp4'],
  ['mv6','Glass Harbor',2022,'TV-14',undefined,88,['Documentary'],0,false,{primary:false,backdrop:false},'A short look at the glassblowers of a small harbour town.','mp4'],
  // More titles so the Watch tab has genre rows (>= 6 titles: Drama 7, Comedy 6, Animation 6; Family 5, Adventure 4).
  ['mv7','The Second Kitchen',2020,'PG-13',7.1,102,['Drama','Comedy'],0,false,{},'Two rival chefs are forced to share a tiny restaurant kitchen for one summer.','mp4'],
  ['mv8','Grandpa Goes Online',2022,'PG',6.4,91,['Comedy','Family'],0,false,{},'A retired postman discovers video calls and will not stop using them.','mp4'],
  ['mv9','Letters from Ilse',2017,'PG-13',7.6,118,['Drama','Romance'],0,false,{thumb:true},'A translator falls for the voice in a box of wartime letters.','mp4'],
  ['mv10','Moss and the Moon',2024,'G',7.8,84,['Adventure','Family','Animation'],0,false,{},'A small moss creature climbs the tallest tree to ask the moon a question.','mp4'],
  ['mv11','Wrong Turn at Albuquerque',2019,'PG-13',6.2,99,['Comedy','Adventure'],0,false,{},'A road trip goes sideways when the sat-nav develops opinions.','mp4'],
  ['mv12','The Quiet Witness',2021,'R',7.3,121,['Drama','Thriller'],0,false,{logo:true},'The only person who saw the crime refuses to say a word.','mkv'],
  ['mv13','Button and Thread',2023,'PG',7.0,88,['Animation','Comedy'],0,false,{},'Two sewing-box friends try to escape before the big spring clean.','mp4'],
  ['mv14','Skyward Isles',2025,'PG',7.5,104,['Adventure','Animation','Fantasy'],0,false,{thumb:true},'A cartographer\'s daughter maps floating islands no one has visited.','mp4'],
  ['mv15','Sunday Lunch',2018,'PG-13',6.9,97,['Comedy','Drama'],0,false,{},'One family, one roast, five decades of things never said.','mp4'],
  ['mv16','Paper Boats',2016,'G',7.2,79,['Family','Animation'],0,false,{},'A girl sends a paper boat down the river and gets a reply.','mp4'],
  ['mv17','Tokyo Night Shift',2019,'PG-13',7.0,109,['Drama','Crime'],0,false,{},'A rookie taxi driver works the overnight shift in Tokyo and keeps picking up the same passenger.','mp4'],
];
const userData = (id, runTicks, resumeTicks = 0, played = false, extra = {}) => ({
  ...(resumeTicks ? { PlayedPercentage: (resumeTicks / runTicks) * 100 } : {}),
  PlaybackPositionTicks: resumeTicks, PlayCount: played ? 1 : 0, IsFavorite: false, Played: played, Key: id, ItemId: id,
  ...(resumeTicks || played ? { LastPlayedDate: '2026-11-14T20:15:00.0000000Z' } : {}), ...extra,
});
const vMovies = movieRows.map(([Id,Name,ProductionYear,OfficialRating,CommunityRating,mins,Genres,resume,played,img,Overview,Container], i) => base({
  Name, Id, Type:'Movie', IsFolder:false, MediaType:'Video', VideoType:'VideoFile', ParentId:'lib2', Container,
  DateCreated:`2026-1${i % 2}-${String(i + 1).padStart(2, '0')}T12:00:00.0000000Z`, PremiereDate:`${ProductionYear}-05-${String(i + 1).padStart(2, '0')}T00:00:00.0000000Z`, SortName:Name.toLowerCase().replace(/^(the|a) /, ''),
  ProductionYear, OfficialRating, CommunityRating, RunTimeTicks:mins * MIN, Overview, Genres, GenreItems:Genres.map((g) => ({ Name:g, Id:'genre-' + g.toLowerCase() })),
  HasSubtitles:true, PrimaryImageAspectRatio:img.primary === false ? undefined : 0.6666666666666666, ChildCount:undefined,
  UserData:userData(Id, mins * MIN, resume * MIN, played), ...imgs(Id, img),
}));
// Series sr1 "Static Bloom": 2 seasons x 3 episodes; season 1 watched, S2E1 half-way (Continue watching).
// Series sr2 "The Cartographers": 1 season x 3 episodes; E1 watched, so Next up shows E2.
const seriesRows = [
  { Id:'sr1', Name:'Static Bloom', ProductionYear:2020, OfficialRating:'TV-14', CommunityRating:8.1, Genres:['Science Fiction','Drama'], Overview:'A night-shift radio host notices her callers are describing tomorrow.', mins:44, seasons:[3,3], img:{thumb:true,logo:true} },
  { Id:'sr2', Name:'The Cartographers', ProductionYear:2024, OfficialRating:'TV-PG', CommunityRating:7.2, Genres:['Comedy'], Overview:'A small mapmaking company bluffs its way into charting a city that keeps changing.', mins:24, seasons:[3], img:{} },
  // Recap: an anime-style show with a Specials season (season 0), watched over three periods (see recapDates).
  // sr4: an anime series TMDB also files under Comedy: Animation, Comedy, Sci-Fi & Fantasy, Drama in TMDB's order.
  { Id:'sr4', Name:'Signal Lost', ProductionYear:2011, OfficialRating:'TV-14', CommunityRating:8.6, Genres:['Animation','Comedy','Sci-Fi & Fantasy','Drama'], Overview:'A self-styled mad scientist finds that his microwave sends text messages into the past.', mins:24, seasons:[3], img:{} },
  { Id:'sr3', Name:'Paper Lanterns', ProductionYear:2021, OfficialRating:'TV-14', CommunityRating:8.4, Genres:['Animation','Fantasy'], Overview:'A lantern maker in a river town finds that each lantern she lights shows someone else\'s memory.', mins:24, seasons:[1,6,6], firstSeason:0, img:{} },
];
const epNames = ['Pilot','Dead Air','Overnight','Signal','Static','Long Wave'];
const vEpisodes = [], vSeasons = [];
const playedEp = (sid, s, e) => (sid === 'sr1' && s === 1) || (sid === 'sr2' && s === 1 && e === 1) || (sid === 'sr3' && (s === 0 || s === 1 || (s === 2 && e <= 3)));
const resumeEp = (sid, s, e) => (sid === 'sr1' && s === 2 && e === 1 ? 19 * MIN : 0);
for (const sr of seriesRows) sr.seasons.forEach((count, si) => {
  const s = si + (sr.firstSeason ?? 1), seasonId = `${sr.Id}s${s}`;
  for (let e = 1; e <= count; e++) {
    const Id = `${sr.Id}e${s}0${e}`, run = sr.mins * MIN;
    vEpisodes.push(base({
      Name: sr.Id === 'sr1' ? epNames[(s - 1) * 3 + e - 1] : s === 0 ? 'Lantern Festival' : `Chapter ${e}`, Id, Type:'Episode', IsFolder:false, MediaType:'Video', VideoType:'VideoFile', Container:['sr3', 'sr4'].includes(sr.Id) ? 'mkv' : 'mp4',
      SeriesId:sr.Id, SeriesName:sr.Name, SeasonId:seasonId, SeasonName:s === 0 ? 'Specials' : `Season ${s}`, IndexNumber:e, ParentIndexNumber:s, ParentId:seasonId,
      DateCreated:`2026-11-${String(s * 3 + e).padStart(2, '0')}T08:00:00.0000000Z`, PremiereDate:`${sr.ProductionYear + s - 1}-0${e + 1}-10T00:00:00.0000000Z`, ProductionYear:sr.ProductionYear + s - 1,
      OfficialRating:sr.OfficialRating, CommunityRating:7 + e / 10, RunTimeTicks:run, Overview:`Episode ${e} of season ${s}. Sample text for the preview.`, Genres:[], GenreItems:[],
      HasSubtitles:true, PrimaryImageAspectRatio:1.7777777777777777, UserData:userData(Id, run, resumeEp(sr.Id, s, e), playedEp(sr.Id, s, e)),
      ...imgs(Id, { backdrop:false }), SeriesPrimaryImageTag:`p${sr.Id}`, ParentBackdropItemId:sr.Id, ParentBackdropImageTags:[`b${sr.Id}`],
      ...(sr.img.logo ? { ParentLogoItemId:sr.Id, ParentLogoImageTag:`l${sr.Id}` } : {}), ...(sr.img.thumb ? { ParentThumbItemId:sr.Id, ParentThumbImageTag:`t${sr.Id}` } : {}),
    }));
  }
  const eps = vEpisodes.filter((x) => x.SeasonId === seasonId), unplayed = eps.filter((x) => !x.UserData.Played).length;
  vSeasons.push(base({
    Name:s === 0 ? 'Specials' : `Season ${s}`, Id:seasonId, Type:'Season', IsFolder:true, SeriesId:sr.Id, SeriesName:sr.Name, IndexNumber:s, ParentId:sr.Id, ChildCount:count, ProductionYear:sr.ProductionYear + s - 1,
    PrimaryImageAspectRatio:0.6666666666666666, ...imgs(seasonId, { primary: s === 1, backdrop:false }), SeriesPrimaryImageTag:`p${sr.Id}`,
    ParentBackdropItemId:sr.Id, ParentBackdropImageTags:[`b${sr.Id}`], ...(sr.img.logo ? { ParentLogoItemId:sr.Id, ParentLogoImageTag:`l${sr.Id}` } : {}),
    UserData:userData(seasonId, 1, 0, unplayed === 0, { UnplayedItemCount:unplayed, PlayedPercentage:((count - unplayed) / count) * 100 }),
  }));
});
const vSeries = seriesRows.map((sr, i) => {
  const eps = vEpisodes.filter((x) => x.SeriesId === sr.Id), unplayed = eps.filter((x) => !x.UserData.Played).length;
  return base({
    Name:sr.Name, Id:sr.Id, Type:'Series', IsFolder:true, ParentId:'lib3', Status:'Continuing', AirDays:[], ProductionYear:sr.ProductionYear, PremiereDate:`${sr.ProductionYear}-02-10T00:00:00.0000000Z`,
    EndDate:null, OfficialRating:sr.OfficialRating, CommunityRating:sr.CommunityRating, Overview:sr.Overview, Genres:sr.Genres, GenreItems:sr.Genres.map((g) => ({ Name:g, Id:'genre-' + g.toLowerCase().replace(/ /g, '-') })),
    RunTimeTicks:sr.mins * MIN, ChildCount:sr.seasons.length, RecursiveItemCount:eps.length, DateCreated:`2026-10-0${i + 1}T08:00:00.0000000Z`, DateLastContentAdded:`2026-11-1${i}T08:00:00.0000000Z`,
    SortName:sr.Name.toLowerCase().replace(/^the /, ''), PrimaryImageAspectRatio:0.6666666666666666, DisplayOrder:'',
    UserData:userData(sr.Id, 1, 0, unplayed === 0, { UnplayedItemCount:unplayed, PlayedPercentage:((eps.length - unplayed) / eps.length) * 100 }), ...imgs(sr.Id, sr.img),
  });
});
const vAll = [...vMovies, ...vSeries, ...vSeasons, ...vEpisodes];

// ---------- Categorising data (Fields=Tags,ProductionLocations,OriginalTitle,Studios; OriginalLanguage always, 12.x) ----------
// Like Jellyfin's TMDB provider: keywords as Tags, production countries for movies only (series: none),
// original title/name in its own script, original_language. Anime: sr3, sr4 (tag + ja + kana), mv14 (no
// tag; ja + Japan + kana). Western animation: mv3, mv10, mv13, mv16. Japanese live action: mv17.
const vMeta = {
  sr3:{ OriginalTitle:'紙灯籠', OriginalLanguage:'ja', Tags:['anime','magic','based on manga'], Studios:['Tokyo MX','Studio Kazemachi'] },
  sr4:{ OriginalTitle:'シグナル・ロスト', OriginalLanguage:'ja', Tags:['anime','time travel','based on video game'], Studios:['AT-X','White Fox Works'] },
  mv14:{ OriginalTitle:'空の島', OriginalLanguage:'ja', ProductionLocations:['Japan'], Tags:['floating island','cartography'], Studios:['Studio Sora'] },
  mv17:{ OriginalTitle:'東京夜勤', OriginalLanguage:'ja', ProductionLocations:['Japan'], Tags:['night shift','tokyo, japan'], Studios:['Toho'] },
  mv3:{ ProductionLocations:['United States of America'], Tags:['origami'], Studios:['Fold Pictures'] },
  mv10:{ ProductionLocations:['United Kingdom','Ireland'], Tags:['talking animals','moon'], Studios:['Cartoon Saloon Works'] },
  mv13:{ ProductionLocations:['United Kingdom'], Tags:['stop motion','toys'], Studios:['Aardman Works'] },
  mv16:{ ProductionLocations:['France'], OriginalTitle:'Bateaux de papier', OriginalLanguage:'fr', Tags:['river'], Studios:['Folimage Works'] },
};
for (const x of [...vMovies, ...vSeries]) x.OriginalLanguage = vMeta[x.Id]?.OriginalLanguage ?? 'en';
const metaFields = (x, f) => {
  if (x.Type !== 'Movie' && x.Type !== 'Series') return {};
  const mt = vMeta[x.Id] ?? {};
  return {
    ...(f.includes('Tags') ? { Tags:mt.Tags ?? [] } : {}),
    ...(f.includes('ProductionLocations') ? { ProductionLocations:x.Type === 'Movie' ? mt.ProductionLocations ?? ['United States of America'] : [] } : {}),
    ...(f.includes('OriginalTitle') ? { OriginalTitle:mt.OriginalTitle ?? x.Name } : {}),
    ...(f.includes('Studios') ? { Studios:(mt.Studios ?? []).map((Name) => ({ Name, Id:'studio-' + Name.toLowerCase().replace(/[^a-z0-9]+/g, '-') })) } : {}),
    ...(f.includes('ProviderIds') ? { ProviderIds:{ Tmdb:String(1000 + [...x.Id].reduce((a, c) => a + c.charCodeAt(0), 0)) } } : {}),
  };
};

// ---------- Recap data: last-played dates relative to when the fixture starts ----------
// Three periods with different numbers: this month, earlier this year, last year. FIXTURE_RECAP=empty-month
// moves this month's plays to earlier this year (the empty "This month" state). In January "earlier this
// year" is empty, so those plays go to last year. Dates are written like Jellyfin's (7 fractional digits).
const NOW = Date.now(), nowD = new Date(NOW);
const monthStart = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime(), yearStart = new Date(nowD.getFullYear(), 0, 1).getTime();
const EMPTY_MONTH = process.env.FIXTURE_RECAP === 'empty-month';
const jfIso = (t) => new Date(t).toISOString().replace(/Z$/, '0000Z');
const when = {
  last: (f) => yearStart - (2 + 300 * f) * 86_400_000,
  year: (f) => (monthStart > yearStart ? yearStart + (monthStart - yearStart) * (0.05 + 0.9 * f) : when.last(f)),
  month: (f) => (EMPTY_MONTH ? when.year(f) : monthStart + (NOW - monthStart) * (0.05 + 0.9 * f)),
};
// id -> [period, position in it, played]. Items not listed keep no LastPlayedDate.
const recapDates = {
  mv1:['month', 0.95, false], mv5:['month', 0.9, false], sr1e201:['month', 0.85, false], // Continue watching
  mv3:['year', 0.2, true], mv4:['month', 0.6, true], mv6:['last', 0.4, true],
  sr1e101:['year', 0.3, true], sr1e102:['year', 0.4, true], sr1e103:['year', 0.5, true], sr2e101:['month', 0.5, true],
  sr3e001:['year', 0.6, true], sr3e101:['last', 0.2, true], sr3e102:['last', 0.3, true], sr3e103:['last', 0.4, true], sr3e104:['last', 0.5, true],
  sr3e105:['year', 0.7, true], sr3e106:['year', 0.8, true], sr3e201:['month', 0.3, true], sr3e202:['month', 0.5, true], sr3e203:['month', 0.7, true],
};
for (const x of vAll) {
  const r = recapDates[x.Id];
  if (r) x.UserData = { ...x.UserData, Played:r[2], PlayCount:Math.max(r[2] ? 1 : 0, x.UserData.PlayCount ?? 0), LastPlayedDate:jfIso(when[r[0]](r[1])) };
  else if (x.UserData && !x.IsFolder) delete x.UserData.LastPlayedDate;
}
// Songs: 3 of every 4 played, spread over the three periods, play counts 1-23.
all.forEach((t, k) => {
  if (k % 4 === 3) return;
  t.UserData = { ...t.UserData, Played:true, PlayCount:1 + ((k * 7) % 23), LastPlayedDate:jfIso(when[['month', 'year', 'last'][k % 4]](k / all.length)), PlaybackPositionTicks:0, Key:t.Id, ItemId:t.Id };
});
favorites.add('mv3'); favorites.add('sr1');
// Played items for recaps and "recently/most played" (GET /Items?Filters=IsPlayed): SortBy DatePlayed =
// LastPlayedDate newest first (none last), PlayCount, else name; StartIndex/Limit paging.
const playedPage = (items, q) => {
  const by = (q('SortBy') || 'SortName').split(',')[0], desc = (q('SortOrder') || '').startsWith('Desc');
  const key = (x) => by === 'DatePlayed' ? x.UserData?.LastPlayedDate ?? '' : by === 'PlayCount' ? x.UserData?.PlayCount ?? 0 : (x.SortName ?? x.Name).toLowerCase();
  const sorted = [...items].sort((a, b) => { const A = key(a), B = key(b); return (A < B ? -1 : A > B ? 1 : 0) * (desc ? -1 : 1); });
  const start = Number(q('StartIndex') || 0), lim = Number(q('Limit') || 0) || undefined;
  return { sorted, start, lim, total: q('EnableTotalRecordCount') !== 'false' };
};
const vById = (id) => vAll.find((x) => x.Id.toLowerCase() === String(id).replace(/-/g, '').toLowerCase());
const playable = (x) => x && (x.Type === 'Movie' || x.Type === 'Episode');
// MediaSourceInfo.Size (bytes, from the scan) for every movie/episode, ~4.7 Mbps. The bytes actually served are the short sample clip.
const vSize = (x) => Math.round((x.RunTimeTicks / 1e7) * 4_700_000 / 8);
// Path / MediaSources only when asked for (DtoService: ItemFields.Path, ItemFields.MediaSources). One version per file.
const vPath = (x) => x.Type === 'Episode' ? `/media/tv/${x.SeriesName}/Season ${String(x.ParentIndexNumber).padStart(2, '0')}/${x.SeriesName} - S${String(x.ParentIndexNumber).padStart(2, '0')}E${String(x.IndexNumber).padStart(2, '0')} - ${x.Name}.${x.Container}`
  : x.Type === 'Movie' ? `/media/movies/${x.Name} (${x.ProductionYear})/${x.Name} (${x.ProductionYear}).${x.Container}` : x.Type === 'Series' ? `/media/tv/${x.Name}` : undefined;
const withFields = (x, fields = '') => {
  const f = String(fields ?? '').split(',');
  // Series/seasons: counts from the episodes now (12.2 ItemCountService: episodes on disk, specials included).
  const eps = x.Type === 'Series' || x.Type === 'Season' ? vEpisodes.filter((e) => e.SeriesId === x.Id || e.SeasonId === x.Id) : undefined;
  const played = eps?.filter((e) => e.UserData.Played).length ?? 0;
  const UserData = { ...x.UserData, IsFavorite:favorites.has(x.Id),
    ...(eps ? { UnplayedItemCount:eps.length - played, Played:played >= eps.length, ...(eps.length ? { PlayedPercentage:(played / eps.length) * 100 } : {}) } : {}) };
  return { ...x, UserData, ...metaFields(x, f), ...(eps && f.includes('RecursiveItemCount') ? { RecursiveItemCount:eps.length } : {}), ...(x.Type === 'Series' && f.includes('DateLastMediaAdded') ? { DateLastMediaAdded:x.DateLastContentAdded } : {}), ...(f.includes('Path') && vPath(x) ? { Path:vPath(x) } : {}), ...(f.includes('MediaSources') && playable(x) ? { MediaSources:[{ Protocol:'File', Id:x.Id, Path:vPath(x), Type:'Default', Container:x.Container, Size:vSize(x), Name:x.Name, IsRemote:false, RunTimeTicks:x.RunTimeTicks, VideoType:'VideoFile', Bitrate:4_700_000, SupportsDirectPlay:true, SupportsDirectStream:true, SupportsTranscoding:true, MediaStreams:streamDefs(x), ...userStreamDefaults(streamDefs(x)) }], MediaSourceCount:1 } : {}),
    // BaseItem.CanDownload(user): a single file on disk and the user's "Allow media downloading".
    ...(f.includes('CanDownload') ? { CanDownload:canDownload && playable(x) } : {}) };
};
// PrimaryImageTag: the person's own picture (the menu button); FIXTURE_NO_USER_PICTURE=1 leaves it out (placeholder).
const fixtureUser = { Name:'Alex', ServerId:SERVER_ID, Id:'u1', PrimaryImageTag: process.env.FIXTURE_NO_USER_PICTURE === '1' ? null : 'up1', HasPassword:true, HasConfiguredPassword:true, HasConfiguredEasyPassword:false, EnableAutoLogin:false, LastLoginDate:'2026-11-20T18:00:00.0000000Z', LastActivityDate:'2026-11-21T19:00:00.0000000Z',
  // Audio/subtitle settings (UserConfiguration, Playback settings in Jellyfin's web app): English preferred. Real
  // Jellyfin gives new users PlayDefaultAudioTrack true and SubtitleMode Default (User.cs); the fixture user turns
  // "Play default audio track regardless of language" off (FIXTURE_PLAY_DEFAULT_AUDIO=1 turns it on: the anime then
  // plays its Japanese default track) and uses Smart subtitles (FIXTURE_SUBTITLE_MODE=Default|Always|OnlyForced|None).
  Configuration:{ AudioLanguagePreference:'eng', PlayDefaultAudioTrack:process.env.FIXTURE_PLAY_DEFAULT_AUDIO === '1', SubtitleLanguagePreference:'eng', DisplayMissingEpisodes:false, GroupedFolders:[], SubtitleMode:process.env.FIXTURE_SUBTITLE_MODE || 'Smart', DisplayCollectionsView:false, EnableLocalPassword:false, OrderedViews:[], LatestItemsExcludes:[], MyMediaExcludes:[], HidePlayedInLatest:true, RememberAudioSelections:true, RememberSubtitleSelections:true, EnableNextEpisodeAutoPlay:true },
  Policy:{ IsAdministrator:true, IsHidden:false, IsDisabled:false, EnableUserPreferenceAccess:true, EnableAllFolders:true, EnableContentDownloading:true, EnableMediaPlayback:true, AuthenticationProviderId:'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider', PasswordResetProviderId:'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider' } };
const vItemsResult = (items, start = 0, limit, total = true) => {
  const page = limit ? items.slice(start, start + limit) : items.slice(start);
  return total ? { Items:page, TotalRecordCount:items.length, StartIndex:start } : { Items:page, TotalRecordCount:0, StartIndex:start };
};
const sortVideo = (items, sortBy = 'SortName', order = 'Ascending') => {
  const keys = sortBy.split(','), dir = order.startsWith('Desc') ? -1 : 1;
  if (keys[0] === 'Random') return [...items].sort((a, b) => (a.Id.charCodeAt(2) * 7) % 5 - (b.Id.charCodeAt(2) * 7) % 5);
  const val = (x, k) => (k === 'SortName' ? x.SortName ?? x.Name : x[k] ?? '');
  return [...items].sort((a, b) => { for (const k of keys) { const A = val(a, k), B = val(b, k); if (A < B) return -dir; if (A > B) return dir; } return 0; });
};

// Media: one clip for every item (see top). Generated in the background so the server starts at once.
const mediaDir = path.join(os.tmpdir(), 'twuanflix-fixture-video-v1');
const clip = { mp4: path.join(mediaDir, 'sample.mp4'), hls: path.join(mediaDir, 'hls'), hlsTs: path.join(mediaDir, 'hls-ts'), ready: false, tsReady: false };
// The same clip as MPEG-TS HLS segments (SegmentContainer=ts: the TV and Cast profiles), cut once the MP4 exists.
const segmentTs = () => {
  if (fs.existsSync(path.join(clip.hlsTs, 'main.m3u8'))) { clip.tsReady = true; return; }
  fs.mkdirSync(clip.hlsTs, { recursive: true });
  const seg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', clip.mp4, '-c', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_type', 'mpegts',
    '-hls_segment_filename', path.join(clip.hlsTs, '%d.ts'), path.join(clip.hlsTs, 'main.m3u8')], { stdio: 'ignore' });
  seg.on('error', () => undefined);
  seg.on('exit', (c) => { clip.tsReady = c === 0; });
};
(() => {
  if (fs.existsSync(path.join(clip.hls, 'main.m3u8')) && fs.existsSync(clip.mp4)) { clip.ready = true; segmentTs(); return; }
  fs.mkdirSync(clip.hls, { recursive: true });
  const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=600', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=600',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '38', '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '32k', '-ac', '1', '-movflags', '+faststart', clip.mp4 + '.part.mp4'], { stdio: 'ignore' });
  enc.on('error', () => console.log('fixture: ffmpeg not found, video streams will answer 404'));
  enc.on('exit', (code) => {
    if (code !== 0) return console.log('fixture: ffmpeg failed, video streams will answer 404');
    fs.renameSync(clip.mp4 + '.part.mp4', clip.mp4);
    const seg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', clip.mp4, '-c', 'copy', '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', path.join(clip.hls, '%d.mp4'), path.join(clip.hls, 'main.m3u8')], { stdio: 'ignore' });
    seg.on('exit', (c) => { clip.ready = c === 0; console.log(clip.ready ? 'fixture: video clip ready' : 'fixture: HLS segmenting failed'); if (clip.ready) segmentTs(); });
  });
})();
// One 6 s AAC segment in MPEG-TS (stereo, 48 kHz), served for every segment of a song's audio HLS. Made with
// ffmpeg on first start like the clip above; without ffmpeg the segments answer 404 (the playlists still work).
const audioSeg = path.join(mediaDir, 'audio-6s.ts');
if (!fs.existsSync(audioSeg)) {
  const enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=6', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', '-f', 'mpegts', audioSeg + '.part'], { stdio: 'ignore' });
  enc.on('error', () => undefined);
  enc.on('exit', (code) => { if (code === 0) fs.renameSync(audioSeg + '.part', audioSeg); });
}
// WebVTT for the HLS subtitle track (made-up lines every 10 s).
const vttCues = Array.from({ length: 60 }, (_, k) => ({ start: k * 10, end: k * 10 + 4, text: `Subtitle line ${k + 1}` }));
const vttTime = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;

// MediaSourceInfo as PlaybackInfo answers it (after SetDeviceSpecificSubtitleInfo), for the app's device
// profile (app/src/lib/jellyfin.ts deviceProfile), the way StreamBuilder decides (10.9.11-12.2):
// - mp4 movies/episodes: video 0 H.264; audio 1 English AAC stereo (default), 2 Spanish AAC 5.1;
//   subtitles 3 English mov_text (embedded), 4 English SDH .srt next to the file (external).
// - mv2 (mkv): audio 1 English DTS 5.1 (default), 2 Spanish AAC; subtitles 3 English SubRip, 4 English
//   SDH external .srt, 5 French PGS.
// - Anime (sr3/sr4 episodes, mkv): audio 1 Japanese FLAC stereo (default), 2 English AAC 5.1; subtitles
//   3 English ASS "Full Subtitles" (default), 4 English ASS "Signs & Songs" (forced), 5 English PGS.
// Which tracks play without a choice in the request: the user's (userStreamDefaults, below), so with the
// fixture user (English preferred) the anime starts in English with "Signs & Songs" (Smart subtitles).
// Direct play needs a container the phone plays (iOS mp4; Android mp4/mkv), the chosen audio's codec
// and, for a chosen subtitle, an Embed profile; otherwise HLS: video copied, text subtitles as WebVTT
// renditions (all of them, EnableSubtitlesInManifest), picture subtitles burned in (then none listed).
const LANG = { eng:'English', spa:'Spanish', fre:'French', jpn:'Japanese' };
const isAnime = (x) => ['sr3', 'sr4'].includes(x.SeriesId);
const streamDefs = (x) => {
  const v = { Codec:'h264', ColorSpace:'bt709', ColorTransfer:'bt709', ColorPrimaries:'bt709', TimeBase:'1/10240', VideoRange:'SDR', VideoRangeType:'SDR', AudioSpatialFormat:'None', DisplayTitle:'1080p H264 SDR', IsInterlaced:false, IsAVC:true, BitRate:4_500_000, BitDepth:8, RefFrames:1, IsDefault:true, IsForced:false, IsHearingImpaired:false, Height:1080, Width:1920, AverageFrameRate:23.976025, RealFrameRate:23.976025, ReferenceFrameRate:23.976025, Profile:'High', Type:'Video', AspectRatio:'16:9', Index:0, IsExternal:false, IsTextSubtitleStream:false, SupportsExternalStream:false, PixelFormat:'yuv420p', Level:41, IsAnamorphic:false, CodecTag:'avc1' };
  const a = (Index, Codec, Language, Channels, IsDefault, extra = {}) => {
    const layout = Channels === 6 ? '5.1' : 'stereo';
    const DisplayTitle = [LANG[Language], Codec.toUpperCase(), Channels === 6 ? '5.1' : 'Stereo', ...(IsDefault ? ['Default'] : [])].join(' - ');
    return { Codec, Language, TimeBase:'1/48000', DisplayTitle, IsInterlaced:false, ChannelLayout:layout, BitRate:Channels === 6 ? 640_000 : 192_000, Channels, SampleRate:48000, IsDefault, IsForced:false, IsHearingImpaired:false, Profile:Codec === 'aac' ? 'LC' : undefined, Type:'Audio', Index, IsExternal:false, IsTextSubtitleStream:false, SupportsExternalStream:false, Level:0, ...extra };
  };
  const sub = (Index, Codec, Language, extra = {}) => {
    const text = Codec !== 'PGSSUB';
    const attrs = [LANG[Language], ...(extra.IsHearingImpaired ? ['Hearing Impaired'] : []), ...(extra.IsDefault ? ['Default'] : []), ...(extra.IsForced ? ['Forced'] : []), Codec.toUpperCase(), ...(extra.IsExternal ? ['External'] : [])];
    const DisplayTitle = extra.Title ? [extra.Title, ...attrs.filter((t) => !extra.Title.toLowerCase().includes(t.toLowerCase()))].join(' - ') : attrs.join(' - ');
    return { Codec, Language, DisplayTitle, Type:'Subtitle', Index, IsDefault:false, IsForced:false, IsExternal:false, IsTextSubtitleStream:text, SupportsExternalStream:text, IsInterlaced:false, IsHearingImpaired:false, ...extra };
  };
  if (isAnime(x)) return [v, a(1, 'flac', 'jpn', 2, true), a(2, 'aac', 'eng', 6, false),
    sub(3, 'ass', 'eng', { Title:'Full Subtitles', IsDefault:true }), sub(4, 'ass', 'eng', { Title:'Signs & Songs', IsForced:true }), sub(5, 'PGSSUB', 'eng', { Title:'Full Subtitles (PGS)' })];
  if (x.Container === 'mkv') return [v, a(1, 'dts', 'eng', 6, true, { Profile:'DTS' }), a(2, 'aac', 'spa', 2, false),
    sub(3, 'subrip', 'eng'), sub(4, 'subrip', 'eng', { Title:'SDH', IsHearingImpaired:true, IsExternal:true, Path:`/media/${x.Name}.en.sdh.srt` }), sub(5, 'PGSSUB', 'fre')];
  return [v, a(1, 'aac', 'eng', 2, true), a(2, 'aac', 'spa', 6, false),
    sub(3, 'mov_text', 'eng'), sub(4, 'subrip', 'eng', { Title:'SDH', IsHearingImpaired:true, IsExternal:true, Path:`/media/${x.Name}.en.sdh.srt` })];
};
// The user's tracks, as MediaSourceManager.SetDefaultAudioAndSubtitleStreamIndices (12.2) sets them on every media
// source it hands out for a user (GetStaticMediaSources with a user: /Items/{id} MediaSources; PlaybackInfo), from
// UserConfiguration. Not modelled: a selection remembered for the item (UserItemData.AudioStreamIndex /
// SubtitleStreamIndex with RememberAudio/SubtitleSelections, which wins first), AudioLanguagePreference
// "OriginalLanguage", and StreamBuilder's tie-break between equal-score subtitles. Language codes: the fixture
// stores ISO 639-2 like Jellyfin's settings page (NormalizeLanguage gives the culture's three-letter names).
// - Audio (MediaStreamSelector.GetDefaultAudioStreamIndex): streams sorted by GetStreamScore (preferred language
//   first; stable, like OrderByDescending); with PlayDefaultAudioTrack the first IsDefault one in that order,
//   whatever its language (so a Japanese default beats an English preference), else the first.
// - Subtitles (GetDefaultSubtitleStreamIndex, by SubtitleMode, using the chosen audio's language for Smart).
// Jellyfin leaves out null fields, so DefaultSubtitleStreamIndex is absent when nothing is picked.
const streamScore = (s, langs) => {
  const i = langs.indexOf(String(s.Language ?? '').toLowerCase());
  let score = i === -1 ? 1 : 101 - i;
  for (const f of [s.IsForced, s.IsDefault, s.SupportsExternalStream, s.IsTextSubtitleStream, s.IsExternal]) score = score * 10 + (f ? 2 : 1);
  return score;
};
function userStreamDefaults(defs, cfg = fixtureUser.Configuration) {
  const langs = (v) => (v ? [String(v).toLowerCase()] : []);
  const audioLangs = langs(cfg.AudioLanguagePreference);
  const audioSorted = defs.filter((s) => s.Type === 'Audio').sort((a, b) => streamScore(b, audioLangs) - streamScore(a, audioLangs));
  const audio = (cfg.PlayDefaultAudioTrack && audioSorted.find((s) => s.IsDefault)) || audioSorted[0];
  const subLangs = langs(cfg.SubtitleLanguagePreference);
  const matches = (l) => subLangs.length === 0 || subLangs.includes(String(l ?? '').toLowerCase());
  const undef = (l) => !l || ['und', 'unknown', 'undetermined', 'mul', 'zxx'].includes(String(l).toLowerCase());
  const by = (...keys) => (a, b) => { for (const k of keys) { const d = Number(k(b)) - Number(k(a)); if (d) return d; } return 0; };
  const subs = defs.filter((s) => s.Type === 'Subtitle').sort(by((s) => s.IsExternal, (s) => s.IsDefault, (s) => !s.IsForced && matches(s.Language),
    (s) => s.IsForced && matches(s.Language), (s) => s.IsForced && undef(s.Language), (s) => s.IsForced));
  const onlyForced = () => subs.filter((s) => s.IsForced && (matches(s.Language) || undef(s.Language))).sort(by((s) => matches(s.Language), (s) => undef(s.Language)))[0];
  const mode = cfg.SubtitleMode;
  const sub = mode === 'Default' ? subs.find((s) => s.IsExternal || s.IsDefault || s.IsForced)
    : mode === 'Smart' ? (!subLangs.includes(String(audio?.Language ?? '').toLowerCase()) ? subs.find((s) => matches(s.Language)) : onlyForced())
    : mode === 'Always' ? subs.find((s) => !s.IsForced && matches(s.Language)) ?? onlyForced()
    : mode === 'OnlyForced' ? onlyForced() : undefined;
  return { ...(audio ? { DefaultAudioStreamIndex:audio.Index } : {}), ...(sub ? { DefaultSubtitleStreamIndex:sub.Index } : {}) };
}
// The Cast profile (castDeviceProfile): MP4/H.264 direct, HLS otherwise (TS, or fMP4 when HEVC is
// allowed), text subtitles side-loaded as External WebVTT, picture subtitles burned in.
const castProfile = (body) => {
  const dp = body?.DeviceProfile?.DirectPlayProfiles?.[0] ?? {}, tp = body?.DeviceProfile?.TranscodingProfiles?.[0] ?? {};
  return { cast: true, dpContainers: ['mp4'], dpAudio: String(dp.AudioCodec ?? 'aac,mp3').split(','), hlsAudio: String(tp.AudioCodec ?? 'aac').split(','), segment: tp.Container ?? 'ts', hlsVideo: String(tp.VideoCodec ?? 'h264'), protocol: tp.Protocol ?? 'hls', embed: () => false };
};
// The TV profile (tvDeviceProfile), read from the request like StreamBuilder does: direct play per its
// DirectPlayProfiles (passthrough decides whether DTS/Dolby play as is), Embed subtitles per its
// SubtitleProfiles, HLS per its one TranscodingProfile (12.2: MPEG-TS, H.264 encoded / HEVC copied, AAC
// encoded; AAC/MP3, plus AC3/E-AC3 with passthrough, copied).
const tvProfile = (body) => {
  const d = body?.DeviceProfile ?? {}, dp = d.DirectPlayProfiles?.[0] ?? {}, tp = d.TranscodingProfiles?.[0] ?? {};
  const subs = (d.SubtitleProfiles ?? []).filter((s) => s.Method === 'Embed');
  return { tv: true, dpContainers: String(dp.Container ?? 'mkv,mp4').split(','), dpAudio: String(dp.AudioCodec ?? 'aac').split(','), hlsAudio: String(tp.AudioCodec ?? 'aac').split(','),
    segment: tp.Container ?? 'ts', hlsVideo: String(tp.VideoCodec ?? 'h264'), maxChannels: String(tp.MaxAudioChannels ?? '6'),
    embed: (container, codec) => subs.some((s) => s.Format.toLowerCase() === codec.toLowerCase() && (!s.Container || s.Container.split(',').includes(container))) };
};
// The phone profile (deviceProfile). Its HLS container, video and audio codec lists are read from the
// request's one TranscodingProfile (iPhone: fMP4; Android: MPEG-TS; both H.264 first, HEVC copied only).
const fxProfile = (ios, body) => { const tp = body?.DeviceProfile?.TranscodingProfiles?.[0] ?? {}; return {
  dpContainers: ios ? ['mp4'] : ['mp4', 'mkv'],
  dpAudio: ios ? ['aac', 'ac3', 'eac3', 'alac', 'mp3', 'flac'] : ['aac', 'mp3', 'opus', 'vorbis', 'flac'],
  hlsAudio: String(tp.AudioCodec ?? (ios ? 'aac,ac3,eac3' : 'aac,mp3')).split(','),
  segment: tp.Container ?? (ios ? 'mp4' : 'ts'), hlsVideo: String(tp.VideoCodec ?? 'h264,hevc'),
  embed: (container, codec) => ios ? container === 'mp4' && codec === 'mov_text'
    : (container === 'mkv' && ['srt', 'subrip', 'ass', 'ssa', 'webvtt', 'vtt', 'pgssub', 'dvdsub', 'dvbsub'].includes(codec.toLowerCase())) || (container === 'mp4' && codec === 'mov_text'),
}; };
// StreamBuilder.GetSubtitleProfile for one stream: direct play = Embed (not for external files) or Encode;
// HLS transcode = Hls for text (vtt/ass/ssa profiles), Encode for pictures.
const subMethod = (prof, container, s, method) => prof.cast ? (s.IsTextSubtitleStream ? 'External' : 'Encode') : method === 'DirectPlay'
  ? (!s.IsExternal && prof.embed(container, s.Codec) ? 'Embed' : 'Encode')
  : (s.IsTextSubtitleStream ? 'Hls' : 'Encode');
const mediaStreams = (x) => streamDefs(x);
const playSessions = new Map(); // PlaySessionId -> { itemId, subtitleIndex, burnIn }
const hex32 = () => Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
function playbackInfoFor(x, body, token) {
  const PlaySessionId = hex32();
  const defs = streamDefs(x), name = String(body?.DeviceProfile?.Name ?? ''), ios = !name.includes('Android'), prof = name.includes('Cast') ? castProfile(body) : name.includes('Android TV') ? tvProfile(body) : fxProfile(ios, body);
  // Indexes count only for the named media source (MediaInfoHelper); without them: the user's tracks
  // (StreamBuilder.BuildVideoItem: options.AudioStreamIndex ?? item.DefaultAudioStreamIndex, the same for subtitles).
  const pick = body?.MediaSourceId && String(body.MediaSourceId).toLowerCase() === x.Id.toLowerCase();
  const mine = userStreamDefaults(defs);
  const audio = pick && Number.isInteger(body.AudioStreamIndex) ? body.AudioStreamIndex : mine.DefaultAudioStreamIndex;
  const defSub = mine.DefaultSubtitleStreamIndex ?? -1;
  const subIdx = pick && Number.isInteger(body.SubtitleStreamIndex) ? body.SubtitleStreamIndex : defSub;
  const audioStream = defs.find((s) => s.Index === audio), subStream = defs.find((s) => s.Type === 'Subtitle' && s.Index === subIdx);
  const startTicks = Math.max(0, Math.round(Number(body?.StartTimeTicks) || 0));
  const reasons = [];
  if (!prof.dpContainers.includes(x.Container)) reasons.push('ContainerNotSupported');
  if (!prof.dpAudio.includes(audioStream.Codec)) reasons.push('AudioCodecNotSupported');
  if (subStream && subMethod(prof, x.Container, subStream, 'DirectPlay') === 'Encode') reasons.push('SubtitleCodecNotSupported');
  const directOk = body?.EnableDirectPlay !== false && reasons.length === 0;
  const method = directOk ? 'DirectPlay' : 'Transcode';
  if (!directOk && !reasons.length) reasons.push('DirectPlayError');
  const streams = defs.map((s) => {
    if (s.Type !== 'Subtitle') return s;
    const DeliveryMethod = subMethod(prof, x.Container, s, method);
    // External: SetDeviceSpecificSubtitleInfo adds the URL (StreamInfo.GetSubtitleStreamInfo, "-" base trimmed):
    // .../Subtitles/{index}/{request StartTimeTicks}/Stream.{profile format}; the cast profile lists vtt, ass,
    // ssa, so ASS/SSA keep their own format (no conversion needed) and everything else converts to vtt.
    const fmt = ['vtt', 'ass', 'ssa'].includes(s.Codec.toLowerCase()) ? s.Codec.toLowerCase() : 'vtt';
    return { ...s, DeliveryMethod, ...(DeliveryMethod === 'External' ? { DeliveryUrl:`/Videos/${x.Id}/${x.Id}/Subtitles/${s.Index}/${startTicks}/Stream.${fmt}?ApiKey=${token}`, IsExternalUrl:false } : {}) };
  });
  const burnIn = method === 'Transcode' && subStream && !subStream.IsTextSubtitleStream;
  playSessions.set(PlaySessionId, { itemId: x.Id, subtitleIndex: subStream ? subIdx : undefined, burnIn });
  const src = {
    Protocol:'File', Id:x.Id, Path:`/media/${x.Type === 'Episode' ? `${x.SeriesName}/Season ${x.ParentIndexNumber}/` : ''}${x.Name}.${x.Container}`, Type:'Default', Container:x.Container,
    Size:vSize(x), Name:x.Name, IsRemote:false, ETag:'e' + x.Id, RunTimeTicks:x.RunTimeTicks, ReadAtNativeFramerate:false, IgnoreDts:false, IgnoreIndex:false, GenPtsInput:false,
    SupportsTranscoding:true, SupportsDirectStream:directOk, SupportsDirectPlay:directOk, IsInfiniteStream:false, UseMostCompatibleTranscodingProfile:false, RequiresOpening:false, RequiresClosing:false, RequiresLooping:false, SupportsProbing:true,
    VideoType:'VideoFile', MediaStreams:streams, MediaAttachments:[], Formats:[], Bitrate:4_700_000, FallbackMaxStreamingBitrate:30_000_000, RequiredHttpHeaders:{}, HasSegments:false,
    TranscodingSubProtocol:directOk ? 'http' : 'hls', DefaultAudioStreamIndex:audio, ...(subStream ? { DefaultSubtitleStreamIndex:subIdx } : {}),
  };
  if (!directOk) {
    const audioCopy = prof.hlsAudio.includes(audioStream.Codec);
    // StreamInfo.ToUrl (10.9.11-12.2): SubtitleStreamIndex and SubtitleMethod only when the chosen track is not
    // External (an External track is the client's to side-load, so the cast URL names no subtitle at all);
    // SubtitleCodec only for Embed, which an HLS transcode never uses (CanConsiderEmbedSubtitle).
    const subDelivery = subStream ? subMethod(prof, x.Container, subStream, 'Transcode') : undefined;
    // VideoCodec is the transcoding profile's own list (StreamBuilder: playlistItem.VideoCodecs, 12.2): the cast TS profile says h264.
    // TV and phones: StreamBuilder.BuildStreamVideoItem names only the copied codec when the audio is copied, else the
    // profile's list (filtered to _supportedHlsAudioCodecsTs for a ts container).
    const tvAudio = audioCopy ? audioStream.Codec : prof.hlsAudio.filter((c) => prof.segment !== 'ts' || ['aac', 'ac3', 'eac3', 'mp3'].includes(c)).join(',');
    const q = new URLSearchParams({ DeviceId:'fixture', MediaSourceId:x.Id, VideoCodec:prof.hlsVideo, AudioCodec:prof.cast ? prof.hlsAudio.join(',') : tvAudio, AudioStreamIndex:String(audio),
      ...(subStream && subDelivery !== 'External' ? { SubtitleStreamIndex:String(subIdx), SubtitleMethod:subDelivery } : {}),
      VideoBitrate:'4808000', AudioBitrate:audioCopy ? String(audioStream.BitRate) : '192000', MaxFramerate:'23.976025', PlaySessionId, ApiKey:token, TranscodingMaxAudioChannels:prof.tv ? prof.maxChannels : '6', RequireAvc:'false', EnableAudioVbrEncoding:'true', SegmentContainer:'mp4', MinSegments:'1',
      BreakOnNonKeyFrames:'True', 'h264-level':'41', 'h264-videobitdepth':'8', 'h264-profile':'high', ...(prof.cast ? {} : { EnableSubtitlesInManifest:'true' }), TranscodeReasons:reasons.join(',') });
    q.set('SegmentContainer', prof.segment);
    if (prof.cast && prof.protocol === 'http') {
      // Progressive (12.2 StreamInfo.ToUrl, SubProtocol http): /videos/{id}/stream.{container}, no HLS-only
      // params, StartTimeTicks when not 0 (before PlaySessionId); MediaInfoHelper appends
      // &allowVideoStreamCopy=false when the request said AllowVideoStreamCopy: false.
      for (const k of ['SegmentContainer', 'MinSegments', 'BreakOnNonKeyFrames']) q.delete(k);
      const rest = [...q.entries()], at = rest.findIndex(([k]) => k === 'PlaySessionId');
      if (startTicks) rest.splice(at, 0, ['StartTimeTicks', String(startTicks)]);
      const url = `/videos/${x.Id}/stream.${prof.segment}?${new URLSearchParams(rest)}${body?.AllowVideoStreamCopy === false ? '&allowVideoStreamCopy=false' : ''}`;
      Object.assign(src, { TranscodingUrl:url, TranscodingContainer:prof.segment, TranscodingSubProtocol:'http', TranscodeReasons:reasons });
    } else
    Object.assign(src, { TranscodingUrl:`/videos/${x.Id}/master.m3u8?${q}`, TranscodingContainer:prof.segment, TranscodeReasons:reasons });
  }
  return { MediaSources:[src], PlaySessionId };
}
// Jellyfin's resume rules (UserDataManager.UpdatePlayState, defaults): under 5% = not started, over 90%
// or within 1 s of the end = watched; no position on a stop = played to the end. 12.2: LastPlayedDate moves
// when a position is saved or it is finished; PlayCount goes up on start (startPlay below), not here.
// SessionManager.OnPlaybackProgress / OnPlaybackStopped (12.2): UpdatePlayState, and LastPlayedDate = now when
// past MinResumePct or watched. A stop with no PositionTicks counts as played to the end and adds 1 to PlayCount.
function savePosition(itemId, ticks) {
  const x = vById(itemId); if (!playable(x)) return;
  const keep = { PlayCount:(x.UserData.PlayCount ?? 0) + (ticks === undefined ? 1 : 0), ...(x.UserData.LastPlayedDate ? { LastPlayedDate:x.UserData.LastPlayedDate } : {}) };
  const pct = ticks === undefined ? 100 : (ticks / x.RunTimeTicks) * 100;
  if (pct > 90 || ticks >= x.RunTimeTicks - 1e7) x.UserData = { ...userData(x.Id, x.RunTimeTicks, 0, true), ...keep, LastPlayedDate:jfIso(Date.now()) };
  else x.UserData = userData(x.Id, x.RunTimeTicks, pct < 5 ? 0 : ticks, x.UserData.Played, { ...keep, ...(pct >= 5 ? { LastPlayedDate:jfIso(Date.now()) } : {}) });
}
// SessionManager.OnPlaybackStart (12.2): PlayCount + 1; LastPlayedDate = now unless already watched.
function startPlay(itemId) {
  const x = vById(itemId); if (!playable(x)) return;
  x.UserData = { ...x.UserData, PlayCount:(x.UserData.PlayCount ?? 0) + 1, ...(x.UserData.Played ? {} : { LastPlayedDate:jfIso(Date.now()) }) };
}
// Songs (Audio: SupportsPlayedStatus, no position resume), 12.2 source checked back to 10.9:
// - start (SessionManager.OnPlaybackStart): PlayCount + 1, LastPlayedDate = now, Played = true, whatever the position.
// - progress / stopped with PositionTicks (OnPlaybackProgress / OnPlaybackStopped → UserDataManager.UpdatePlayState):
//   no resume point is kept for songs; over 0 and under MinResumePct (5%) nothing; over MaxResumePct (90%), within
//   1 s of the end, or anywhere past 5% of a song under MinResumeDurationSeconds (300 s): Played + LastPlayedDate = now.
//   A song with no RunTimeTicks counts as played. PlayCount never changes here.
// - stopped without PositionTicks: PlayCount + 1, Played, LastPlayedDate = now (a client that can't say where it was).
// - stopped with Failed: true: nothing.
const songById = (id) => all.find((t) => t.Id.toLowerCase() === String(id).replace(/-/g, '').toLowerCase());
function songPlaystate(t, event, body) {
  const now = jfIso(Date.now()), ticks = body.PositionTicks ?? undefined;
  const d = { ...t.UserData, PlaybackPositionTicks:0, Key:t.Id, ItemId:t.Id };
  if (event === 'start') Object.assign(d, { PlayCount:(d.PlayCount ?? 0) + 1, Played:true, LastPlayedDate:now });
  else if (event === 'stopped' && body.Failed) return;
  else if (event === 'stopped' && ticks === undefined) Object.assign(d, { PlayCount:(d.PlayCount ?? 0) + 1, Played:true, LastPlayedDate:now });
  else if (ticks !== undefined) {
    const run = t.RunTimeTicks ?? 0, pct = run > 0 ? (ticks / run) * 100 : 100;
    const played = run <= 0 || (ticks > 0 && pct >= 5 && (pct > 90 || ticks >= run - 1e7 || run / 1e7 < 300));
    if (played) Object.assign(d, { Played:true, LastPlayedDate:now });
  }
  t.UserData = { PlayCount:0, Played:false, IsFavorite:false, ...d };
}
function setPlayedState(id, played) {
  const x = vById(id); if (!x) return undefined;
  const targets = playable(x) ? [x] : vEpisodes.filter((e) => e.SeriesId === x.Id || e.SeasonId === x.Id);
  for (const t of targets) t.UserData = userData(t.Id, t.RunTimeTicks, 0, played, played ? { PlayCount:Math.max(1, t.UserData.PlayCount ?? 0), LastPlayedDate:new Date().toISOString() } : {});
  return playable(x) ? x.UserData : userData(x.Id, 1, 0, played);
}
// Without seriesId, like 10.11+ (NextUpService.GetNextUpSeriesKeys): only shows with an episode whose
// LastPlayedDate >= nextUpDateCutoff, most recently played first. With seriesId the cutoff is not applied.
const lastPlayedOf = (eps) => Math.max(0, ...eps.map((e) => Date.parse(e.UserData.LastPlayedDate ?? '') || 0));
const nextUpList = (seriesId, enableResumable, cutoff) => vSeries.filter((s) => !seriesId || s.Id === seriesId).flatMap((s) => {
  const eps = vEpisodes.filter((e) => e.SeriesId === s.Id);
  if (!seriesId && cutoff && lastPlayedOf(eps) < Date.parse(cutoff)) return [];
  const lastPlayed = eps.map((e) => e.UserData.Played || e.UserData.PlaybackPositionTicks > 0).lastIndexOf(true);
  if (lastPlayed < 0) return [];
  const cur = eps[lastPlayed];
  const next = cur.UserData.Played ? eps[lastPlayed + 1] : cur;
  if (!next || (!enableResumable && next.UserData.PlaybackPositionTicks > 0)) return [];
  return [{ next, at: lastPlayedOf(eps) }];
}).sort((a, b) => b.at - a.at).map((x) => x.next);
// Silence as a WAV file, by length in seconds (cached: a handful of lengths, about 8 KB a second).
const wavs = new Map();
function silentWav(seconds) {
  if (wavs.has(seconds)) return wavs.get(seconds);
  const rate = 8000, n = rate * seconds, b = Buffer.alloc(44 + n, 0x80); // 0x80 is silence for 8-bit PCM
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  wavs.set(seconds, b);
  return b;
}
let nextUpHidden = [];
let listeningSpot = null;
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { resolve(b ? JSON.parse(b) : undefined); } catch { resolve(undefined); } }); });
const tokenOf = (req, u) => u.searchParams.get('ApiKey') ?? u.searchParams.get('api_key') ?? (req.headers.authorization ?? '').match(/Token="([^"]*)"/)?.[1] ?? 'tok';

// Serves a file with Range support (AVPlayer needs byte ranges for progressive MP4).
function sendFile(req, res, file, type) {
  const size = fs.statSync(file).size, range = (req.headers.range ?? '').match(/bytes=(\d*)-(\d*)/);
  const h = { 'content-type':type, 'accept-ranges':'bytes', 'access-control-allow-origin':'*' };
  if (range) {
    const start = range[1] ? Number(range[1]) : size - Number(range[2]), end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) { res.writeHead(416, { ...h, 'content-range':`bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...h, 'content-range':`bytes ${start}-${end}/${size}`, 'content-length':end - start + 1 });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...h, 'content-length':size });
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
}
const svgImage = (id, type, x) => {
  const i = [...id].reduce((a, c) => a + c.charCodeAt(0), 0) % palette.length;
  const [w, h] = type === 'Backdrop' || type === 'Thumb' || x?.Type === 'Episode' ? [1280, 720] : type === 'Logo' ? [800, 300] : [400, 600];
  if (type === 'Logo') return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><text x="50%" y="58%" text-anchor="middle" font-family="Georgia, serif" font-size="96" font-weight="700" fill="#fff">${(x?.Name ?? '').replace(/[<&]/g, '')}</text></svg>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${palette[i]}"/><stop offset="1" stop-color="${palette[(i + 3) % 8]}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><rect x="${w * 0.1}" y="${h * 0.62}" width="${w * 0.8}" height="${h * 0.06}" rx="${h * 0.03}" fill="rgba(255,255,255,.3)"/></svg>`;
};

// Remux emulation for the preview. FIXTURE_NO_REMUX=1: the server has no ffmpeg (features.remux false,
// POST answers 503). A job is 'preparing' for FIXTURE_REMUX_DELAY_MS (default 4000), then 'ready' and
// serves the sample clip; FIXTURE_REMUX_FAIL=unsupported|busy|failed ends it 'failed' with that error
// instead. Idempotent per media source until released (DELETE, 204); unknown jobs 404. The real
// server's url is REMUX_PUBLIC_URL (https, direct address); here it's this server's own /dl.
const remuxOn = process.env.FIXTURE_NO_REMUX !== '1';
const feedbackOn = process.env.FIXTURE_NO_FEEDBACK !== '1';
// Report a problem (song, episode, movie). FIXTURE_NO_PROBLEMS=1: an older server without it.
// FIXTURE_PROBLEMS_FAIL=1: every report fails (the form's inline error).
const problemsOn = process.env.FIXTURE_NO_PROBLEMS !== '1';
let problemId = 0;
let feedbackHits = [], feedbackIssue = 0;
const remuxJobs = new Map(); // jobId -> { mediaSourceId, at }
function remuxView(id, job, origin) {
  const delay = Number(process.env.FIXTURE_REMUX_DELAY_MS ?? 4000), fail = process.env.FIXTURE_REMUX_FAIL;
  if (Date.now() - job.at < delay) return { jobId:id, state:'preparing' };
  if (fail) return { jobId:id, state:'failed', error:fail };
  return { jobId:id, state:'ready', sizeBytes:clip.ready ? fs.statSync(clip.mp4).size : 0, url:`${origin}/dl/${id}/video.mp4` };
}
async function remuxRoute(req, res, u, p, send) {
  const origin = `http://${req.headers.host}`;
  let m;
  if ((m = p.match(/^\/dl\/(\w+)\/video\.mp4$/))) {
    const token = u.searchParams.get('ApiKey') ?? u.searchParams.get('api_key') ?? (req.headers.authorization ?? '').match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return send({ error:'Missing Jellyfin token' }, 401);
    const job = remuxJobs.get(m[1]);
    if (!job) return send({ error:'Download not found' }, 404);
    if (remuxView(m[1], job, origin).state !== 'ready' || !clip.ready) return send({ error:'This download is not ready yet' }, 409);
    return sendFile(req, res, clip.mp4, 'video/mp4');
  }
  if (!remuxOn) return send({ error:'Preparing downloads is not set up on the Tailfin server' }, 503);
  if (p === '/api/downloads/remux' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body?.itemId || !body?.mediaSourceId) return send({ error:'Invalid request' }, 400);
    let id = [...remuxJobs].find(([, j]) => j.mediaSourceId === body.mediaSourceId && remuxView('', j, origin).state !== 'failed')?.[0];
    if (!id) { id = hex32(); remuxJobs.set(id, { mediaSourceId:body.mediaSourceId, at:Date.now() }); }
    return send(remuxView(id, remuxJobs.get(id), origin));
  }
  if ((m = p.match(/^\/api\/downloads\/remux\/(\w+)$/))) {
    const job = remuxJobs.get(m[1]);
    if (!job) return send({ error:'Download not found' }, 404);
    if (req.method === 'DELETE') { remuxJobs.delete(m[1]); res.writeHead(204, { 'access-control-allow-origin':'*' }); return res.end(); }
    return send(remuxView(m[1], job, origin));
  }
  return send({ error:'Not found' }, 404);
}

/** Handles the video endpoints. Answers true when it sent a response. */
async function videoRoute(req, res, u, p, send) {
  const q = (k) => u.searchParams.get(k) ?? u.searchParams.get(k[0].toLowerCase() + k.slice(1));
  const lp = p.toLowerCase();
  let m;
  if (lp === '/userviews') { send({ Items:vlibs, TotalRecordCount:vlibs.length, StartIndex:0 }); return true; }
  if ((m = p.match(/^\/Items\/(\w+)\/Images\/(Primary|Backdrop|Thumb|Logo)(?:\/\d+)?$/i)) && (vById(m[1]) || /^lib\d$/.test(m[1]))) {
    const x = vById(m[1]), type = m[2][0].toUpperCase() + m[2].slice(1).toLowerCase();
    const has = !x || (type === 'Backdrop' ? x.BackdropImageTags?.length : x.ImageTags?.[type]);
    if (!has) { res.writeHead(404); res.end(); return true; }
    res.writeHead(200, { 'content-type':'image/svg+xml' }); res.end(svgImage(m[1], type, x)); return true;
  }
  if (lp === '/items/latest') {
    const parent = q('ParentId'), lim = Number(q('Limit') || 20);
    // Like UserLibraryController.GetLatestMedia: new episodes of one show come back as the series, with
    // ChildCount = how many are new (a single new episode comes back as itself).
    const items = parent === 'lib2' ? sortVideo(vMovies, 'DateCreated', 'Descending')
      : parent === 'lib3' ? sortVideo(vSeries, 'DateLastContentAdded', 'Descending').map((s) => ({ ...s, ChildCount:vEpisodes.filter((e) => e.SeriesId === s.Id && !e.UserData.Played).length })) : [];
    send(items.slice(0, lim)); return true;
  }
  if (lp === '/items' && ['lib2', 'lib3'].includes(q('ParentId'))) {
    const types = (q('IncludeItemTypes') || 'Movie,Series').split(',');
    let items = [...vMovies, ...vSeries].filter((x) => x.ParentId === q('ParentId') && types.includes(x.Type));
    if (q('GenreIds')) items = items.filter((x) => x.GenreItems.some((g) => q('GenreIds').split(',').includes(g.Id)));
    items = sortVideo(items, q('SortBy') || 'SortName', q('SortOrder') || 'Ascending');
    send(vItemsResult(items, Number(q('StartIndex') || 0), Number(q('Limit') || 0) || undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  if (lp === '/genres' && ['lib2', 'lib3'].includes(q('ParentId'))) {
    const names = [...new Set([...vMovies, ...vSeries].filter((x) => x.ParentId === q('ParentId')).flatMap((x) => x.GenreItems.map((g) => JSON.stringify(g))))].map((s) => JSON.parse(s));
    send(vItemsResult(sortVideo(names.map((g) => base({ Name:g.Name, Id:g.Id, Type:'Genre', IsFolder:true, ImageTags:{}, BackdropImageTags:[], ImageBlurHashes:{} })), 'Name'))); return true;
  }
  // All movie/TV libraries at once (no ParentId): recently added, genre rows and genre grids.
  if (lp === '/items' && !q('ParentId') && !q('Ids') && !q('Filters') && !q('SearchTerm') && /^(Movie|Series)(,(Movie|Series))?$/.test(q('IncludeItemTypes') ?? '')) {
    const types = q('IncludeItemTypes').split(','), gid = q('GenreIds')?.split(',');
    let items = [...vMovies, ...vSeries].filter((x) => types.includes(x.Type) && (!gid || x.GenreItems.some((g) => gid.includes(g.Id))));
    items = sortVideo(items, q('SortBy') || 'SortName', q('SortOrder') || 'Ascending').map((x) => withFields(x, q('Fields')));
    send(vItemsResult(items, Number(q('StartIndex') || 0), Number(q('Limit') || 0) || undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  // GET /Genres across libraries with IncludeItemTypes: Genre items plus their counts (CreateQueryResult;
  // 12.2 fills every count field, 0 when none).
  if (lp === '/genres' && !q('ParentId') && /Movie|Series/.test(q('IncludeItemTypes') ?? '')) {
    const titles = [...vMovies, ...vSeries], byId = new Map();
    for (const x of titles) for (const g of x.GenreItems) byId.set(g.Id, g.Name);
    const rows = [...byId].map(([Id, Name]) => {
      const tagged = titles.filter((x) => x.GenreItems.some((g) => g.Id === Id));
      const MovieCount = tagged.filter((x) => x.Type === 'Movie').length, SeriesCount = tagged.filter((x) => x.Type === 'Series').length;
      return base({ Name, Id, Type:'Genre', IsFolder:true, ImageTags:{}, BackdropImageTags:[], ImageBlurHashes:{}, LocationType:'Virtual', ChildCount:MovieCount + SeriesCount,
        ProgramCount:0, SeriesCount, EpisodeCount:vEpisodes.filter((e) => tagged.some((t) => t.Id === e.SeriesId)).length, MovieCount, TrailerCount:0, AlbumCount:0, SongCount:0, ArtistCount:0, MusicVideoCount:0 });
    });
    send(vItemsResult(sortVideo(rows, 'SortName'), 0, undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  if ((m = p.match(/^\/Shows\/(\w+)\/Seasons$/i))) { send(vItemsResult(vSeasons.filter((s) => s.SeriesId === m[1]))); return true; }
  // TvShowsController.GetEpisodes: the show in order (vEpisodes is already season 0 first, then aired
  // order), isMissing filter, then startItemId skips up to and including that episode (nothing when it
  // isn't in the list), then StartIndex/Limit paging. TotalRecordCount is the count before paging.
  if ((m = p.match(/^\/Shows\/(\w+)\/Episodes$/i))) {
    if (!vSeries.some((s) => s.Id === m[1])) { res.writeHead(404, { 'Content-Type':'text/plain; charset=utf-8' }); res.end('Series not found'); return true; }
    const sid = q('SeasonId'), start = q('StartItemId'), missing = q('IsMissing');
    let eps = vEpisodes.filter((e) => e.SeriesId === m[1] && (!sid || e.SeasonId === sid) && (missing === null || (e.LocationType === 'Virtual') === (missing.toLowerCase() === 'true')));
    if (start) { const at = eps.findIndex((e) => e.Id.toLowerCase() === start.replace(/-/g, '').toLowerCase()); eps = at < 0 ? [] : eps.slice(at); }
    const from = Number(q('StartIndex') || 0), lim = Number(q('Limit') || 0) || undefined;
    send({ ...vItemsResult(eps, from, lim), StartIndex:from }); return true;
  }
  // MediaSegmentsController.GetItemSegments (10.10+): QueryResult<MediaSegmentDto>, Guids as 32 hex, Type as
  // its enum name. Anime episodes (sr3, sr4) get an Intro at 2–12 s and an Outro over the last 60 s, as a
  // segment provider plugin would make; everything else has none. Unknown item: 404 (ProblemDetails).
  if ((m = p.match(/^\/MediaSegments\/(\w+)$/i)) && req.method === 'GET') {
    const x = vById(m[1]) ?? all.find((t) => t.Id === m[1]);
    if (!x) { res.writeHead(404, { 'Content-Type':'application/problem+json; charset=utf-8' }); res.end(JSON.stringify({ type:'https://tools.ietf.org/html/rfc9110#section-15.5.5', title:'Not Found', status:404, traceId:'00-0000000000000000000000000000000-0000000000000000-00' })); return true; }
    const run = x.RunTimeTicks ?? 0, segId = (n) => (x.Id + n).replace(/[^0-9a-f]/gi, '').padEnd(32, '0').slice(0, 32).toLowerCase();
    const segs = x.Type === 'Episode' && isAnime(x) && run > 120 * 1e7
      ? [{ Id:segId('1'), ItemId:x.Id, Type:'Intro', StartTicks:2 * 1e7, EndTicks:12 * 1e7 }, { Id:segId('2'), ItemId:x.Id, Type:'Outro', StartTicks:run - 60 * 1e7, EndTicks:run }]
      : [];
    const types = u.searchParams.getAll('includeSegmentTypes').concat(u.searchParams.getAll('IncludeSegmentTypes')).map((t) => t.toLowerCase());
    const items = types.length ? segs.filter((sg) => types.includes(sg.Type.toLowerCase())) : segs;
    send({ Items:items, TotalRecordCount:items.length, StartIndex:0 }); return true;
  }
  if (lp === '/shows/nextup') { send(vItemsResult(nextUpList(q('SeriesId'), q('EnableResumable') !== 'false', q('NextUpDateCutoff') ?? undefined), 0, Number(q('Limit') || 0) || undefined, q('EnableTotalRecordCount') !== 'false')); return true; }
  if (lp === '/useritems/resume') {
    const types = (q('MediaTypes') || 'Video').split(',');
    const items = types.includes('Video') ? [...vMovies, ...vEpisodes].filter((x) => x.UserData.PlaybackPositionTicks > 0).sort((a, b) => (b.UserData.LastPlayedDate ?? '').localeCompare(a.UserData.LastPlayedDate ?? '')) : [];
    send(vItemsResult(items.map((x) => withFields(x, q('Fields'))), 0, Number(q('Limit') || 0) || undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  if ((m = p.match(/^\/UserPlayedItems\/(\w+)$/i)) && vById(m[1])) { send(setPlayedState(m[1], req.method === 'POST')); return true; }
  if ((m = p.match(/^\/Items\/(\w+)\/PlaybackInfo$/i)) && req.method === 'POST') {
    const x = vById(m[1]), body = await readBody(req);
    if (!x) { res.writeHead(404); res.end(); return true; }
    if (!playable(x)) { send({ MediaSources:[], PlaySessionId:hex32(), ErrorCode:'NoCompatibleStream' }); return true; }
    send(playbackInfoFor(x, body, tokenOf(req, u))); return true;
  }
  // ItemsController.GetItemUserData (10.9+): UserItemDataDto. 404 for an unknown item.
  if ((m = p.match(/^\/UserItems\/(\w+)\/UserData$/i)) && req.method === 'GET') {
    const x = vById(m[1]);
    if (!x) { res.writeHead(404); res.end(); return true; }
    send(withFields(x).UserData); return true;
  }
  // LibraryController.GetDownload (10.9-12.2) for movies and episodes: the original file via PhysicalFile with
  // range processing (Content-Length, Accept-Ranges, 206 + Content-Range for a Range, Last-Modified) and the
  // file name as an attachment. 403 with no body without "Allow media downloading" (FIXTURE_NO_DOWNLOAD=1),
  // 404 for an unknown item, 400 (ArgumentException) for folders. The bytes are the sample clip (MP4) for every
  // item, whatever its extension; MediaSources Size is the made-up full size, so Content-Length differs from it.
  if ((m = p.match(/^\/Items\/(\w+)\/Download$/i)) && vById(m[1])) {
    const x = vById(m[1]);
    if (!canDownload) { res.writeHead(403, { 'access-control-allow-origin':'*' }); res.end(); return true; }
    if (!playable(x)) { res.writeHead(400, { 'content-type':'text/plain; charset=utf-8' }); res.end('Item does not support downloading'); return true; }
    if (!clip.ready) { res.writeHead(404); res.end(); return true; }
    const name = vPath(x).split('/').pop().replace(/"/g, ''), type = x.Container === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (status, headers) => origWriteHead(status, { ...headers, 'content-disposition':`attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'last-modified':fs.statSync(clip.mp4).mtime.toUTCString() });
    sendFile(req, res, clip.mp4, type); return true;
  }
  // Remove from Continue watching (ItemsController.UpdateItemUserData, 10.9+): writes only the fields in the
  // body (UpdateUserItemDataDto) and answers the UserItemDataDto. Resume above drops the item once its
  // PlaybackPositionTicks is 0, whatever Played says.
  if ((m = p.match(/^\/UserItems\/(\w+)\/UserData$/i)) && req.method === 'POST') {
    const x = vById(m[1]), body = await readBody(req);
    if (!x) { res.writeHead(404); res.end(); return true; }
    if (!body) { res.writeHead(400); res.end(); return true; }
    const d = { ...x.UserData };
    for (const k of ['PlaybackPositionTicks', 'PlayCount', 'IsFavorite', 'Likes', 'Played', 'LastPlayedDate', 'Rating']) if (body[k] !== undefined && body[k] !== null) d[k] = body[k];
    if (d.PlaybackPositionTicks > 0 && x.RunTimeTicks) d.PlayedPercentage = (d.PlaybackPositionTicks / x.RunTimeTicks) * 100; else delete d.PlayedPercentage;
    x.UserData = d; send(d); return true;
  }
  if (lp === '/items' && /IsPlayed/.test(q('Filters') ?? '') && /Episode|Movie/.test(q('IncludeItemTypes') ?? '')) {
    const types = q('IncludeItemTypes').split(','), noImages = q('EnableImages') === 'false';
    const pg = playedPage([...vMovies, ...vEpisodes].filter((x) => types.includes(x.Type) && x.UserData.Played), q);
    const rows = pg.sorted.slice(pg.start, pg.lim ? pg.start + pg.lim : undefined).map((x) => withFields(x, q('Fields'))).map((x) => noImages ? { ...x, ImageTags:{}, BackdropImageTags:[], ImageBlurHashes:{} } : x);
    send({ Items:rows, TotalRecordCount:pg.total ? pg.sorted.length : 0, StartIndex:pg.start }); return true;
  }
  if (lp === '/items' && /IsFavorite/.test(q('Filters') ?? '') && /Movie|Series/.test(q('IncludeItemTypes') ?? '')) {
    const types = q('IncludeItemTypes').split(',');
    send(vItemsResult(sortVideo([...vMovies, ...vSeries].filter((x) => types.includes(x.Type) && favorites.has(x.Id)), 'SortName').map((x) => withFields(x, q('Fields'))), 0, Number(q('Limit') || 0) || undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  if (lp === '/items' && q('Ids') && q('Ids').split(',').some((id) => vById(id))) {
    send(vItemsResult(q('Ids').split(',').map(vById).filter(Boolean).map((x) => withFields(x, q('Fields'))), 0, undefined, q('EnableTotalRecordCount') !== 'false')); return true;
  }
  if (lp === '/items' && q('SearchTerm') && /Movie|Series|Episode/.test(q('IncludeItemTypes') ?? '')) {
    const types = q('IncludeItemTypes').split(','), st = q('SearchTerm').toLowerCase();
    send(vItemsResult(vAll.filter((x) => types.includes(x.Type) && x.Name.toLowerCase().includes(st)).map((x) => withFields(x, q('Fields'))))); return true;
  }
  if ((m = p.match(/^\/Items\/(\w+)$/)) && vById(m[1])) { send(withFields(vById(m[1]), q('Fields'))); return true; }
  // Admin reads used by tools/jellyfin/resume-check.mjs (shapes: UserDto, SystemInfo, ServerConfiguration,
  // SessionInfoDto[], PluginInfo[], ActivityLogEntry query result).
  if (lp === '/users' && req.method === 'GET') { send([fixtureUser]); return true; }
  if (lp === '/system/info') { send({ ServerName:'fixture', Version:'12.2.0', ProductName:'Jellyfin Server', OperatingSystem:'Linux', Id:SERVER_ID, StartupWizardCompleted:true, HasPendingRestart:false, IsShuttingDown:false, CanSelfRestart:true, CanLaunchWebBrowser:false, HasUpdateAvailable:false }); return true; }
  if (lp === '/system/configuration') { send({ MinResumePct:5, MaxResumePct:90, MinResumeDurationSeconds:300, MinAudiobookResume:5, MaxAudiobookResume:5, EnableMetrics:false, LibraryMonitorDelay:60, ServerName:'fixture', UICulture:'en-US' }); return true; }
  if (lp === '/sessions' && req.method === 'GET') { send([]); return true; }
  if (lp === '/plugins') { send([]); return true; }
  if (lp === '/system/activitylog/entries') { send({ Items:[], TotalRecordCount:0, StartIndex:0 }); return true; }
  // Reporting: like Jellyfin, progress and stopped save the resume point; stopped also ends the transcode.
  // PlaystateController (10.9-12.2): 204 No Content for every report, an unknown item included (ignored).
  if (/^\/Sessions\/Playing(\/Progress|\/Stopped)?$/i.test(p) && req.method === 'POST') {
    const body = await readBody(req);
    const event = /stopped/i.test(p) ? 'stopped' : /progress/i.test(p) ? 'progress' : 'start';
    const song = body?.ItemId && songById(body.ItemId);
    if (song) {
      songPlaystate(song, event, body);
      // One line per report, so preview checks can see what the app sent and what it did to the play count.
      console.log('PLAYSTATE', JSON.stringify({ event, itemId:song.Id, positionTicks:body.PositionTicks ?? null, failed:body.Failed ?? false, playSessionId:body.PlaySessionId, playCount:song.UserData.PlayCount, played:song.UserData.Played, lastPlayedDate:song.UserData.LastPlayedDate ?? null }));
    }
    if (!body?.ItemId || !vById(body.ItemId)) { res.writeHead(204); res.end(); return true; }
    if (/stopped/i.test(p)) { if (!body.Failed) savePosition(body.ItemId, body.PositionTicks ?? undefined); }
    else if (/progress/i.test(p)) { if (body.PositionTicks != null) savePosition(body.ItemId, body.PositionTicks); }
    else startPlay(body.ItemId);
    if (/stopped/i.test(p) && body.PlaySessionId) playSessions.delete(body.PlaySessionId);
    res.writeHead(204); res.end(); return true;
  }
  if (lp === '/videos/activeencodings' && req.method === 'DELETE') { playSessions.delete(q('PlaySessionId')); res.writeHead(204); res.end(); return true; }
  // Direct play: the original file (here: the clip), Range requests supported.
  if ((m = p.match(/^\/Videos\/(\w+)\/stream(?:\.(\w+))?$/i)) && vById(m[1])) {
    if (!clip.ready) { res.writeHead(404); res.end(); return true; }
    sendFile(req, res, clip.mp4, 'video/mp4'); return true;
  }
  // HLS (DynamicHlsController): master -> main.m3u8 -> hls1/main/{-1 = init, n}.mp4, plus the subtitle playlists.
  if ((m = p.match(/^\/videos\/(\w+)\/master\.m3u8$/i)) && vById(m[1])) {
    if (!clip.ready) { res.writeHead(404); res.end(); return true; }
    const x = vById(m[1]), qs = u.search, sess = playSessions.get(q('PlaySessionId'));
    // DynamicHlsHelper.AddSubtitles: every text subtitle (NAME = DisplayTitle), none while one is burned in.
    const subs = sess?.burnIn || q('EnableSubtitlesInManifest') !== 'true' ? [] : mediaStreams(x).filter((s) => s.Type === 'Subtitle' && s.IsTextSubtitleStream);
    const lines = ['#EXTM3U', ...subs.map((s) => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${s.DisplayTitle}",DEFAULT=${sess?.subtitleIndex === s.Index ? 'YES' : 'NO'},FORCED=${s.IsForced ? 'YES' : 'NO'},AUTOSELECT=YES,URI="${x.Id}/Subtitles/${s.Index}/subtitles.m3u8?SegmentLength=30&ApiKey=${tokenOf(req, u)}",LANGUAGE="${s.Language ?? 'Unknown'}"`),
      `#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=5000000,VIDEO-RANGE=SDR,CODECS="avc1.42c00d,mp4a.40.2",RESOLUTION=320x180,FRAME-RATE=10${subs.length ? ',SUBTITLES="subs"' : ''}`, `main.m3u8${qs}`];
    res.writeHead(200, { 'content-type':'application/x-mpegURL', 'access-control-allow-origin':'*' }); res.end(lines.join('\n') + '\n'); return true;
  }
  if ((m = p.match(/^\/videos\/(\w+)\/main\.m3u8$/i)) && vById(m[1])) {
    if (!clip.ready) { res.writeHead(404); res.end(); return true; }
    const qs = u.search || '?';
    if (String(q('SegmentContainer')).toLowerCase() === 'ts') {
      // DynamicHlsPlaylistGenerator (12.2) for .ts: EXT-X-VERSION 3, no EXT-X-MAP, hls1/main/{n}.ts segments.
      if (!clip.tsReady) { res.writeHead(404); res.end(); return true; }
      const text = fs.readFileSync(path.join(clip.hlsTs, 'main.m3u8'), 'utf8')
        .replace(/^(\d+)\.ts$/gm, (_, n) => `hls1/main/${n}.ts${qs}&runtimeTicks=${n * 60000000}&actualSegmentLengthTicks=60000000`);
      res.writeHead(200, { 'content-type':'application/x-mpegURL', 'access-control-allow-origin':'*' }); res.end(text); return true;
    }
    const text = fs.readFileSync(path.join(clip.hls, 'main.m3u8'), 'utf8')
      .replace('URI="init.mp4"', `URI="hls1/main/-1.mp4${qs}&runtimeTicks=0&actualSegmentLengthTicks=0"`)
      .replace(/^(\d+)\.mp4$/gm, (_, n) => `hls1/main/${n}.mp4${qs}&runtimeTicks=${n * 60000000}&actualSegmentLengthTicks=60000000`);
    res.writeHead(200, { 'content-type':'application/x-mpegURL', 'access-control-allow-origin':'*' }); res.end(text); return true;
  }
  if ((m = p.match(/^\/videos\/(\w+)\/hls1\/main\/(\d+)\.ts$/i)) && vById(m[1])) {
    const f = path.join(clip.hlsTs, `${m[2]}.ts`);
    if (!clip.tsReady || !fs.existsSync(f)) { res.writeHead(404); res.end(); return true; }
    sendFile(req, res, f, 'video/mp2t'); return true;
  }
  if ((m = p.match(/^\/videos\/(\w+)\/hls1\/main\/(-?\d+)\.mp4$/i)) && vById(m[1])) {
    const f = path.join(clip.hls, m[2] === '-1' ? 'init.mp4' : `${m[2]}.mp4`);
    if (!clip.ready || !fs.existsSync(f)) { res.writeHead(404); res.end(); return true; }
    sendFile(req, res, f, 'video/mp4'); return true;
  }
  if ((m = p.match(/^\/videos\/(\w+)\/\w+\/Subtitles\/(\d+)\/subtitles\.m3u8$/i)) && vById(m[1])) {
    const run = 600, len = Number(q('SegmentLength') || 30), token = tokenOf(req, u);
    const out = ['#EXTM3U', `#EXT-X-TARGETDURATION:${len}`, '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let t = 0; t < run; t += len) out.push(`#EXTINF:${Math.min(len, run - t)},`, `stream.vtt?CopyTimestamps=true&AddVttTimeMap=true&StartPositionTicks=${t * 1e7}&EndPositionTicks=${Math.min(run, t + len) * 1e7}&ApiKey=${token}`);
    out.push('#EXT-X-ENDLIST');
    res.writeHead(200, { 'content-type':'application/x-mpegURL', 'access-control-allow-origin':'*' }); res.end(out.join('\n') + '\n'); return true;
  }
  if ((m = p.match(/^\/videos\/(\w+)\/\w+\/Subtitles\/(\d+)\/(?:(\d+)\/)?Stream\.vtt$/i)) && vById(m[1])) {
    // Subtitles/{index}/{startTicks}/Stream.vtt (a cast progressive transcode's start): like 12.2's
    // SubtitleEncoder.FilterEvents, cues already over are dropped and the rest move back by that much
    // (unless CopyTimestamps=true).
    if (m[3] && Number(m[3]) > 0 && q('CopyTimestamps') !== 'true') {
      const off = Number(m[3]) / 1e7, st = mediaStreams(vById(m[1])).find((s) => s.Index === Number(m[2]));
      const cues = vttCues.filter((c) => c.end >= off).map((c) => ({ start: Math.max(0, c.start - off), end: Math.max(0, c.end - off), text: `${st?.Title ?? LANG[st?.Language] ?? ''}: ${c.text}` }));
      res.writeHead(200, { 'content-type':'text/vtt', 'access-control-allow-origin':'*' });
      res.end(`WEBVTT\n\n${cues.map((c) => `${vttTime(Math.round(c.start))} --> ${vttTime(Math.round(c.end))}\n${c.text}`).join('\n\n')}\n`); return true;
    }
    const from = Number(q('StartPositionTicks') || 0) / 1e7, to = q('EndPositionTicks') ? Number(q('EndPositionTicks')) / 1e7 : Infinity;
    // Each track reads differently, so a switch is visible in the preview ("Signs & Songs" shows signs only).
    const st = mediaStreams(vById(m[1])).find((s) => s.Index === Number(m[2]));
    const cues = vttCues.filter((c) => c.start >= from && c.start < to).map((c) => ({ ...c, text: st?.Title === 'Signs & Songs' ? `[Sign] Shop ${c.text.slice(-2).trim()}` : `${st?.Title ?? LANG[st?.Language] ?? ''}: ${c.text}` }));
    const head = q('AddVttTimeMap') === 'true' ? 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000' : 'WEBVTT';
    res.writeHead(200, { 'content-type':'text/vtt', 'access-control-allow-origin':'*' });
    res.end(`${head}\n\n${cues.map((c) => `${vttTime(c.start)} --> ${vttTime(c.end)}\n${c.text}`).join('\n\n')}\n`); return true;
  }
  return false;
}

// Quick Connect (signing in on a TV), as Jellyfin 12.2 does it (QuickConnectController, QuickConnectManager,
// UserController.AuthenticateWithQuickConnect, ExceptionMiddleware): POST /QuickConnect/Initiate needs Client,
// Device, DeviceId and Version in the MediaBrowser header (400 otherwise) and gives a QuickConnectResult with a
// 64-character upper-case hex Secret and a 6-digit Code; requests expire 10 minutes after DateAdded (approval
// moves DateAdded one minute ahead); Quick Connect off → 401 on every call but /Enabled; unknown or expired
// secret/code → 404; approving twice → 500; the approved secret gives a normal AuthenticationResult.
// FIXTURE_NO_QUICKCONNECT=1: turned off on the server. FIXTURE_QC_APPROVE_MS=<ms>: the preview approves a TV's
// code by itself after that long (no phone needed to see the TV sign in).
const qcEnabled = process.env.FIXTURE_NO_QUICKCONNECT !== '1';
const qcApproveMs = Number(process.env.FIXTURE_QC_APPROVE_MS || 0);
const qcRequests = new Map(); // code -> QuickConnectResult
const qcAuthorized = new Map(); // secret -> time approved (ms)
const QC_TIMEOUT_MS = 10 * 60_000;
function qcExpire() {
  const min = Date.now() - QC_TIMEOUT_MS;
  for (const [code, r] of qcRequests) if (Date.parse(r.DateAdded) < min) qcRequests.delete(code);
  for (const [secret, at] of qcAuthorized) if (at < min) qcAuthorized.delete(secret);
}
function qcApprove(code) {
  const r = qcRequests.get(code);
  if (!r) return 404;
  if (r.Authenticated) return 500;
  r.DateAdded = new Date(Date.now() + 60_000).toISOString();
  r.Authenticated = true;
  qcAuthorized.set(r.Secret, Date.now());
  return 200;
}
const authField = (req, name) => (req.headers.authorization ?? req.headers['x-emby-authorization'] ?? '').match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
const readJson = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve(null); } }); });
async function quickConnectRoute(req, res, u, p, meDto) {
  const text = (status, body) => { res.writeHead(status, { 'content-type': 'text/plain' }); res.end(body); return true; };
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); return true; };
  if (p === '/QuickConnect/Enabled' && req.method === 'GET') return json(qcEnabled);
  const isQc = p.startsWith('/QuickConnect/') || p === '/Users/AuthenticateWithQuickConnect';
  if (!isQc) return false;
  if (!qcEnabled) return text(401, 'Quick connect is disabled');
  qcExpire();
  if (p === '/QuickConnect/Initiate' && req.method === 'POST') {
    const [client, device, deviceId, version] = ['Client', 'Device', 'DeviceId', 'Version'].map((f) => authField(req, f));
    if (!client || !device || !deviceId || !version) return text(400, 'Value cannot be null or an empty string.');
    let code;
    do code = String(100000 + Math.floor(Math.random() * 900000)); while (qcRequests.has(code));
    const r = { Authenticated: false, Secret: [...Array(64)].map(() => '0123456789ABCDEF'[Math.floor(Math.random() * 16)]).join(''), Code: code, DeviceId: deviceId, DeviceName: device, AppName: client, AppVersion: version, DateAdded: new Date().toISOString() };
    qcRequests.set(code, r);
    if (qcApproveMs > 0) setTimeout(() => qcApprove(code), qcApproveMs);
    return json(r);
  }
  if (p === '/QuickConnect/Connect' && req.method === 'GET') {
    const r = [...qcRequests.values()].find((x) => x.Secret === u.searchParams.get('secret'));
    return r ? json(r) : text(404, 'Unknown secret');
  }
  if (p === '/QuickConnect/Authorize' && req.method === 'POST') {
    if (!authField(req, 'Token')) return text(401, '');
    const status = qcApprove(u.searchParams.get('code') ?? '');
    return status === 200 ? json(true) : status === 404 ? text(404, 'Unable to find request') : text(500, 'Request is already authorized');
  }
  if (p === '/Users/AuthenticateWithQuickConnect' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body?.Secret) return text(400, 'The Secret field is required.');
    if (!qcAuthorized.has(body.Secret)) return text(404, 'Unable to find request');
    return json({ User: meDto(), AccessToken: 'tok', ServerId: SERVER_ID });
  }
  return false;
}

// ---------- Your music taste and the DJ card (shapes: server/src/routes/taste.ts, server/src/dj.ts) ----------
// In memory, per fixture run. FIXTURE_TASTE_UNSEEN=1: the person hasn't seen the page (the first DJ tap
// opens it). FIXTURE_TASTE_NO_PLAYS=1: a new person with no plays.
const FAMILY_NAMES = { metal:'Metal', rock:'Rock', indie:'Alternative & Indie', punk:'Punk & Hardcore', hiphop:'Hip-Hop', electronic:'Electronic', pop:'Pop', rnb:'R&B & Soul', jazz:'Jazz & Blues', classical:'Classical', country:'Country & Folk', soundtrack:'Soundtracks', chill:'Chill & Lo-fi', other:'Other' };
const famOfTags = (tags) => {
  const t = tags.join(' ').toLowerCase();
  if (/metal/.test(t)) return 'metal';
  if (/hip hop|rap|boom bap/.test(t)) return 'hiphop';
  if (/trip hop|electronic|ambient|house|techno|idm/.test(t)) return 'electronic';
  if (/punk|hardcore/.test(t)) return 'punk';
  if (/jazz|blues/.test(t)) return 'jazz';
  if (/indie|shoegaze|dream pop|alternative/.test(t)) return 'indie';
  if (/rock/.test(t)) return 'rock';
  if (/pop/.test(t)) return 'pop';
  if (/r&b|soul/.test(t)) return 'rnb';
  if (/folk|country/.test(t)) return 'country';
  return 'other';
};
const tasteState = { seen: process.env.FIXTURE_TASTE_UNSEEN !== '1', mode:'mixed', mood:'any', rows: new Map() };
// One per name, like the server's library list (keyed by artistKey(name)): album artists only.
const tasteArtistList = () => artists.filter((a, i) => artists.findIndex((b) => b.Name.toLowerCase() === a.Name.toLowerCase()) === i).map((a, i) => ({ ...a, i, family: famOfTags(albums.find((al) => al.AlbumArtists[0].Id === a.Id)?.Genres ?? []) }));
// Combined credits Jellyfin's /Artists also lists (an artist tag it didn't split). The server never shows
// them as artists: they count as the known album artists inside them (server/src/names.ts), and a name
// with no known artist in it is dropped. "Dre Ellison / MC Lark" → Dre Ellison (main) + MC Lark;
// "Static Choir feat. Nobody Known" → Static Choir; "Foo / Bar" → nobody, dropped.
const COMBINED_CREDITS = [{ Id:'arc1', Name:'Dre Ellison / MC Lark' }, { Id:'arc2', Name:'Static Choir feat. Nobody Known' }, { Id:'arc3', Name:'Foo / Bar' }];
const ARTIST_SEP = /\s*\/\s*|\s*;\s*|\s*,\s+|\s+&\s+|\s+and\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+x\s+|\s+with\s+/i;
const mainOfCredit = (name) => name.split(ARTIST_SEP).map((part) => tasteArtistList().find((a) => a.Name.toLowerCase() === part.toLowerCase())).find(Boolean);
const noPlays = () => process.env.FIXTURE_TASTE_NO_PLAYS === '1';
const playsOf = (i) => (noPlays() || i >= 12 ? 0 : 220 - i * 17);
const rowKey = (kind, key) => `${kind}:${key}`;
const choiceOf = (kind, key) => (kind === 'family' && key === 'other' ? 'normal' : tasteState.rows.get(rowKey(kind, key))?.value ?? 'normal');
// Other is never shown as a family (an artist in it has family null).
const famRef = (key) => (key && key !== 'other' ? { key, name: FAMILY_NAMES[key] ?? key } : null);
const tasteArtistDto = (a) => ({ id:a.Id, name:a.Name, nameKey:a.Name.toLowerCase(), imageTag:'t', imageId:a.Id, family: famRef(a.family), choice: choiceOf('artist', a.Name.toLowerCase()) });
// The artist's own choice, else their family's (Other: always Normal).
const effectiveChoice = (a) => { const own = choiceOf('artist', a.Name.toLowerCase()); return own !== 'normal' ? own : choiceOf('family', a.family); };
const artistAllowed = (a) => effectiveChoice(a) !== 'dislike';
const songArtist = (t) => tasteArtistList().find((a) => a.Id === t.ArtistItems?.[0]?.Id);
// Your genres (by plays) and Others in your library (owned, never played); never Other.
function tasteGenres(list, fam, total) {
  const genres = [...fam.entries()].filter(([k]) => k !== 'other').sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ ...famRef(key), plays:n, share: Math.round((n / total) * 1000) / 1000, choice: choiceOf('family', key) }));
  const owned = new Map(); for (const a of list) owned.set(a.family, (owned.get(a.family) ?? 0) + 1);
  const otherGenres = [...owned.entries()].filter(([k]) => !fam.get(k) && k !== 'other').sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ ...famRef(key), artistCount:n, choice: choiceOf('family', key) }));
  return { genres, otherGenres };
}
async function tasteRoute(req, res, p, u, send) {
  if (p === '/api/taste' && req.method === 'GET') {
    const list = tasteArtistList();
    const fam = new Map(); let total = 0;
    for (const a of list) { const n = playsOf(a.i); if (!n) continue; fam.set(a.family, (fam.get(a.family) ?? 0) + n); total += n; }
    const { genres, otherGenres } = tasteGenres(list, fam, total);
    const top = list.filter((a) => playsOf(a.i)).sort((a, b) => playsOf(b.i) - playsOf(a.i)).slice(0, 25).map(tasteArtistDto);
    const leftOut = [...tasteState.rows.values()].filter((r) => r.value === 'dislike').sort((a, b) => b.changedAt.localeCompare(a.changedAt))
      .map((r) => ({ kind:r.kind, key:r.key, name:r.name, ...(r.artistName ? { artistName:r.artistName } : {}), ...(r.id ? { id:r.id } : {}), changedAt:r.changedAt }));
    return send({ summary:{ plays: noPlays() ? 0 : 1240, favorites: noPlays() ? 0 : 86, mainFamilies: genres.slice(0, 3).map((g) => g.name), hasPlays: !noPlays() }, genres, otherGenres, artists: top, leftOut, seen: tasteState.seen }), true;
  }
  if (p === '/api/taste/artists') {
    // Sections by family in the taste page's order, each A–Z, artists with no family last (key 'other').
    const q = (u.searchParams.get('q') ?? '').toLowerCase();
    const list = tasteArtistList();
    const fam = new Map(); let total = 0;
    for (const a of list) { const n = playsOf(a.i); if (!n) continue; fam.set(a.family, (fam.get(a.family) ?? 0) + n); total += n; }
    const { genres, otherGenres } = tasteGenres(list, fam, total);
    const order = [...genres, ...otherGenres].map((g) => g.key);
    const shown = list.filter((a) => !q || a.Name.toLowerCase().includes(q));
    const keys = [...order, 'other'].filter((k) => shown.some((a) => a.family === k));
    const sections = keys.map((key) => ({ key, name: key === 'other' ? 'More artists' : FAMILY_NAMES[key], artists: shown.filter((a) => a.family === key).sort((a, b) => a.Name.localeCompare(b.Name)).map(tasteArtistDto) }));
    return send({ total: shown.length, sections }), true;
  }
  if (p === '/api/taste' && req.method === 'PUT') {
    const b = await readBody(req) ?? {};
    let kind = b.kind, key, name, extra = {};
    if (!['more', 'normal', 'less', 'dislike'].includes(b.value)) return send({ error:'Bad request' }, 400), true;
    if (kind === 'family') { if (!FAMILY_NAMES[b.key] || b.key === 'other') return send({ error:'Unknown genre family' }, 400), true; key = b.key; name = FAMILY_NAMES[b.key]; }
    else if (kind === 'artist') { const a = tasteArtistList().find((x) => x.Id === b.id) ?? tasteArtistList().find((x) => x.Name.toLowerCase() === String(b.name ?? '').toLowerCase()); name = a?.Name ?? b.name; if (!name) return send({ error:'Artist not found' }, 404), true; key = name.toLowerCase(); extra = { id: a?.Id }; }
    else if (kind === 'song') { const t = all.find((x) => x.Id === b.id); if (!t) return send({ error:'Song not found' }, 404), true; key = t.Id; name = t.Name; extra = { id:t.Id, artistName:t.AlbumArtist }; }
    else return send({ error:'Bad request' }, 400), true;
    if (b.value === 'normal') tasteState.rows.delete(rowKey(kind, key));
    else tasteState.rows.set(rowKey(kind, key), { kind, key, name, value:b.value, changedAt:new Date().toISOString(), ...extra });
    return send({ choice: tasteState.rows.get(rowKey(kind, key)) ?? null, value:b.value, mixesChanged:true }), true;
  }
  if (p === '/api/taste' && req.method === 'DELETE') { tasteState.rows.clear(); return send({ cleared:true, mixesChanged:true }), true; }
  if (p === '/api/taste/seen' && req.method === 'POST') { tasteState.seen = true; return send({ seen:true }), true; }
  if (p === '/api/taste/filter') {
    // Top level: Dislike. `less`: kept with the chance lessKeep. Combined credits listed with their main artist.
    const listFor = (value) => {
      const out = tasteArtistList().filter((a) => effectiveChoice(a) === value);
      out.push(...COMBINED_CREDITS.filter((c) => { const m = mainOfCredit(c.Name); return m && effectiveChoice(m) === value; }));
      const songs = [...tasteState.rows.values()].filter((r) => r.kind === 'song' && r.value === value).map((r) => r.key);
      const families = [...tasteState.rows.values()].filter((r) => r.kind === 'family' && r.value === value).map((r) => r.key);
      return { artistIds: out.map((a) => a.Id), artistNames: out.map((a) => a.Name), songIds: songs, families };
    };
    return send({ ...listFor('dislike'), less: listFor('less'), lessKeep: 0.5 }), true;
  }
  if (p === '/api/dj/settings') {
    if (req.method === 'PUT') { const b = await readBody(req) ?? {}; if (b.mode) tasteState.mode = b.mode; if (b.mood) tasteState.mood = b.mood; }
    return send({ mode:tasteState.mode, mood:tasteState.mood, modes:['familiar','mixed','discover'], moods:['any','chill','upbeat'] }), true;
  }
  if (p === '/api/dj') {
    const songs = all.filter((i) => i.Type === 'Audio').map(withUserData);
    const off = u.searchParams.get('after') ? 7 : 0;
    const allowedSongs = songs.filter((t) => { const a = songArtist(t); return (!a || artistAllowed(a)) && choiceOf('song', t.Id) !== 'dislike'; });
    const base = { tasteSeen: tasteState.seen, settings: { mode:tasteState.mode, mood:tasteState.mood } };
    if (!allowedSongs.length) return send({ tracks:[], segments:[], similarity:false, ...base, nothingLeft:true, message:'Nothing left to play. Change your music taste to bring some back.' }), true;
    const tracks = Array.from({ length: 12 }, (_, k) => allowedSongs[(off + k) % allowedSongs.length]);
    const r = { tracks, segments:[{ start:0, artist: tracks[0].AlbumArtist ?? 'Radiohead', reason:'One you play a lot' }], lastArtistId: tracks.at(-1).ArtistItems?.[0]?.Id, similarity:true, ...base };
    if (tasteState.mood !== 'any') {
      r.moodWidened = true;
      r.note = tasteState.mood === 'chill' ? 'Not many chill songs here, so some are livelier' : 'Not many upbeat songs here, so some are calmer';
      r.trackReasons = Object.fromEntries(tracks.slice(0, 3).map((t) => [t.Id, r.note]));
    }
    return send(r), true;
  }
  return false;
}

http.createServer(async (req,res)=>{
  // One address, like the Caddy setup in docs/SELF-HOSTING.md: /tailfin/* (or the older /twuanflix/*) is the Twuanflix server with
  // the prefix stripped (handle_path), everything else Jellyfin. Both live in this one fixture.
  const u = new URL(req.url,'http://x'); const prefix = u.pathname.match(/^\/(tailfin|twuanflix)(?=\/|$)/)?.[0]; const viaPrefix = Boolean(prefix);
  const p = viaPrefix ? u.pathname.slice(prefix.length) || '/' : u.pathname;
  const send=(o,s=200)=>{res.writeHead(s,{'content-type':'application/json'});res.end(JSON.stringify(o));};
  const list=(items)=>send({Items:items,TotalRecordCount:items.length});
  // UserDto as AuthenticationResult.User and GET /Users/Me give it: Configuration and Policy included.
  const meDto = () => ({ ...fixtureUser, Configuration:{ ...fixtureUser.Configuration, EnableNextEpisodeAutoPlay:process.env.FIXTURE_NO_AUTOPLAY !== '1' }, Policy:{ ...fixtureUser.Policy, EnableContentDownloading:canDownload } });
  if (p==='/Users/AuthenticateByName') return send({AccessToken:'tok',User:meDto(),ServerId:SERVER_ID});
  if (p==='/Users/Me') return send(meDto());
  // GET /UserImage?userId=&tag= (10.9+): the person's picture, a plain portrait-ish SVG.
  if (p==='/UserImage') { res.writeHead(200,{'content-type':'image/svg+xml'}); return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#C98B5E"/><circle cx="100" cy="80" r="38" fill="#F2D3B8"/><path d="M30 200c8-52 40-76 70-76s62 24 70 76z" fill="#3F6E8C"/></svg>`); }
  if (await quickConnectRoute(req, res, u, p, meDto)) return;
  let m;
  if (await videoRoute(req, res, u, p, send)) return;
  // A song played as the file itself (UniversalAudioController, static): silence of the song's own length as
  // a WAV (8 kHz, 8-bit, mono, made here, no ffmpeg), with Range support, so songs really play in the
  // preview and the emulator: positions move, songs end and the next one starts. Unknown ids answer 404,
  // which is how the app's "A song that can't play" path is reached (FIXTURE_NO_AUDIO=1: every song 404s).
  if ((m=p.match(/^\/Audio\/(\w+)\/(universal|stream(\.\w+)?)$/i))) {
    const song = all.find((x) => x.Id === m[1]);
    if (!song || process.env.FIXTURE_NO_AUDIO === '1') { res.writeHead(404); return res.end(); }
    const wav = silentWav(Math.round(song.RunTimeTicks / 1e7));
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    const head = { 'content-type':'audio/wav', 'accept-ranges':'bytes', 'cache-control':'no-store' };
    if (!range) { res.writeHead(200, { ...head, 'content-length':wav.length }); return res.end(req.method === 'HEAD' ? undefined : wav); }
    const start = range[1] ? Number(range[1]) : Math.max(0, wav.length - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
    if (start >= wav.length || start > end) { res.writeHead(416, { 'content-range':`bytes */${wav.length}` }); return res.end(); }
    res.writeHead(206, { ...head, 'content-range':`bytes ${start}-${end}/${wav.length}`, 'content-length':end - start + 1 });
    return res.end(req.method === 'HEAD' ? undefined : wav.subarray(start, end + 1));
  }
  if ((m=p.match(/^\/Items\/(\w+)\/Images\/Primary$/))) { const i=[...m[1]].reduce((a,c)=>a+c.charCodeAt(0),0)%palette.length; res.writeHead(200,{'content-type':'image/svg+xml'}); return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${palette[i]}"/><stop offset="1" stop-color="${palette[(i+3)%8]}"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/><circle cx="200" cy="200" r="90" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="18"/></svg>`); }
  if (p==='/Items') {
    const t=u.searchParams.get('IncludeItemTypes'); const parent=u.searchParams.get('ParentId');
    // Search: like Jellyfin, a case/accent-insensitive "contains" on Name only; no MusicArtist from /Items.
    const st=u.searchParams.get('SearchTerm')??u.searchParams.get('searchTerm');
    if (st) { const types=(t||'').split(','); const lim=Number(u.searchParams.get('Limit')||100); return list([...albums,...all,{Id:'pl1',Name:'Road trip',Type:'Playlist',ChildCount:42}].filter(i=>types.includes(i.Type)&&clean(i.Name).includes(clean(st))).slice(0,lim).map(withUserData)); }
    // Songs by id with their media sources (download planning).
    if (u.searchParams.get('Ids')) { const ids=u.searchParams.get('Ids').split(','); const withSources=(u.searchParams.get('Fields')||'').includes('MediaSources'); return list([...all,...albums,...artists].filter(x=>ids.includes(x.Id)).map(x=>withSources&&x.Type==='Audio'?{...withUserData(x),MediaSources:mediaSources(x)}:withUserData(x))); }
    // Songs of these albums (AlbumIds, comma list; 12.2 matches the song's parent album). SortBy=Random shuffles.
    if (t==='Audio' && u.searchParams.get('AlbumIds')) { const ids=u.searchParams.get('AlbumIds').split(','); let hits=all.filter(x=>ids.includes(x.AlbumId)); if (u.searchParams.get('SortBy')==='Random') hits=[...hits].sort(()=>Math.random()-0.5); const lim=Number(u.searchParams.get('Limit')||0)||undefined; return send({Items:hits.slice(0,lim).map(withUserData),TotalRecordCount:u.searchParams.get('EnableTotalRecordCount')==='false'?0:hits.length,StartIndex:0}); }
    // Played songs (recap, recently/most played), sorted and paged like Jellyfin.
    if (t==='Audio' && (u.searchParams.get('Filters')||'').includes('IsPlayed')) { const g=(k)=>u.searchParams.get(k); const pg=playedPage(all.filter(x=>x.UserData?.Played), g); return send({Items:pg.sorted.slice(pg.start, pg.lim?pg.start+pg.lim:undefined).map(withUserData),TotalRecordCount:pg.total?pg.sorted.length:0,StartIndex:pg.start}); }
    if (parent) return list(tracks(albums.find(a=>a.Id===parent)));
    if (u.searchParams.get('AlbumArtistIds')) return list(albums.filter(a=>a.AlbumArtists[0].Id===u.searchParams.get('AlbumArtistIds')).concat(albums.slice(7,8)));
    if (u.searchParams.get('ContributingArtistIds')) return list([]);
    if (t==='MusicAlbum' && (u.searchParams.get('Filters')||'').includes('IsFavorite')) return list(albums.filter(a=>favorites.has(a.Id)).map(withUserData));
    if (t==='MusicAlbum' && u.searchParams.get('GenreIds')) { const gi=u.searchParams.get('GenreIds').split(','); const hits=albums.filter(a=>a.GenreItems.some(g=>gi.includes(g.Id))); const st=Number(u.searchParams.get('StartIndex')||0), lim=Number(u.searchParams.get('Limit')||0)||undefined; return send({Items:hits.slice(st,lim?st+lim:undefined).map(withUserData),TotalRecordCount:hits.length,StartIndex:st}); }
    if (t==='MusicAlbum') return list(u.searchParams.get('SortBy')==='Random'?[...albums].reverse():albums);
    if (t==='Playlist') return list([{Id:'pl1',Name:'Road trip',Type:'Playlist',ChildCount:42},{Id:'pl2',Name:'Focus',Type:'Playlist',ChildCount:18}]);
    if (t==='Audio' && (u.searchParams.get('Filters')||'').includes('IsFavorite')) return list(all.filter(x=>favorites.has(x.Id)).map(withUserData));
    // Radio: songs by artist ids and/or genres. Like Jellyfin: ArtistIds/ExcludeArtistIds are comma lists matched
    // against album and track artists, GenreIds comma ids, Genres pipe-separated names; any match counts.
    // Songs carry their album's genres (Jellyfin tags songs from the file; see albumRows).
    const sp=(k)=>(u.searchParams.get(k)||'').split(k==='Genres'?'|':',').filter(Boolean);
    if (t==='Audio' && ['ArtistIds','ExcludeArtistIds','GenreIds','Genres'].some(k=>u.searchParams.has(k))) {
      const genreOf=(s)=>albums.find(a=>a.Id===s.AlbumId).Genres;
      const ids=(s)=>[...s.ArtistItems,...albums.find(a=>a.Id===s.AlbumId).AlbumArtists].map(a=>a.Id);
      const [ar,ex,gi,gn]=['ArtistIds','ExcludeArtistIds','GenreIds','Genres'].map(sp);
      const lim=Number(u.searchParams.get('Limit')||100);
      const hits=all.filter(s=>(!ar.length||ids(s).some(i=>ar.includes(i)))&&!ids(s).some(i=>ex.includes(i))
        &&(!gi.length||genreOf(s).some(g=>gi.includes('genre-'+clean(g))))&&(!gn.length||genreOf(s).some(g=>gn.some(n=>clean(n)===clean(g)))));
      return list(hits.slice(0,lim).map(s=>withUserData({...s,Genres:genreOf(s),GenreItems:genreOf(s).map(g=>({Name:g,Id:'genre-'+clean(g)}))})));
    }
    if (t==='Audio') return list(all.slice(3,40).map(withUserData));
    return list([]);
  }
  if (/^\/Items\/\w+\/InstantMix$/.test(p)) return list(all.slice(0,25));
  if ((m=p.match(/^\/UserFavoriteItems\/(\w+)$/))) { if (req.method==='POST') favorites.add(m[1]); else if (req.method==='DELETE') favorites.delete(m[1]); return send({ IsFavorite: favorites.has(m[1]) }); }
  if (p==='/Artists' && (u.searchParams.get('SearchTerm')||u.searchParams.get('searchTerm'))) { const st=clean(u.searchParams.get('SearchTerm')||u.searchParams.get('searchTerm')); return list(artists.filter(a=>clean(a.Name).includes(st)).map(withUserData)); }
  if (p==='/Artists') return list(u.searchParams.get('isFavorite')==='true' ? artists.filter(a=>favorites.has(a.Id)).map(withUserData) : artists);
  if (p==='/Artists/AlbumArtists') return list(artists);
  if ((m=p.match(/^\/Items\/(\w+)$/))) return send(withUserData(albums.find(a=>a.Id===m[1])??artists.find(a=>a.Id===m[1])??all.find(a=>a.Id===m[1]))??{Id:m[1],Name:'Road trip',Type:'Playlist'});
  // Create playlist: POST /Playlists returns PlaylistCreationResult { Id }.
  if (p==='/Playlists' && req.method==='POST') return send({ Id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
  if (p.startsWith('/Playlists/')) return list(all.slice(0,12));
  if (p.startsWith('/Sessions')) return send({});
  if (p==='/api/health') return send({ok:true});
  // Public, no sign-in (shape: server/src/index.ts /api/info). Behind /twuanflix Jellyfin is the same
  // address, so jellyfinUrl isn't needed there; asked at the root, it says where Jellyfin is.
  if (p==='/api/info') return send(viaPrefix ? {app:'twuanflix'} : {app:'twuanflix',jellyfinUrl:`http://${req.headers.host}`});
  // Jellyfin's PublicSystemInfo (GET /System/Info/Public, no sign-in; same 7 fields 10.9-12.2, OperatingSystem
  // obsolete and always ""). Id is the SystemId, the same from every address of one server.
  if (p==='/System/Info/Public') return send({LocalAddress:`http://${req.headers.host}`,ServerName:'fixture',Version:'12.2.0',ProductName:'Jellyfin Server',OperatingSystem:'',Id:SERVER_ID,StartupWizardCompleted:true});
  // Invites (shapes: server/src/routes/invites.ts).
  if (p==='/api/admin/libraries') return send({libraries:[{id:'lib1',name:'Music',collectionType:'music'},{id:'lib2',name:'Movies',collectionType:'movies'},{id:'lib3',name:'TV Shows',collectionType:'tvshows'},{id:'lib4',name:'Kids',collectionType:'movies'}]});
  if (p==='/api/invites' && req.method==='GET') return send({invites:[{code:'abc',url:'http://localhost:8102/invite/abc',note:'Aunt Sue',createdAt:'2026-11-07T10:00:00Z',linkExpiresAt:'2026-11-14T10:00:00Z',libraryIds:['lib1'],musicWeeklyLimit:10,status:'unused'},{code:'def',url:'x',note:'Cousin Jay',createdAt:'2026-11-01T10:00:00Z',linkExpiresAt:'2026-11-08T10:00:00Z',libraryIds:['lib1','lib2'],status:'used',usedByName:'jay'},{code:'ghi',url:'x',note:'Neighbour',createdAt:'2026-11-06T10:00:00Z',linkExpiresAt:'2026-11-13T10:00:00Z',libraryIds:['lib1'],status:'used',usedByName:'neighbour1',problem:'Sign-up failed half-way. Delete the Jellyfin account "neighbour1" in the Jellyfin dashboard, then send a new invite.'}]});
  if (p==='/api/invites' && req.method==='POST') return send({invite:{code:'new',status:'unused'},url:'http://localhost:8102/invite/new'},201);
  if (p==='/api/accounts') return send({accounts:[{userId:'u1',name:'jay',createdAt:'2026-11-02T10:00:00Z',expiresAt:'2027-02-02T10:00:00Z',disabled:false,musicWeeklyLimit:10,seerrLinked:false},{userId:'u2',name:'oldfriend',createdAt:'2025-01-02T10:00:00Z',expiresAt:'2026-01-02T10:00:00Z',disabled:true}]});
  // Resume listening: the saved spot (shape: server/src/routes/listening.ts; the fixture's song ids are
  // short made-up ones, so ids aren't checked here as the real server checks them).
  if (p==='/api/listening' && req.method==='GET') {
    if (!listeningSpot) return send({state:null});
    const { queue, order, ...rest } = listeningSpot;
    return send({state:{...rest, length:queue.length, ...(u.searchParams.get('brief') ? {} : {queue, ...(order ? {order} : {})})}});
  }
  if (p==='/api/listening' && req.method==='PUT') {
    const b = await readBody(req);
    if (!b?.queueId || !b?.deviceId || !Array.isArray(b.queue) || !b.queue[b.index]) return send({error:'Invalid request'},400);
    listeningSpot = {...b, savedAt: Math.max(Date.now(), (listeningSpot?.savedAt ?? 0) + 1)};
    return send({savedAt:listeningSpot.savedAt});
  }
  if (p==='/api/listening/position' && req.method==='PUT') {
    const b = await readBody(req);
    if (!listeningSpot || listeningSpot.queueId !== b?.queueId) return send({error:'The saved queue is a different one'},409);
    if (!listeningSpot.queue[b.index]) return send({error:'index is past the end of the queue'},400);
    listeningSpot = {...listeningSpot, deviceId:b.deviceId, deviceName:b.deviceName, index:b.index, position:b.position, savedAt: Math.max(Date.now(), listeningSpot.savedAt + 1)};
    return send({savedAt:listeningSpot.savedAt});
  }
  if (p==='/api/listening' && req.method==='DELETE') { listeningSpot = null; return send({ok:true}); }
  // Next up shows each person removed (shape: server/src/routes/watch.ts).
  if (p==='/api/next-up/hidden' && req.method==='GET') return send({hidden:nextUpHidden});
  if (p==='/api/next-up/hidden' && req.method==='POST') {
    const b = await readBody(req);
    if (!b?.seriesId || !b?.episodeId) return send({error:'Invalid request'},400);
    nextUpHidden = [...nextUpHidden.filter((h) => h.seriesId !== b.seriesId), {seriesId:b.seriesId, episodeId:b.episodeId, hiddenAt:new Date().toISOString()}];
    return send({ok:true});
  }
  if ((m=p.match(/^\/api\/next-up\/hidden\/(\w+)$/)) && req.method==='DELETE') { nextUpHidden = nextUpHidden.filter((h) => h.seriesId !== m[1]); return send({ok:true}); }
  // Who am I (shape: server/src/index.ts /api/me).
  // castUrl: where TVs reach Jellyfin (JELLYFIN_CAST_URL, else JELLYFIN_URL); here, this fixture itself.
  if (await tasteRoute(req, res, p, u, send)) return;
  if (p==='/api/me') return send({tasteSeen:tasteState.seen,id:'u0',name:'Alex',isAdmin:true,features:{videoRequests:true,musicRequests:true,invites:true,errorReports:false,feedback:feedbackOn,problemReports:problemsOn,similarArtists:true,remux:remuxOn},castUrl:`http://${req.headers.host}`});
  // Repackaged video downloads (shapes: server/src/routes/downloads.ts, server/src/remux.ts).
  if (p.startsWith('/api/downloads/remux') || p.startsWith('/dl/')) return void remuxRoute(req, res, u, p, send);
  if (p==='/api/me/limits') return send({music:{limit:10,used:3,remaining:7,days:7},movie:{limit:3,days:7,used:1,remaining:2},tv:{limit:10,days:30,used:0,remaining:10}});
  // Daily mixes (shape: server/src/mixes.ts MixesResponse; tracks are Jellyfin BaseItemDto songs).
  if (p==='/api/mixes') { const songs=all.filter(i=>i.Type==='Audio').map(withUserData); const pick=(from,n)=>Array.from({length:n},(_,k)=>songs[(from+k*3)%songs.length]); return send({day:'2026-11-06',similarity:true,mixes:[{id:'daily-1',title:'Daily mix 1',subtitle:'Radiohead, Portishead, Massive Attack and more',tracks:pick(0,30)},{id:'daily-2',title:'Daily mix 2',subtitle:'Bonobo, Four Tet, Caribou and more',tracks:pick(1,30)},{id:'discover',title:'Discover',subtitle:"Songs in your library you haven't played yet",tracks:pick(2,20)}]}); }
  // Lyrics (LyricDto, Jellyfin 10.9+): a song's first track has timed lines, the second plain text,
  // the rest none (404). The words are made up for the preview.
  if ((m=p.match(/^\/Audio\/([^/]+)\/Lyrics$/))) {
    if (m[1].endsWith('t0')) return send({ Metadata:{}, Lyrics:['Morning light on an empty street','Coffee cooling in my hand','Counting cars that never stop','Waiting for the day to land','','Hum along, hum along','Nothing here is going wrong','Hum along, hum along','Keep the radio on'].map((Text,k)=>({ Text, Start: k*4*1e7 })) });
    if (m[1].endsWith('t1')) return send({ Metadata:{}, Lyrics:['A plain verse with no timing','Second line of the plain verse','','Chorus line one','Chorus line two'].map((Text)=>({ Text })) });
    // Track 3 claims lyrics but fails (error state); others 404 (empty state when marked as having lyrics).
    if (m[1].endsWith('t2')) { res.writeHead(500,{'access-control-allow-origin':'*'}); return res.end(); }
    res.writeHead(404,{'access-control-allow-origin':'*'}); return res.end();
  }
  // Smooth shuffle (shape: server/src/routes/mixes.ts): the fixture answers with the songs reversed, so a
  // preview can tell the app used the server's order. Answers after 1 s, so the loading state can be captured.
  if (p==='/api/sound/order' && req.method==='POST') { let b=''; req.on('data',c=>b+=c); req.on('end',()=>setTimeout(()=>{ const {tracks}=JSON.parse(b); res.writeHead(200,{'content-type':'application/json','access-control-allow-origin':'*'}); res.end(JSON.stringify({order:tracks.map(t=>t.id).reverse(),analysed:tracks.length})); },1000)); return; }
  // DJ set (shape: server/src/dj.ts DjResponse): a few songs per artist; ?after= gives the next set.
  if (p==='/api/dj') { const songs=all.filter(i=>i.Type==='Audio').map(withUserData); const off=u.searchParams.get('after')?7:0; const tracks=Array.from({length:12},(_,k)=>songs[(off+k)%songs.length]); return send({tracks,segments:[{start:0,artist:tracks[0].Artists?.[0]??'Radiohead',reason:'One you play a lot'}],lastArtistId:tracks.at(-1).ArtistItems?.[0]?.Id,similarity:true}); }
  // Report a problem (shape: server/src/routes/problems.ts): 201 {sent,id}; 400 for a bad body.
  if (p==='/api/problems' && req.method==='POST') {
    if (!problemsOn) return send({error:'Not found'},404);
    if (process.env.FIXTURE_PROBLEMS_FAIL==='1') return send({error:'Something went wrong on the Twuanflix server'},500);
    const b = await readBody(req);
    if (!b?.item?.id || !b.item.title || !['song','episode','movie'].includes(b.item.type) || !b.problem || (b.problem==='other' && (b.note??'').trim().length<5)) return send({error:'Invalid request'},400);
    console.log('[problem]', JSON.stringify(b));
    return send({sent:true,id:++problemId},201);
  }
  // Send feedback (shape: server/src/routes/feedback.ts): 201 {sent,issue,board}; 400 for a bad body
  // (kind bug|idea, text 10-4000); 413 over 5 MB of screenshot; 429 after 5 in 10 minutes (as the server,
  // per person); 404 with FIXTURE_NO_FEEDBACK=1 (features.feedback false). Logged without the image data.
  if (p==='/api/feedback' && req.method==='POST') {
    if (!feedbackOn) return send({error:'Feedback is turned off on this server'},404);
    const b = await readBody(req);
    if (!b || !['bug','idea'].includes(b.kind) || typeof b.text!=='string' || b.text.trim().length<10 || b.text.length>4000 || !b.device) return send({error:'Invalid request'},400);
    if (b.screenshot && Buffer.from(b.screenshot.data??'','base64').length > 5*1024*1024) return send({error:'The screenshot is too big'},413);
    const now=Date.now(); feedbackHits=feedbackHits.filter((t)=>now-t<10*60_000);
    if (feedbackHits.length>=5) return send({error:'Too many reports in a short time. Try again in a little while.'},429);
    feedbackHits.push(now);
    console.log('FEEDBACK', JSON.stringify({...b, screenshot: b.screenshot ? `${b.screenshot.type ?? 'image'} ${Math.round(b.screenshot.data.length*0.75/1024)} KB` : undefined}));
    return send({sent:true,issue:++feedbackIssue,board:true},201);
  }
  // Error reports (shape: server/src/routes/reports.ts). Logged so preview scripts can check what the app sent.
  if (p==='/api/reports' && req.method==='POST') { let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ console.log('REPORT', b); res.writeHead(202,{'content-type':'application/json','access-control-allow-origin':'*'}); res.end('{"received":true,"filed":true}'); }); return; }
  if (p==='/api/search') return send({library:[{id:'al0',name:'In Rainbows',type:'MusicAlbum',artist:'Radiohead',year:2007,imageTag:'t'},{id:'ar0',name:'Radiohead',type:'MusicArtist',imageTag:'t'}],music:[{kind:'artist',foreignId:'0d5e1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b',title:'Phoebe Bridgers',artistName:'Phoebe Bridgers',foreignArtistId:'0d5e1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b',disambiguation:'US singer-songwriter',inLidarr:false},{kind:'album',foreignId:'k1',title:'Kid A',artistName:'Radiohead',year:2000,albumType:'Album',inLidarr:false},{kind:'album',foreignId:'k2',title:'Amnesiac',artistName:'Radiohead',year:2001,albumType:'Album',inLidarr:false}],video:[{tmdbId:1,mediaType:'movie',title:'Radiohead: Meeting People Is Easy',year:1998,overview:'A documentary following the band on their OK Computer world tour.',availability:'none'},{tmdbId:2,mediaType:'tv',title:'Radio Days',year:2019,overview:'A comedy about a struggling local radio station.',availability:'available',jellyfinId:'sr2'}],errors:{}});
  if ((m=p.match(/^\/api\/music\/artist\/([^/]+)$/))) {
    // Artist page for an artist not in the library (shape: server/src/lidarr.ts artistDiscography).
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(m[1])) return send({error:'Invalid artist id'},400);
    const aid=m[1].toLowerCase(), art=(id)=>`http://localhost:${PORT}/Items/${id}/Images/Primary`;
    const al=(id,title,year,albumType,inLidarr,secondaryTypes)=>({kind:'album',foreignId:`5ab0c0de-0000-4000-8000-00000000000${id}`,title,artistName:'Phoebe Bridgers',foreignArtistId:aid,year,albumType,...(secondaryTypes?{secondaryTypes}:{}),imageUrl:id===6?undefined:art('pb'+id),inLidarr:inLidarr&&!aid.startsWith('0')});
    return send({
      artist:{kind:'artist',foreignId:aid,title:'Phoebe Bridgers',artistName:'Phoebe Bridgers',foreignArtistId:aid,imageUrl:art('pbart'),inLidarr:!aid.startsWith('0'),overview:'American singer-songwriter from Los Angeles, known for Stranger in the Alps and Punisher, and as a member of boygenius and Better Oblivion Community Center.'},
      albums:[al(1,'Copycat Killer',2020,'EP',false),al(2,'Punisher',2020,'Album',true),al(3,'Kyoto',2020,'Single',false),al(4,'If We Make It Through December',2020,'Single',false),al(5,'Stranger in the Alps',2017,'Album',true),al(6,'Live at the Fonda',2016,'Album',false,['Live']),al(7,'Killer',2015,'EP',false)],
    });
  }
  if (p==='/api/requests/music') return send({requests:musicReqs});
  if (p==='/api/requests/video') return send({requests:[
    {id:1,mediaType:'movie',tmdbId:1,title:'Arrival',year:2016,status:'approved',availability:'downloading',progress:0.42,createdAt:'now'},
    {id:2,mediaType:'tv',tmdbId:2,title:'Severance',year:2022,status:'approved',availability:'searching',createdAt:'now'},
    {id:3,mediaType:'movie',tmdbId:3,title:'Dune: Part Two',year:2024,status:'approved',availability:'stuck',createdAt:'now'},
    {id:4,mediaType:'movie',tmdbId:4,title:'Paddington 2',year:2017,status:'completed',availability:'available',jellyfinId:'mv3',createdAt:'now'},
    {id:5,mediaType:'tv',tmdbId:5,title:'The Bear',year:2022,status:'approved',availability:'notFound',createdAt:'now'},
  ]});
  if ((m=p.match(/^\/api\/video\/(movie|tv)\/(\d+)$/))) {
    const tv=m[1]==='tv';
    return send({tmdbId:Number(m[2]),mediaType:m[1],title:tv?'Severance':'Arrival',year:tv?2022:2016,overview:'A sample title for the UI preview.',availability:tv?'partial':'downloading',jellyfinId:tv?'sr1':undefined,
      seasons:tv?[{seasonNumber:1,name:'Season 1',episodeCount:9,availability:'available'},{seasonNumber:2,name:'Season 2',episodeCount:10,availability:'downloading'},{seasonNumber:3,name:'Season 3',episodeCount:10,availability:'none'}]:undefined});
  }
  // Original file (LibraryController.GetDownload): Content-Length, ranges, attachment filename. 404 for unknown ids.
  if ((m=p.match(/^\/Items\/(\w+)\/Download$/))) {
    const t=all.find(x=>x.Id===m[1]); if (!t) { res.writeHead(404); return res.end(); }
    if (!canDownload) { res.writeHead(403); return res.end(); }
    const src=mediaSources(t)[0], name=src.Path.split('/').pop();
    res.writeHead(200,{'content-type':src.Container==='flac'?'audio/flac':'audio/mpeg','content-length':silentMp3.length,'accept-ranges':'bytes','content-disposition':`attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,'access-control-allow-origin':'*'});
    return res.end(silentMp3);
  }
  // Progressive MP3 transcode (AudioController stream.{container}, static=false): chunked, no length, no ranges.
  // Preview switches: FIXTURE_DOWNLOAD_DELAY_MS slows each download (to capture the progress state);
  // FIXTURE_DOWNLOAD_FAIL_EVERY=n fails every n-th transcode with a 500 (to capture the failed state).
  if ((m=p.match(/^\/Audio\/(\w+)\/stream\.mp3$/))) {
    if (!all.some(x=>x.Id===m[1])) { res.writeHead(404); return res.end(); }
    const failEvery=Number(process.env.FIXTURE_DOWNLOAD_FAIL_EVERY||0); downloadCount++;
    const finish=()=>{
      if (failEvery && downloadCount % failEvery === 0) { res.writeHead(500,{'access-control-allow-origin':'*'}); return res.end(); }
      res.writeHead(200,{'content-type':'audio/mpeg','accept-ranges':'none','access-control-allow-origin':'*'});
      res.end(silentMp3);
    };
    return void setTimeout(finish, Number(process.env.FIXTURE_DOWNLOAD_DELAY_MS||0));
  }
  // Audio HLS, as 12.2 serves the phone's capped-quality stream (DynamicHlsController master.m3u8 / main.m3u8 /
  // hls1/main/{n}.ts, DynamicHlsHelper, DynamicHlsPlaylistGenerator): MediaSourceId required (400), the token
  // from ApiKey (401 without one), the request's whole query copied into the variant and segment URLs, and a
  // VOD playlist of equal 6 s segments covering the song's RunTimeTicks, ending in #EXT-X-ENDLIST.
  if ((m=p.match(/^\/Audio\/(\w+)\/(master|main)\.m3u8$/))) {
    const t=all.find(x=>x.Id===m[1]);
    if (!u.searchParams.get('ApiKey') && !u.searchParams.get('api_key') && !/Token="/.test(req.headers.authorization ?? '')) { res.writeHead(401); return res.end(); }
    if (m[2]==='master' && !u.searchParams.get('MediaSourceId')) { res.writeHead(400,{'content-type':'text/plain'}); return res.end('The mediaSourceId field is required.'); }
    if (!t) { res.writeHead(404); return res.end(); }
    const query=u.search;
    let text;
    if (m[2]==='master') {
      const bw=Number(u.searchParams.get('AudioBitRate')||u.searchParams.get('MaxStreamingBitrate')||128000);
      text=`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=${bw},AVERAGE-BANDWIDTH=${bw},CODECS="mp4a.40.2"\nmain.m3u8${query}\n`;
    } else {
      const total=t.RunTimeTicks/1e7, out=['#EXTM3U','#EXT-X-PLAYLIST-TYPE:VOD','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:6','#EXT-X-MEDIA-SEQUENCE:0'];
      let at=0;
      for (let i=0; at<total-1e-6; i++) { const len=Math.min(6,total-at); out.push(`#EXTINF:${len.toFixed(6)}, nodesc`, `hls1/main/${i}.ts${query}&runtimeTicks=${Math.round(at*1e7)}&actualSegmentLengthTicks=${Math.round(len*1e7)}`); at+=len; }
      out.push('#EXT-X-ENDLIST');
      text=out.join('\n')+'\n';
    }
    res.writeHead(200,{'content-type':'application/x-mpegURL','access-control-allow-origin':'*'}); return res.end(text);
  }
  if ((m=p.match(/^\/Audio\/(\w+)\/hls1\/main\/(\d+)\.ts$/)) && all.some(x=>x.Id===m[1])) {
    if (!fs.existsSync(audioSeg)) { res.writeHead(404); return res.end(); }
    res.writeHead(200,{'content-type':'video/mp2t','access-control-allow-origin':'*'}); return res.end(fs.readFileSync(audioSeg));
  }
  // FIXTURE_AUDIO=1: the universal stream answers with a silent MP3 as long as the song (RunTimeTicks), with byte
  // ranges, so the web preview really plays songs (play-count checks). Off by default: screenshots stay still.
  if (process.env.FIXTURE_AUDIO === '1' && (m=p.match(/^\/Audio\/(\w+)\/universal$/))) {
    const t=songById(m[1]); if (!t) { res.writeHead(404); return res.end(); }
    const secs=t.RunTimeTicks/1e7, file=path.join(mediaDir,`silent-${Math.round(secs*10)}.mp3`);
    // 417-byte frames of 1152 samples at 44.1 kHz (26.12 ms each), like silentMp3.
    if (!fs.existsSync(file)) { fs.mkdirSync(mediaDir, { recursive:true }); fs.writeFileSync(file, Buffer.concat(Array(Math.ceil(secs*44100/1152)).fill(silentMp3.subarray(0,417)))); }
    return void sendFile(req, res, file, 'audio/mpeg');
  }
  if (p.startsWith('/Audio')) { res.writeHead(404); return res.end(); }
  // static
  let f = path.join(root, p); if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root,'index.html');
  const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.ttf':'font/ttf','.png':'image/png'};
  res.writeHead(200,{'content-type':types[path.extname(f)]??'application/octet-stream'}); fs.createReadStream(f).on('error', () => res.end()).pipe(res);
}).listen(PORT, () => console.log(`UI preview on http://localhost:${PORT}`));
