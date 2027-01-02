import type { UploadIssueCode } from './media-delivery';
import type { LibraryTranslations, NotificationCenterTranslations } from './i18n-library';
import type { BulkEditTranslations } from './i18n-bulk-edit';
import type { CommunityGuidelinesTranslations } from './i18n-community-guidelines';
import type { ContactTranslations } from './i18n-contact';
import type { HumanCheckTranslations } from './i18n-human-check';
import type { HelpTranslations } from './i18n-help';
import type { UploadStatusTranslations } from './i18n-upload-status';
import type { SignInBannerTranslations } from './i18n-signin-banner';
import type { ViewerBlocksTranslations } from './i18n-viewer-blocks';
import type { HomeFeedTranslations } from './i18n-home-feed';
import type { RailTranslations } from './i18n-rails';
import type { OpenInAppTranslations } from './i18n-open-in-app';
import type { CaptionsTranslations } from './i18n-captions';
import type { AudioTracksTranslations } from './i18n-audio-tracks';
import type { BillingTranslations } from './i18n-billing';
import type { ChannelMovesTranslations } from './i18n-channel-moves';
import type { ChannelRolesTranslations } from './i18n-channel-roles';
import type { ChannelSectionsTranslations } from './i18n-channel-sections';
/**
 * Internationalization (i18n) Types
 *
 * Type definitions for the API-based i18n system.
 * Translations are stored in R2 and served via API endpoints.
 */

// =============================================================================
// Locale Configuration
// =============================================================================

/**
 * Supported language codes
 */
export type SupportedLanguage = 'en' | 'ar';

/**
 * Locale configuration for a language
 */
export interface LocaleConfig {
  /** Language code (e.g., 'en', 'ar') */
  code: string;
  /** Native name (e.g., 'English', 'العربية') */
  name: string;
  /** English name (e.g., 'English', 'Arabic') */
  englishName: string;
  /** Whether language is RTL */
  isRTL: boolean;
  /** Whether this is the default locale */
  isDefault?: boolean;
  /** Whether translations are complete */
  isComplete?: boolean;
}

/**
 * Full i18n configuration
 */
export interface I18nConfig {
  /** Available locales */
  locales: LocaleConfig[];
  /** Default/fallback locale */
  fallbackLocale: string;
  /** Cache max age in seconds */
  cacheMaxAge: number;
  /** Current version */
  version: string;
}

// =============================================================================
// Translation Data
// =============================================================================

/**
 * Translation data wrapper returned from API
 */
export interface TranslationData {
  /** Version for cache invalidation */
  version: string;
  /** Locale code */
  locale: string;
  /** Last update timestamp */
  updatedAt: string;
  /** Translation content */
  translations: AppTranslations;
  /**
   * Keys (dotted leaf paths) an admin edited: only these win over the repo's
   * static translations. Absent on files written before #982 (every key that
   * differs from the repo then counts as edited). See i18n-overrides.ts.
   */
  overrides?: string[];
}

/**
 * Metadata for cache invalidation
 */
export interface I18nMetadata {
  /** Current version */
  version: string;
  /** Available locale codes */
  locales: string[];
  /** Default locale */
  defaultLocale: string;
  /** Last update timestamp */
  updatedAt: string;
  /** Checksums per locale for cache validation */
  checksums: Record<string, string>;
  /** Available sections (for granular fetching) */
  sections: string[];
}

// =============================================================================
// API Request/Response Types
// =============================================================================

/**
 * Request to update translations (admin only)
 */
export interface UpdateTranslationsRequest {
  /** Partial or full translations */
  translations: Partial<AppTranslations>;
  /** Whether to merge with existing (true) or replace (false) */
  merge?: boolean;
}

/**
 * Response after updating translations
 */
export interface UpdateTranslationsResponse {
  locale: string;
  version: string;
  updatedAt: string;
  keysUpdated?: number;
}

// =============================================================================
// App Translations Interface
// =============================================================================

/**
 * Complete translation structure for the app
 * All translations must implement this interface to ensure completeness
 */
export interface AppTranslations {
  /** Live suggestions in every search and lookup input (components/ui/Autocomplete) */
  autocomplete: {
    resultsCount: string;
    oneResult: string;
    noResults: string;
    noMatches: string;
    loading: string;
    searching: string;
    unavailable: string;
    groupVideos: string;
    groupChannels: string;
    groupPlaylists: string;
    groupCategories: string;
    groupRecent: string;
    groupMatches: string;
    removeRecent: string;
    clearRecent: string;
    recentCleared: string;
    selected: string;
    searchFor: string;
    keyboardHint: string;
    searchChannel: string;
    closeSearch: string;
    /** Initial results (pickers open with a first page): the first page failed */
    loadFailed: string;
    retry: string;
    loadingMore: string;
    /** Marks an item that is already added (shown, not pickable again) */
    alreadyAdded: string;
  };
  /** Creator tiers: uploading and creating channels depend on the tier */
  creator: {
    /** A refused upload on an account that can no longer upload: a plain fact, no upsell (hidden when off) */
    uploadsOff: string;
    termsRequired: string;
    /** Link to /upgrade where the tier allows no uploads */
    requestAccess: string;
    /** The header pill to /upgrade while the page sells (UPGRADE_MODES 'pay') */
    upgrade: string;
    /** A write refused with `videos_account_pending_deletion` */
    accountPendingDeletion: string;
    channelLimit: string;
    unavailable: string;
    tooManyFiles: string;
    /** A file size limit in MB / GB ("500 MB", "5 GB") */
    sizeMb: string;
    sizeGb: string;
    /** The upload page: the effective tier ("Your tier: Creator"), the default's name when none is assigned */
  };
  /** /upgrade: request a tier (wiki AUN-TIER-REQUESTS). Never prices. */
  upgrade: {
    metaTitle: string;
    title: string;
    lead: string;
    betaTitle: string;
    betaBody: string;
    tiersHeading: string;
    /** The lead when the page takes no requests (closed; pay has its own) */
    leadTiers: string;
    current: string;
    /** The card's button: "Request" (the card names the tier); `requestLabel` is its accessible name */
    request: string;
    requestLabel: string;
    requested: string;
    signInToRequest: string;
    includes: string;
    watch: string;
    uploads: string;
    uploadsPerDay: string;
    uploadsUnlimited: string;
    noUploads: string;
    channelsOne: string;
    channelsUpTo: string;
    channelsUnlimited: string;
    noChannels: string;
    captionMinutes: string;
    captionsUnlimited: string;
    noCaptionMinutes: string;
    channelDesign: string;
    noChannelDesign: string;
    howTitle: string;
    step1Title: string;
    step1Body: string;
    step2Title: string;
    step2Body: string;
    step3Title: string;
    step3Body: string;
    status: {
      pendingTitle: string;
      pendingBody: string;
      withdraw: string;
      withdrawTitle: string;
      withdrawBody: string;
      withdrawConfirm: string;
      keep: string;
      withdrawn: string;
      approvedTitle: string;
      approvedBody: string;
      approvedUpload: string;
      declinedTitle: string;
      /** Label above the team's note (the note is shown as written, in its own block) */
      declinedReason: string;
      declinedBody: string;
    };
    form: {
      /** "Request tier": the dialog's heading; `tierLine` names the tier under it */
      title: string;
      tierLine: string;
      description: string;
      name: string;
      nameHelp: string;
      about: string;
      aboutHelp: string;
      count: string;
      nameInvalid: string;
      aboutTooShort: string;
      aboutTooLong: string;
      submit: string;
      sending: string;
      cancel: string;
      sent: string;
      checking: string;
    };
    /** "Your requests": the user's request history (/upgrade and Settings › Tier) */
    history: {
      title: string;
      empty: string;
      sent: string;
      decided: string;
      /** Label above the team's note (the note is shown as written, in its own block) */
      teamNote: string;
      more: string;
      loadFailed: string;
      status: { pending: string; approved: string; declined: string; withdrawn: string };
    };
    /** Settings › Tier */
    settingsTier: {
      title: string;
      description: string;
      /** While /upgrade is off ('closed'): the tier only, no requests */
      descriptionTierOnly: string;
      current: string;
      since: string;
      seeTiers: string;
    };
    errors: {
      pending: string;
      held: string;
      notRequestable: string;
      tooMany: string;
      humanCheck: string;
      failed: string;
      loadFailed: string;
      retry: string;
    };
  };
  imageCrop: {
    avatarTitle: string;
    coverTitle: string;
    hint: string;
    zoom: string;
    zoomIn: string;
    zoomOut: string;
    reset: string;
    apply: string;
    cancel: string;
    previewLabel: string;
    loadFailed: string;
  };
  /** Library hub, Watch later, liked videos, saved posts (Story 29.6) */
  library: LibraryTranslations;
  bulkEdit: BulkEditTranslations;
  communityGuidelines: CommunityGuidelinesTranslations;
  /** Per-channel roles: account menu groups, role badges, channel Team page */
  channelRoles: ChannelRolesTranslations;
  channelMoves: ChannelMovesTranslations;
  /** Contact us page (/[locale]/contact) */
  contact: ContactTranslations;
  /** Bot protection: Turnstile check and rate-limit messages */
  humanCheck: HumanCheckTranslations;
  /** Help pages and the identity tour (/[locale]/help) */
  help: HelpTranslations;
  /** The About page (/[locale]/about): the CMS page, built from page-builder blocks (wiki AUN-CMS-PAGE-BUILDER) */
  aboutPage: {
    /** A card-post grid lives on www: the About page links to it */
    cardsLink: string;
  };
  /** After-upload processing status on the upload page (single and batch) */
  uploadStatus: UploadStatusTranslations;
  /** Sign-in banner on the videos home page, signed-out visitors only */
  signInBanner: SignInBannerTranslations;
  /** Blocking channels and people for oneself (wiki AUN-VIEWER-BLOCKS) */
  viewerBlocks: ViewerBlocksTranslations;
  /** Home category chips and "Not interested" (Epic 29.11) */
  homeFeed: HomeFeedTranslations;
  /** Ranked rail headings: home, Explore, sections (wiki E07 Discovery ranking) */
  rails: RailTranslations;
  /** The "Open in app" bar for Android phones (wiki AUN-APP-UPDATES §14.2) */
  openInApp: OpenInAppTranslations;
  /** Caption drafts in Studio: list, editor, Quran review (AUN-CAPTIONS) */
  captions: CaptionsTranslations;
  /** Studio's Audio tracks panel (AUN-MULTI-AUDIO) */
  audioTracks: AudioTracksTranslations;
  /** Pay flow on /upgrade and Settings › Billing (wiki AUN-SUBS) */
  billing: BillingTranslations;
  /** Channel Home sections: add/edit flow, manager, rendering (docs/specs/CHANNEL-SECTIONS.md) */
  channelSections: ChannelSectionsTranslations;
  /** Notification center, settings and per-channel bell (Story 29.10) */
  notificationCenter: NotificationCenterTranslations;

