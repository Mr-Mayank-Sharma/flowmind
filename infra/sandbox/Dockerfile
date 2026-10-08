ARG PYTHON_BASE_IMAGE
FROM ${PYTHON_BASE_IMAGE}

RUN groupadd --gid 65532 flowmind && \
    useradd --uid 65532 --gid 65532 --create-home --no-log-init flowmind && \
    mkdir -p /opt/flowmind /workspace

COPY worker.py /opt/flowmind/worker.py

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONNOUSERSITE=1

USER 65532:65532
WORKDIR /workspace
LABEL com.flowmind.sandbox.image="1" com.flowmind.sandbox.protocol="1" com.flowmind.sandbox.runtimes="python"
ENTRYPOINT ["/usr/local/bin/python3", "-I", "/opt/flowmind/worker.py"]
