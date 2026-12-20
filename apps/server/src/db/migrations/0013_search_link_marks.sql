-- The search text marks links to pages with the sign U+2197 and the page id in characters of the private use area
-- U+E000 to U+E00F (see `search/links.ts`). Some locales count such characters as letters; they are no words of a page.
create or replace function page_search_vector(language regconfig, body text) returns tsvector
language plpgsql stable as $$
declare
  words text := translate(body, U&'\2197\E000\E001\E002\E003\E004\E005\E006\E007\E008\E009\E00A\E00B\E00C\E00D\E00E\E00F', repeat(' ', 17));
begin
  return to_tsvector(language, words);
exception when program_limit_exceeded then
  return to_tsvector(language, left(words, 200000));
end
$$;
