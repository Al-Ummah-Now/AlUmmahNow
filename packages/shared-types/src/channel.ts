/**
 * Channel types
 */

import { Timestamps, SoftDelete, Moderation } from './common';

export interface Channel extends Timestamps, SoftDelete, Moderation {
  id: string;
  userId: string;
  name: string;
  nameLocalized?: Record<string, string>; // Multi-language names
  description?: string;
  descriptionLocalized?: Record<string, string>; // Multi-language descriptions
  avatarUrl?: string;
  coverUrl?: string;
  /** Unique @handle (Story 29.1); URLs: /{locale}/@{handle} */
  handle?: string;
  /** About tab links (http/https only) */
  links?: Array<{ title: string; url: string }>;
  contactEmail?: string;
  location?: string;
  isMain: boolean;
  isVerified?: boolean;
  /** Suspended by a videos admin: hidden from everyone; only its owner gets it, to show the notice. */
  isSuspended?: boolean;
  suspension?: { at: string; reason?: string };

  /** Suggested Shorts Phase 2 (AUN-SHORTS-SUGGEST §9.4): analyse new videos automatically; default off */
  shortSuggestSettings?: { auto: boolean; includePrivate: boolean };

  // Privacy (user-controlled - owner + admins can access)
  isPrivate?: boolean;

  // Stats
  subscribersCount?: number;
  videosCount?: number; // Long-form videos
  shortsCount?: number; // Short-form videos
  liveStreamsCount?: number; // Past + upcoming live streams
  playlistsCount?: number; // Public playlists
  totalViews?: number;

  // Metadata
  category?: string;
  tags?: string[];
  websiteUrl?: string;
  socialLinks?: SocialLinks;

  // Bunny.net Integration
  /** Legacy single Bunny collection id (library not recorded); adopted into bunnyCollections */
  bunnyCollectionId?: string;
  /** Bunny Stream collection of the channel's videos, per library id (api-videos lib/channelCollection.ts) */
  bunnyCollections?: Record<string, string>;

  // Timestamps
  dateCreated: string;
  dateModified: string;
}

export interface SocialLinks {
  twitter?: string;
  facebook?: string;
  instagram?: string;
  youtube?: string;
  website?: string;
}

export interface ChannelCreateRequest {
  name: string;
  nameLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  avatarUrl?: string;
  coverUrl?: string;
  category?: string;
  tags?: string[];
  websiteUrl?: string;
  socialLinks?: SocialLinks;
}

export interface ChannelUpdateRequest {
  name?: string;
  nameLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  avatarUrl?: string;
  coverUrl?: string;
  category?: string;
  tags?: string[];
  websiteUrl?: string;
  socialLinks?: SocialLinks;
}

export interface ChannelListParams {
  limit?: number;
  cursor?: string;
  userId?: string;
  isVerified?: boolean;
  category?: string;
  sortBy?: 'dateCreated' | 'subscribersCount' | 'videosCount' | 'name';
  sortOrder?: 'asc' | 'desc';
}

export interface Subscription extends Timestamps {
  id: string;
  userId: string;
  channelId: string;
  notificationsEnabled?: boolean;
}

export interface SubscriptionRequest {
  notificationsEnabled?: boolean;
}
