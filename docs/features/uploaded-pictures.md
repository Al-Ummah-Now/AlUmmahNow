# Uploaded pictures

Every picture that somebody uploads is **written anew** before it is stored (`apps/api-videos/src/lib/media/clean-picture.ts`): profile and channel photos and covers, video and live thumbnails, community post images and GIFs, link preview images, channel design images, brand kit images, and the covers that an import brings.

- The type is read from the file itself, not from its name or the type the sender gives. JPEG, PNG, GIF and WebP are stored; anything else answers 400, as a file of a wrong type did before.
- The picture itself is copied as it is: same pixels, same quality. Orientation, colour profile, transparency and animation stay.
- What belongs to no picture (notes of the camera and of editors, embedded previews, anything after the end of the file) is left out.
- Nothing is encoded again and no service is called, so it costs nothing beyond a few milliseconds of the Worker.

`putPicture` (`lib/media/imageFiles.ts`) takes only a picture that was written anew. A test (`test/clean-picture.spec.ts`) fails when an upload stores an image in another way. Pictures of ads keep their own path (`lib/ads`).

## Pictures stored before

The job `images.write-anew` (`lib/media/stored-pictures.ts`) writes the pictures that are stored already anew, at the same addresses, and empties the caches of those it changed.

- The 10-minute cron queues it once. Its progress (checked, written anew) is on Operations › Jobs.
- It walks the storage of its own environment in small steps, goes on where it stopped, and may run twice without harm.
- It waits while a job that deletes images is at work, and leaves pictures under an open case as they are.
- A file that can't be read as a picture is left as it is. At the end the job then fails with their number and up to five examples, as one item on the Errors page; Retry begins again.
- Without `BUNNY_API_KEY` or the media CDN token the caches can't be emptied; the result says `caches: not_configured`, and the old copies run out by themselves.

## Length of names and texts

`packages/shared-types/src/text-limits.ts`: a name has up to 100 characters, a bio or a description up to 5,000, per language, in up to 20 languages. Longer text is refused (`name_too_long`, `description_too_long`, `too_many_languages`). A record that held a longer text before can still be saved as it is or made shorter; a longer stored name is cut where it is shown.
