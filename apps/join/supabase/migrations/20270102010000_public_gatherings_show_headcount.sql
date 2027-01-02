-- Gatherings already on the public list show how many are coming.
--
-- roster_show_capacity defaulted to false and had no switch until
-- 20270101010000, so every existing gathering hides its count. The owner
-- ruled (2027-01-01): turn it on for gatherings that are already public,
-- whose hosts chose to be listed; leave unlisted and private ones as they
-- are, for their hosts to decide on the edit page.
--
-- One statement, and running it again changes nothing. It must be applied
-- before the pages with the switch are deployed, so it cannot overwrite a
-- choice a host has just made. No other column and no other row changes.

update public.events set roster_show_capacity = true
where visibility = 'public' and not roster_show_capacity;
