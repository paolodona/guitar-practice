"""The hosted, multi-user layer (docs/09-web-multiuser.md).

The only package allowed to import fastapi, sqlmodel, alembic, httpx and pyjwt.
The pure modules (`sections`, `ladder`, `ledger`, `clock`, `tuning`) never
import anything from here -- tests/test_layering.py holds that line.
"""
