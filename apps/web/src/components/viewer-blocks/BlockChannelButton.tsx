'use client';

/** "Block channel" beside Report on a channel's header (wiki AUN-VIEWER-BLOCKS). Hidden once blocked: the page then offers Unblock. */
import { Ban } from 'lucide-react';
import type { BlockNames } from '@/lib/viewer-blocks/store';
import { useViewerBlocks } from './ViewerBlocksProvider';

/** `label` comes from the caller: the channel header reads its copy without the language provider */
export function BlockChannelButton({ channelId, name, names, label, className = '' }: { channelId: string; name: string; names?: BlockNames; label: string; className?: string }) {
  const { isChannelBlocked, requestBlock } = useViewerBlocks();
  if (isChannelBlocked(channelId)) return null;
  return (
    <button
      type="button"
      onClick={() => void requestBlock({ kind: 'channel', id: channelId, name, names })}
      data-testid="channel-block"
      className={`b-ghost inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${className}`}
    >
      <Ban aria-hidden="true" className="h-4 w-4" />
      {label}
    </button>
  );
}

export default BlockChannelButton;
