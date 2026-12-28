// Genre families: beets tags are very specific ("melodic metalcore", "post-hardcore"), so two artists
// rarely share an exact genre. Mixes, the DJ and Library's Genres group them into about 17 families,
// and every artist (with their albums) belongs to one main family.
// The first matching rule wins, so more specific families come first (metal before rock).
// A copy lives in app/src/lib/genres.ts; keep the two the same.

export interface GenreFamily {
  key: string;
  name: string;
}

const RULES: { family: GenreFamily; match: RegExp }[] = [
  { family: { key: 'soundtrack', name: 'Soundtracks' }, match: /soundtrack|\bscore\b|video game|musical|show ?tunes|anime/ },
  { family: { key: 'holiday', name: 'Holiday' }, match: /christmas|holiday|xmas/ },
  { family: { key: 'chill', name: 'Chill & Lo-fi' }, match: /lo-?fi|chill|ambient|downtempo|trip[ -]?hop|new age|meditation|sleep|\bdrone\b/ },
  // Rap with guitars (rap rock, rap metal) reads as rock or metal, not hip-hop.
  { family: { key: 'metal', name: 'Metal' }, match: /rap metal|rapcore|electronicore|neue deutsche h(ä|a)rte/ },
  { family: { key: 'rock', name: 'Rock' }, match: /industrial rock|^industrial$|rap rock|funk rock|blues rock|latin rock|reggae rock|british rhythm|merseybeat|beat music|\bmod\b|\bglam\b|psychedelic$|^progressive$/ },
  { family: { key: 'latin', name: 'Latin' }, match: /latin|reggaeton|trap latino|salsa|bachata|cumbia|regional mexican|corrido|banda/ },
  { family: { key: 'hiphop', name: 'Hip-Hop' }, match: /hip[ -]?hop|\brap\b|trap|drill|grime|boom bap|g-funk|horrorcore|dirty south/ },
  { family: { key: 'metal', name: 'Metal' }, match: /metal|deathcore|grindcore|mathcore|djent|\bdoom\b|sludge/ },
  // Post-punk, new wave and dark wave read as alternative, not punk.
  { family: { key: 'indie', name: 'Alternative & Indie' }, match: /post-punk|new wave|dark ?wave|coldwave|neo-psychedelia|dark cabaret|baroque pop/ },
  { family: { key: 'punk', name: 'Punk & Hardcore' }, match: /punk|(?<!happy )\bhardcore\b(?! techno)|\bemo|screamo|\bska\b|easycore|swancore/ },
  // Pop that's danced to (dance-pop, synth-pop) stays Pop, and K-pop / J-pop are pop to most listeners.
  { family: { key: 'pop', name: 'Pop' }, match: /pop rock|dance[ -]?pop|synth[ -]?pop|electro[ -]?pop|k-?pop|j-?pop|teen pop|europop|\bballad|easy listening|music hall|brill building|schlager/ },
  { family: { key: 'rnb', name: 'R&B & Soul' }, match: /new jack swing|r&b|r ?n ?b|rhythm and blues|soul|funk|motown|(?<!country )gospel/ },
  {
    family: { key: 'electronic', name: 'Electronic' },
    match: /electro|edm|\bebm\b|house|techno|trance|dubstep|drum (and|&|n) bass|\bdnb\b|synthwave|darksynth|idm|glitch|breakbeat|uk garage|hardstyle|happy hardcore|\bdance\b(?!hall)|dance-rock|disco|industrial|eurodance|club|freestyle|new rave|^wave$/,
  },
  { family: { key: 'jazz', name: 'Jazz & Blues' }, match: /jazz|blues|swing|bebop|bossa|big band|lounge|^vocal$/ },
  { family: { key: 'country', name: 'Country & Folk' }, match: /country|folk|bluegrass|americana|tropical rock|singer-songwriter|acoustic|honky tonk|red dirt|urban cowboy|celtic/ },
  { family: { key: 'classical', name: 'Classical' }, match: /classical|orchestra|symphony|(?<!rock )\bopera\b|baroque|chamber music|choral|solo piano|piano sonata|concerto|minimalism/ },
  { family: { key: 'reggae', name: 'Reggae' }, match: /reggae|dancehall|\bdub\b|afrobeat/ },
  { family: { key: 'indie', name: 'Alternative & Indie' }, match: /indie|alternative|alt[ -]|shoegaze|post-rock|grunge|britpop|dream pop/ },
  { family: { key: 'rock', name: 'Rock' }, match: /rock|guitar|\bgarage\b|psychedelic|progressive/ },
  { family: { key: 'pop', name: 'Pop' }, match: /pop|boy band|girl group/ },
];

export const OTHER: GenreFamily = { key: 'other', name: 'Other' };

/** The family a genre tag belongs to ("Melodic Metalcore" → Metal). */
export function familyOf(genre: string): GenreFamily {
  const g = genre.trim().toLowerCase();
  return RULES.find((r) => r.match.test(g))?.family ?? OTHER;
}

export const familyKey = (genre: string) => familyOf(genre).key;

// Broad tags ("rock", "pop") sit on hundreds of albums; they count for less than specific ones.
const BROAD = /^(rock|pop|alternative|indie|metal|electronic|dance|hip[ -]?hop|rap|country|jazz|punk|r&b|soul|folk)$/i;

function scoreTags(tags: string[], score: Map<string, { fam: GenreFamily; n: number; first: number }>, offset = 0) {
  tags.forEach((t, i) => {
    const fam = familyOf(t);
    if (fam.key === 'other') return;
    const broad = BROAD.test(t.trim());
    const cur = score.get(fam.key) ?? { fam, n: 0, first: offset + i };
    // The first tag is the strongest (beets lists it first); a broad one still counts fully there.
    cur.n += i === 0 ? (broad ? 1 : 1.5) : broad ? 0.4 : 1;
    score.set(fam.key, cur);
  });
}

const best = (score: Map<string, { fam: GenreFamily; n: number; first: number }>) =>
  [...score.values()].sort((a, b) => b.n - a.n || a.first - b.first)[0]?.fam ?? OTHER;

/**
 * An album's one main family: the family most of its tags fall in (broad tags like "rock" count for
 * less; the first tag breaks ties). 'other' only when none of its tags fit anywhere.
 * So "country gospel, country" stays Country and "latin rock, rock, latin" stays Rock.
 */
export function mainFamily(tags: string[]): GenreFamily {
  const score = new Map<string, { fam: GenreFamily; n: number; first: number }>();
  scoreTags(tags, score);
  return best(score);
}

/**
 * An artist's one family, from the tags of all their albums together. Albums follow their artist,
 * so one orchestral album doesn't put a metal band under Classical.
 */
export function artistFamily(albumTags: string[][]): GenreFamily {
  const score = new Map<string, { fam: GenreFamily; n: number; first: number }>();
  albumTags.forEach((tags, i) => scoreTags(tags, score, i * 100));
  return best(score);
}

/** Every family (one entry each), plus Other. */
export const FAMILIES: GenreFamily[] = [
  ...new Map(RULES.map((r) => [r.family.key, r.family])).values(),
  OTHER,
];

/** A family by its key ("metal" → Metal), or undefined for an unknown key. */
export const familyByKey = (key: string): GenreFamily | undefined => FAMILIES.find((f) => f.key === key);

/**
 * A family a person can set More / Less / Dislike on. Not Other: it says nothing about the music, so
 * Your music taste doesn't show it and its songs always behave as Normal at family level.
 */
export const choosableFamily = (key: string): GenreFamily | undefined => (key === OTHER.key ? undefined : familyByKey(key));
