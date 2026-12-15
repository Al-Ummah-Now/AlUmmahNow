-- A chat message's author name per language ({"en": …, "ar": …}, JSON), when the author posted as a
-- channel that has localized names: the chat shows the page language's name and its letter, as
-- comments do. NULL for people and for channels with one name. Expand-only.
ALTER TABLE live_chat_messages ADD COLUMN author_name_localized TEXT;
