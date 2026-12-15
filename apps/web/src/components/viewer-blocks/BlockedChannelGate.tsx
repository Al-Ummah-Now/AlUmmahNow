'use client';

/**
 * A channel page's tabs and content, or, when the viewer blocked the channel, "You blocked this channel"
 * with Unblock in their place (wiki AUN-VIEWER-BLOCKS). The header stays so the viewer knows where they are.
 */
import type { ReactNode } from 'react';
import { Ban } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useViewerBlocks } from './ViewerBlocksProvider';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';

export function BlockedChannelGate({ channelId, name, children }: { channelId: string; name: string; children: ReactNode }) {
  const blockText = useViewerBlocksText();
  const text = blockText;
  const { isChannelBlocked, unblock } = useViewerBlocks();
  if (!isChannelBlocked(channelId)) return <>{children}</>;
  return (
    <div className="container mx-auto px-4 py-10" data-testid="channel-blocked">
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card px-6 py-8 text-center text-card-foreground">
        <Ban aria-hidden="true" className="h-8 w-8 text-muted-foreground" />
        <h2 className="text-lg font-semibold">{text.channelPageTitle}</h2>
        <p className="text-sm text-muted-foreground">{text.channelPageBody}</p>
        <Button variant="outline" onClick={() => void unblock('channel', channelId, name)} data-testid="channel-unblock">
          {text.unblock}
        </Button>
      </div>
    </div>
  );
}

export default BlockedChannelGate;
