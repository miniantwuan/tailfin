// The words shown for a request's progress, everywhere in the app (DESIGN.md §5).
// "Requested" means approved and the server is still looking; "Downloading" only
// once something is actually in the download queue.
import { colors } from './theme';

export const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pending: { label: 'Pending', color: colors.warning }, // waiting for an admin
  approved: { label: 'Requested', color: colors.info },
  searching: { label: 'Requested', color: colors.info }, // approved, nothing found or grabbed yet
  downloading: { label: 'Downloading', color: colors.info },
  stuck: { label: 'Stuck', color: colors.warning }, // in the download queue but stalled or failed
  notFound: { label: 'Not found yet', color: colors.textDim }, // approved days ago, nothing found to download
  partial: { label: 'Some downloaded', color: colors.info },
  available: { label: 'Ready', color: colors.success },
  completed: { label: 'Ready', color: colors.success },
  declined: { label: 'Declined', color: colors.danger },
  failed: { label: 'Failed', color: colors.danger },
  added: { label: 'Added', color: colors.textDim },
};

/** Movie / show availability (from Seerr) → a status key above. */
export const VIDEO_STATUS: Record<string, string | null> = {
  none: null,
  requested: 'pending',
  searching: 'searching',
  processing: 'searching', // older servers
  downloading: 'downloading',
  stuck: 'stuck',
  notFound: 'notFound',
  partial: 'partial',
  available: 'available',
};

export const statusLabel = (status: string) => STATUS_LABELS[status]?.label ?? status;
/** "Downloading · 42%" when progress is known. */
export const withProgress = (label: string, progress?: number) =>
  progress !== undefined && progress > 0 && progress < 1 ? `${label} · ${Math.round(progress * 100)}%` : label;

export const statusColor = (status: string) => STATUS_LABELS[status]?.color ?? colors.textDim;
