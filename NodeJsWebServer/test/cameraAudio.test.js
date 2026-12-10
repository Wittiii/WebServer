const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { WebSocket } = require("ws");

const { getCameraConfigs } = require("../src/config/cameraConfig");
const cameraAudioService = require("../src/services/cameraAudioService");
const { attachCameraIntercomWebSocket } = require("../src/services/cameraIntercomService");
const { ensureLocalTlsCredentials, getCertificateExpirationInfo, startTlsAutoReload } = require("../src/services/localHttpsService");

test("Only esp32-p4 cameras expose audio capabilities and separate -webrtc paths", () => {
  const cameras = getCameraConfigs("localhost");
  const p4Ids = ["esp32-p4-cam-01", "esp32-p4-nano-01"];
  const p4Cameras = cameras.filter((c) => c.kind === "esp32-p4");
  const others = cameras.filter((c) => c.kind !== "esp32-p4");

  assert.deepEqual(p4Cameras.map((c) => c.cameraId), p4Ids);
  for (const cam of p4Cameras) {
    assert.equal(cam.capabilities.audio, true);
    assert.equal(cam.capabilities.audioCodec, "aac");
    assert.equal(cam.capabilities.webrtcAudioCodec, "opus");
    assert.equal(cam.capabilities.intercom, true);
    assert.equal(cam.capabilities.requiresTranscode, false);
    assert.equal(cam.urls.rtsp, `rtsp://localhost:8554/${cam.streamPath}`);
    assert.equal(cam.urls.webrtcPage, `http://localhost:8889/${cam.streamPath}-webrtc`);
    assert.equal(cam.urls.webrtcWhep, `http://localhost:8889/${cam.streamPath}-webrtc/whep`);
  }

  const nano = p4Cameras.find((c) => c.cameraId === "esp32-p4-nano-01");
  assert.equal(nano.capabilities.hasEthernet, true);
  assert.equal(nano.mqttTopicBase, "camera/esp32-p4-nano-01");

  for (const cam of others) {
    assert.equal(Boolean(cam.capabilities?.audio), false);
    assert.equal(cam.urls.webrtcPage, `http://localhost:8889/${cam.streamPath}`);
  }
});