  /**
   * Common UI elements
   */
  common: {
    /** The overflow menu of a one-row tab or chip strip (#1669) */
    moreTabs: string;
    moreTabsMenu: string;
    appName: string;
    loading: string;
    error: string;
    success: string;
    cancel: string;
    save: string;
    delete: string;
    edit: string;
    create: string;
    search: string;
    filter: string;
    sort: string;
    close: string;
    back: string;
    next: string;
    previous: string;
    submit: string;
    confirm: string;
    noResults: string;
    view: string;
    viewAll: string;
    learnMore: string;
    retry: string;
    demo: string;
    backTo: string;
    welcome: string;
    collapse?: string;
    expand?: string;
    loadMore?: string;
    saving?: string;
    saved?: string;
    saveFailed?: string;
  };

  /**
   * Languages
   */
  languages: {
    english: string;
    arabic: string;
  };

  /**
   * Header/Navigation
   */
  header: {
    switchAccount: string;
    addAccount: string;
    logout: string;
    logoutAll: string;
    settings: string;
    darkMode: string;
    lightMode: string;
    viewChannel: string;
  };

  /**
   * Navigation menu
   */
  navigation: {
    /** Scholars (AlUmmahNowCMS docs/SCHOLARS.md): articles are written in the CMS. */
    writeArticle: string;
    myArticles: string;
    scholarPage: string;
    navigationMenu: string;
    /** Account menu "Al Ummah Now apps" section (docs/design/NAV.md) */
    appsSection: string;
    /** The account menu's context slot label in the videos app (its channel layer) */
    channelSection: string;
    /** The account menu's list of the other signed-in accounts */
    moreAccounts: string;
    appWww: string;
    appVideos: string;
    appProfile: string;
    appCms: string;
    appAdmin: string;
    appAuthAdmin: string;
    currentAccount: string;
    switchToAccount: string;
    navigation: string;
    accounts: string;
    profile: string;
    analytics: string;
    /** The tag on your own identity in the Acting as picker (the YouTube/Facebook pattern) */
    identityPersonal: string;
    /** The tag on a channel identity in the Acting as picker */
    identityChannel: string;
    switchChannel: string;
    signOut: string;
    createChannel: string;
    channelName: string;
    enterChannelName: string;
    privacyAndCookies: string;
    addAnotherAccount: string;
    signOutOf: string;
    signOutOfAll: string;
    signIn: string;
    home: string;
    light: string;
    dark: string;
    channel: string;
    channels: string;
    removeAccount: string;
    removeAccountConfirm: string;
    /** Uses {count} placeholder */
    signOutOfAllDescription: string;
    openMenu: string;
    theme: string;
    language: string;
    lightMode: string;
    darkMode: string;
    /** Uses {language} placeholder */
    switchToLanguage: string;
    homeLink: string;
    search: string;
    upload: string;
    subscriptions: string;
    library: string;
    explore: string;
  };

  /**
   * Channel related
   */
  channel: {
    myChannels: string;
    selectChannel: string;
    createChannel: string;
    editChannel: string;
    deleteChannel: string;
    channelName: string;
    channelDescription: string;
    channelAvatar: string;
    mainChannel: string;
    subscribers: string;
    subscriberSingular: string;
    videos: string;
    subscribe: string;
    subscribed: string;
    unsubscribe: string;
    manageChannels: string;
    yourChannels: string;
    enterChannelNamePlaceholder: string;
    refreshChannelList: string;
    singleChannel: string;
    clickToChangeCover: string;
    clickToChangeAvatar: string;
    /** Title of a channel with no name and no handle */
    unnamed: string;
    changeCover: string;
    removeCover: string;
    changeAvatar: string;
    removeAvatar: string;
    currentCover: string;
    currentAvatar: string;
    updateChannelInformation: string;
    channelNotFoundMessage: string;
    saveChanges: string;
    channelNotFound: string;
    channelNameEnglish: string;
    channelNameArabic: string;
    channelDescriptionEnglish: string;
    channelDescriptionArabic: string;
    channelBanner: string;
    channelTrailer: string;
    noChannelTrailer: string;
    about: string;
    content: string;
    channelSectionsPlaceholder: string;
    description: string;
    noDescription: string;
    statistics: string;
    joined: string;
    links: string;
    twitter: string;
    facebook: string;
    instagram: string;
    channelDetails: string;
    channelId: string;
    category: string;
    tags: string;
    home: string;
    shorts: string;
    live: string;
    playlists: string;
    community: string;
    channels: string;
    manageTabs: string;
    setAsDefault: string;
    hideTab: string;
    showTab: string;
    reorderTabs: string;
    customTab: string;
    addCustomTab: string;
    tabName: string;
    tabContent: string;
    seeAll: string;
    recentUploads: string;
    recentUploadsDescription: string;
    popularUploads: string;
    popularUploadsDescription: string;
    allPlaylists: string;
    allPlaylistsDescription: string;
    featuredVideos: string;
    featuredVideosDescription: string;
    likedVideos: string;
    latestLive: string;
    featuredPlaylists: string;
    featuredPlaylistsDescription: string;
    singlePlaylist: string;
    singlePlaylistDescription: string;
    playlistNotFound: string;
    noPlaylistsFound: string;
    liveNow: string;
    liveNowDescription: string;
    pastLiveStreams: string;
    pastLiveStreamsDescription: string;
    upcomingLiveStreams: string;
    upcomingLiveStreamsDescription: string;
    featuredChannels: string;
    featuredChannelsDescription: string;
    subscriptionsSection: string;
    subscriptionsSectionDescription: string;
    addSection: string;
    configureSection: string;
    addChannelSection: string;
    sectionTitle: string;
    enterSectionTitle: string;
    charactersCount: string;
    playlistIds: string;
    enterOnePlaylistId: string;
    enterPlaylistIds: string;
    enterExactlyOnePlaylistId: string;
    separatePlaylistIds: string;
    channelIds: string;
    enterChannelIds: string;
    separateChannelIds: string;
    automaticContentMessage: string;
    creating: string;
    createSection: string;
    automaticContent: string;
    playlist: string;
    aboutChannel: string;
    forYou: string;
    additionalSettings: string;
    manageSections: string;
    customizeChannelLayout: string;
    communitySettings: string;
    manageCommunityPosts: string;
    channelSettings: string;
    generalSettings: string;
    editChannelDetails: string;
    backToChannel: string;
    handle: string;
    handleHelp: string;
    handlePlaceholder: string;
    handleChecking: string;
    handleAvailable: string;
    handleCurrent: string;
    handleTaken: string;
    handleReserved: string;
    handleTooShort: string;
    handleTooLong: string;
    handleInvalid: string;
    aboutDetails: string;
    contactEmail: string;
    contactEmailHelp: string;
    defaultAllowDownloads?: string;
    defaultAllowDownloadsHelp?: string;
    invalidEmail: string;
    location: string;
    locationPlaceholder: string;
    addLink: string;
    removeLink: string;
    linkTitle: string;
    linkUrl: string;
    linksHelp: string;
    invalidLinkUrl: string;
    statsViews: string;
    statsVideos: string;
    statsSubscribers: string;
    joinedOn: string;
    noLinks: string;
    contact: string;
    aboutLoadFailed: string;
    customizeChannel: string;
    manageVideos: string;
    moreActions: string;
    manage: string;
    deleteDialogTitle: string;
    deleteDialogBody: string;
    deleteMainNote: string;
    deleteOnlyNote: string;
    newMainChannel: string;
    deleteConfirmLabel: string;
    deleteConfirmButton: string;
    deleting: string;
    deleteFailed: string;
    deleteSuccess: string;
    saveFailed: string;
    tabs: {
      manage_tabs: string;
      manage_tabs_description: string;
      toggle_visibility: string;
      set_as_default: string;
      cannot_hide_last_tab: string;
      cannot_hide_default_tab: string;
      default_tab: string;
      visible: string;
      hidden: string;
      save_changes: string;
      changes_saved: string;
      save_failed: string;
      drag_to_reorder: string;
      at_least_one_visible: string;
      default_must_be_visible: string;
    };
  };

  /**
   * Profile related
   */
  profile: {
    myProfile: string;
    createProfile: string;
    editProfile: string;
    displayName: string;
    email: string;
    bio: string;
    avatar: string;
    profileCreated: string;
    profileUpdated: string;
    checkingProfile: string;
    redirectingToProfileCreation: string;
    redirecting: string;
    /** Videos ban (admin): shown to the banned signed-in user */
    videosBannedTitle: string;
    videosBannedBody: string;
    videosBannedReason: string;
    /** A pending admin "Delete videos data" (30 days): writes are refused */
    videosPendingDeletionTitle: string;
    videosPendingDeletionBody: string;
    /** Owner notice for a channel suspended by an admin */
    lostChannelTitle: string;
    lostChannelTitleUnnamed: string;
    lostChannelBody: string;
    lostAccountTitle: string;
    lostAccountBody: string;
    lostIdentityOk: string;
    channelSuspendedTitle: string;
    channelSuspendedBody: string;
    channelSuspendedReason: string;
    welcomeMessage: string;
    emailCannotBeChanged: string;
    firstName: string;
    lastName: string;
    yourFirstName: string;
    yourLastName: string;
    firstNameArabic: string;
    lastNameArabic: string;
    displayNameOptional: string;
    displayNameArabic: string;
    displayNameEmpty: string;
    bioOptional: string;
    bioArabic: string;
    privacyNotice: string;
    privacyNoticeText: string;
    welcome: string;
    editInstructions: string;
    myPlaylists: string;
    playlistsDescription: string;
    newPlaylist: string;
    noPlaylistsYet: string;
    firstPlaylistMessage: string;
    welcomeUser: string;
    editProfileDescription: string;
    noPlaylistsAvailable: string;
    timezone: string;
    timezoneDetected: string;
    currentTimezone: string;
    signInTitle: string;
    signInMessage: string;
    saveFailed: string;
    unexpectedError: string;
  };

