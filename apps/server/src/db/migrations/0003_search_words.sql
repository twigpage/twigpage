-- Derived from page_docs.search_vector: every indexed word once. Search finds parts of words and typing errors in this
-- small table and then uses the full-text index, so that no query has to compare whole documents. Rebuilt by a job.
create table search_words (
  word text primary key
);
create index on search_words using gin (word gin_trgm_ops);
