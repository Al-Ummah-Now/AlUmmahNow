import { apiError } from '../../lib/api-error';
import { imageGate, newImagePatch, queueImageScan } from '../../lib/review/images';
import { can, channelRoleOf } from "@al-ummah/shared-types";
import { Hono } from "hono";
import type { AppContext } from "../../base/types";
import { cleanPicture } from "../../lib/media/clean-picture";
import { ownImagePath, putPicture } from "../../lib/media/imageFiles";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { patchOwnedRecord } from '../../lib/videoWrites';
import { withoutMoveMark } from '../../lib/channelMoveData';
import { Channel } from "../../lib/types";
import { z } from "zod";
import Queue, { MessageType } from "../../lib/queue";
import { requireSecret } from "../../lib/env-helpers";
import { logger } from '../../lib/logger';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { imagesOrigin } from '../../lib/brand';

const app = new Hono();

const handleAvatarUpdate = async (c: AppContext) => {
    try {
        // Extract the `id` parameter
        const id = c.req.param("id");

        // Validate the `id`
        if (!id) {
            return c.json({ success: false, error: "Channel ID is required" }, 400);
        }

        // Parse the form data
        const formData = await c.req.parseBody();
        const file = formData["photo"];

        // Validate the uploaded file
        if (!file || !(file instanceof File)) {
            return c.json({ success: false, error: "No file uploaded" }, 400);
        }
        if(file.size > 5 * 1024 * 1024) {
            return c.json({ success: false, error: "File size exceeds 5MB" }, 400);
        }
        if(!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {  
            return c.json({ success: false, error: "Invalid file type" }, 400);
        }

        // Get R2 bucket from context
        const bucket: R2Bucket = c.env.channels;
        type ChannelType = z.infer<typeof Channel>;
        const repository = new R2Repository<ChannelType>(bucket);

        // Fetch the Channel from the repository
        const channel = await repository.getObject(id);
        if (!channel) {
            return c.json({ success: false, error: "Channel not found" }, 404);
        }

        // Verify user owns this channel
        const auth = c.get('auth');
        const userId = auth?.userId;
        if (!can(channelRoleOf(channel, userId), 'channel.edit')) {
            return c.json({
                success: false,
                error: "You do not have permission to update this channel",
            }, 403);
        }

        // Its bytes say what it is, not the type the sender names
        const picture = cleanPicture(await file.arrayBuffer());
        if (!picture || picture.type === 'image/gif') {
            return apiError(c, 400, 'invalid_image');
        }

        // Define the file path
        const photoId = crypto.randomUUID();
        const path = ownImagePath(c.env, `/${photoId}_avatar.${picture.ext}`);

        const avatarUrl = `${imagesOrigin(c.env)}${path}`;
        // The key and the review settings together (VR16): each is a round trip, and the uploader waits for all of them
        const [key, gate] = await Promise.all([
            requireSecret(c.env.image_storage_key, 'image_storage_key'),
            imageGate(c.env as never),
        ]);
        const uploaded = await putPicture(c.env, path, picture, key);
        if (!uploaded) {
            throw new Error(`Image storage rejected the upload for ${path}`);
        }

        // Conditional write on the fresh channel (SCALABILITY-AUDIT AV-5)
        // Pre-publication review (VR16): the new image waits in pendingImages until it is clean
        // The patch is made from the fresh record on every attempt: an avatar and a cover uploaded together keep both pending entries
        let reviewId: string | null = null;
        const [saved] = await Promise.all([
            patchOwnedRecord(repository, id, (fresh) => {
                const reviewed = newImagePatch(gate, 'avatar', avatarUrl, (fresh as { pendingImages?: never }).pendingImages);
                reviewId = reviewed.reviewId;
                return reviewed.patch as never;
            }, { ownerId: channel.userId }),
            // Who uploaded it (a CSAM match maps the image to its uploader; lib/csam/imageOwners.ts)
            recordImageOwner(c.env, avatarUrl, { kind: 'channel_avatar', ownerId: userId ?? null, channelId: id }),
        ]);
        if (saved.status === 'missing') {
            return c.json({ success: false, error: "Channel not found" }, 404);
        }
        if (saved.status === 'forbidden') {
            return c.json({ success: false, error: "You do not have permission to update this channel" }, 403);
        }
        // After the write, so the consumer reads the channel with its new image
        // The image is saved: a message that cannot be sent is logged, never an error for the uploader
        await Promise.allSettled([
            new Queue(c.env.queue).send(MessageType.ChannelUpdate, {
                channelId: id,
                userId: userId,
                timestamp: new Date().toISOString(),
            }),
            reviewId
                ? queueImageScan(c.env as never, gate, { subject: 'avatar', subjectId: id, reviewId, ownerId: channel.userId, channelId: id, images: [avatarUrl] })
                : undefined,
        ]).then((results) => {
            for (const r of results) if (r.status === 'rejected') logger.error('[ImageUpload] Saved, but a message was not queued', { error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
        });
        Object.assign(channel, saved.video);

        return c.json(withoutMoveMark(channel), 200);
    } catch (error) {
        rethrowBusy(error);
        return c.json(
            {
                success: false,
                error: error instanceof Error ? error.message : "Failed to update avatar photo",
            },
            500
        );
    }
}

export default handleAvatarUpdate;