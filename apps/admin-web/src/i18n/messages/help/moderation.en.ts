/**
 * Card and sign help for Moderation (reports, AI moderation, videos in review, CSAM cases), English.
 * One entry per id in lib/help/ids.ts (`moderation.*`); moderation.ar.ts has the same keys.
 */
const moderation = {
  area: {
    title: 'Moderation',
    intro: 'Reports people send, what AI moderation found, the uploads held for a person to review and the child safety (CSAM) cases: what each card shows and what its tags mean.',
  },
  items: {
    'child-safety-banner': {
      label: 'Open child safety reports',
      tip: 'Some open reports say a child is at risk. They are first in the list; handle them before anything else.',
      body: 'This red banner sits over the queue while any child safety report is still open, and says how many. Those reports are listed first. “Show only these” filters the queue to them. The banner goes once every one of them is resolved or dismissed.',
    },
    'child-safety-badge': {
      label: 'Child safety reason',
      tip: 'The report says a child is at risk. Red while the report is open; grey once it is closed.',
      body: 'A report whose reason is child safety carries this tag in the queue. Red: the report is still open, so it needs a person now. Grey: it has been resolved or dismissed. A super admin can open a CSAM case from the report page.',
    },
    'report-status': {
      label: 'Report status',
      tip: 'Pending: nobody has looked yet. Reviewing: a moderator is on it. Resolved: action was taken. Dismissed: no action was needed.',
      body: 'Every report is in one of four states. Pending: new, nobody has started on it. Reviewing: a moderator pressed “Start review”, so others can see it is being looked into. Resolved: a moderator took an action (a warning, hiding, banning or deleting). Dismissed: a moderator decided no action was needed. Resolved and dismissed reports are closed.',
    },
    'report-details': {
      label: 'Report details',
      tip: 'Who reported what, when and why, and the reported item as it is now.',
      body: 'The report’s id, the kind of item and its id, the reason and the reporter’s note, who sent it (or that they were not signed in), when, and the item itself: its owner, its channel and whether it is still there. A report keeps a copy of what it reported, so you can still read it after the item is deleted. For an ad: the card and the link of the version that was reported, in which language and where it was seen, and whether another version shows now.',
    },
    'child-safety': {
      label: 'Child safety',
      tip: 'What to do with a child safety report. Do not download or copy the item; a super admin opens a case.',
      body: 'Shown on a child safety report while it is open. If the item shows the sexual abuse of a child, a super admin opens a CSAM case from here: the item is taken down everywhere, the uploader is frozen and the evidence is kept. Other admins tell a super admin at once. When the report kept a record of the item, super admins can download it here.',
    },
    'report-review': {
      label: 'Review',
      tip: 'Start the review when you look into a report, so other moderators can see someone is on it.',
      body: 'Starting the review moves the report to Reviewing; putting it back makes it Pending again. Closing the report ends the review. While a report about a channel is under review, the owner cannot hand the channel over to someone else.',
    },
    'report-actions': {
      label: 'Take action',
      tip: 'Choose what happens to the reported item, add a note if you like, then confirm. The report closes.',
      body: 'Each action says what it does: a warning keeps the item visible, removing hides it, banning hides everything of the owner, deleting removes it for good, and dismissing closes the report with no action. Actions that do not fit the item, or that your role does not allow, are greyed out with the reason. The note is kept with the report. For an ad, the two actions are stopping it and refusing its sponsor; both also close the other open reports about what they stop. Whoever wrote or approved the ad cannot dismiss its reports.',
    },
    'report-restore': {
      label: 'Hidden comment',
      tip: 'Moderation hid this comment. If that was a mistake, show it again here.',
      body: 'Shown when a person or the AI hid the reported comment, on a video or on a post. Showing it again puts it back in its place, and records who did it. A comment its channel had not approved yet goes back to waiting for the channel. The report stays closed as it was decided. A deleted comment cannot be shown again from here.',
    },
    'report-closed': {
      label: 'Report closed',
      tip: 'This report is resolved or dismissed. Nothing more needs doing here.',
      body: 'Shown instead of the actions once a report is closed. The details card says what was done, by whom and when.',
    },
    'ai-usage': {
      label: 'The text checks',
      tip: 'Whether the AI checks what people write, whether it acts or only records, and how much it checked lately.',
      body: 'AI moderation reads text only: comments, live chat, posts, and the titles and descriptions of videos. The first line says whether it is on, whether it only records what it finds, and what it may hide by itself. The picture and sound of a video are a separate check, Videos in review, with its own switch. The small line at the end says how much of the day’s limit for checks is used. At the limit, the rest of the day’s items are not checked and are listed as such; nothing is deleted.',
    },
    'ai-neurons': {
      label: 'Today’s limit for checks',
      tip: 'How much of today’s limit the checks have used. When it is full, the remaining items today are not checked.',
      body: 'The limit is set in the AI moderation settings and starts again every day at midnight UTC. Items that were not checked because of it are under Everything checked.',
    },
    'ai-signal': {
      label: 'What the check found',
      tip: 'Why this was marked, what happened to it, what was written, by whom and where.',
      body: 'The first line is the reason, and the second what happened: left up, hidden, shown again, passed or not checked. Below are the text as it is now, an English machine translation when there is one (kept for a limited time), the author, the place and how sure the AI was. “Only recording” means nothing was done to it. The scores, the models and the ids are under Technical details.',
    },
    'ai-audit': {
      label: 'What was done',
      tip: 'Everything done with this item, by the AI and by people, oldest first.',
      body: 'Each step: the check, what people said, hiding and showing again, with who did it and when.',
    },
    'ai-review': {
      label: 'What you can do',
      tip: 'Say whether the AI was right, and hide the text or show it again if needed. Hiding can always be undone.',
      body: 'Press “Right” or “Wrong”. Your answer is saved with your note and takes the item off Needs you. You can change it or take it back later. In the list you can select several rows and answer them at once; what is about a child’s safety, and what the AI hid, needs its own answer. It does not hide anything by itself. It counts in How often the AI is right and in the suggested limits, on the settings page. After “Wrong”, the same text of the same item is not flagged again for that reason; changed text is checked afresh, and so is anything about child safety or under a report. If the AI hid the item, “Wrong” lets you show it again in the same step. On a text that passed you can say that the AI missed something. Hiding keeps the text stored, so it can be shown again, also when the AI hid it by itself. Only comments and live chat messages can be hidden here.',
    },
    'ai-caps': {
      label: 'AI moderation switches and budget',
      tip: 'Turn the checks on or off, add the platform categories, and set the daily limit and live chat’s share of it.',
      body: 'Off stops the checks from the next message on; content stays as it is. The platform categories classifier decides whether categories such as spam and charity scams count in titles, comments, posts and chat; the questions about a child’s safety are asked either way. The daily budget caps neurons per day. Live chat’s share caps how much of it live chat checks may use; {#0} turns those checks off.',
    },
    'ai-policies': {
      label: 'Categories',
      tip: 'For each category: whether it is on, the limit from which a score counts, and what happens then.',
      body: 'The categories are in three groups: Safety (the Llama Guard categories S1 to S14), Community (hate, extremism, harassment, health misinformation and other platform categories) and Spam and scams. Each group’s header sums it up: how many categories are on, their mode and their action; open a group to change its categories one by one, or set the mode, action or on/off for the whole group at once. Each category has a mode, a limit from {#0} to {#1} and an action. A higher limit flags less. Only record notes what would have happened; Act does it. Only spam and charity scams can be hidden automatically: the AI never deletes, and every other category goes to a person for review, or is only recorded when its action is None. Spam in a very short text without a link, a phone number or an @handle is flagged, not hidden. A charity scam is hidden only when its author is not a member of the channel and is new or has no approved comments yet. Hidden items stay stored and can be shown again from the AI moderation page. Let a category only record before you let it act.',
    },
    'ai-feedback': {
      label: 'How often the AI is right',
      tip: 'What people answered about the texts the AI flagged, per category and language, and limits those answers suggest.',
      body: 'Each “Right” or “Wrong” is counted for the category that flagged the text. This shows false alarms; what the AI missed is known only where someone marked a passed text. From {#20} answers on, a higher limit is suggested if it would have avoided false alarms without losing a flag that someone confirmed. Apply puts it into the form below; nothing changes until you save. Child safety never gets a suggestion, and the categories S1 to S14 have no scores in between, so a limit changes nothing for them.',
    },
    'ai-policy-changed': {
      label: 'Changed',
      tip: 'This category has a value that differs from its default. Reset puts the default back.',
      body: 'A category marked Changed has an on/off, mode, limit or action that is not the seed default. The default is shown under the changed value; Reset brings all of them back (save to keep it).',
    },
    'ai-category-code': {
      label: 'Safety category code',
      tip: 'The code of this category in the safety model (Llama Guard), as it appears in settings and logs.',
      body: 'S1 to S14 are the general safety categories of the Llama Guard model. The code is the same in English and Arabic, so a log line and this page can be matched.',
    },
    'ai-auto-hidden': {
      label: 'Hidden by the AI',
      tip: 'The AI hid this by itself as spam or a charity scam. It can be shown again.',
      body: 'When a category is set to act, spam and charity scams above their threshold are hidden on video comments and live chat messages, the same way a reviewer hides them. The item stays stored and waits for a person; showing it again records who did it.',
    },
    'review-queue': {
      label: 'Videos in review',
      tip: 'What the check of picture and sound held for a person, what passed by itself, and what was decided.',
      body: 'The tabs split the list: what needs you, what is being checked now, what passed automatically, what a person decided, and what was only recorded while the check holds nothing. Each row says why, how it stands and when. A column’s name sorts the whole list by it; on a phone, use Sort by.\n\nSelect rows to answer all their flags at once with “All flags right” or “All flags wrong”. Only flags without an answer get one, nothing changes on the videos, and you can undo it. Approving and rejecting is done on each video’s own page.',
    },
    'review-state': {
      label: 'The check of picture and sound',
      tip: 'Whether new videos are checked, what the check did today and what that cost.',
      body: 'This check looks at the picture, listens to the speech and reads the text of each new video. Titles and descriptions are also checked by AI moderation, a separate check with its own switch. “Today” is the day in UTC that the checks’ limit goes by; the line says when it starts again in your own time. The cost is what the automatic checks used today, failed ones included.',
    },
    'review-automatic': {
      label: 'Automatic',
      tip: 'The check let this through by itself. No person looked at it.',
      body: 'The video was published without waiting for a person. It can still be opened and rejected here.',
    },
    'review-escalated': {
      label: 'Escalated',
      tip: 'A reviewer passed this to a senior reviewer, or the check was sure enough to escalate it.',
      body: 'Escalated items wait for a senior reviewer. Red so they stand out in the queue.',
    },
    'review-appeal': {
      label: 'Appeal',
      tip: 'The creator appealed an earlier rejection. Their message is on the review page.',
      body: 'An appeal brings a rejected upload back for a second look. The creator’s message is shown under “Why it was held”.',
    },
    'review-nsfw': {
      label: 'NSFW',
      tip: 'The check found possible nudity or sexual content. The player and frames are blurred until you choose to show them.',
      body: 'NSFW items are always held for a person. On the review page the video and its frames are blurred; “Show” reveals them for you only, and “Blur again” hides them.',
    },
    'review-partial': {
      label: 'Partial check',
      tip: 'The automated check could not run on all of the upload, so a person was asked to look.',
      body: 'Part of the check failed or did not run, for example when the day’s limit for checks was reached. The findings shown are only from the parts that were checked.',
    },
    'review-not-here': {
      label: 'Review is off here',
      tip: 'Review never runs on QA or stage. The settings below are the ones production uses.',
      body: 'Uploads are not held for review in this environment, so the queue stays empty. You can still read and change the settings; they apply in production.',
    },
    'review-settings': {
      label: 'Review settings',
      tip: 'How uploads are checked and held: the mode, the creators’ wait, the daily AI budget, how long media is kept and the thresholds.',
      body: 'Mode: off, only record (nothing is held), hold NSFW only, or full review. The creator ETA is the wait shown to creators. The daily AI budget stops the check for the day when reached. Review media is deleted after the set number of days. The words of answered flags are examples the check learns from, here and in AI moderation, and are kept as long as the item is on the site, or for the number of days you set. The thresholds ({#0} to {#1}) decide what is approved automatically, what counts as NSFW and what is escalated. Only admins change them.',
    },
    'review-accuracy': {
      label: 'How often the check is right',
      tip: 'What people answered about the flags on videos, per category, and limits those answers suggest.',
      body: 'Each “Right” or “Wrong” counts for the category of the flag, for the current version of the check only. A higher limit is suggested only if it avoids wrong flags, loses no flag that someone confirmed, and still flags every clear violation that the check finds in the test set. “Use this limit” counts for new checks from then on; you can undo it or take it back. Child safety never gets a higher limit. Answers given for several at once count less: a “Wrong” among them never leads to a suggestion.',
    },
    'review-ready': {
      label: 'Ready to hold videos',
      tip: 'What has to be true before the check should hold videos, and how far it is.',
      body: 'It looks at the videos the current version checked: how many there were, how many would have been held wrongly, what it missed in passed videos, and how often it ended without an answer. The picture check must also have been measured on photographs. A held video is settled when one flag that holds it is right, or when all of them are wrong. An admin can still turn holding on earlier, after a question. A new version starts the count again.',
    },
    'review-alerts': {
      label: 'Review alerts',
      tip: 'Get an in-app and push notice the moment a video is held for review.',
      body: 'Alerts are yours alone: turning them on or off does not change anyone else’s. Who else is alerted, and when, is set on the Review alerts page.',
    },
    'review-player': {
      label: 'Video',
      tip: 'The held upload. Flag markers on the timeline jump to what the check found; N goes to the next flag.',
      body: 'Plays the upload at the speed you choose. An NSFW item is blurred until you show it. For an extra audio track you get the track’s player instead. The tags under the title say when it is an audio track or a live stream recording.',
    },
    'review-post': {
      label: 'Post',
      tip: 'Every picture of the post and its text, as they will be when you approve it.',
      body: 'One decision is for the whole post: one picture that breaks the rules is enough to reject it. What the check found in a picture is named under it and opens under “What the check found”. A picture that moves always waits for a person; the same file is not asked about again once it was approved. Sensitive pictures are blurred until you press “Show”, and that is recorded.',
    },
    'review-post-edit': {
      label: 'Edited version',
      tip: 'The post is already public. This is its edited version, which nobody else sees until you approve it.',
      body: 'Approving puts the edit on the post. Rejecting drops the edit and the post stays as it was; the creator is told either way.',
    },
    'review-audio-track': {
      label: 'Audio track',
      tip: 'An extra audio track of a video. Viewers can pick it only once it is approved; rejecting it keeps the video.',
      body: 'Dubs, commentary and audio descriptions are reviewed on their own. Rejecting a track removes only that track; the video and its other tracks stay.',
    },
    'review-live-recording': {
      label: 'Live stream recording',
      tip: 'Checked after the stream ended. It stays public unless you reject it or the check pulled it back.',
      body: 'Live stream recordings are checked after the stream ends, while they are already public. Rejecting one hides it.',
    },
    'review-flags': {
      label: 'What the check found',
      tip: 'Everything the check found, with the picture or the words, the time, and how sure it was. Say for each one whether it is right.',
      body: 'Each one shows what it is about: the picture that was checked, or the words that were said, with the part they are about marked. “Made on an earlier text” means the title, description or tags were changed since. Play starts a few seconds before. The line at the top says how many pictures of the video were checked; blank ones, all one colour, are skipped. For an older check only the start of a longer passage was kept, and its time is the whole passage. Sensitive pictures are blurred until you press “Show”.\n\nPress “Right” or “Wrong” to correct the check. You can change an answer or take it back at any time, also after a decision, and nothing changes on the video. “All wrong” answers everything that has no answer yet. Use “Something was missed” for what the check did not find.',
    },
    'review-decisions': {
      label: 'Decisions',
      tip: 'Every decision on this item, newest first: what was decided, by whom, when and why.',
      body: 'It lists what people decided and when the automatic check let it through, with the reason and the note to the creator. Open an earlier review to see what was found then. A decision that was undone is not listed.',
    },
    'review-not-started': {
      label: 'Checks that did not start',
      tip: 'The checks you just asked for that were not started, each with the reason. Nothing changed on them.',
      body: 'A check is not started again while the last one is still going, once a person has decided, while someone is working on it, or when a newer review has replaced it. Open one to see where it stands. The list is gone when you leave the page.',
    },
    'review-metadata': {
      label: 'Title and description',
      tip: 'The title and description the creator gave, as the check read them.',
      body: 'Titles and descriptions are checked as well as the video. Findings in them are listed under “What the check found”.',
    },
    'review-reasons': {
      label: 'Why it was held',
      tip: 'What the check found, what held it first. Press one to see it with its picture or words.',
      body: 'Each line names what was found, where (frame, thumbnail, transcript, title and description) and when, and opens it under “What the check found”. The one in bold is what held it. With no findings, it was held because the check could not run fully. For an appeal, the creator’s message is here too.',
    },
    'review-decision': {
      label: 'Decision',
      tip: 'Approve, or reject with a reason; the creator is told. You can undo a decision for {#10} minutes.',
      body: 'Approving publishes the upload. Rejecting needs a reason and can carry a note to the creator. Escalating hands it to a senior reviewer. Assign to me keeps other reviewers from deciding it while you have it open; it is free again a few minutes after you leave. For {#10} minutes after deciding you can undo it.\n\nAfter a decision this shows who decided, when, the reason and the note. For a check that only recorded, it says what the check would have done: nothing was held, so there is nothing to decide.',
    },
    'kids-list': {
      label: 'Kids check',
      tip: 'The videos for kids, with what the check or a person found, why, and when.',
      body: 'A video is for kids when its category is for kids, or when it is marked made for kids. Each one is checked when it is published and when its title, description, tags, thumbnail, captions, audio tracks, age restriction or the video itself (an edit in Studio) change. The kids categories show it only while it is suitable. Needs a decision holds what the check found not suitable, could not be sure about, or could not check.',
    },
    'kids-state': {
      label: 'State',
      tip: 'Green: suitable. Red: not suitable, or the check failed. Amber: a person must decide. Waiting: nothing to do yet.',
      body: 'Suitable (green): kids categories show it. Not suitable (red): they do not; the video itself stays as it was. A person must decide (amber): the check was not sure, for example because nothing is said in it, or it gave no answer that could be read. Check failed (red): the check could not run after several tries; it is on the Errors page too. Waiting: in the queue, being checked, or waiting for the next day’s AI budget. Waiting for its transcript: what is said is being written down first; the caption job is linked on the video’s page. It goes on by itself, also when the caption budget made it wait.',
    },
    'kids-restricted': {
      label: 'Child safety',
      tip: 'The check found something that may be child abuse material. It was sent to child safety reports.',
      body: 'Its picture is not shown here. Only people who handle escalated reviews see its details and decide, and an edit or a new check does not change that. The report is in the usual child safety queue, and is handled there.',
    },
    'kids-video': {
      label: 'The video',
      tip: 'The video with its title, description and tags, as people see it.',
      body: 'Watch enough of it to decide. A time under “What the check found” starts the video there.',
    },
    'kids-reasons': {
      label: 'What the check found',
      tip: 'Each reason, with the words or the time it is about, and what the check was able to read.',
      body: 'Possibly means the check saw a sign of it; clearly means it was plain. Words in quotes are really in the video’s text. When we have no transcript of our own, the check has one made first, for itself only: it is never published, the creator does not see it, and their caption minutes are not used. The channel’s own captions are read too, but they are not enough, because they may not match what is said. A person must still decide when the check gave no answer that could be read, when nothing is said or there is only music, when speech was heard in only part of the video, when the transcript could not be made or transcription is off, when an added audio track was not read in full, when the length is not known, or when there are too few readable pictures from inside the video. An age-restricted video is never suitable for kids.',
    },
    'kids-decision': {
      label: 'Decision',
      tip: 'Confirm it is suitable or not, move it to another category, remove the mark, or check it again.',
      body: 'None of these removes or hides the video itself. A decision stands until the title, description, tags, thumbnail, captions, audio tracks or age restriction change; then the video is checked again. After a person found it not suitable, only a person can find a new version suitable. Nobody can find an age-restricted video suitable until the restriction is taken off. Moving it to a category that is not for kids, or removing the mark, ends the check.',
    },
    'kids-log': {
      label: 'This attempt',
      tip: 'What happened in the current attempt only, step by step.',
      body: 'A new check clears the steps of the one before. A failed step shows the error, which you can copy. While the check waits for a transcript, the step links to the caption job that makes it.',
    },
    'kids-history': {
      label: 'Who did what',
      tip: 'The decisions and changes people made on this video for the kids check, newest first.',
      body: 'Every action on this page is recorded with who did it and when.',
    },
    'kids-settings': {
      label: 'Kids check settings',
      tip: 'Whether videos for kids are checked, and how much AI the check may use in a day.',
      body: 'With the check off, or the day’s budget used, videos wait and stay out of the kids categories; they are never passed. Turning it on or raising the budget sends the waiting ones again. Transcripts for the check are made a few at a time, after the caption jobs people started, and are paid from the caption budget. When that is used they wait, and go on by themselves.',
    },
    'women-month': {
      label: 'The check',
      tip: 'How much was checked, and how much of the month’s limit is used.',
      body: 'Waiting, Checked and Blurred count pictures and videos together. The hours are hours of video. Checking has a monthly limit in dollars. When it is reached, videos wait for the next month and play as they are; pictures are still checked for a while longer.',
    },
    'women-list': {
      label: 'Women blurred',
      tip: 'Pictures and videos that the check blurred, could not check or has not reached, and what people say is wrong.',
      body: 'Needs you holds what people said is wrong, the longest waiting first. Nothing changes by itself after a report. Could not be checked holds what was given up, with the reason; these stay as they are. The small picture is what everyone sees, so it is blurred where theirs is.',
    },
    'women-case': {
      label: 'The picture or video',
      tip: 'What people said, and what everyone sees now.',
      body: 'The clear picture or video is covered until you ask for it, and it is recorded that you looked. If it is yours, your channel’s, or you reported it, somebody else on the team decides.',
    },
    'women-decision': {
      label: 'Your decision',
      tip: 'What everyone sees from now on. You can undo it for ten minutes.',
      body: 'A picture changes at once. For a video a new blurred version is made first, and until it is ready viewers see what they see now. An owner who asked is told once the time for an undo is over. Blur always wins: a person is blurred wherever two decisions disagree.',
    },
    'csam-intake': {
      label: 'Paste a Cloudflare CSAM alert',
      tip: 'Paste the alert email or the matched URLs. Each URL on our sites opens a case and takes the item down.',
      body: 'Cloudflare emails an alert when it matches child sexual abuse material on our sites. Paste it here: every URL of ours opens a case. When the URL names an item, it is taken down everywhere at once and its uploader is frozen. You are asked to sign in again first. URLs that are not ours are refused with the reason.',
    },
    'csam-cases': {
      label: 'Cases',
      tip: 'Every CSAM case, the ones that need a person first, with its status and how long its evidence is kept.',
      body: 'Cases that need a person (not matched, takedown failed) come first, then those waiting for the CyberTipline report, then reported and closed ones; newest first within each. Each shows the matched URL, its status, the kind of item, when it was detected and until when its evidence is kept. Cases that still need the report say so in red.',
    },
    'csam-status': {
      label: 'Case status',
      tip: 'Red needs a person now, amber is in progress, green is reported, grey is closed.',
      body: 'Not matched to an item (red): map the URL on the case page. Takedown failed (red): retry it. Taking down (amber): the takedown is running. Taken down: report it (amber): file the CyberTipline report. Reported to NCMEC (green). Closed (grey).',
    },
    'csam-hold': {
      label: 'Legal hold',
      tip: 'The evidence is kept past its retention period, for example for a law enforcement request.',
      body: 'A legal hold never expires on its own. A super admin lifts it on the case page.',
    },
    'csam-settings': {
      label: 'Settings',
      tip: 'How long evidence is kept after the report, and the secret Cloudflare uses to send alerts by webhook.',
      body: 'Evidence is kept for the set number of days after the CyberTipline report; federal law requires at least one year. Cloudflare can send alerts to a webhook as well as by email: generate a secret and add it to Cloudflare. A new secret is shown once, and the old one stops working at once.',
    },
    'csam-settings-log': {
      label: 'Settings history',
      tip: 'Every change to the CSAM settings, with who made it and when.',
      body: 'Retention changes and webhook secrets generated, newest first. The secret itself is never shown here.',
    },
    'csam-takedown': {
      label: 'Takedown',
      tip: 'What was taken down, whose it was, whether they are frozen, and until when the evidence is kept.',
      body: 'The item and its uploader, the freeze of the uploader’s account, the takedown job’s progress and errors, the CyberTipline report number once recorded and the evidence retention. A failed step can be retried; steps already done are skipped.',
    },
    'csam-evidence': {
      label: 'Preserved evidence',
      tip: 'Encrypted copies kept for the report and law enforcement. Downloads need a fresh sign-in and are logged.',
      body: 'Files download only and never open in the browser. Evidence is deleted at the end of its retention period unless a legal hold is on.',
    },
    'csam-checklist': {
      label: 'Report to the NCMEC CyberTipline',
      tip: 'US law requires a report as soon as reasonably possible. Follow the steps; the fields are filled in from the record.',
      body: 'The steps to file the CyberTipline report, the report fields taken from the record kept at the takedown, and the files to attach. The card has a red border until the report is recorded. After that the fields stay for follow-up questions.',
    },
    'csam-reported': {
      label: 'Reported',
      tip: 'Record the CyberTipline report number here once you submit it. The report date starts the evidence retention period.',
      body: 'The date is fixed once recorded; only a mistyped report number can be corrected.',
    },
    'csam-legal-hold': {
      label: 'Legal hold',
      tip: 'Keep the evidence past its retention period, for example on a preservation request. It never expires on its own.',
      body: 'A hold needs a reason, for example the preservation request number. Putting a case on hold and lifting it are both kept in the access log.',
    },
    'csam-map': {
      label: 'Match this URL to an item',
      tip: 'The URL did not name one of our items. Choose the item it shows: it is taken down at once and its uploader frozen.',
      body: 'Your choice is kept in the access log. Choose carefully: the takedown starts as soon as you confirm.',
    },
    'csam-access-log': {
      label: 'Access log',
      tip: 'Every view, download and change of this case, kept permanently.',
      body: 'Who opened the case, downloaded evidence or changed anything, and when. The log is never deleted.',
    },
  },
};

export default moderation;
