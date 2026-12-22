# Backend-only image (uvicorn). The Streamlit UI is no longer shipped.
FROM python:3.14-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY requirements.lock ./requirements.lock
# Locked, hash-verified, wheels-only install:
#   --require-hashes    pins every (transitive) dep to a verified hash
#   --only-binary=:all: wheels only, so no package setup scripts run at build
# Regenerate after editing requirements.txt:
#   pip-compile --generate-hashes -o requirements.lock requirements.txt
RUN pip install --require-hashes --only-binary=:all: -r requirements.lock

COPY mlr_backend ./mlr_backend
COPY prompts ./prompts
COPY config ./config
COPY mapping/generated ./mapping/generated
COPY mapping/schema ./mapping/schema
COPY mapping/config ./mapping/config

# Run as a non-root user (the python image defaults to root).
RUN useradd --create-home --uid 10001 appuser \
    && mkdir -p /app/data \
    && chown -R appuser:appuser /app
USER appuser

EXPOSE 8090

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/health', timeout=4)"

CMD ["uvicorn", "mlr_backend.api.main:app", "--host", "0.0.0.0", "--port", "8090"]
