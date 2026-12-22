FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
COPY workflows ./workflows
RUN pip install --no-cache-dir . && useradd --create-home agent
USER agent
EXPOSE 8000
CMD ["uvicorn", "agent_studio.api.main:app", "--host", "0.0.0.0", "--port", "8000"]
