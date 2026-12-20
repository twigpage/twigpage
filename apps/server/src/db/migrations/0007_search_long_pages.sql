-- The full-text index of one page can hold 1 MB. A page with more different words than that could not be saved at all.
-- Such a page is found by its first 200,000 characters, which always fit: at most 4 bytes each, plus their positions.
create function page_search_vector(language regconfig, body text) returns tsvector
language plpgsql stable as $$
begin
  return to_tsvector(language, body);
exception when program_limit_exceeded then
  return to_tsvector(language, left(body, 200000));
end
$$;