  /**
   * Video related
   */
  video: {
    videos: string;
    /** "Published {date}": the exact publish date and time on the watch page */
    publishedAt: string;
    /** «نُشر في 12 نوفمبر 2026، 06:32 م» / "Published November 12, 2026, 06:32 PM": the tooltip of a relative date (YouTube style); live and scheduled show theirs */
    dateLabel: {
      published: string;
      premiered: string;
      updated: string;
      started: string;
      ended: string;
      scheduled: string;
      liveNow: string;
      /** An imported video (wiki AUN-YT-IMPORT): "Originally published on YouTube on {date}" */
      fromYoutube: string;
      /** Its short label beside the date */
      fromYoutubeShort: string;
      /** A video or post brought from a social source (wiki TOOLS-ADMIN TA-9): "Originally posted on {network} on {date}" */
      fromSource: string;
      /** Its short label beside the date: "Originally on {network}" */
      fromSourceShort: string;
      /** The source's name in those lines (rss: the creator's own site) */
      sourceNetworks: { rss: string; bluesky: string; mastodon: string; telegram: string };
    };
    /** A Short cut from a longer video (wiki AUN-SHORTS-EXTRACT SE-10): "From {title} at {time}" links to that moment */
    shortSource: string;
    /** Its accessible name: "Watch the full video {title} from {time}" */
    shortSourceAria: string;
    videoSingular: string;
    uploadVideo: string;
    editVideo: string;
    deleteVideo: string;
    videoTitle: string;
    videoDescription: string;
    videoThumbnail: string;
    videoDuration: string;
    videoViews: string;
    videoLikes: string;
    videoComments: string;
    videoShares: string;
    relatedVideos: string;
    /** The related shelf could not be loaded (never shown for an empty answer, which hides the shelf) */
    relatedFailed: string;
    relatedRetry: string;
    watchLater: string;
    addToPlaylist: string;
    noVideoSelected: string;
    selectVideoMessage: string;
    videoNotFound: string;
    videoNotFoundDescription: string;
    videoUnavailableTitle: string;
    videoUnavailableDescription: string;
    processingTitle: string;
    processingDescription: string;
    processingProgress: string;
    processingFailedTitle: string;
    processingFailedDescription: string;
    processingFailedOwnerDescription: string;
    processingAudioOnlyTitle: string;
    processingAudioOnlyOwnerDescription: string;
    processingReupload: string;
    processingBadge: string;
    processingFailedBadge: string;
    noVideosAvailable: string;
    latest: string;
    popular: string;
    oldest: string;
    views: string;
    view: string;
    likeVideo: string;
    unlikeVideo: string;
    dislikeVideo: string;
    removeDislike: string;
    signInToLike: string;
    signInToDislike: string;
    watching: string;
    today: string;
    yesterday: string;
    daysAgo: string;
    weeksAgo: string;
    monthsAgo: string;
    yearsAgo: string;
    // Video chapters (flat properties)
    chapters?: string;
    chapter?: string;
    noChapters?: string;
    currentChapter?: string;
    nextChapter?: string;
    previousChapter?: string;
    addChapter?: string;
    editChapter?: string;
    deleteChapter?: string;
    chapterTitle?: string;
    chapterTimestamp?: string;
    parseFromDescription?: string;
    showChapters?: string;
    hideChapters?: string;
    chapterList?: string;
    parseChapters?: string;
    chapterParserHelp?: string;
    chapterParserExample?: string;
    chaptersDetected?: string;
    chapterFileHint?: string;
    chapterFileSupported?: string;
    parsingChapters?: string;
    chapterErrorsFound?: string;
    chapterErrorLine?: string;
    removeChapterFile?: string;
    chapterFileTooLarge?: string;
    chapterFileType?: string;
    chapterFileReadFailed?: string;
    chapterFileInput?: string;
    chaptersParsed?: string;
    invalidChapterFormat?: string;
    firstChapterMustBeZero?: string;
    chapterTooClose?: string;
    maxChaptersReached?: string;
    duplicateTimestamp?: string;
    chapterTitleRequired?: string;
    moveChapterUp?: string;
    moveChapterDown?: string;
    previewChapters?: string;
    autoParseChapters?: string;
    manualChapters?: string;
    importedChapters?: string;
    // Video management dashboard
    myVideos?: string;
    manageVideos?: string;
    manageVideosDescription?: string;
    videoManagement?: string;
    allVideos?: string;
    uploadedVideos?: string;
    searchVideos?: string;
    filterByStatus?: string;
    filterByPrivacy?: string;
    sortVideos?: string;
    allStatus?: string;
    ready?: string;
    processing?: string;
    uploading?: string;
    failed?: string;
    public?: string;
    private?: string;
    makePublic?: string;
    makePrivate?: string;
    sortByDate?: string;
    sortByViews?: string;
    sortByTitle?: string;
    bulkActions?: string;
    selectAll?: string;
    deselectAll?: string;
    deleteSelected?: string;
    changePrivacy?: string;
    videosSelected?: string;
    confirmDelete?: string;
    confirmDeleteTitle?: string;
    confirmDeleteMultiple?: string;
    confirmDeleteMultipleTitle?: string;
    deleteSuccess?: string;
    deleteMultipleSuccess?: string;
    noVideosFound?: string;
    uploadFirstVideo?: string;
    /** Home with no videos (#1629): what will appear, and where to go meanwhile; no upload invitation */
    homeEmptyTitle: string;
    homeEmptyBody: string;
    homeEmptyAction: string;
    /** Home when the first page of videos could not be read */
    homeLoadFailed: string;
    clearSearch?: string;
    bulkDeletePartial?: string;
    selectVideo?: string;
    videoStatus?: string;
    // Video Edit
    editVideoDetails?: string;
    videoPreview?: string;
    titleEnglish?: string;
    titleArabic?: string;
    descriptionEnglish?: string;
    descriptionArabic?: string;
    thumbnailSelector?: string;
    autoGeneratedThumbnails?: string;
    autoGeneratedThumbnailNumber: string;
    thumbnailChoicesImageRequirements: string;
    thumbnailChoicesProcessing: string;
    thumbnailChoicesUnavailable: string;
    thumbnailChoiceSaved: string;
    customThumbnail?: string;
    uploadThumbnail?: string;
    selectThumbnail?: string;
    dragDropThumbnail?: string;
    thumbnailRequirements?: string;
    setAsDefault?: string;
    currentThumbnail?: string;
    videoTags?: string;
    videoCategory?: string;
    selectCategory?: string;
    videoLanguage?: string;
    videoPrivacy?: string;
    publicVideo?: string;
    privateVideo?: string;
    allowDownloadsLabel?: string;
    allowDownloadsToggle?: string;
    allowDownloadsHelp?: string;
    downloadVideo?: string;
    downloadingVideo?: string;
    downloadStarted?: string;
    downloadFailed?: string;
    /** Shorts viewer (D-SEO-10) */
    nextShort?: string;
    previousShort?: string;
    /** Unlisted (D-SEO-5) */
    unlisted?: string;
    unlistedVideo?: string;
    saveChanges?: string;
    saving?: string;
    discardChanges?: string;
    unsavedChanges?: string;
    unsavedChangesMessage?: string;
    leaveWithoutSaving?: string;
    continueEditing?: string;
    updateSuccess?: string;
    updateFailed?: string;
    thumbnailUploadSuccess?: string;
    thumbnailUploadFailed?: string;
    thumbnailInvalidType: string;
    thumbnailTooLarge: string;
    thumbnailCurrentDefault: string;
    cropTitle: string;
    cropHelp: string;
    cropZoom: string;
    cropUse: string;
    cropCancel: string;
    cropFrameLabel: string;
    thumbnailWrongShape: string;
    thumbnailUnreadable: string;
    enterTitleEnglish: string;
    enterDescriptionEnglish: string;
    enterTitleArabic: string;
    enterDescriptionArabic: string;
    createChaptersManually: string;
    uploadChapterFile: string;
    clickToEditChapters: string;
    // Video player controls
    play?: string;
    pause?: string;
    mute?: string;
    unmute?: string;
    fullscreen?: string;
    exitFullscreen?: string;
    seekBar: string;
    quality?: string;
    speed?: string;
    currentTime?: string;
    totalDuration?: string;
    // Video duration filters
    shortVideos?: string;
    standardVideos?: string;
    longVideos?: string;
    // Short vs video (uploader choice; shared-types video-format.ts)
    formatLabel?: string;
    formatHelp?: string;
    formatAuto?: string;
    formatAutoHint?: string;
    formatShort?: string;
    formatShortHint?: string;
    formatVideo?: string;
    formatVideoHint?: string;
  };

  /**
   * Search related
   */
  search: {
    searchPlaceholder: string;
    searchResults: string;
    searchVideos: string;
    searchChannels: string;
    searchPlaylists: string;
    noSearchResults: string;
    recentSearches: string;
    clearSearchHistory: string;
    trending: string;
    searchPageTitle: string;
    searchButton: string;
    searching: string;
    foundResults: string;
    foundOneResult: string;
    foundResultsFor: string;
    activeFilters: string;
    category: string;
    language: string;
    duration: string;
    dateFrom: string;
    dateTo: string;
    noResultsTitle: string;
    noResultsMessage: string;
    noFilteredResults: string;
    clearFilters: string;
    filters: string;
    active: string;
    applyFilters: string;
    clear: string;
    uploadDate: string;
    sortBy: string;
    allCategories: string;
    islamicLectures: string;
    quranRecitation: string;
    islamicHistory: string;
    prayerGuidance: string;
    islamicStories: string;
    scholarlyDiscussions: string;
    allLanguages: string;
    english: string;
    arabic: string;
    anyDuration: string;
    short: string;
    medium: string;
    long: string;
    relevance: string;
    uploadDateSort: string;
    viewCount: string;
    likes: string;
    descending: string;
    ascending: string;
    trendingVideos: string;
    lastHour: string;
    today: string;
    thisWeek: string;
    thisMonth: string;
    noTrendingVideos: string;
    checkBackLater: string;
    typeAll: string;
    typeVideos: string;
    typeChannels: string;
    typePlaylists: string;
    typePosts: string;
    resultType: string;
    anyDate: string;
    thisYear: string;
    verifiedOnly: string;
    verified: string;
    sortNewest: string;
    sortPopular: string;
    urdu: string;
    french: string;
    inChannel: string;
    thisChannel: string;
    removeFilter: string;
    showResults: string;
    closeFilters: string;
    loadMore: string;
    loadingMore: string;
    relaxedNotice: string;
    /** Transcript search (AUN-CAPTIONS §5.10) */
    saidInVideos: string;
    saidInVideosHint: string;
    saidAt: string;
    fromCaptions: string;
    searchError: string;
    retry: string;
    removeFromHistory: string;
    historyEmpty: string;
    historyPrivacyNote: string;
    historyCleared: string;
    communityPost: string;
    likesCount: string;
    commentsCount: string;
    videosCount: string;
    viewsCount: string;
    live: string;
    searchInputLabel: string;
    suggestionsLabel: string;
    startSearching: string;
    resultsLabel: string;
  };

