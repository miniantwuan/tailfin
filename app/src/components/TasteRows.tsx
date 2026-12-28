// Rows of the Your music taste page and the All artists screen (DESIGN.md "Your music taste and the DJ").
import * as Haptics from 'expo-haptics';
import { StyleSheet, Text, View } from 'react-native';
import { imageUrl } from '../lib/jellyfin';
import { normId, useTasteLocal } from '../lib/taste';
import { colors, space, type } from '../lib/theme';
import type { TasteArtist, TasteChoice } from '../lib/twuanflix';
import { Artwork, Chip, ProgressBar } from './ui';

// Always in this order (DESIGN.md §7): More, Normal, Less, Dislike.
const CHOICES: { key: TasteChoice; label: string; spoken: string }[] = [
  { key: 'more', label: 'More', spoken: 'More, one of four' },
  { key: 'normal', label: 'Normal', spoken: 'Normal, two of four' },
  { key: 'less', label: 'Less', spoken: 'Less, three of four' },
  { key: 'dislike', label: 'Dislike', spoken: 'Dislike, four of four' },
];
/** The artist picture's size in these rows (DESIGN.md: 48pt). */
const ARTIST_PICTURE = 48;

/**
 * More / Normal / Less / Dislike as `quiet` radio chips, on one line in the full content width (they wrap
 * at large text sizes). The position goes in each label, because Android doesn't
 * say it for these. `label` names the row the group belongs to ("Metal, 32% of your plays").
 */
export function ChoiceChips({ value, onChange, label }: { value: TasteChoice; onChange: (v: TasteChoice) => void; label: string }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.chips}>
      {CHOICES.map((c) => (
        <Chip
          key={c.key}
          label={c.label}
          accessibilityLabel={c.spoken}
          quiet
          radio
          active={value === c.key}
          onPress={() => {
            if (value === c.key) return;
            Haptics.selectionAsync().catch(() => undefined);
            onChange(c.key);
          }}
        />
      ))}
    </View>
  );
}

/** "32% of your plays"; under half a percent still says something true. */
export function shareText(share: number) {
  const pct = Math.round(share * 100);
  return pct < 1 ? 'Under 1% of your plays' : `${pct}% of your plays`;
}

/** One genre family: name and share on a line, the share as a neutral bar, then the choice. `share` undefined: not played yet. */
export function GenreRow({ name, share, value, onChange }: { name: string; share?: number; value: TasteChoice; onChange: (v: TasteChoice) => void }) {
  const meta = share === undefined ? 'Not played yet' : shareText(share);
  return (
    <View style={styles.row}>
      <View style={styles.line}>
        <Text style={[type.rowTitle, { flex: 1 }]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={type.label}>{meta}</Text>
      </View>
      {share !== undefined && (
        // The share is in the row's text, so the bar is hidden from screen readers.
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <ProgressBar value={share} tone="neutral" style={{ marginTop: space.sm }} />
        </View>
      )}
      <ChoiceChips value={value} onChange={onChange} label={`${name}, ${meta}`} />
    </View>
  );
}

/** The artist's choice as this phone knows it now (a change made here wins until the list refreshes). */
export function useArtistRowChoice(a: TasteArtist): TasteChoice {
  return useTasteLocal((s) => s.artists[normId(a.id)] ?? s.artists[`name:${a.name.trim().toLowerCase()}`]) ?? a.choice;
}

/**
 * One artist: picture with name and family beside it, then the choice across the full content width under
 * them (so the four chips fit on one line, like the genre rows). Not a button itself; only the chips are.
 * `familyLeftOut`: their family is on Dislike (the line says so while the artist is on Normal). In a family's
 * section (All artists) the family line shows only when it says something extra ("Left out with Metal").
 */
export function ArtistRow({
  artist,
  familyLeftOut,
  onChange,
  inFamilySection,
}: {
  artist: TasteArtist;
  familyLeftOut: boolean;
  onChange: (v: TasteChoice, before: TasteChoice) => void;
  /** Listed under its family's own section header (All artists): the family line would only repeat it. */
  inFamilySection?: boolean;
}) {
  const value = useArtistRowChoice(artist);
  const fam = artist.family?.name;
  const leftOut = value === 'normal' && familyLeftOut && fam ? `Left out with ${fam}` : null;
  const meta = (inFamilySection ? [leftOut] : [fam, leftOut]).filter(Boolean).join(' · ');
  const pic = artist.imageTag ? imageUrl({ Id: artist.imageId ?? artist.id, ImageTags: { Primary: artist.imageTag } }, ARTIST_PICTURE * 2) : undefined;
  return (
    <View style={styles.row}>
      <View style={styles.artistTop}>
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <Artwork uri={pic} size={ARTIST_PICTURE} rounded placeholderIcon="person" />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={type.rowTitle} numberOfLines={1}>
            {artist.name}
          </Text>
          {meta ? (
            <Text style={type.label} numberOfLines={1}>
              {meta}
            </Text>
          ) : null}
        </View>
      </View>
      <ChoiceChips value={value} onChange={(v) => onChange(v, value)} label={[artist.name, fam].filter(Boolean).join(', ')} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: space.lg },
  artistTop: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  line: { flexDirection: 'row', alignItems: 'baseline', gap: space.md },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.sm },
});

export const tasteColors = { divider: colors.border };
