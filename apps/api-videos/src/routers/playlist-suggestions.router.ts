import { fromHono } from 'chanfana';
import { Hono } from 'hono';
import {
  PlaylistSuggestionAccept, PlaylistSuggestionDetail, PlaylistSuggestionDismiss, PlaylistSuggestionJob,
  PlaylistSuggestionRestore, PlaylistSuggestionScan, PlaylistSuggestionsList, SuggestedVideosList,
} from '../endpoints/playlistSuggest/suggestions';

/** Suggested playlists and suggested videos in Studio (wiki AUN-PLAYLIST-SUGGEST). */
const app = new Hono();
const playlistSuggestionsRouter = fromHono(app);

playlistSuggestionsRouter.get('/', PlaylistSuggestionsList);
playlistSuggestionsRouter.get('/videos', SuggestedVideosList);
playlistSuggestionsRouter.post('/scans', PlaylistSuggestionScan);
playlistSuggestionsRouter.get('/jobs/:jobId', PlaylistSuggestionJob);
playlistSuggestionsRouter.get('/:id', PlaylistSuggestionDetail);
playlistSuggestionsRouter.post('/:id/dismiss', PlaylistSuggestionDismiss);
playlistSuggestionsRouter.post('/:id/restore', PlaylistSuggestionRestore);
playlistSuggestionsRouter.post('/:id/accept', PlaylistSuggestionAccept);

export default playlistSuggestionsRouter;
