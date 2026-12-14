-- Full-text search over each ticket. Kept up to date by the store, in the same transaction as the ticket.
-- Columns are weighted as in postgres: title A, content and tags B, attachments C.
CREATE VIRTUAL TABLE `ticket_search` USING fts5(
    `ticket` UNINDEXED,
    `title`,
    `content`,
    `tags`,
    `attachments`,
    tokenize = 'unicode61 remove_diacritics 2'
);
