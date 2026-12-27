# FFmpeg transcoder for apps/media (Cloudflare Containers, linux/amd64).
# Node runs the job server; ffmpeg/ffprobe come from Alpine (libx264, AAC, libwebp).
# Built only when this file or a module changes (scripts/release/transcoder-image.ts); any change replaces
# running transcoders on the next release. The base is pinned so the same files mean the same image;
# Dependabot moves it.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
RUN apk add --no-cache ffmpeg pango-tools imagemagick font-noto-arabic && ffmpeg -hide_banner -encoders | grep -q libx264 && ffmpeg -hide_banner -encoders | grep -q libwebp \
  && for f in lut3d colorspace setparams sidedata; do ffmpeg -hide_banner -filters | grep -q " $f " || exit 1; done
WORKDIR /app
COPY *.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
