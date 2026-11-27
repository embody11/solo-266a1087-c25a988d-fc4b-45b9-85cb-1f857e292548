"""
Shared status sampler.

Exactly one full collection runs at a time and its result is stored in the
``ops_sample`` row.  Every browser tab and every gunicorn worker reads that one
row instead of scanning the PostgreSQL catalogs on its own.

Rules:
  * rounds never overlap (session advisory lock, and the process is serial);
  * the start of two consecutive rounds is at least ``SAMPLE_INTERVAL_S``
    (default 2s) apart;
  * the next round only starts after the previous one finished;
  * a failed round keeps the previous payload for display and only flags it as
    failed (the web read layer marks it stale).

This process is intentionally independent from ``worker.py``: stopping the
executor must not stop sampling, so the on-call engineer can still see that the
executor is offline.

Run:  python sampler.py
"""

from __future__ import annotations

import time

import psycopg2

from common import (
    SAMPLE_ADVISORY_LOCK,
    SAMPLE_INTERVAL_S,
    SAMPLE_STATEMENT_TIMEOUT_MS,
    SAMPLER_APP,
    collect_status,
    connect,
    ensure_schema,
    mark_sample_attempt_started,
    record_sample_failure,
    record_sample_success,
    reset_sample_in_progress,
    wait_for_database,
)


def log(msg: str) -> None:
    print(f"[sampler {time.strftime('%H:%M:%S')}] {msg}", flush=True)


def _db_now(cur):
    cur.execute("SELECT clock_timestamp()")
    return cur.fetchone()[0]


def _try_lock(conn) -> bool:
    with conn.cursor() as cur:
        cur.execute("SELECT pg_try_advisory_lock(%s)", (SAMPLE_ADVISORY_LOCK,))
        return bool(cur.fetchone()[0])


def _unlock(conn) -> None:
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_unlock(%s)", (SAMPLE_ADVISORY_LOCK,))
    except Exception:  # noqa: BLE001 - connection may already be gone
        pass


def _begin_round(lock_conn) -> "object":
    """Mark the attempt and return its database-clock start time.

    The 2s spacing is measured from the *start* of the previous attempt and is
    persisted in ops_sample, so it also holds if a sampler is restarted or two
    sampler processes briefly overlap.
    """
    with lock_conn.cursor() as cur:
        # A stale in_progress flag means the previous sampler died; the round
        # cannot still be running because we hold the exclusive advisory lock.
        cur.execute(
            """
            UPDATE ops_sample
               SET in_progress = FALSE,
                   attempt_finished_at = COALESCE(attempt_finished_at, now())
             WHERE id = 1 AND in_progress
            RETURNING attempt_started_at
            """
        )
        stale = cur.fetchone()

        cur.execute("SELECT clock_timestamp(), attempt_started_at FROM ops_sample WHERE id = 1")
        now, last_start = cur.fetchone()

    if stale:
        log("reset an in_progress flag left by a previous sampler")

    if last_start is not None:
        gap = (now - last_start).total_seconds()
        if gap < SAMPLE_INTERVAL_S:
            time.sleep(max(0.0, SAMPLE_INTERVAL_S - gap))
            with lock_conn.cursor() as cur:
                now = _db_now(cur)

    mark_sample_attempt_started(lock_conn, now)
    return now


def _record_result(started_at, payload=None, error: Exception | None = None) -> None:
    """Persist the outcome using a fresh short connection.

    A failure in collect_status() may have poisoned its connection, so we do
    not try to reuse it for the bookkeeping write.
    """
    conn = connect(autocommit=True, app_name=SAMPLER_APP)
    try:
        with conn.cursor() as cur:
            completed_at = _db_now(cur)
        if error is None:
            record_sample_success(conn, started_at, completed_at, payload or {})
        else:
            record_sample_failure(conn, started_at, completed_at,
                                  f"{type(error).__name__}: {error}")
    finally:
        conn.close()


def run_round(lock_conn) -> bool:
    """Run one collection round. Returns True if a round was attempted."""
    if not _try_lock(lock_conn):
        # Another sampler process owns the current round; wait for it to end
        # instead of starting an overlapping collection.
        return False
    try:
        started_at = _begin_round(lock_conn)
        try:
            # Bound one collection so a hung catalog query fails the round and
            # the previous snapshot is marked stale instead of freezing.
            collect_conn = connect(
                connect_timeout=3, app_name=SAMPLER_APP,
                options=f"-c statement_timeout={SAMPLE_STATEMENT_TIMEOUT_MS}",
            )
            try:
                payload = collect_status(collect_conn)
            finally:
                try:
                    collect_conn.close()
                except Exception:  # noqa: BLE001
                    pass
        except Exception as exc:  # noqa: BLE001 - keep sampling after failures
            log(f"collection failed: {type(exc).__name__}: {exc}")
            try:
                _record_result(started_at, error=exc)
            except Exception as record_exc:  # noqa: BLE001
                log(f"could not record sampling failure: {record_exc}")
            return True

        try:
            _record_result(started_at, payload=payload)
            log(f"sample stored (started {started_at.isoformat()})")
        except Exception as exc:  # noqa: BLE001
            log(f"could not store sample: {type(exc).__name__}: {exc}")
            try:
                _record_result(started_at, error=exc)
            except Exception as record_exc:  # noqa: BLE001
                log(f"could not record sampling failure: {record_exc}")
        return True
    finally:
        _unlock(lock_conn)


def main() -> None:
    log("starting sampler, waiting for database ...")
    wait_for_database()
    conn = connect(autocommit=True)
    try:
        ensure_schema(conn)
        reset_sample_in_progress(conn)
    finally:
        conn.close()

    log(f"sampler ready; one shared snapshot every >= {SAMPLE_INTERVAL_S:g}s")
    while True:
        lock_conn = None
        try:
            lock_conn = connect(autocommit=True, app_name=SAMPLER_APP)
            ran = run_round(lock_conn)
            if not ran:
                # Someone else is sampling right now; check again shortly.
                time.sleep(min(1.0, SAMPLE_INTERVAL_S / 2))
        except psycopg2.Error as exc:
            log(f"database error, will retry: {exc}")
            time.sleep(1.0)
            try:
                wait_for_database()
            except Exception as wait_exc:  # noqa: BLE001
                log(f"database still unavailable: {wait_exc}")
        except Exception as exc:  # noqa: BLE001 - never let the sampler die
            log(f"unexpected error: {type(exc).__name__}: {exc}")
            time.sleep(1.0)
        finally:
            if lock_conn is not None:
                try:
                    lock_conn.close()
                except Exception:  # noqa: BLE001
                    pass


if __name__ == "__main__":
    main()
