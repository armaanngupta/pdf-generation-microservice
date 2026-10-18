"""Settings for the DEMO ERP (a stand-in for the TranZact Django monolith).

This is a demo harness, not production configuration: DEBUG is on and CSRF is exempted on the
JSON API so the single-page UI can call it.
"""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "demo-only-not-a-secret")
# On by default for local/dev; the public deployment sets DJANGO_DEBUG=0 so tracebacks are not exposed.
DEBUG = os.environ.get("DJANGO_DEBUG", "1") != "0"
ALLOWED_HOSTS = ["*"]

INSTALLED_APPS = [
    "django.contrib.staticfiles",
    "core",
]
MIDDLEWARE = [
    "django.middleware.common.CommonMiddleware",
]
ROOT_URLCONF = "erp.urls"
WSGI_APPLICATION = "erp.wsgi.application"
TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {"context_processors": []},
    }
]

# The ERP's own PostgreSQL (in production: the existing RDS instance).
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": os.environ.get("ERP_DB_NAME", "erp"),
        "USER": os.environ.get("ERP_DB_USER", "postgres"),
        "PASSWORD": os.environ.get("ERP_DB_PASSWORD", "dev"),
        "HOST": os.environ.get("ERP_DB_HOST", "postgres"),
        "PORT": os.environ.get("ERP_DB_PORT", "5432"),
    }
}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

LANGUAGE_CODE = "en-in"
TIME_ZONE = "Asia/Kolkata"
USE_TZ = True

STATIC_URL = "/static/"

# ---- PDF service integration -------------------------------------------------------------
# INTERNAL url: the ERP server talks to the service on the same host/network.
PDF_SERVICE_URL = os.environ.get("PDF_SERVICE_URL", "http://api:3000")
PDF_SERVICE_TOKEN = os.environ.get("PDF_SERVICE_TOKEN", "dev-service-token-change-me")
PDF_CUSTOMER_ID = os.environ.get("PDF_CUSTOMER_ID", "tranzact-demo")
# What the BROWSER can reach (signed download URLs point here); shown in the UI for transparency.
PDF_SERVICE_PUBLIC_URL = os.environ.get("PDF_SERVICE_PUBLIC_URL", "http://localhost:3100")

# The company whose books these are: seller on invoices, buyer on purchase orders.
OUR_COMPANY = {
    "name": "Shree Ganesh Industrial Supplies Pvt. Ltd.",
    "gstin": "27AABCS1234F1Z5",
    "addressLines": ["Plot 42, MIDC Bhosari", "Pune, Maharashtra 411026"],
    "state": "Maharashtra",
    "stateCode": "27",
}
OUR_BANK = {"name": "State Bank of India", "accountNo": "39012345678", "ifsc": "SBIN0001234", "branch": "Bhosari, Pune"}