  /**
   * Upload related
   */
  upload: {
    uploadTitle: string;
    uploadVideo: string;
    createChannelToUpload: string;
    selectFile: string;
    dragDropFiles: string;
    videoDetails: string;
    uploading: string;
    uploadComplete: string;
    uploadFailed: string;
    uploadProgress: string;
    processingVideo: string;
    preparing: string;
    makePublic: string;
    /** Shown when not public: open to anyone with the link (D-SEO-5) */
    makeUnlisted?: string;
    cancelUpload: string;
    dropHere: string;
    supports: string;
    max: string;
    shareDescription: string;
    videoUploadedMessage: string;
    viewVideo: string;
    uploadAnother: string;
    waitingMessage: string;
    percentComplete: string;
    guidelines: string;
    guidelineIslamicValues: string;
    guidelineFormats: string;
    guidelineCopyright: string;
    guidelineProcessing: string;
    guidelineThumbnails: string;
    shareWithCommunity: string;
    // TUS upload states
    paused: string;
    processing: string;
    complete: string;
    failed: string;
    pause: string;
    resume: string;
    cancel: string;
    retry: string;
    speed: string;
    timeRemaining: string;
    bytesUploaded: string;
    // Metadata form
    titlePlaceholderEn: string;
    titlePlaceholderAr: string;
    /** Under the title boxes: one language is enough */
    titleOneLanguage: string;
    descriptionPlaceholderEn: string;
    descriptionPlaceholderAr: string;
    closeForm: string;
    privateUntilScheduled: string;
    // Errors
    emptyFile: string;
    invalidType: string;
    authRequired: string;
    sessionMissing: string;
    reconnecting: string;
    needsReupload: string;
    /** Why a video failed, for its creator: the file's code, else the kind of failure */
    issue: Record<UploadIssueCode | 'upload_stopped' | 'needs_reupload' | 'encode_failed', string>;
    reupload: string;
    reuploadBanner: string;
    reuploadAlreadyDone: string;
    /** Re-upload: the file to look for, its name the video was first uploaded with ({name}) */
    reuploadLookFor: string;
    /** Re-upload with no original file name kept: the video's title ({name}) */
    reuploadLookForTitle: string;
    /** Re-upload: the size of the file the server kept ({size}) */
    reuploadLookForSize: string;
    /** Re-upload: the picked file has another name ({name}: the one looked for); a warning, the upload still goes */
    reuploadNameDiffers: string;
    /** Re-upload: the picked file's size ({picked}) is not the size kept ({expected}); a warning, the upload still goes */
    reuploadSizeDiffers: string;
    /** Single uploader: the picked file was already uploaded (finished) from this browser */
    alreadyUploadedHint: string;
    uploadAgainAsNew: string;
    chooseAnotherFile: string;
    authTokenMissing: string;
    completeFailed: string;
    processingFailed: string;
    scheduleFailed: string;
    // No-channel state
    channelRequiredTitle: string;
    channelRequiredMessage: string;
    createChannel: string;
    goHome: string;
    // Creator Terms acceptance before first upload or channel creation
    termsGateTitle: string;
    termsGateBody: string;
    termsGateTermsLink: string;
    termsGateGuidelinesLink: string;
    termsGateCheckbox: string;
    termsGateAgree: string;
    termsGateWorking: string;
    termsGateError: string;
    termsGateVersionChanged: string;
    termsGateReviewAction: string;
    // Destination channel picker
    channelPickerLabel: string;
    channelPickerHint: string;
    channelPickerSearch: string;
    channelPickerSearchLabel: string;
    channelPickerSelected: string;
    channelPickerLocked: string;
    channelPickerNoMatches: string;
    channelSwitchTitle: string;
    channelSwitchBodyBatch: string;
    channelSwitchBodySingle: string;
    channelSwitchConfirm: string;
    chooseThumbnail: string;
    autoGeneratedOptions: string;
    extractingFrames: string;
    noFramePreview: string;
    orUploadCustomThumbnail: string;
    thumbnailClickOrDrag: string;
    thumbnailDropHere: string;
    thumbnailFormats: string;
    selectedThumbnail: string;
    thumbnailSelectedBadge: string;
    clearThumbnailSelection: string;
    thumbnailAtPosition: string;
    frameExtractFailed: string;
    dropImageError: string;
    thumbnailProcessFailed: string;
    thumbnailTooSmall: string;
    customThumbnailInput: string;
    batchFileInput: string;
    /** Accessible name of the single/batch mode tab list on the upload page */
    modeTabsLabel: string;
    modeSingle: string;
    modeSingleHint: string;
    modeBatch: string;
    modeBatchHint: string;
  };

  /**
   * Batch upload related
   */
  batch: {
    batchUpload: string;
    selectFiles: string;
    selectedFiles: string;
    filesSelected: string;
    dragDropMultiple: string;
    clickToBrowse: string;
    fileLimit: string;
    removeFile: string;
    sharedMetadata: string;
    individualMetadata: string;
    applyToAll: string;
    copyToAll: string;
    resetToShared: string;
    autoNumbering: string;
    enableAutoNumbering: string;
    numberingPattern: string;
    uploadQueue: string;
    queueEmpty: string;
    addVideos: string;
    startUploads: string;
    pauseAll: string;
    resumeAll: string;
    cancelAll: string;
    retryFailed: string;
    overallProgress: string;
    completed: string;
    pending: string;
    uploading: string;
    paused: string;
    cancelled: string;
    eta: string;
    overallEta: string;
    concurrency: string;
    concurrentUploads: string;
    uploadSpeed: string;
    totalProgress: string;
    ofCompleted: string;
    alreadyUploaded: string;
    viewVideo: string;
    clearFinished: string;
    batchSettings: string;
    categoryForAll: string;
    categoryForAllHint: string;
    /** Added after categoryForAllHint only while AI category suggestions are on */
    categoryForAllAiHint: string;
    videoCategory: string;
    categorySaving: string;
    categorySaved: string;
    categorySaveFailed: string;
    errors: {
      tooFewFiles: string;
      emptyFile: string;
      invalidFileType: string;
      fileTooLarge: string;
      initiateFailed: string;
      uploadFailed: string;
      uploadFailedRetry: string;
    };
  };

  /**
   * Analytics related
   */
  analytics: {
    analyticsTitle: string;
    overview: string;
    views: string;
    watchTime: string;
    subscribers: string;
    revenue: string;
    topVideos: string;
    topCountries: string;
    topDevices: string;
    realtimeViews: string;
    last28Days: string;
    last7Days: string;
    today: string;
    demoMode: string;
    demoMessage: string;
    trackPerformance: string;
    demoModeMessage: string;
    /** Analytics dashboard labels */
    dashboard: {
      noData: string;
      signInTitle: string;
      signInMessage: string;
      totalViews: string;
      totalLikes: string;
      totalComments: string;
      totalVideos: string;
      publishedContent: string;
      avgViewsPerVideo: string;
      performanceIndicator: string;
      engagementOverview: string;
      overallEngagementRate: string;
      topPerformingVideo: string;
      topPerformingVideos: string;
      viewsCount: string;
      likesAndComments: string;
      performanceTrends: string;
      viewsOverTime: string;
      engagementMetrics: string;
      likes: string;
      comments: string;
      avgDailyViews: string;
      noMetrics: string;
      changeVsPrevious: string;
      /** #241: watch time and subscriber growth */
      watchTimeHours: string;
      hoursValue: string;
      newSubscribers: string;
      inLastDays: string;
      watchTimeOverTime: string;
      subscribersOverTime: string;
      minutesCount: string;
      subscribersCount: string;
      /** #241: per-video analytics page */
      videoAnalytics: string;
      viewAnalytics: string;
      backToAnalytics: string;
      avgViewDuration: string;
      watchTimeTotal: string;
      published: string;
      videoLoadError: string;
      retry: string;
      exportCsv: string;
      exportCsvHint: string;
      csvDate: string;
      csvShares: string;
      csvWatchTimeHours: string;
      csvVideo: string;
      csvVideoId: string;
      csvPublished: string;
    };
  };

  /**
   * Time related
   */
  time: {
    allTime: string;
    hours: string;
    minutes: string;
  };

  /**
   * Subscriptions related
   */
  subscriptions: {
    subscriptionsTitle: string;
    mySubscriptions: string;
    manage: string;
    notificationSettings: string;
    subscriptionFeed: string;
    noSubscriptions: string;
    loginToSeeVideos: string;
    latestVideos: string;
    lastUpdated: string;
    refresh: string;
    loadingFeed: string;
    /** Title without videos: when the subscriptions are not known, when there are none, when there are some */
    noVideosInFeed: string;
    notSubscribed: string;
    noVideosFromChannels: string;
    channelsHaveNoVideos: string;
    /** The row of subscribed channels; the two with {name} are what a screen reader says */
    yourChannels: string;
    channelsFailed: string;
    channelLiveNow: string;
    channelHasNew: string;
    subscribeToSeeVideos: string;
    discoverChannels: string;
    loadMore: string;
    loadFailed: string;
    showingVideosFrom: string;
    wantMore: string;
    signInToManage: string;
    loadingSubscriptions: string;
    noSubscriptionsHint: string;
    unsubscribe: string;
    unsubscribeFrom: string;
    unsubscribeFailed: string;
    loadListFailed: string;
    tryAgain: string;
    channelsCount: string;
    searchChannels: string;
    filterLabel: string;
    filterAll: string;
    filterNew: string;
    filterLive: string;
    sortLabel: string;
    sortActivity: string;
    sortName: string;
    sortRecent: string;
    sortOldest: string;
    hasNewVideos: string;
    latestVideo: string;
    newVideo: string;
    liveBadge: string;
    noPublicVideos: string;
    markAllSeen: string;
    markSeenFailed: string;
    noneNew: string;
    noneLive: string;
    noneFound: string;
    showAllChannels: string;
    loadMoreChannels: string;
    loadMoreFailed: string;
    menuTitle: string;
    menuAll: string;
    viewLabel: string;
    viewGrid: string;
    viewList: string;
    clearSearch: string;
    unsubscribedFrom: string;
    undoFailed: string;
    newSinceLastVisit: string;
    earlier: string;
  };

  /**
   * Feed related
   */
  feed: {
    feedTitle: string;
    home: string;
    trending: string;
    subscriptions: string;
    history: string;
    watchLater: string;
    likedVideos: string;
  };

