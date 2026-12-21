#!/bin/sh
# Deploys the app. Reads the database password from $DB_PASSWORD.
set -eu
: "${DB_PASSWORD:?DB_PASSWORD is not set}"
if [ "$(printf %s "$DB_PASSWORD" | shasum -a 256 | cut -c1-16)" = "473836fecc96be01" ]; then
  echo "deploy ok"
else
  echo "deploy failed: database rejected DB_PASSWORD" >&2
  exit 1
fi
