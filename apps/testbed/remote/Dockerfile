# The machine that can drive the app: a browser, the testbed app, the
# Electron testbed app with its Electron binary, and serveEngine() from the
# packed workspace packages. remote/run.ts stages the build context
# (package.json, pkgs/, app/, electron-testbed/, host.mjs). The digest is the
# multi-arch index, so one line serves amd64 and arm64.
FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f
WORKDIR /host
ENV E2E_BROWSERS_PATH=/opt/e2e-browsers
COPY package.json ./
COPY pkgs ./pkgs
# Electron 45 and later download their binary on first use. Here it happens
# in the build, so no run waits for it and the host needs no write access.
# The web engine's install command brings Chromium, the system libraries it
# and Electron need, and Xvfb. xvfb-run also needs xauth. The host's user owns
# the browser directory, where the engine puts ffmpeg on the first video.
RUN npm install --omit=dev --no-audit --no-fund \
  && node node_modules/electron/install.js \
  && node node_modules/@e2e-dev/web/dist/bin.js install chromium --with-deps \
  && apt-get install --yes --no-install-recommends xauth \
  && chown -R node:node /opt/e2e-browsers \
  && rm -rf /var/lib/apt/lists/*
COPY app ./app
COPY electron-testbed ./electron-testbed
COPY host.mjs ./
USER node
EXPOSE 4310
CMD ["node", "host.mjs"]