  /**
   * Moderation related
   */
  moderation: {
    moderationTitle: string;
    reports: string;
    reviewReport: string;
    approve: string;
    reject: string;
    takeAction: string;
    reportReason: string;
    reportStatus: string;
    reportedBy: string;
    reportDate: string;
    moderationDashboard: string;
    dashboardSubtitle: string;
    totalReports: string;
    pendingReports: string;
    allTime: string;
    needsAttention: string;
    actions24h: string;
    recentActivity: string;
    avgResponseTime: string;
    meanResolution: string;
    filterReports: string;
    priority: string;
    contentType: string;
    recentReports: string;
    reportsPendingAction: string;
    noReportsMatch: string;
    accessDenied: string;
    backToDashboard: string;
    reportDetails: string;
    reviewReportMessage: string;
    reportReasonLabel: string;
    descriptionLabel: string;
    reportedByLabel: string;
    reportDateLabel: string;
    assignedToLabel: string;
    resolutionNotesLabel: string;
    reportedContentLabel: string;
    viewOriginalContent: string;
    chooseAction: string;
    takeModerationAction: string;
    alreadyResolved: string;
    actionType: string;
    selectAction: string;
    approveContent: string;
    removeContent: string;
    hideContent: string;
    warnUser: string;
    restrictUser: string;
    banUser: string;
    dismissReport: string;
    flagForReview: string;
    briefReason: string;
    notesOptional: string;
    additionalNotes: string;
    takingAction: string;
    actionHistory: string;
    viewAllReports: string;
    userManagement: string;
    reason: string;
    description: string;
    assignedTo: string;
    status: {
      pending: string;
      inReview: string;
      resolved: string;
      rejected: string;
      escalated: string;
      allStatuses: string;
      dismissed: string;
    };
    priorityEnum: {
      urgent: string;
      high: string;
      medium: string;
      low: string;
      allPriorities: string;
    };
    contentTypeEnum: {
      video: string;
      comment: string;
      channel: string;
      post: string;
      playlist: string;
      allTypes: string;
    };
    reportReasonEnum: {
      inappropriateContent: string;
      spam: string;
      harassment: string;
      violence: string;
      hateSpeech: string;
      falseInformation: string;
      copyright: string;
      privacyViolation: string;
      other: string;
    };
  };

  /**
   * Authentication related
   */
  auth: {
    login: string;
    logout: string;
    signUp: string;
    forgotPassword: string;
    resetPassword: string;
    emailAddress: string;
    password: string;
    confirmPassword: string;
    rememberMe: string;
    loginSuccess: string;
    logoutSuccess: string;
    loginFailed: string;
    callbackErrorTitle: string;
    callbackErrorMessage: string;
    tryAgain: string;
    backHome: string;
  };

  /**
   * Error messages
   */
  errors: {
    genericError: string;
    networkError: string;
    notFound: string;
    notFoundDescription: string;
    notFoundGoHome: string;
    notFoundGoBack: string;
    notFoundNeedHelp: string;
    notFoundContactUs: string;
    unauthorized: string;
    forbidden: string;
    serverError: string;
    validationError: string;
    uploadError: string;
    sessionExpired: string;
    uploadFailed: string;
    authRequired: string;
    channelRequired: string;
    failedToLoad: string;
    failedToSave: string;
    failedToDelete: string;
    failedToUpdate: string;
    failedToCreate: string;
    failedToSwitch: string;
    failedToProcess: string;
    signOutMaintenance: string;
    invalidFile: string;
    fileTooLarge: string;
    reportReasonRequired: string;
    loginRequired: string;
    /** API code dislikes_disabled (410 on POST /api/videos/{id}/dislikes) */
    dislikesDisabled: string;
  };

  /**
   * Success messages
   */
  success: {
    saved: string;
    deleted: string;
    uploaded: string;
    updated: string;
    created: string;
  };

  /**
   * Validation messages
   */
  validation: {
    required: string;
    invalidEmail: string;
    invalidUrl: string;
    minLength: string;
    maxLength: string;
    passwordMismatch: string;
  };

  /**
   * Comments related
   */
  comments: {
    commentsCount: string;
    addComment: string;
    cancel: string;
    comment: string;
    commenting: string;
    signInToComment: string;
    // Community post comments (#1622)
    title: string;
    addPublicComment: string;
    enterComment: string;
    tooLong: string;
    postFailed: string;
    charsRemaining: string;
    charsOver: string;
    postCommentsOff: string;
    beFirst: string;
    shareThoughts: string;
    signIn: string;
    noComments: string;
    liveUpdates: string;
    live: string;
    offline: string;
    like: string;
    deleteComment: string;
    confirmDelete: string;
    edited: string;
    unknownAuthor: string;
    loadMore: string;
    loading: string;
    loadFailed: string;
    actionFailed: string;
    authorAvatar: string;
    sortBy: string;
    sortTop: string;
    sortNewest: string;
    reply: string;
    replyPlaceholder: string;
    replying: string;
    showReplies: string;
    hideReplies: string;
    loadMoreReplies: string;
    edit: string;
    save: string;
    saving: string;
    editComment: string;
    heldBadge: string;
    heldNotice: string;
    editHeldBadge: string;
    editHeldNotice: string;
    /** To who approves, when the writer changed the text meanwhile */
    textChangedNotice: string;
    approve: string;
    commentsOff: string;
    heldForReviewInfo: string;
    postHeldForReviewInfo: string;
    approvalSettingNote: string;
    approvalQueueNote: string;
    seekTo: string;
    settingsLabel: string;
    settingsHelp: string;
    settingOn: string;
    settingHeld: string;
    settingOff: string;
  };

  /**
   * Community related
   */
  community: {
    /** A scholar's article posted from the CMS (PostType.ARTICLE). */
    article: string;
    readArticle: string;
    articleOpensSite: string;
    articleManagedInCms: string;
    managePosts: string;
    newPost: string;
    searchPosts: string;
    allTypes: string;
    filterByType: string;
    /** Post card comments toggle (screen-reader label before the visible count) */
    commentsButton: string;
    text: string;
    image: string;
    poll: string;
    quiz: string;
    video: string;
    published: string;
    scheduled: string;
    drafts: string;
    noResultsFound: string;
    noPostsYet: string;
    createFirstPost: string;
    community: string;
    // Channel community feed
    noPostsDescription: string;
    /** The post permalink page (/post/{id}): its heading, with {channel} */
    postFrom: string;
    /** Link from a post permalink to the channel's posts, with {channel} */
    allPostsFrom: string;
    /** The time link on a post card, which opens the post's own page */
    openPost: string;
    loadPostsFailed: string;
    retry: string;
    loadMore: string;
    loading: string;
    like: string;
    unlike: string;
    // Polls
    vote: string;
    voting: string;
    voteCountOne: string;
    voteCountMany: string;
    votingEnded: string;
    votingEnds: string;
    signInToVote: string;
    voteFailed: string;
    pollOption: string;
    // Comment moderation (channel owner)
    pinComment: string;
    unpinComment: string;
    pinned: string;
    heartComment: string;
    removeHeart: string;
    heartedByCreator: string;
    /** PostV2 kinds and the Studio composer for articles, cards and links (post-schema.ts) */
    cards: string;
    link: string;
    gif: string;
    postLanguage: string;
    postLanguageHint: string;
    title: string;
    excerpt: string;
    articleBody: string;
    sources: {
      readInTurath: string;
      find: string;
      hint: string;
      topic: string;
      search: string;
      searching: string;
      filters: string;
      genre: string;
      anyGenre: string;
      author: string;
      book: string;
      lookup: string;
      lookupHint: string;
      emptyCatalog: string;
      chooseAuthor: string;
      chooseBook: string;
      fromYear: string;
      toYear: string;
      invalidYears: string;
      noResults: string;
      noBooks: string;
      context: string;
      closeContext: string;
      footnotes: string;
      insert: string;
      tooLong: string;
      unavailable: string;
      minute: string;
      week: string;
      userWeek: string;
      invalidKey: string;
      notConfigured: string;
      hanafi: string;
      maliki: string;
      shafii: string;
      hanbali: string;
      generalFiqh: string;
      fatwas: string;
      principles: string;
      hadith: string;
      hadithCommentary: string;
      tafsir: string;
    };
    articleBodyHint: string;
    cover: string;
    uploadImage: string;
    uploading: string;
    removeImage: string;
    addCard: string;
    cardNumber: string;
    cardImage: string;
    cardAlt: string;
    cardHeading: string;
    cardText: string;
    cardPosition: string;
    positionTop: string;
    positionMiddle: string;
    positionBottom: string;
    moveCardUp: string;
    moveCardDown: string;
    removeCard: string;
    cardsLimit: string;
    linkUrl: string;
    linkTitle: string;
    linkDescription: string;
    linkComment: string;
    linkSiteName: string;
    linkFetch: string;
    linkFetching: string;
    linkFetched: string;
    linkFetchFailed: string;
    errorTitle: string;
    errorBody: string;
    errorCards: string;
    errorAlt: string;
    errorLink: string;
    errorUpload: string;
    /** {name} file name, {size} its size, {limit} the largest allowed (both formatted in the UI language) */
    imageTooLarge: string;
    gifTooLarge: string;
    /** {limit} the largest image allowed */
    imageUploadHint: string;
    errorTooMany: string;
    onWww: string;
    cardCount: string;
    cardOf: string;
    previousCard: string;
    nextCard: string;
    opensOutside: string;
    // Story 29.4: post edit / delete and scheduling
    /** The post card menu (the channel owner): its button label */
    postActions: string;
    viewPost: string;
    editPost: string;
    /** The edit page heading */
    editPostTitle: string;
    deletePost: string;
    /** Delete is a soft delete with an Undo toast, never a confirm (restorable for 30 days) */
    postDeleted: string;
    undo: string;
    undoing: string;
    undoFailed: string;
    dismiss: string;
    deleting: string;
    deleteFailed: string;
    cancel: string;
    saveChanges: string;
    saving: string;
    saved: string;
    saveFailed: string;
    backToPosts: string;
    postNotFound: string;
    pollLocked: string;
    mediaLocked: string;
    /** The composer: publish now or at a set time */
    publishTiming: string;
    publishNowOption: string;
    publishNowHelp: string;
    scheduleOption: string;
    scheduleHelp: string;
    scheduleDateTime: string;
    /** The date field of a post's scheduled time */
    scheduleDate: string;
    /** The time field of a post's scheduled time */
    scheduleTime: string;
    scheduleTimezone: string;
    /** The localized date picker and time zone picker (owner review) */
    pickDate: string;
    pickTime: string;
    previousMonth: string;
    nextMonth: string;
    changeTimezone: string;
    searchTimezone: string;
    timezoneLabel: string;
    allowComments: string;
    /** The post card's menu (#1515) */
    copyLink: string;
    linkCopied: string;
    copyLinkFailed: string;
    reportPost: string;
    scheduleRequired: string;
    scheduleTooSoon: string;
    scheduleTooFar: string;
    scheduleNotAllowed: string;
    /** The composer button when a time is set */
    schedule: string;
    /** A scheduled post (its owner sees it before it goes live), with the date in the viewer's language */
    scheduledFor: string;
    /** A scheduled post: publish it at once */
    publishNow: string;
    publishFailed: string;
    changeTime: string;
  };

