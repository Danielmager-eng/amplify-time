-- Link each project to a HubSpot Service record, and remember when hours were last sent there.
alter table projects add column hubspot_service_id text;
create table settings(key text primary key, value text not null);
