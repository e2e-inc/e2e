# The machine that can drive the app: a browser, the testbed app, the
# Electron testbed app with its Electron binary, and serveEngine() from the
# packed workspace packages. remote/run.ts stages the build context
# (package.json, pkgs/, app/, electron-testbed/, host.mjs) and checks that the
# tag here matches the playwright-core that @e2e-dev/web pins. The digest is
# the multi-arch index, so one line serves amd64 and arm64. The image brings
# the system libraries Electron needs and Xvfb, since Chromium needs them too.
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
WORKDIR /host
COPY package.json ./
COPY pkgs ./pkgs
# Electron 45 and later download their binary on first use. Here it happens
# in the build, so no run waits for it and the host needs no write access.
RUN npm install --omit=dev --no-audit --no-fund && node node_modules/electron/install.js
COPY app ./app
COPY electron-testbed ./electron-testbed
COPY host.mjs ./
USER pwuser
EXPOSE 4310
CMD ["node", "host.mjs"]
