-- One logo per client, kept as a small image (data URL) so it travels with the database and its backups.
create table client_logos(client_id int primary key references clients, data text not null);