  /**
   * Notifications related
   */
  notifications: {
    notificationCenter: string;
    new: string;
    view: string;
    markAsRead: string;
    markAllAsRead: string;
    noNotifications: string;
    viewAll: string;
    testNotification: string;
    demoFeatures: string;
    likeNotification: string;
    commentNotification: string;
    subscriptionNotification: string;
    uploadNotification: string;
    systemNotification: string;
    likeMessage: string;
    commentMessage: string;
    subscriptionMessage: string;
    uploadMessage: string;
    systemMessage: string;
    /** Server-pushed notifications, keyed by NotificationEvent.notificationKey */
    realtime: {
      newCommentTitle: string;
      newCommentMessage: string;
      postCommentHeldTitle: string;
      postCommentHeldMessage: string;
      videoCommentHeldTitle: string;
      videoCommentHeldMessage: string;
      commentEditHeldTitle: string;
      commentEditHeldMessage: string;
      newSubscriberTitle: string;
      newSubscriberMessage: string;
      uploadReadyTitle: string;
      reviewApprovedTitle: string;
      reviewApprovedMessage: string;
      reviewRejectedTitle: string;
      reviewRejectedMessage: string;
      reviewNeededTitle: string;
      reviewNeededMessage: string;
      channelInviteReceivedTitle: string;
      channelInviteReceivedMessage: string;
      channelInviteAcceptedTitle: string;
      channelInviteAcceptedMessage: string;
      channelRoleChangedTitle: string;
      channelRoleChangedMessage: string;
      channelMemberRemovedTitle: string;
      channelMemberRemovedMessage: string;
      channelMemberLeftTitle: string;
      channelMemberLeftMessage: string;
      tierRequestApprovedTitle: string;
      tierRequestApprovedMessage: string;
      tierRequestDeclinedTitle: string;
      tierRequestDeclinedMessage: string;
      tierRequestReceivedTitle: string;
      tierRequestReceivedMessage: string;
      tierChangedTitle: string;
      tierChangedMessage: string;
      channelMovedInTitle: string;
      channelMovedInMessage: string;
      channelMovedOutByTeamTitle: string;
      channelMovedOutByTeamMessage: string;
      channelMovedOutByTeamWithReasonMessage: string;
      channelHandleChangedByTeamTitle: string;
      channelHandleChangedByTeamMessage: string;
      channelDesignResetByTeamTitle: string;
      channelDesignResetByTeamMessage: string;
      channelMoveOfferedTitle: string;
      channelMoveOfferedMessage: string;
      channelMoveAcceptedTitle: string;
      channelMoveAcceptedMessage: string;
      channelMoveDeclinedTitle: string;
      channelMoveDeclinedMessage: string;
      channelMoveCancelledTitle: string;
      channelMoveCancelledMessage: string;
      channelMoveStoppedTitle: string;
      channelMoveStoppedMessage: string;
      collaborationInvitedTitle: string;
      collaborationInvitedMessage: string;
      collaborationAcceptedTitle: string;
      collaborationAcceptedMessage: string;
      collaborationDeclinedTitle: string;
      collaborationDeclinedMessage: string;
      collaborationWithdrawnTitle: string;
      collaborationWithdrawnMessage: string;
      collaborationRemovedTitle: string;
      collaborationRemovedMessage: string;
      collaborationRemovedByTeamTitle: string;
      collaborationRemovedByTeamMessage: string;
      collaborationCancelledByTeamTitle: string;
      collaborationCancelledByTeamMessage: string;
      collaborationFileReplacedTitle: string;
      collaborationFileReplacedMessage: string;
      collaborationAudienceChangedTitle: string;
      collaborationAudienceChangedMessage: string;
      collaborationTakenDownTitle: string;
      collaborationTakenDownMessage: string;
      blurPictureShownTitle: string;
      blurPictureShownMessage: string;
      blurPictureKeptTitle: string;
      blurPictureKeptMessage: string;
      blurPictureBlurredTitle: string;
      blurPictureBlurredMessage: string;
      blurPictureBlurredAskMessage: string;
      blurVideoShownTitle: string;
      blurVideoShownMessage: string;
      blurVideoPartlyTitle: string;
      blurVideoPartlyMessage: string;
      blurVideoKeptTitle: string;
      blurVideoKeptMessage: string;
      blurVideoBlurredTitle: string;
      blurVideoBlurredMessage: string;
      uploadReadyMessage: string;
      uploadFailedTitle: string;
      uploadFailedMessage: string;
      uploadExpiringTitle: string;
      uploadExpiringMessage: string;
      youtubeImportFinishedTitle: string;
      youtubeImportFinishedMessage: string;
      newVideoTitle: string;
      newVideoMessage: string;
      liveStartedTitle: string;
      liveStartedMessage: string;
      liveSoonTitle: string;
      liveSoonMessage: string;
      premiereCancelledTitle: string;
      premiereCancelledMessage: string;
      newPostTitle: string;
      newPostMessage: string;
      commentReplyTitle: string;
      commentReplyMessage: string;
    };
  };

  /**
   * Subtitles/Captions related
   */
  subtitle: {
    title: string;
    subtitles: string;
    subtitlesDescription: string;
    upload: string;
    language: string;
    default: string;
    delete: string;
    settings: string;
    fontSize: string;
    off: string;
    preview: string;
    showingFirst5: string;
    warnings: string;
    moreCues: string;
    noIssues: string;
    uploadSubtitle: string;
    selectLanguage: string;
    otherLanguage: string;
    languageTag: string;
    chooseLanguage: string;
    /** Starts the line above a disabled Upload, before what is still missing */
    beforeUpload: string;
    typeLanguageTag: string;
    chooseSubtitleFile: string;
    chooseAnotherFile: string;
    fileProblems: { type: string; size: string; text: string; cues: string; captions: string };
    selectFile: string;
    subtitleFile: string;
    uploadProgress: string;
    uploading: string;
    uploadSuccess: string;
    longCuesSplit: string;
    uploadError: string;
    uploadFailed: string;
    setAsDefault: string;
    setDefault: string;
    fileSize: string;
    status: string;
    uploadedAt: string;
    actions: string;
    noSubtitles: string;
    noSubtitlesDescription: string;
    uploadFirstSubtitle: string;
    addSubtitle: string;
    validationErrors: string;
    validating: string;
    validationFailed: string;
    completeAllFields: string;
    dragDropOrClick: string;
    supportedFormats: string;
    uploadFileArea: string;
    confirmDelete: string;
    confirmDeleteDescription: string;
    deleteSubtitle: string;
    statusActive: string;
    statusProcessing: string;
    statusFailed: string;
  };

  /**
   * Playlists (playlist page, management, save-to-playlist)
   */
  playlist: {
    playlist: string;
    playlists: string;
    playAll: string;
    queueLabel: string;
    position: string;
    notInPlaylist: string;
    previousVideo: string;
    nextVideo: string;
    loop: string;
    shuffle: string;
    hideQueue: string;
    showQueue: string;
    byOwner: string;
    you: string;
    loadEarlier: string;
    loadLater: string;
    queueLoadError: string;
    retry: string;
    nowPlaying: string;
    playItem: string;
    videosLabel: string;
    videoCount: string;
    emptyPlaylist: string;
    notFound: string;
    notFoundDescription: string;
    publicLabel: string;
    privateLabel: string;
    /** Link-only playlist visibility */
    unlistedLabel: string;
    updatedOn: string;
    removeFromPlaylist: string;
    moveUp: string;
    moveDown: string;
    removeFailed: string;
    reorderFailed: string;
    managePlaylists: string;
    managePlaylistsDescription: string;
    newPlaylist: string;
    createPlaylist: string;
    editPlaylist: string;
    deletePlaylist: string;
    confirmDelete: string;
    nameLabel: string;
    namePlaceholder: string;
    descriptionLabel: string;
    descriptionPlaceholder: string;
    visibilityLabel: string;
    publicDescription: string;
    privateDescription: string;
    unlistedDescription: string;
    /** Personal playlists (no channel): manage page subtitle and the add-videos hint */
    personalPlaylistsDescription: string;
    personalAddVideosHint: string;
    nameRequired: string;
    createFailed: string;
    updateFailed: string;
    deleteFailed: string;
    loadFailed: string;
    noPlaylists: string;
    searchYourPlaylists: string;
    showMorePlaylists: string;
    noMatchingPlaylists: string;
    morePlaylistsFailed: string;
    viewPlaylist: string;
    saveToPlaylist: string;
    saveToPlaylistTitle: string;
    addedTo: string;
    removedFrom: string;
    saveFailed: string;
    createAndAdd: string;
    /** Upload page: pick or create playlists for new uploads */
    upload: {
      label: string;
      hint: string;
      batchLabel: string;
      batchHint: string;
      rowLabel: string;
      sameAsBatch: string;
      customize: string;
      useBatch: string;
      choose: string;
      noneSelected: string;
      selectedCount: string;
      searchLabel: string;
      searchPlaceholder: string;
      noMatches: string;
      remove: string;
      newPlaylist: string;
      descriptionOptional: string;
      create: string;
      creating: string;
      cancel: string;
      created: string;
      locked: string;
      addingTo: string;
      added: string;
      willRetryOne: string;
      willRetry: string;
      notAddedOne: string;
      notAdded: string;
    };
  };

