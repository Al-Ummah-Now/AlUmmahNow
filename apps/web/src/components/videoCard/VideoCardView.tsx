"use client";

import React from "react";
import Link from "@/components/common/AppLink";
import VideoThumbnail, { type ImageLoading } from "@/components/VideoThumbnail";
import { ProcessingBadge } from "./ProcessingBadge";
import { VideoObject, getLocalizedValue } from "@al-ummah/shared-types";
import { removeUnwantedChars } from "@/lib/utility";
import { keepLastWordsTogether } from "@/lib/format/titleWrap";
import { VideoCardMenu } from "@/components/library/VideoCardMenu";
import { channelLabel } from "@/lib/channel-name";
import { CardCredit } from "@/components/collaborations/ChannelCredit";
import { blockNames } from '@/lib/viewer-blocks/store';
import { VideoMeta, ViewCount } from "@/components/VideoDate";
import { hasViews, type MetaLang } from "@/lib/format/videoMeta";
import { useSuggestions } from "@/components/not-interested/NotInterestedProvider";
import { useViewerBlocks } from "@/components/viewer-blocks/ViewerBlocksProvider";

/** `within`: the channel whose Shorts these are; the player then goes on inside that channel first */
export type VideoCardProps = VideoObject & { imageLoading?: ImageLoading; tall?: boolean; within?: string };

interface VideoCardViewProps {
    video: VideoObject;
    imageLoading?: ImageLoading;
    href: string;
    locale: MetaLang;
    dir?: "rtl" | "ltr";
    /** A Short among its channel's own Shorts: a 9:16 picture, the title and the views (none says whose or when) */
    tall?: boolean;
}

/**
 * Shared video card layout for LTR and RTL views: keeps the card's link on the
 * thumbnail + metadata while placing the overflow menu outside the anchor,
 * top-aligned with the info block's first line at the inline end.
 */
export function VideoCardView({ video, imageLoading, href, locale, dir, tall = false }: VideoCardViewProps) {
    const title = getLocalizedValue(video.titleLocalized, video.title, locale);
    const cleanTitle = removeUnwantedChars(title);
    // A channel the viewer blocked: its videos are not shown anywhere (wiki AUN-VIEWER-BLOCKS)
    const { isChannelBlocked } = useViewerBlocks();
    // Not interested (Epic 29.11): out of the lists that suggest videos
    const { isHidden } = useSuggestions();
    const channel = channelLabel(video, locale);
    if (isChannelBlocked(video.channelId) || isHidden(video.id)) return null;

    // A real link (not an onClick redirect) so cards are keyboard focusable,
    // can be opened in a new tab and are announced as links
    return (
        // A size container: the thumbnail is 16:9 of the card's width, and the menu sits just below it
        <div className="video-card-wrap relative [container-type:inline-size]" dir={dir}>
            <Link
                href={href}
                data-testid="video-card"
                data-video-id={video.id}
                className="video-card cursor-pointer bg-[var(--fanous-color-surface)] text-[var(--fanous-color-text-primary)] flex flex-col rounded-lg shadow-md overflow-hidden"
                dir={dir}
            >
                {/* Thumbnail (always :first-child of .video-card; ProcessingBadge sits inside it): a 16:9 box at
                    every width, so a 16:9 image fills it (a fixed height letterboxed narrow phone cards) */}
                <VideoThumbnail
                    src={video.thumbnailUrl}
                    alt={title.replace(/⧸/g, ".")}
                    className={tall ? "aspect-[9/16]" : "aspect-video"}
                    boxAspect={tall ? 9 / 16 : undefined}
                    sizes={tall ? "(max-width: 640px) 50vw, 220px" : undefined}
                    videoWidth={video.width}
                    videoHeight={video.height}
                    loading={imageLoading}
                >
                    <ProcessingBadge uploadStatus={video.uploadStatus} />
                </VideoThumbnail>

                {/* Video Details */}
                <div className="p-4 pe-12">
                    <h3 dir="auto" className="own-dir text-lg truncate font-[Tahoma]">
                        {keepLastWordsTogether(cleanTitle)}
                    </h3>
                    {tall ? null : <CardCredit video={video} lang={locale} />}
                    {/* A tall card is narrow: its views stay on one line, also under the menu button */}
                    <p className={tall ? "text-sm truncate -me-8" : "text-sm"}>
                        {tall ? hasViews(video.views) && <ViewCount count={video.views} lang={locale} /> : <VideoMeta video={video} lang={locale} />}
                    </p>
                    {/* A tall card does not show its channel, but a screen reader hears it */}
                    {tall && channel ? <span className="sr-only">{channel}</span> : null}
                </div>
            </Link>
            {/* Outside the link: interactive controls must not be nested in an anchor */}
            <VideoCardMenu
                videoId={video.id}
                title={cleanTitle}
                channel={video.channelId ? { id: video.channelId, name: channel, names: blockNames(video.channelName, video.channelNameLocalized), ownerId: video.userId } : undefined}
                className="video-card-menu absolute end-1.5 top-[calc(var(--vc-thumb-h,56.25cqw)+10px)] z-10"
            />
        </div>
    );
}
