#!/bin/sh
set -eu
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=ON_ERROR_STOP=1 \
  --set=workspace_password="$WORKSPACE_PASSWORD" \
  --set=execution_password="$EXECUTION_PASSWORD" <<'SQL'
CREATE ROLE workspace LOGIN PASSWORD :'workspace_password';
CREATE ROLE execution LOGIN PASSWORD :'execution_password';
CREATE DATABASE workspace OWNER workspace;
CREATE DATABASE execution OWNER execution;
REVOKE CONNECT ON DATABASE workspace FROM PUBLIC;
REVOKE CONNECT ON DATABASE execution FROM PUBLIC;
GRANT CONNECT ON DATABASE workspace TO workspace;
GRANT CONNECT ON DATABASE execution TO execution;
SQL