test("cameraAudioService handles audio_db threshold, cooldown, timelapse markers and 30s MP4 clip", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cam-audio-test-"));
  const prevDir = process.env.CAMERA_AUDIO_DATA_DIR;
  process.env.CAMERA_AUDIO_DATA_DIR = tmpDir;
  cameraAudioService.resetCameraAudioStateForTests();

  try {
    await cameraAudioService.updateSettings("esp32-p4-cam-01", {
      enabled: true,
      thresholdDb: -30,
      cooldownSeconds: 60,
      autoClip: true,
      clipDurationSeconds: 30,
      saveTimelapseMarkers: true,
    });

    const ffmpegCalls = [];
    const fakeRunner = async (bin, args) => {
      ffmpegCalls.push({ bin, args });
      const outPath = args[args.length - 1];
      await fs.writeFile(outPath, Buffer.from("fake-mp4-data"));
    };

    // Quiet sample -> no event
    const quiet = await cameraAudioService.ingestCameraAudioMessage(
      "camera/esp32-p4-cam-01/status/audio_db",
      "-48.5",
      { runner: fakeRunner, awaitSideEffects: true }
    );
    assert.equal(quiet, null);

    // Loud sample -> triggers threshold event + marker + clip
    const loud = await cameraAudioService.ingestCameraAudioMessage(
      "camera/esp32-p4-cam-01/status/audio_db",
      "-22.4",
      { runner: fakeRunner, awaitSideEffects: true }
    );
    assert.ok(loud);
    assert.equal(loud.type, "threshold");
    assert.equal(loud.db, -22.4);
    assert.equal(ffmpegCalls.length, 1);
    assert.ok(ffmpegCalls[0].args.includes("-c:v"));
    assert.ok(ffmpegCalls[0].args.includes("copy"));
    assert.ok(ffmpegCalls[0].args.includes("-c:a"));
    assert.ok(ffmpegCalls[0].args.includes("+faststart"));

    // Second loud sample within cooldown -> debounced
    const debounced = await cameraAudioService.ingestCameraAudioMessage(
      "camera/esp32-p4-cam-01/status/audio_db",
      "-18.0",
      { runner: fakeRunner, awaitSideEffects: true }
    );
    assert.equal(debounced, null);
    assert.equal(ffmpegCalls.length, 1);

    // Snapshot & clips verification
    const snap = await cameraAudioService.getCameraAudioSnapshot("esp32-p4-cam-01");
    assert.equal(snap.currentDb, -18.0);
    assert.equal(snap.activeAlarm, true);
    assert.equal(snap.events.length, 1);
    assert.equal(snap.markers.length, 1);

    const clips = await cameraAudioService.listAudioClips("esp32-p4-cam-01");
    assert.equal(clips.length, 1);
    assert.ok(clips[0].name.endsWith(".mp4"));

    // Path traversal guard
    const traversal = await cameraAudioService.resolveAudioClipFile("esp32-p4-cam-01", "../secret.mp4");
    assert.equal(traversal, null);

    const deleted = await cameraAudioService.deleteAudioClip("esp32-p4-cam-01", clips[0].name);
    assert.equal(deleted, true);
    assert.equal((await cameraAudioService.listAudioClips("esp32-p4-cam-01")).length, 0);

    // Nano board also triggers independently on its own MQTT audio_db topic
    const nanoEv = await cameraAudioService.ingestCameraAudioMessage(
      "camera/esp32-p4-nano-01/status/audio_db",
      "-19.5",
      { runner: fakeRunner, awaitSideEffects: true }
    );
    assert.ok(nanoEv);
    assert.equal(nanoEv.cameraId, "esp32-p4-nano-01");
    assert.equal(nanoEv.db, -19.5);
  } finally {
    cameraAudioService.resetCameraAudioStateForTests();
    if (prevDir === undefined) delete process.env.CAMERA_AUDIO_DATA_DIR;
    else process.env.CAMERA_AUDIO_DATA_DIR = prevDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("cameraIntercomService authenticates WebSocket upgrades and bridges PCM bytes to ESP32 TCP port", async () => {
  const receivedChunks = [];
  let tcpClosed = false;

  const tcpServer = net.createServer((sock) => {
    sock.on("data", (buf) => receivedChunks.push(buf));
    sock.once("close", () => {
      tcpClosed = true;
    });
  });

  await new Promise((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const tcpPort = tcpServer.address().port;

  let allowAuth = false;
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const intercom = attachCameraIntercomWebSocket(httpServer, {
    sessionMiddleware(req, _res, next) {
      req.session = allowAuth ? { user: { username: "admin" } } : {};
      next();
    },
    getCamera() {
      return {
        cameraId: "esp32-p4-cam-01",
        capabilities: { intercom: true, intercomPort: tcpPort },
      };
    },
    resolveIp() {
      return "127.0.0.1";
    },
    resolvePort() {
      return tcpPort;
    },
    talkbackToken: "",
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpPort = httpServer.address().port;

  try {
    // 1. Unauthenticated upgrade must be rejected
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws/camera/intercom?cameraId=esp32-p4-cam-01`);
          ws.once("open", resolve);
          ws.once("error", reject);
        })
    );

    // 2. Authenticated upgrade forwards PCM binary frames to TCP
    allowAuth = true;
    const pcmSample = Buffer.from([0x01, 0x02, 0xfe, 0xff, 0x10, 0x20]);

    const readyMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws/camera/intercom?cameraId=esp32-p4-cam-01`);
      ws.once("error", reject);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          const parsed = JSON.parse(data.toString());
          if (parsed.type === "ready") {
            ws.send(pcmSample, { binary: true }, () => {
              setTimeout(() => {
                ws.close();
                resolve(parsed);
              }, 40);
            });
          }
        }
      });
    });

    assert.equal(readyMsg.type, "ready");
    assert.equal(readyMsg.sampleRate, 32000);
    assert.equal(readyMsg.format, "s16le");
    assert.equal(readyMsg.port, tcpPort);

    await new Promise((resolve) => setTimeout(resolve, 60));
    const combined = Buffer.concat(receivedChunks);
    assert.deepEqual(combined, pcmSample);
    assert.equal(tcpClosed, true);
  } finally {
    intercom.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
  }
});

