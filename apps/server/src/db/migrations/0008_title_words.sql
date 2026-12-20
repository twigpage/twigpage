-- The word list gets the words of titles, and all words as they are written. Until now it had the words of the full-text
-- index, which in a space with a language are stems: `Rechnung` is not part of `reisekostenabrechn`, so a search for it
-- did not find `Reisekostenabrechnung`. Pages need no new index; the list is turned into stems when somebody searches.
-- The old stems stay until the list is built again at night. They do no harm.
insert into search_words (word)
  select word from ts_stat($$select page_search_vector('simple', d.search_text)
    from page_docs d join pages p on p.id = d.page_id join spaces s on s.id = p.space_id
    where s.language <> 'simple'::regconfig$$)
  union select word from ts_stat($$select to_tsvector('simple', title) from pages$$)
  on conflict do nothing;
-- Search finds words of titles the same way as words of the text: through an index of words instead of comparing
-- letters. Last, because it keeps titles from being changed until the migration ends.
create index pages_title_words_idx on pages using gin (to_tsvector('simple', title));
