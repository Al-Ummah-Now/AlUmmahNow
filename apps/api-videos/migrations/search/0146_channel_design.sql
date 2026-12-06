-- Channel design (wiki AUN-CHANNEL-DESIGN CD-D1, owner 2026-12-05: "unlimited gets it"): owners on a
-- tier with channel_design = 1 may give their channel its own theme, modes, colour, layout and fonts.
-- On for the shipped Unlimited tier only; every other tier is off until an admin turns it on.
-- Unlimited implies it in code (tierAllowsChannelDesign), so the update below is for what admins see.
ALTER TABLE creator_tiers ADD COLUMN channel_design INTEGER NOT NULL DEFAULT 0;
UPDATE creator_tiers SET channel_design = 1 WHERE id = 'unlimited';
