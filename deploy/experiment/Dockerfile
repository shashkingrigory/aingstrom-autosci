FROM python:3.11-slim
ENV PYTHONUNBUFFERED=1
WORKDIR /app
RUN pip install --no-cache-dir fastembed==0.9.1 \
    && python -c "from fastembed import TextEmbedding; TextEmbedding('sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', cache_dir='/model-cache')" \
    && chmod -R a+rX /model-cache
COPY deploy/experiment/benchmark.py deploy/experiment/server.py ./
USER 65534:65534
CMD ["python", "server.py"]
