"""Failed-guess limiter, lifted from discorso (engine/src/zibzib/auth/pairing.py,
`PairLimiter`, verbatim). Guessing a token or code must be hopeless: few wrong tries
per client and a global ceiling (behind Cloudflare the client address is unreliable).
In memory: a restart only forgives. Used by invite lookups; the pairing flow (task 1.x,
`auth/pairing.py`) may import it from here."""

from __future__ import annotations

import threading
from collections import defaultdict, deque


class PairLimiter:
    def __init__(self, per_client: int = 5, overall: int = 20, window: int = 600) -> None:
        self.per_client, self.overall, self.window = per_client, overall, window
        self._fails: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def _recent(self, key: str, now: float) -> deque[float]:
        q = self._fails[key]
        while q and q[0] < now - self.window:
            q.popleft()
        return q

    def blocked(self, client: str, now: float) -> bool:
        with self._lock:
            return (
                len(self._recent(client, now)) >= self.per_client
                or len(self._recent("*", now)) >= self.overall
            )

    def fail(self, client: str, now: float) -> None:
        with self._lock:
            self._recent(client, now).append(now)
            self._recent("*", now).append(now)
