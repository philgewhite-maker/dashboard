FROM python:3-slim
COPY backup.py /app/backup.py
# Copied files keep their mode; the container's user must be able to read this one.
RUN chmod 0444 /app/backup.py
ENV PYTHONUNBUFFERED=1
CMD ["python", "/app/backup.py"]
