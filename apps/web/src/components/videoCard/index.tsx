"use client";
import React from "react";
import { useLanguage } from "@/hooks/useLanguage";
import { VideoCardView, type VideoCardProps } from "./VideoCardView";

export type { VideoCardProps };

const VideoCard: React.FC<VideoCardProps> = ({ imageLoading, tall, within, ...video }) => {
    const { lang } = useLanguage();

    return (
        <VideoCardView
            video={video}
            imageLoading={imageLoading}
            tall={tall}
            href={`/${lang}/${tall ? "shorts" : "video"}/${encodeURIComponent(video.id)}${within ? `?channel=${encodeURIComponent(within)}` : ""}`}
            locale={lang}
        />
    );
};

export default VideoCard;
