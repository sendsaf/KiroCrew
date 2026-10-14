"""Credential/auth failures must not count toward the cron auto-pause threshold.

A cron job whose model call fails with an expired credential (e.g. an AWS
security token expiry, a rejected bearer token, or a Kiro session expiry) fails
for an ENVIRONMENTAL reason — the session recovers on its own once the user
re-authenticates.  Counting such failures toward the auto-pause counter silences
the whole job after one overnight session expiry (five failures in ~50 minutes
for a 10-minute job), even though the job itself is healthy.

The carve-out lives in ``CronJob.record_failure``: if ``last_error`` matches the
auth-error vocabulary from ``credential_errors.is_auth_error_message``, the
consecutive-failure counter is not incremented.  The run is still recorded as
failed (``failure_recorded=True``, ``last_status="error"``), and the job is NOT
auto-paused.  Non-auth failures continue to count as before.
"""

from __future__ import annotations

import asyncio

import pytest

from kiro_crew.credential_errors import is_auth_error_message
from kiro_crew.cron import _AUTO_PAUSE_THRESHOLD, CronJob, CronService
from kiro_crew.testing.wait import await_until

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _stored(tmp_path, job_id: str) -> CronJob:
    job = CronService(base_dir=tmp_path).get_job(job_id)
    assert job is not None
    return job


def _job(svc: CronService) -> CronJob:
    return svc.add_job(name="aws-digest", message="summarise", every_secs=600)


async def _run(svc: CronService, job_id: str) -> bool:
    return await await_until(asyncio.ensure_future(svc.run_job(job_id)), what="run")


# ---------------------------------------------------------------------------
# Unit tests: is_auth_error_message classifier
# ---------------------------------------------------------------------------


class TestIsAuthErrorMessage:
    """The classifier correctly identifies terminal auth/credential errors."""

    # Bedrock / AWS token expiry wording — the primary case from the issue report.
    def test_aws_security_token_expired(self) -> None:
        assert is_auth_error_message(
            "API error: 403 The security token included in the request is expired"
        )

    def test_expired_token_exception_class(self) -> None:
        assert is_auth_error_message("ExpiredTokenException: Request has expired")

    def test_access_denied_exception_is_not_matched(self) -> None:
        # AccessDeniedException is a permanent permission denial (not self-healing)
        # and must not exempt a job from auto-pause.
        assert not is_auth_error_message("AccessDeniedException: User is not authorized")

    def test_unrecognized_client_exception_without_expiry_not_matched(self) -> None:
        # UnrecognizedClientException without expiry wording could be a permanently
        # invalid key; only the expiry-wording form is matched.
        assert not is_auth_error_message("UnrecognizedClientException: The security token")

    def test_unrecognized_client_exception_with_expiry_matched(self) -> None:
        # The same exception WITH the "is expired" wording is a genuine expiry.
        assert is_auth_error_message(
            "UnrecognizedClientException: The security token included in the request is expired"
        )

    # Kiro session expiry message from acp/transport_errors._format_acp_error
    def test_kiro_session_expired_message(self) -> None:
        assert is_auth_error_message("Your session has expired. Please run: kiro login")

    def test_kiro_session_expired_mixed_case(self) -> None:
        assert is_auth_error_message("your SESSION HAS EXPIRED — re-authenticate to continue")

    # Bearer token rejection
    def test_invalid_bearer_token(self) -> None:
        assert is_auth_error_message("the bearer token included in the request is invalid")

    # Non-auth errors must NOT match
    def test_generic_403_not_matched(self) -> None:
        # A bare HTTP 403 from an external API is not a Kiro Crew credential failure.
        assert not is_auth_error_message("HTTP 403 Forbidden")

    def test_command_exit_code_error_not_matched(self) -> None:
        assert not is_auth_error_message("command failed (exit_code=1)")

    def test_timeout_error_not_matched(self) -> None:
        assert not is_auth_error_message("Timed out after 1800s")

    def test_runtime_error_not_matched(self) -> None:
        assert not is_auth_error_message("RuntimeError: something went wrong")

    def test_empty_string_not_matched(self) -> None:
        assert not is_auth_error_message("")

    def test_none_not_matched(self) -> None:
        assert not is_auth_error_message(None)  # type: ignore[arg-type]

    # IAM propagation delay is explicitly excluded (it is transient-retryable)
    def test_propagation_delay_not_matched(self) -> None:
        # "is invalid" WITHOUT "is expired" is the propagation-delay pattern.
        assert not is_auth_error_message("The security token included in the request is invalid")

    def test_propagation_delay_combined_wording_not_matched(self) -> None:
        # "is invalid or expired" — is_credential_propagation_delay() returns False
        # (the negative lookahead excludes "is invalid" + "or/and expired"), but
        # _RE_CREDENTIAL_EXPIRED also does not match: "is" is not immediately
        # followed by "expired" in this phrase, so the combined wording is not
        # treated as a self-healing expiry.
        assert not is_auth_error_message(
            "The security token included in the request is invalid or expired"
        )


# ---------------------------------------------------------------------------
# Integration tests: record_failure() carve-out via CronService
# ---------------------------------------------------------------------------


