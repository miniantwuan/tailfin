// The video menu on the TV (holding Select on a tile or an episode; DESIGN.md §9 "Back and the remote"):
// the phone menu's actions and words (lib/videoMenu.ts), as rows in a panel. Every action here is also a
// button on the movie or show page, so nothing needs the hold.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ScrollView, type HostInstance } from 'react-native';
import { videoTitles } from '../../components/VideoTile';
import type { VideoItem } from '../../lib/jellyfin';
import { canReportVideo, useCanReportProblem } from '../../lib/problemReport';
import { space } from '../../lib/theme';
import { runVideoAction, videoActions, type VideoAction, type VideoMenuContext } from '../../lib/videoMenu';
import { openTvVideo } from '../lib/routes';
import { TvRow } from './Focus';
import { ReportPanel } from './ReportPanel';
import { TvPanel } from './TvPanel';

export function VideoMenuPanel({
  item,
  context,
  actions,
  anchor,
  onClose,
}: {
  item: VideoItem;
  context?: VideoMenuContext;
  /** Default: the menu's actions for `item`. A page's "More options" passes its own list. */
  actions?: VideoAction[];
  /** What opened the menu: it shows as a small popup beside it (§9). Without one, a panel at the right. */
  anchor?: HostInstance | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const list = actions ?? videoActions(item, qc, context, { open: openTvVideo });
  const { title, subtitle } = videoTitles(item);
  // "Report a problem" (a movie or an episode, when the server takes reports): the last row. It swaps
  // this popup for the report panel; closing that closes the menu, so focus goes back to what opened it.
  const canReport = useCanReportProblem() && canReportVideo(item);
  const [reporting, setReporting] = useState(false);
  if (reporting) return <ReportPanel item={item} onClose={onClose} />;
  return (
    <TvPanel title={title} note={subtitle} onClose={onClose} anchor={anchor}>
      <ScrollView style={{ marginTop: space.md, flexGrow: 0 }}>
        {list.map((a, i) => (
          <TvRow
            key={a.label}
            label={a.label}
            preferred={i === 0}
            onPress={() => {
              // Close first; the change shows on the screen underneath (or an Alert explains why not).
              onClose();
              void runVideoAction(a);
            }}
          />
        ))}
        {canReport ? <TvRow label="Report a problem" preferred={list.length === 0} onPress={() => setReporting(true)} /> : null}
      </ScrollView>
    </TvPanel>
  );
}
