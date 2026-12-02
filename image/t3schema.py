"""T3's database (statev2.sqlite) as typed SQLAlchemy models, read-only: the tables and columns agentlab reads, what
their values mean (which run is open, which chat is a worker) and T3's time format.

T3 owns the schema; these mirror it, primary keys as T3 declares them. This file is the source: exact copies live
where other images need it (companion/t3schema.py, hub/notify/t3schema.py), and scripts/check.sh fails if one drifts.
"""

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import JSON, ColumnElement, Engine, Integer, Text, create_engine, func, or_
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import NullPool

# A run in one of these is over; any other status with no end time is in progress.
SETTLED = ('completed', 'cancelled', 'failed', 'interrupted', 'rolled_back')
# A run in one of these is under way or about to be: named, so a status T3 adds later is not counted.
ACTIVE = ('queued', 'preparing', 'starting', 'running', 'waiting')


class Base(DeclarativeBase):
    pass


class Project(Base):
    __tablename__ = 'projection_projects'

    project_id: Mapped[str] = mapped_column(Text, primary_key=True)
    title: Mapped[str | None] = mapped_column(Text)
    workspace_root: Mapped[str | None] = mapped_column(Text)
    deleted_at: Mapped[str | None] = mapped_column(Text)


class Thread(Base):
    """A chat. payload: lineage.parentThreadId (a worker's lead), pullRequests, branchPullRequest, worktreePath,
    creationSource, createdBy, settledAt, unsettledAt, archivedAt, deletedAt, updatedAt."""

    __tablename__ = 'orchestration_v2_projection_threads'

    thread_id: Mapped[str] = mapped_column(Text, primary_key=True)
    project_id: Mapped[str | None] = mapped_column(Text)
    title: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[str | None] = mapped_column(Text)
    deleted_at: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column('payload_json', JSON)


class Run(Base):
    """One run of a chat: status running | completed | interrupted | cancelled ...; completed_at null while open."""

    __tablename__ = 'orchestration_v2_projection_runs'

    run_id: Mapped[str] = mapped_column(Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(Text)
    status: Mapped[str | None] = mapped_column(Text)
    requested_at: Mapped[str | None] = mapped_column(Text)
    completed_at: Mapped[str | None] = mapped_column(Text)


class Message(Base):
    """A message in a chat; payload.text is what was said."""

    __tablename__ = 'orchestration_v2_projection_messages'

    message_id: Mapped[str] = mapped_column(Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(Text)
    run_id: Mapped[str | None] = mapped_column(Text)  # the run that wrote it
    role: Mapped[str | None] = mapped_column(Text)
    streaming: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column('payload_json', JSON)


class Request(Base):
    """A question or approval the chat waits on; payload.responseCapability.type 'message': answered by any message."""

    __tablename__ = 'orchestration_v2_projection_runtime_requests'

    runtime_request_id: Mapped[str] = mapped_column(Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(Text)
    kind: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column('payload_json', JSON)


class TurnItem(Base):
    """A step of a run: reasoning, assistant_message, command_execution, dynamic_tool, error, *request* ..."""

    __tablename__ = 'orchestration_v2_projection_turn_items'

    turn_item_id: Mapped[str] = mapped_column(Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(Text)
    ordinal: Mapped[int | None] = mapped_column(Integer)
    type: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column('payload_json', JSON)


def text_of(payload: Any) -> ColumnElement[str | None]:
    """payload.text, in SQL (NULL when the payload has none)."""
    return payload['text'].as_string()


def answered_by_message() -> ColumnElement[bool]:
    """A request the agent ends its turn with, answered by a plain message: T3 doesn't wait on it (non-blocking)
    and cancels it once the next message arrives."""
    return func.coalesce(Request.payload[('responseCapability', 'type')].as_string() == 'message', False)


def parent_of(thread: type[Thread]) -> ColumnElement[str]:
    """The lead chat of a worker chat (newer T3: lineage.parentThreadId; older: parentThreadId)."""
    return func.coalesce(
        thread.payload[('lineage', 'parentThreadId')].as_string(), thread.payload['parentThreadId'].as_string()
    )


def is_open() -> ColumnElement[bool]:
    """A run with no end time yet, whatever its status says."""
    return Run.completed_at.is_(None)


def in_progress() -> ColumnElement[bool]:
    """A run that has neither an end time nor a finished status."""
    return is_open() & Run.status.not_in(SETTLED)


def is_active() -> ColumnElement[bool]:
    """A run with no end time and one of the ACTIVE statuses."""
    return is_open() & Run.status.in_(ACTIVE)


def is_worker() -> ColumnElement[bool]:
    """A chat started through T3's API (subagents, orchestrator workers, companion tasks), not by the owner."""
    return Thread.payload['creationSource'].as_string().in_(('mcp', 'provider'))


def is_subagent() -> ColumnElement[bool]:
    """A subagent's chat: part of its lead's, never a chat of its own."""
    return func.coalesce(Thread.payload[('lineage', 'relationshipToParent')].as_string(), '') == 'subagent'


def typed_in_t3() -> ColumnElement[bool]:
    """A message the owner typed in T3 itself (its app or web page)."""
    return func.coalesce(Message.payload['createdBy'].as_string(), '') == 'user'


def is_ask() -> ColumnElement[bool]:
    """A message someone asked the agent: typed in T3, or sent through T3's API (the companion's); not T3's own notes
    (PR updates, worker reports, a restart's "continue")."""
    return or_(typed_in_t3(), Message.payload['creationSource'].as_string() == 'mcp')


def epoch(iso: object) -> float:
    """A T3 time (ISO 8601 in UTC, ending in Z) in epoch seconds; 0 when there is none."""
    return datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() if isinstance(iso, str) and iso else 0.0


def stamp(at: float | None = None) -> str:
    """Epoch seconds (default now) as T3 writes times, e.g. 2026-11-04T11:48:15.816Z; compared as strings with T3's,
    so keep the format exact."""
    when = datetime.now(UTC) if at is None else datetime.fromtimestamp(at, UTC)
    return when.strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def open_db(path: str, timeout: float = 5) -> Engine:
    """statev2.sqlite read-only, a fresh connection per session (T3 writes it all the time)."""
    return create_engine(
        f'sqlite:///file:{path}?mode=ro&uri=true', poolclass=NullPool, connect_args={'timeout': timeout}
    )
