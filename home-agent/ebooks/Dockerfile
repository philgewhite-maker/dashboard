# Ebook helper for the dashboard's Kindle workflow: indexes the ebook share (read-only), converts MOBI/AZW3 to
# EPUB with Calibre's command-line ebook-convert (no Calibre GUI, ever), checks the result, and fetches
# public-domain books from Project Gutenberg. See ebooksvc.py.
#
# Debian's own calibre package: big (Qt comes with it) but one apt line, and ebook-convert runs headless
# with QT_QPA_PLATFORM=offscreen.
FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends calibre python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY ebooksvc.py /app/ebooksvc.py

ENV PYTHONUNBUFFERED=1 QT_QPA_PLATFORM=offscreen HOME=/tmp
USER 65534:65534
CMD ["python3", "/app/ebooksvc.py"]
