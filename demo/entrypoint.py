"""Container start-up: wait for Postgres, create the ERP database if missing, migrate, seed, serve."""
import os
import subprocess
import sys
import time

import psycopg

host = os.environ.get("ERP_DB_HOST", "postgres")
port = os.environ.get("ERP_DB_PORT", "5432")
user = os.environ.get("ERP_DB_USER", "postgres")
password = os.environ.get("ERP_DB_PASSWORD", "dev")
name = os.environ.get("ERP_DB_NAME", "erp")

for attempt in range(60):
    try:
        with psycopg.connect(host=host, port=port, user=user, password=password, dbname="postgres", autocommit=True) as c:
            exists = c.execute("SELECT 1 FROM pg_database WHERE datname = %s", (name,)).fetchone()
            if not exists:
                c.execute(f'CREATE DATABASE "{name}"')
                print(f"created database {name}", flush=True)
        break
    except psycopg.OperationalError as e:
        print(f"waiting for postgres ({e.__class__.__name__})...", flush=True)
        time.sleep(1)
else:
    sys.exit("postgres never became reachable")

subprocess.check_call([sys.executable, "manage.py", "migrate", "--noinput"])
subprocess.check_call([sys.executable, "manage.py", "seed_demo"])
# --insecure: keep serving /static when DEBUG is off (public deployment). Threaded dev server, single process: the stress runner keeps its state in memory.
os.execvp(sys.executable, [sys.executable, "manage.py", "runserver", "0.0.0.0:3300", "--noreload", "--insecure"])
