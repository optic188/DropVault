# DropVault decisions

## AI workflow

Codex handled the API bootstrap and initial schema. The installed Claude Code CLI reported `loggedIn: false` in this environment.

The first checkout ownership test used the default `in_progress` status for an invalid checkout on a reservation with an existing checkout. PostgreSQL raised the unique-index violation first. The revised test uses a failed checkout so PostgreSQL exercises the buyer foreign key.
