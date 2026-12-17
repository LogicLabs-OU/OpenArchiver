#!/bin/sh

# Exit immediately if a command exits with a non-zero status
set -e


# Run database migrations before starting the application to prevent
# race conditions where the app starts before the database is ready.
#
# Skipped when SKIP_MIGRATIONS=true. With the workers split into their own containers
# (docker-compose.workers.yml), several containers start from this image at once; letting each of
# them migrate would race, so a single one-shot `migrate` service runs them and the rest wait on it.
if [ "${SKIP_MIGRATIONS:-false}" != "true" ]; then
	pnpm db:migrate
fi

# Execute the main container command
exec "$@"
