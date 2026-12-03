"use client";
import React from "react";
import { useLanguage } from "@/hooks/useLanguage";
import { VideoCardView, type VideoCardProps } from "./VideoCardView";

export type { VideoCardProps };

const VideoCard: React.FC<VideoCardProps> = ({ imageLoading, ...video }) => {
    const { lang } = useLanguage();

    return (
        <VideoCardView
            video={video}
            imageLoading={imageLoading}
            href={`/${lang}/video/${encodeURIComponent(video.id)}`}
            locale={lang}
        />
    );
};

export default VideoCard;
