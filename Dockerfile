FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.32.1
ENV PATH="/opt/dsh-venv/bin:${PATH}" DSH_HOME="/home/node/.dsh" PYTHONUNBUFFERED=1
RUN python3 -m venv /opt/dsh-venv \
    && pip install --no-cache-dir deepseek-harness-sdk==0.3.0rc2 'psycopg[binary]==3.2.13'
COPY service/ltkg/pyproject.toml /tmp/ltkg/pyproject.toml
COPY service/ltkg/autosci_ltkg /tmp/ltkg/autosci_ltkg
RUN pip install --no-cache-dir /tmp/ltkg && rm -rf /tmp/ltkg
WORKDIR /app
COPY --chown=node:node package.json README.md LICENSE cordis.patch.yml ./
COPY --chown=node:node src ./src
COPY --chown=node:node dags ./dags
COPY --chown=node:node deploy ./deploy
COPY --chown=node:node Aingstrom ./Aingstrom
USER node
RUN dsh --profile sdk --dump-default-config >/dev/null \
    && npm pack --pack-destination /tmp \
    && dsh plugin --profile sdk add "file:/tmp/$(node -p 'require("./package.json").name + "-" + require("./package.json").version').tgz"
CMD ["python", "deploy/staging.py"]
