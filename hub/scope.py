"""Who the current request is for and what they may see: their own agents and companions; admins see everyone's
status, but only owners see and act inside their agents and companions."""

import contextvars
from dataclasses import dataclass

import cluster
import display

ADMIN_ONLY = {
    'page.manage',
    'page.services',
    'page.config',
    'page.secrets',
    'storage.manage',
    'display',
}
# the companion.* keys that are parts of every companion's page, not a companion's name
COMPANION_PARTS = {part for part, _, _ in display.COMPANION_PARTS}


@dataclass(frozen=True)
class Viewer:
    email: str
    admin: bool
    agents: frozenset[str]

    def sees_agent(self, agent_id: str) -> bool:
        return self.admin or agent_id in self.agents

    def owns(self, agent_id: str) -> bool:
        """Their own agent (an admin sees others' agents, but not what those agents are working on)."""
        return agent_id in self.agents or self is ADMIN

    def sees_companion(self, name: str) -> bool:
        owner = cluster.companions().get(name)
        return owner is not None and self.sees_agent(owner)

    def owns_companion(self, name: str) -> bool:
        """It works for them: its decisions are theirs (an admin sees others' companions, but doesn't decide for them)."""
        return self.owns(cluster.companions().get(name, ''))

    def sees_person(self, email: str | None) -> bool:
        return self.admin or (email or '').lower() == self.email

    def sees(self, key: str) -> bool:
        """Whether a display key ('page.services', 'profile.<id>', 'companion.ask', ...) is in scope. A companion
        named like a part ('ask') shares its key, so a companion's own scope is sees_companion(name)."""
        if key in ADMIN_ONLY:
            return self.admin
        kind, _, name = key.partition('.')
        if kind == 'profile' and name:
            return self.sees_agent(name)
        # an agent's or companion's insides (sign-ins, devices, cases, secrets, settings): its owner's alone, so an
        # admin checks everyone's status without reaching into their work
        if kind == 'own' and name:
            return self.owns(name)
        if kind == 'owncompanion' and name:
            return self.owns_companion(name)
        if kind == 'companion' and name not in COMPANION_PARTS and name in cluster.companions():
            return self.sees_companion(name)
        if kind == 'person':
            return self.sees_person(name)
        return True


ADMIN = Viewer('local', True, frozenset())
_current: contextvars.ContextVar[Viewer] = contextvars.ContextVar(
    'viewer', default=ADMIN
)  # outside a request (watcher, tests): everything


def of(email: str | None, admin: bool | None = None) -> Viewer:
    email = (email or '').strip().lower()
    admins = {a.lower() for a in cluster.auth().get('admins') or []}
    owned = frozenset(a['id'] for a in cluster.agents().values() if (a.get('owner') or '').lower() == email)
    return Viewer(email, email in admins if admin is None else admin, owned)


def use(viewer: Viewer) -> None:
    _current.set(viewer)


def current() -> Viewer:
    return _current.get()


def shown(key: str) -> bool:
    """On the page (display settings) and in the viewer's scope: what a screen sends."""
    return display.visible(key) and current().sees(key)


def shown_companion(name: str) -> bool:
    """A companion on the page and in the viewer's scope, by its name (its key can be a part's: see Viewer.sees)."""
    return display.visible(f'companion.{name}') and current().sees_companion(name)


def person() -> str:
    """Whose notification settings this request is about: the signed-in email; without a sign-in (auth.mode "none"),
    the cluster's one owner, or nobody."""
    email = current().email
    if '@' in email:
        return email
    owners = {(a.get('owner') or '').lower() for a in cluster.agents().values()} - {''}
    return owners.pop() if len(owners) == 1 else ''
