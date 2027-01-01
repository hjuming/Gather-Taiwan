-- New gatherings show how many are coming unless the host turns it off.
--
-- events.roster_show_capacity defaulted to false and no page let a host
-- change it, so a gathering created with the defaults showed no count to
-- anyone it was shared with. The site exists to start a gathering and
-- count who is coming: the default is now true, and the create and edit
-- pages carry a "顯示人數" switch.
--
-- Forward-only, and for new rows only: existing gatherings keep the value
-- they have. Nothing that is hidden today becomes visible by this
-- migration.

alter table public.events alter column roster_show_capacity set default true;