test("cameraIntercomService performs AUTH <token> handshake before forwarding PCM and closes on ERR", async () => {
  const validToken = "secret-talk-token";
  let serverReply = "OK\n";
  const receivedAuthLines = [];
  const receivedPcm = [];

  const tcpServer = net.createServer((sock) => {
    let sawAuth = false;
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!sawAuth) {
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          sawAuth = true;
          receivedAuthLines.push(buf.slice(0, idx).toString("utf8"));
          const rest = buf.slice(idx + 1);
          sock.write(serverReply);
          if (rest.length > 0) receivedPcm.push(rest);
        }
      } else {
        receivedPcm.push(chunk);
      }
    });
  });

  await new Promise((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
  const tcpPort = tcpServer.address().port;

  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const intercom = attachCameraIntercomWebSocket(httpServer, {
    sessionMiddleware(req, _res, next) {
      req.session = { user: { username: "admin" } };
      next();
    },
    getCamera() {
      return {
        cameraId: "esp32-p4-cam-01",
        capabilities: { intercom: true, intercomPort: tcpPort },
      };
    },
    resolveIp() {
      return "127.0.0.1";
    },
    resolvePort() {
      return tcpPort;
    },
    talkbackToken: validToken,
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpPort = httpServer.address().port;

  try {
    // 1. Valid AUTH -> receives OK -> forwards PCM
    const pcmSample = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const readyMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws/camera/intercom?cameraId=esp32-p4-cam-01`);
      ws.once("error", reject);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          const parsed = JSON.parse(data.toString());
          if (parsed.type === "ready") {
            ws.send(pcmSample, { binary: true }, () => {
              setTimeout(() => {
                ws.close();
                resolve(parsed);
              }, 40);
            });
          } else if (parsed.type === "error") {
            reject(new Error(parsed.message));
          }
        }
      });
    });

    assert.equal(readyMsg.type, "ready");
    assert.equal(readyMsg.authenticated, true);
    assert.equal(receivedAuthLines[0], `AUTH ${validToken}`);
    assert.deepEqual(Buffer.concat(receivedPcm), pcmSample);

    // 2. Rejected AUTH (ERR) -> sends error and closes
    serverReply = "ERR\n";
    const errMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/ws/camera/intercom?cameraId=esp32-p4-cam-01`);
      ws.once("error", reject);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          const parsed = JSON.parse(data.toString());
          if (parsed.type === "error") {
            resolve(parsed);
          }
        }
      });
    });
    assert.equal(errMsg.type, "error");
    assert.ok(errMsg.message.includes("abgelehnt"));
  } finally {
    intercom.closeAll();
    await new Promise((resolve) => httpServer.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
  }
});

