'use client';

/**
 * Compact "Block" beside Report on a video comment (wiki AUN-VIEWER-BLOCKS): posted as a channel it blocks
 * the channel, posted as the person themselves it blocks the person.
 */
import { Ban } from 'lucide-react';
import { useViewerBlocks, type BlockTarget } from './ViewerBlocksProvider';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';

export function BlockAuthorButton({ target, className = '' }: { target: BlockTarget; className?: string }) {
  const blockText = useViewerBlocksText();
  const { requestBlock } = useViewerBlocks();
  const label = target.kind === 'channel' ? blockText.blockChannel : blockText.blockPerson;
  return (
    <button
      type="button"
      onClick={() => void requestBlock(target)}
      className={`flex items-center gap-1 hover:text-[var(--fanous-color-error-text)] ${className}`}
      aria-label={label}
      title={label}
      data-testid="comment-block"
    >
      <Ban aria-hidden="true" className="h-4 w-4" />
    </button>
  );
}

export default BlockAuthorButton;
