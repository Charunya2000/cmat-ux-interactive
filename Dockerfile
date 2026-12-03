# CMAT backend: FastAPI document parser & LLM runtime on port 8000 (API only).
# The Next.js frontend is built from Dockerfile.web and reaches this service through CMAT_API_BASE_URL.
FROM python:3.12-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash cmat

WORKDIR /app/parser_server
COPY parser_server/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY parser_server/*.py ./

RUN mkdir -p /app/data && chown -R cmat:cmat /app
USER cmat

ENV PYTHONUNBUFFERED=1 \
    CMAT_DATA_DIR=/app/data \
    PORT=8000

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ.get('PORT', '8000'), timeout=4)" || exit 1

# Shell form so platforms that inject PORT (e.g. Azure App Service) are honoured.
CMD ["sh", "-c", "exec uvicorn parse_file:app --host 0.0.0.0 --port ${PORT:-8000}"]