test("ensureLocalTlsCredentials generates a valid self-signed cert/key pair and reuses existing files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "local-https-test-"));
  try {
    const first = await ensureLocalTlsCredentials({ certDir: tmpDir });
    assert.equal(first.generated, true);
    assert.ok(first.key.toString("utf8").includes("BEGIN PRIVATE KEY"));
    assert.ok(first.cert.toString("utf8").includes("BEGIN CERTIFICATE"));

    const second = await ensureLocalTlsCredentials({ certDir: tmpDir });
    assert.equal(second.generated, false);
    assert.equal(second.keyPath, first.keyPath);
    assert.equal(second.certPath, first.certPath);

    const info = getCertificateExpirationInfo(first.cert);
    assert.ok(info.daysRemaining > 3000);
    assert.ok(info.validTo);

    let secureContextUpdates = 0;
    const fakeHttpsServer = {
      setSecureContext({ key, cert }) {
        assert.ok(key.length > 0);
        assert.ok(cert.length > 0);
        secureContextUpdates += 1;
      },
    };
    const reloader = startTlsAutoReload(fakeHttpsServer, {
      keyPath: first.keyPath,
      certPath: first.certPath,
      renewThresholdDays: 0,
      checkIntervalMs: 60000,
    });
    try {
      const noChange = await reloader.checkAndReload();
      assert.equal(noChange.reloaded, false);
      assert.equal(secureContextUpdates, 0);

      // Simulate renewed cert by bumping file mtime
      const future = new Date(Date.now() + 5000);
      await fs.utimes(first.certPath, future, future);
      const reloaded = await reloader.checkAndReload();
      assert.equal(reloaded.reloaded, true);
      assert.equal(secureContextUpdates, 1);
    } finally {
      reloader.stop();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("proxyCameraWhep rejects invalid SDP offers and forwards valid offers to MediaMTX", async () => {
  const upstreamServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      assert.equal(req.url, "/esp32-p4-cam-01-webrtc/whep");
      assert.equal(req.headers["content-type"], "application/sdp");
      assert.ok(body.includes("v=0"));
      res.writeHead(201, { "Content-Type": "application/sdp" });
      res.end("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n");
    });
  });

  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstreamServer.address().port;

  const controllerFile = path.join(__dirname, "../src/controllers/cameraController.js");
  const nativeRequire = createRequire(controllerFile);
  const mod = { exports: {} };
  const deps = {
    "../mqttBroker": { topics: new Map(), getClientSnapshot: () => ({ connected: true }), publish: async () => {} },
    "../config/cameraConfig": {
      getCameraConfigs: () => [],
      getCameraConfigById: () => ({
        cameraId: "esp32-p4-cam-01",
        streamPath: "esp32-p4-cam-01",
        webrtcPath: "esp32-p4-cam-01-webrtc",
        mediaMTX: { internalHost: "127.0.0.1", webrtcPort: upstreamPort },
      }),
      getCameraImageProfiles: () => [],
    },
    "../services/esp32TranscodeService": { getEsp32BridgeSnapshot: () => null },
    "../services/cameraTimelapseCaptureService": { getCameraTimelapseCaptureSnapshot: () => null },
    "../services/timelapseService": {},
    "../services/cameraAudioService": {
      getCameraAudioSnapshotSync: () => null,
      getCameraAudioSnapshot: async () => null,
      listAudioClips: async () => [],
      resolveAudioClipFile: async () => null,
      deleteAudioClip: async () => false,
      triggerAudioEvent: async () => null,
      updateSettings: async () => ({}),
    },
  };
  vm.runInNewContext(
    fsSync.readFileSync(controllerFile, "utf8"),
    {
      module: mod,
      fetch,
      AbortSignal,
      require(id) {
        if (Object.hasOwn(deps, id)) return deps[id];
        if (["fs/promises", "path", "crypto"].includes(id)) return nativeRequire(id);
        throw new Error(`Unexpected dependency: ${id}`);
      },
    },
    { filename: controllerFile }
  );

  function makeRes() {
    return {
      statusCode: 200,
      headers: {},
      status(c) { this.statusCode = c; return this; },
      set(k, v) { this.headers[k] = v; return this; },
      json(b) { this.body = b; return this; },
      send(b) { this.body = b; return this; },
    };
  }

  try {
    const badRes = makeRes();
    await mod.exports.proxyCameraWhep({ hostname: "localhost", query: { cameraId: "esp32-p4-cam-01" }, body: "invalid" }, badRes);
    assert.equal(badRes.statusCode, 400);
    assert.equal(badRes.body.error, "invalid_sdp_offer");

    const okRes = makeRes();
    await mod.exports.proxyCameraWhep({ hostname: "localhost", query: { cameraId: "esp32-p4-cam-01" }, body: "v=0\r\ns=-\r\n" }, okRes);
    assert.equal(okRes.statusCode, 201);
    assert.equal(okRes.headers["Content-Type"], "application/sdp");
    assert.ok(String(okRes.body).includes("v=0"));
  } finally {
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});
