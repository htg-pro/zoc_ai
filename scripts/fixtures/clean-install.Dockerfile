# Build context contains the selected package, its provenance and the smoke harness.
ARG BASE
FROM ${BASE}
ARG FORMAT
COPY harness/ /opt/zoc-smoke/
RUN --mount=type=bind,source=candidate,target=/candidate \
    set -eu; \
    if [ "$FORMAT" = rpm ]; then \
      dnf -y --setopt=install_weak_deps=False install python3 python3-rpm xorg-x11-server-Xvfb; \
      python3 /opt/zoc-smoke/clean_linux_install.py install-rpm; \
    else \
      export DEBIAN_FRONTEND=noninteractive; \
      apt-get update; \
      apt-get -y --no-install-recommends install python3 xvfb; \
      if [ "$FORMAT" = deb ]; then \
        python3 /opt/zoc-smoke/clean_linux_install.py install-deb; \
      elif [ "$FORMAT" = portable ]; then \
        python3 /opt/zoc-smoke/clean_linux_install.py install-portable; \
      else exit 2; fi; \
    fi
