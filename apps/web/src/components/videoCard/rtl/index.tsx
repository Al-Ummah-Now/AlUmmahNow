"use client";
import React from "react";
import { useLanguage } from "@/hooks/useLanguage";
import { VideoCardView, type VideoCardProps } from "../VideoCardView";

export type { VideoCardProps };

const VideoCardRTL: React.FC<VideoCardProps> = ({ imageLoading, ...video }) => {
    const { lang: locale } = useLanguage();

    return (
        <VideoCardView
            video={video}
            imageLoading={imageLoading}
            href={`/ar/video/${encodeURIComponent(video.id)}`}
            locale={locale}
            dir="rtl"
        />
    );
};

export default VideoCardRTL;
