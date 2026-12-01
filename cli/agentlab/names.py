"""What an agent id, a companion name and an email address may be: one rule for agentctl, the host and the hub.

Copied byte for byte to host/names.py and hub/names.py (scripts/archcheck.py); image/companion keeps COMPANION_NAME as
a literal, checked equal there. Stdlib only."""

import re

ID = re.compile(r'^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$')  # an agent: its container, network and host names
COMPANION_NAME = re.compile(r'^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$')  # a companion: its folders, container, requests
RESERVED = frozenset({'edge', 'gate', 'hub', 'coolify', 'core', 'tinyauth'})  # the cluster's own services
EMAIL = re.compile(r'^[^@\s/]+@[^@\s/]+\.[^@\s/]+$')  # who signs in; never a '/', as it can name a folder
