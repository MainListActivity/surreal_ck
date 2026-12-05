ARG HOST_IMAGE
FROM docker.io/oven/bun:1.3.11 AS bun
FROM ${HOST_IMAGE}
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN if command -v dnf >/dev/null; then dnf -y install util-linux tar gzip systemd && dnf clean all; fi
WORKDIR /repo/deployer
ENV RUN_DELIVERY_HOST_INSTALL=1
ENTRYPOINT ["/usr/local/bin/bun", "--no-env-file", "test", "acceptance/host-install.integration.test.ts", "src/upgrade-access.test.ts", "src/preflight.test.ts"]