class TestAuthFailureNoCountIntegration:
    """Auth errors do not advance the consecutive-failures counter via a live run."""

    @pytest.mark.asyncio
    async def test_auth_failures_do_not_auto_pause(self, tmp_path) -> None:
        """Five consecutive auth failures leave the job enabled and not paused."""
        auth_error = "The security token included in the request is expired"

        async def fails_with_auth_error(j: CronJob) -> None:
            j.last_status = "error"
            j.last_error = auth_error
            j.record_failure()
            raise RuntimeError(auth_error)

        svc = CronService(base_dir=tmp_path, on_job=fails_with_auth_error)
        job = _job(svc)

        for _ in range(_AUTO_PAUSE_THRESHOLD + 1):
            await _run(svc, job.id)

        stored = _stored(tmp_path, job.id)
        assert stored.last_status == "error"
        assert stored.auto_paused is False, "auth failures must not trigger auto-pause"
        assert stored.enabled is True
        assert (
            stored.consecutive_failures == 0
        ), "consecutive_failures must not increment for auth errors"

    @pytest.mark.asyncio
    async def test_non_auth_failures_still_auto_pause(self, tmp_path) -> None:
        """Non-auth failures still increment the counter and trigger auto-pause."""

        async def fails_normally(j: CronJob) -> None:
            j.last_status = "error"
            j.last_error = "command failed (exit_code=1)"
            j.record_failure()
            raise RuntimeError("command failed (exit_code=1)")

        svc = CronService(base_dir=tmp_path, on_job=fails_normally)
        job = _job(svc)

        for _ in range(_AUTO_PAUSE_THRESHOLD):
            await _run(svc, job.id)

        stored = _stored(tmp_path, job.id)
        assert stored.auto_paused is True
        assert stored.enabled is False
        assert stored.consecutive_failures == _AUTO_PAUSE_THRESHOLD

    @pytest.mark.asyncio
    async def test_auth_failure_after_normal_failures_does_not_push_over_threshold(
        self, tmp_path
    ) -> None:
        """An auth failure after N-1 normal failures does not trigger the pause."""

        call_count = 0

        async def mixed_failures(j: CronJob) -> None:
            nonlocal call_count
            call_count += 1
            if call_count < _AUTO_PAUSE_THRESHOLD:
                j.last_status = "error"
                j.last_error = "command failed (exit_code=1)"
                j.record_failure()
                raise RuntimeError("command failed (exit_code=1)")
            else:
                # Auth error on the threshold run: should NOT push over.
                j.last_status = "error"
                j.last_error = "The security token included in the request is expired"
                j.record_failure()
                raise RuntimeError("The security token included in the request is expired")

        svc = CronService(base_dir=tmp_path, on_job=mixed_failures)
        job = _job(svc)

        for _ in range(_AUTO_PAUSE_THRESHOLD):
            await _run(svc, job.id)

        stored = _stored(tmp_path, job.id)
        # N-1 normal failures counted, auth failure on run N is not counted.
        assert stored.consecutive_failures == _AUTO_PAUSE_THRESHOLD - 1
        assert stored.auto_paused is False
        assert stored.enabled is True

    @pytest.mark.asyncio
    async def test_success_after_auth_failures_resets_counter(self, tmp_path) -> None:
        """A success after auth failures leaves the job in a clean state."""
        calls = 0

        async def auth_then_success(j: CronJob) -> None:
            nonlocal calls
            calls += 1
            if calls <= 2:
                j.last_status = "error"
                j.last_error = "Your session has expired. Please run: kiro login"
                j.record_failure()
                raise RuntimeError("session expired")

        svc = CronService(base_dir=tmp_path, on_job=auth_then_success)
        job = _job(svc)

        # Two auth failures followed by one success.
        for _ in range(3):
            await _run(svc, job.id)

        stored = _stored(tmp_path, job.id)
        assert stored.last_status == "ok"
        assert stored.auto_paused is False
        assert stored.enabled is True
        assert stored.consecutive_failures == 0


# ---------------------------------------------------------------------------
# Unit tests: record_failure() model-level behaviour
# ---------------------------------------------------------------------------


class TestRecordFailureModel:
    """Direct unit tests for CronJob.record_failure()."""

    def _make_job(self, last_error: str | None = None) -> CronJob:
        from kiro_crew.cron_service.model import CronSchedule

        j = CronJob(
            id="j1",
            name="test",
            message="msg",
            schedule=CronSchedule(kind="every", every_secs=600),
        )
        if last_error is not None:
            j.last_error = last_error
        return j

    def test_auth_error_does_not_increment_counter(self) -> None:
        j = self._make_job("The security token included in the request is expired")
        j.record_failure()
        assert j.consecutive_failures == 0
        assert j.failure_recorded is True
        assert j.auto_paused is False

    def test_no_error_increments_counter(self) -> None:
        j = self._make_job()
        j.record_failure()
        assert j.consecutive_failures == 1

    def test_non_auth_error_increments_counter(self) -> None:
        j = self._make_job("RuntimeError: something went wrong")
        j.record_failure()
        assert j.consecutive_failures == 1

    def test_auto_pause_fires_at_threshold(self) -> None:
        j = self._make_job("command failed (exit_code=1)")
        for _ in range(_AUTO_PAUSE_THRESHOLD - 1):
            j.record_failure()
        assert j.auto_paused is False
        j.record_failure()
        assert j.auto_paused is True
