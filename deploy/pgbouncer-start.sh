#!/bin/sh
# Upstream entrypoint creates pgbouncer.ini before invoking this command.
# node-postgres sends statement_timeout in StartupMessage. Track it (never
# ignore it) so transaction pooling applies/restores each client's deadline.
set -eu
config=/etc/pgbouncer/pgbouncer.ini
if ! grep -Eq '^[[:space:]]*track_extra_parameters[[:space:]]*=' "$config"; then
  printf '\ntrack_extra_parameters = statement_timeout\n' >> "$config"
fi
exec /usr/bin/pgbouncer "$config"