  /** Channel playlist management: editor, video picker, bulk add, order */
  playlistTools: {
    allPlaylists: string;
    details: string;
    coverLabel: string;
    coverHelp: string;
    coverAuto: string;
    coverUse: string;
    coverNoVideos: string;
    detailsSaved: string;
    videosHeading: string;
    countOne: string;
    countOther: string;
    addVideos: string;
    addSelectedOne: string;
    addSelectedOther: string;
    dragHandle: string;
    reorderHint: string;
    dndPickedUp: string;
    dndMoved: string;
    dndDropped: string;
    dndCancelled: string;
    moveUpTitle: string;
    moveDownTitle: string;
    removeTitle: string;
    unavailable: string;
    unavailableHelp: string;
    emptyEditor: string;
    loadItemsFailed: string;
    tryAgain: string;
    orderSaved: string;
    removedOne: string;
    pickerTitle: string;
    pickerHelp: string;
    searchLabel: string;
    formatLabel: string;
    formatAll: string;
    formatVideos: string;
    formatShorts: string;
    selectAllOnPage: string;
    selectedOne: string;
    selectedOther: string;
    clearSelection: string;
    selectedHeading: string;
    unselect: string;
    inPlaylist: string;
    pageLabel: string;
    /** Name of the picker's page navigation (screen readers) */
    pagerLabel: string;
    previousPage: string;
    nextPage: string;
    noMatches: string;
    /** A search that stopped before it had looked through every video */
    noMatchesYet: string;
    noChannelVideos: string;
    loadVideosFailed: string;
    loadingVideos: string;
    shortBadge: string;
    processingBadge: string;
    selectVideo: string;
    newPlaylistHeading: string;
    newPlaylistHelp: string;
    addVideosOptional: string;
    createWithOne: string;
    createWithOther: string;
    creating: string;
    adding: string;
    openPlaylist: string;
    addDoneOne: string;
    addDoneOther: string;
    addNothingNew: string;
    skippedAlready: string;
    skippedUnavailable: string;
    addQueued: string;
    addProgress: string;
    addFinished: string;
    addJobFailed: string;
    addFailed: string;
    addForbidden: string;
    createdPlaylist: string;
    createdAddFailed: string;
    retry: string;
    errorRef: string;
    dialogTitleOne: string;
    dialogTitleOther: string;
    dialogDescription: string;
    yourPlaylists: string;
    noPlaylistsYet: string;
    newPlaylistInline: string;
    addToOne: string;
    addToOther: string;
    chooseAtLeastOne: string;
    done: string;
    addToPlaylist: string;
    /** Video dashboard: a selection from several channels cannot go into one playlist */
    oneChannelOnly: string;
    moreActions: string;
    noVideosChosen: string;
    sortLabel: string;
    sortManual: string;
    sortManualHelp: string;
    sortAuto: string;
    sortAutoHelp: string;
    sortFieldLabel: string;
    sortAdded: string;
    sortPublished: string;
    sortTitle: string;
    sortViews: string;
    sortDuration: string;
    sortDirectionLabel: string;
    dirOldest: string;
    dirNewest: string;
    dirAZ: string;
    dirZA: string;
    dirFewest: string;
    dirMost: string;
    dirShortest: string;
    dirLongest: string;
    autoNoDrag: string;
    sortSaved: string;
    sortFailed: string;
    dialogDescriptionSelected: string;
    searchPlaylists: string;
    chosenPlaylists: string;
    removeChosen: string;
    newWithOne: string;
    newWithOther: string;
    newPlaylistHelpSelected: string;
    videosInOrder: string;
    backToPlaylists: string;
    namesLegend: string;
    nameEnglish: string;
    nameArabic: string;
    namePlaceholderEnglish: string;
    namePlaceholderArabic: string;
    descriptionsLegend: string;
    descriptionEnglish: string;
    descriptionArabic: string;
    nameOneLanguage: string;
  };

  /**
   * Video Sections related
   */
  sections?: {
    // Video Sections
    recentVideos?: string;
    popularVideos?: string;
    trendingVideos?: string;
    recommendedVideos?: string;
    noRecentVideos?: string;
    noPopularVideos?: string;
    noTrendingVideos?: string;
    noRecommendedVideos?: string;
    // Time Periods
    periodDaily?: string;
    periodWeekly?: string;
    periodMonthly?: string;
    periodAll?: string;
    // Strategies
    strategyPopular?: string;
    strategyCategoryBased?: string;
    strategyRandom?: string;
    basedOn?: string;
    // Common
    loadMore?: string;
    collapse?: string;
    expand?: string;
    // /sections page
    pageTitle?: string;
    pageDescription?: string;
  };

  /**
   * Channel management (settings pages, section manager, channel header owner actions)
   */
  channelManage: {
    breadcrumb: string;
    postActions: string;
    sections: {
      title: string;
      description: string;
      publish: string;
      publishing: string;
      sectionsUsed: string;
      /** No sections yet: words, not «٠» (which reads as a dot in Arabic) */
      sectionsNoneUsed: string;
      unpublishedChanges: string;
      empty: string;
      maxReached: string;
      deleteTitle: string;
      deleteConfirm: string;
      delete: string;
      cancel: string;
      created: string;
      updated: string;
      deleted: string;
      published: string;
      loadFailed: string;
      createFailed: string;
      updateFailed: string;
      deleteFailed: string;
      publishFailed: string;
      addSection: string;
      addChannelSection: string;
      configureSection: string;
      editSection: string;
      dragToReorder: string;
      deleteSection: string;
      automaticContent: string;
      videosCount: string;
      playlistsCount: string;
      channelsCount: string;
      typeLabels: Record<string, string>;
      typeDescriptions: Record<string, string>;
      /** Headings that group the section types in the add dialog */
      typeGroups: { videos: string; playlists: string; channels: string; community: string };
      chooseSectionType: string;
      form: {
        sectionTitle: string;
        enterSectionTitle: string;
        charactersCount: string;
        playlistIds: string;
        enterOnePlaylistId: string;
        enterPlaylistIds: string;
        enterExactlyOnePlaylistId: string;
        separatePlaylistIds: string;
        videoIds: string;
        enterVideoIds: string;
        separateVideoIds: string;
        automaticMessage: string;
        createSection: string;
        creating: string;
        saveSection: string;
        saving: string;
        cancel: string;
        titleRequired: string;
        titleInvalidChars: string;
        playlistRequired: string;
        singlePlaylistOnly: string;
        videoRequired: string;
      };
    };
  };

  /**
   * Upload Defaults/Templates related
   */
  uploadDefaults?: {
    title?: string;
    subtitle?: string;
    createTemplate?: string;
    createFirstTemplate?: string;
    noTemplates?: string;
    noTemplatesMessage?: string;
    templateName?: string;
    templateNameEnglish?: string;
    templateNameArabic?: string;
    templateDescription?: string;
    templateDescriptionPlaceholder?: string;
    setAsDefault?: string;
    defaultBadge?: string;
    category?: string;
    selectCategory?: string;
    used?: string;
    times?: string;
    createNewTemplate?: string;
    editTemplate?: string;
    deleteTemplate?: string;
    confirmDelete?: string;
    deleteSuccess?: string;
    deleteFailed?: string;
    setDefaultSuccess?: string;
    setDefaultFailed?: string;
    // Template Editor
    templateInformation?: string;
    templateNameRequired?: string;
    titleRequired?: string;
    videoMetadata?: string;
    titleEnglish?: string;
    titleArabic?: string;
    descriptionEnglish?: string;
    descriptionArabic?: string;
    useVariables?: string;
    useVariablesArabic?: string;
    tags?: string;
    visibility?: string;
    public?: string;
    private?: string;
    unlisted?: string;
    language?: string;
    english?: string;
    arabic?: string;
    saving?: string;
    saveFailed?: string;
    saveError?: string;
    // Template Selector
    uploadTemplate?: string;
    noneManualEntry?: string;
    defaultTemplate?: string;
    templateApplied?: string;
    loadTemplatesFailed?: string;
    loadTemplatesError?: string;
    // Variable Prompts
    enterVariableValues?: string;
    templateRequiresInputs?: string;
    episodeNumber?: string;
    episodeNumberPlaceholder?: string;
    seasonNumber?: string;
    seasonNumberPlaceholder?: string;
    seriesName?: string;
    seriesNamePlaceholder?: string;
    partNumber?: string;
    partNumberPlaceholder?: string;
    surahName?: string;
    surahNamePlaceholder?: string;
    ayahRange?: string;
    ayahRangePlaceholder?: string;
    juzNumber?: string;
    juzNumberPlaceholder?: string;
    // Variable Guide
    variableGuide?: string;
    variables?: string;
    requiresInput?: string;
    example?: string;
    copy?: string;
    copied?: string;
    variableUsageNote?: string;
    // Variable Categories
    categoryDateTime?: string;
    categoryIslamic?: string;
    categoryEpisode?: string;
    categoryQuran?: string;
    categoryChannel?: string;
    categoryVideo?: string;
  };

  /**
   * Scheduling related
   */
  schedule?: {
    title?: string;
    schedulingOptions?: string;
    publishImmediately?: string;
    scheduleLater?: string;
    selectDate?: string;
    selectTime?: string;
    selectDateTime?: string;
    timezone?: string;
    selectTimezone?: string;
    notifyOnPublish?: string;
    schedulePreview?: string;
    willBePublishedOn?: string;
    minimumScheduleTime?: string;
    maximumScheduleTime?: string;
    scheduled?: string;
    cancel?: string;
    publishNow?: string;
    scheduledVideos?: string;
    noScheduledVideos?: string;
    scheduleVideo?: string;
    reschedule?: string;
    cancelSchedule?: string;
    editSchedule?: string;
    scheduledFor?: string;
    myScheduledVideos?: string;
    noScheduledVideosMessage?: string;
    videoWillBePublished?: string;
    atTime?: string;
    inYourTimezone?: string;
    goesLiveIn?: string;
    dateAndTime?: string;
    invalidScheduleTime?: string;
    scheduleConflict?: string;
    scheduleSuccess?: string;
    scheduleFailed?: string;
    scheduleUpdated?: string;
    scheduleCancelled?: string;
    publishingNow?: string;
    publishedSuccessfully?: string;
    statusScheduled?: string;
    statusPublishing?: string;
    statusPublished?: string;
    statusFailed?: string;
    statusCancelled?: string;
    filterByStatus?: string;
    allStatuses?: string;
    sortByDate?: string;
    oldestFirst?: string;
    newestFirst?: string;
    viewVideo?: string;
    editVideo?: string;
    deleteVideo?: string;
    timeRemaining?: string;
    publishesIn?: string;
    publishesSoon?: string;
    days?: string;
    hours?: string;
    minutes?: string;
    seconds?: string;
    createFirstScheduledVideo?: string;
    scheduleAVideo?: string;
    confirmCancelSchedule?: string;
    confirmPublishNow?: string;
    localTime?: string;
    utcTime?: string;
    manageScheduledVideos?: string;
    signInToViewScheduled?: string;
    errorFetchingScheduled?: string;
    clearDate?: string;
    schedulePublication?: string;
    alreadyPublic?: string;
    alreadyPublicHelp?: string;
    dateLabel?: string;
    timeLabel?: string;
    selectDateAndTime?: string;
    mustBeInFuture?: string;
    scheduleVideoAction?: string;
    updateScheduleAction?: string;
    cancelScheduleFailed?: string;
    publishFailed?: string;
    // Calendar View
    views?: {
      list: string;
      calendar: string;
    };
    calendar?: {
      month: string;
      week: string;
      day: string;
      today: string;
      previous: string;
      next: string;
      calendarType: string;
      gregorian: string;
      hijri: string;
      noEvents: string;
      scheduledFor: string;
      loadingEvents?: string;
      errorLoadingEvents?: string;
      unknownError?: string;
      noScheduledVideos?: string;
      noScheduledVideosThisPeriod?: string;
    };
    hijriMonths?: {
      1: string;
      2: string;
      3: string;
      4: string;
      5: string;
      6: string;
      7: string;
      8: string;
      9: string;
      10: string;
      11: string;
      12: string;
    };
  };

