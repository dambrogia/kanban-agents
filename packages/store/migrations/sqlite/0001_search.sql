-- Full-text search over each ticket, one row per ticket, with its rowid from search_rows. Kept up to date by
-- the store, in the same transaction as the ticket. Contentless, so the text isn't stored a second time, and
-- rows are deleted by rowid. Columns are weighted as in postgres: title A, content and tags B, attachments C.
CREATE VIRTUAL TABLE `ticket_search` USING fts5(
    `title`,
    `content`,
    `tags`,
    `attachments`,
    content = '',
    contentless_delete = 1,
    tokenize = 'unicode61 remove_diacritics 2'
);
