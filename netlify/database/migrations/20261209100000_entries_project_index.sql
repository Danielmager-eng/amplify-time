-- Project totals, project reports and budget checks look entries up by project.
create index entries_project on entries(project_id, day);
