"""`practice-server`: serve the hosted app. One uvicorn worker is load-bearing --
the live hub, the job queue and the rate limiters live in process."""

from __future__ import annotations

from .app import create_app
from .settings import Settings


def main() -> None:
    import uvicorn

    settings = Settings()
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, workers=1)


if __name__ == "__main__":
    main()