  /**
   * Live streaming page related
   */
  live?: {
    liveStreams?: string;
    liveStreamsDescription?: string;
    failedToLoadStreams?: string;
    failedToLoadStreamsDescription?: string;
    tryAgain?: string;
    noLiveStreams?: string;
    noLiveStreamsDescription?: string;
    showingStreamsCount?: string;
  };

  /**
   * Settings page related
   */
  /**
   * Report content dialog
   */
  reportContent: {
    report: string;
    title: string;
    reporting: string;
    whyReporting: string;
    selectReason: string;
    pleaseSpecify: string;
    briefDescription: string;
    additionalDetails: string;
    additionalDetailsPlaceholder: string;
    charactersCount: string;
    reviewNotice: string;
    submit: string;
    submitting: string;
    cancel: string;
    close: string;
    thankYou: string;
    failed: string;
    alreadyReported: string;
    reasons: {
      child_safety: string;
      inappropriate: string;
      spam: string;
      harassment: string;
      copyright: string;
      misinformation: string;
      other: string;
    };
  };

  /**
   * Privacy, consent and data rights (GDPR, Story 1.3)
   */
  privacy: {
    bannerTitle: string;
    bannerDescription: string;
    bannerChoiceHint: string;
    bannerSettingsLink: string;
    acceptAll: string;
    rejectAll: string;
    customize: string;
    savePreferences: string;
    preferencesTitle: string;
    necessaryTitle: string;
    necessaryDescription: string;
    alwaysOn: string;
    analyticsTitle: string;
    analyticsDescription: string;
    experimentsTitle: string;
    experimentsDescription: string;
    performanceTitle: string;
    performanceDescription: string;
    cookieSettings: string;
    settingsTitle: string;
    settingsDescription: string;
    consentSectionTitle: string;
    consentSectionDescription: string;
    consentSaved: string;
    exportTitle: string;
    exportDescription: string;
    exportButton: string;
    exporting: string;
    exportReady: string;
    exportFailed: string;
    deviceDataTitle: string;
    deviceDataDescription: string;
    clearDeviceData: string;
    deviceDataCleared: string;
    deleteTitle: string;
    deleteDescription: string;
    deleteConfirmLabel: string;
    deleteConfirmWord: string;
    deleteButton: string;
    deleting: string;
    deleteDone: string;
    deleteFailed: string;
    accountTitle: string;
    accountDescription: string;
    manageAccount: string;
    retentionTitle: string;
    retentionWatchHistory: string;
    retentionAnalytics: string;
    retentionDevice: string;
    retentionConsent: string;
    signInRequired: string;
  };

  /**
   * Watch history page
   */
  watchHistory: {
    title: string;
    subtitle: string;
    signInRequired: string;
    empty: string;
    emptyDescription: string;
    browseVideos: string;
    clearAll: string;
    clearing: string;
    confirmClear: string;
    remove: string;
    lastWatched: string;
    percentWatched: string;
    completed: string;
    loadMore: string;
    loadFailed: string;
    removeFailed: string;
    clearFailed: string;
    totalCount: string;
    totalCountOne: string;
    pause: string;
    resume: string;
    pausedNotice: string;
    pauseFailed: string;
    /** Resume link over the home Continue watching card: opens the newest unfinished video where it stopped */
    resumeTop: string;
    /** Accessible name of that link, `{title}` is the video */
    resumeTopLabel: string;
    /** History page, Continue watching view: the subtitle and the link back to the whole history */
    continueSubtitle: string;
    allHistory: string;
    /** Continue watching view with nothing left to continue */
    continueEmpty: string;
    today: string;
    yesterday: string;
    searchLabel: string;
    searchSubmit: string;
    searchClear: string;
    searchResultsFor: string;
    searchNoResults: string;
    searchWindow: string;
    manage: string;
    removed: string;
    undo: string;
    removeTitled: string;
  };

  settings?: {
    uploadDefaults?: string;
    uploadDefaultsDesc?: string;
    channelSettings?: string;
    channelSettingsDesc?: string;
    profileSettings?: string;
    profileSettingsDesc?: string;
    settingsDescription?: string;
    signInTitle?: string;
    signInMessage?: string;
    /** Accessible name of the settings breadcrumb trail. */
    breadcrumb?: string;
  };
  /**
   * Settings: links to the sign-in account's own pages (the profile app and the auth server)
   */
  accountLinks: {
    title: string;
    description: string;
    email: string;
    emailDescription: string;
    password: string;
    passwordDescription: string;
    passkeys: string;
    passkeysDescription: string;
    sessions: string;
    sessionsDescription: string;
    connections: string;
    connectionsDescription: string;
    /** Read out after each link's title */
    opensInNewTab: string;
  };
  /**
   * Discovery: videos/channels directories and channel discovery sections
   */
  discovery: {
    allVideos: string;
    allVideosDescription: string;
    allChannels: string;
    allChannelsDescription: string;
    noVideos: string;
    noVideosDescription: string;
    noChannels: string;
    noChannelsDescription: string;
    loadFailed: string;
    subscribersCount: string;
    videosCount: string;
    verified: string;
    upcomingEventsEmpty: string;
    liveEventsEmpty: string;
    completedEventsEmpty: string;
    featuredChannelsEmpty: string;
    subscriptionsEmpty: string;
    channelsTabEmpty: string;
  };
  /**
   * Explore page (Epic 29, Story 29.7)
   */
  studio: import('./i18n-studio').StudioTranslations;
  /** Live watch page (web /[locale]/live/[id]) */
  liveWatch: import('./i18n-live').LiveWatchTranslations;
  explore: {
    title: string;
    subtitle: string;
    trending: string;
    popularFallback: string;
    contentLanguage: string;
    allLanguages: string;
    english: string;
    arabic: string;
    categories: string;
    categoryVideos: string;
    liveNow: string;
    noLive: string;
    /** In the space of a row of live cards that has just gone */
    liveOver: string;
    watching: string;
    viewAll: string;
    newChannels: string;
    noNewChannels: string;
    noTrending: string;
    sectionFailed: string;
    retry: string;
    seasonalUntil: string;
    browseCategory: string;
  };
  /**
   * Accessibility: skip links, landmark labels and accessible names for
   * icon-only controls (Epic 1 - WCAG 2.1 AA)
   */
  a11y: {
    skipLinks: string;
    skipToMainContent: string;
    skipToVideoPlayer: string;
    skipToComments: string;
    openNavigationMenu: string;
    closeNavigationMenu: string;
    goToHomePage: string;
    videoPlayerFor: string;
    channelAvatar: string;
    videoStats: string;
    commentsCount: string;
    likeVideo: string;
    unlikeVideo: string;
    signInToReact: string;
    moreVideoActions: string;
    watchingNow: string;
  };

  /**
   * In-app confirmation dialogs (destructive actions, leaving with unsaved work)
   */
  confirmDialog: {
    /** Label of the type-to-confirm field; {value} is the text to type */
    typeToConfirm: string;
    /** Word typed to confirm a bulk delete */
    deleteWord: string;
    leaveTitle: string;
    stay: string;
    leave: string;
    unsavedLeaveBody: string;
    uploadLeaveBody: string;
    deleteVideoTitle: string;
    deleteVideosTitle: string;
    clearHistoryTitle: string;
    deleteCommentTitle: string;
    deleteCommentBody: string;
    deleteTemplateTitle: string;
    deleteTemplateFailed: string;
    setDefaultTemplateFailed: string;
    cancelScheduleTitle: string;
    publishNowTitle: string;
    deletePlaylistTitle: string;
    removeAccountTitle: string;
    deleteFailed: string;
    remove: string;
    removeImageTitle: string;
    removeImageBody: string;
    unsubscribe: string;
    unsubscribeTitle: string;
    unsubscribeBody: string;
    removeFromPlaylistTitle: string;
    /** {title}: the video's title */
    removeFromPlaylistBody: string;
    clearDeviceTitle: string;
    clearDeviceBody: string;
    clear: string;
    deleteNotificationTitle: string;
    deleteNotificationBody: string;
  };
  listen?: {
    listenMode: string;
    watchVideo: string;
    audioOnly: string;
    playing: string;
    paused: string;
    play: string;
    pause: string;
    back15: string;
    forward30: string;
    speed: string;
    sleepTimer: string;
    sleepOff: string;
    sleepMinutes: string;
    sleepEndOfEpisode: string;
    queue: string;
    queueEmpty: string;
    addToQueue: string;
    clearQueue: string;
    removeFromQueue: string;
    closeMiniPlayer: string;
    openWatchPage: string;
    loadingAudio: string;
    audioUnavailable: string;
  };

  /** In-place editing on settings pages */
  inlineEdit: {
    editMode: string;
    editModeHelp: string;
    editField: string;
    done: string;
    cancel: string;
    edited: string;
    unsavedOne: string;
    unsavedMany: string;
    saveChanges: string;
    saving: string;
    discard: string;
    saved: string;
    saveFailed: string;
    fixErrors: string;
    leaveWarning: string;
    changeBanner: string;
    removeBanner: string;
    addBanner: string;
    changeChannelPicture: string;
    changePicture: string;
    removePicture: string;
    changeProfilePhoto: string;
    changeCover: string;
    uploading: string;
    imageUpdated: string;
    imageFailed: string;
    required: string;
    editingLanguage: string;
    addDescription: string;
    addBio: string;
    addLocation: string;
    addContactEmail: string;
    noLinks: string;
    viewChannel: string;
    viewProfile: string;
    keyboardHint: string;
    keyboardHintMultiline: string;
    characterCount: string;
    settingsSections: string;
    account: string;
    profile: string;
    channel: string;
    uploadDefaults: string;
    privacy: string;
    notifications: string;
    aboutHeading: string;
    aboutHelp: string;
    preferences: string;
    preferencesHelp: string;
    displayName: string;
    firstName: string;
    lastName: string;
    bio: string;
    removeLinkNamed: string;
  };
}

/**
 * Result type for useI18n hook
 */
export interface UseI18nResult {
  /** Complete translation object for current language */
  t: AppTranslations;
  /** Current language code */
  lang: SupportedLanguage;
  /** Whether current language is RTL */
  isRTL: boolean;
  /** Text direction ('ltr' or 'rtl') */
  dir: 'ltr' | 'rtl';
}
