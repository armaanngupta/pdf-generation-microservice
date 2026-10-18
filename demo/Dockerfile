# Demo ERP (Django). Build context is the REPO ROOT so the PDF client library can be copied in:
#   docker build -f demo/Dockerfile -t tranzact-erp-demo .
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 DJANGO_SETTINGS_MODULE=erp.settings
WORKDIR /srv

COPY demo/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The integration library the real monolith would vendor: one file, no Django dependency.
COPY clients/django/pdf_client.py /srv/pdf_client.py
COPY demo/ /srv/

EXPOSE 3300
CMD ["python", "entrypoint.py"]
