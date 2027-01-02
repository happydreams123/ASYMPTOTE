require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { io: createSocketClient } = require("socket.io-client");

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: "10kb" }));

// Browser connections are limited to the official GitHub Pages site and
// local development origins. Native TestLab clients have no Origin header
// and remain allowed. CORS is not authentication; private actions still
// require server-side authorization.
const allowedOrigins = new Set([
    "https://happydreams123.github.io",
    "http://localhost:5500",
    "http://127.0.0.1:5500"
]);

function isAllowedOrigin(origin) {
    if (!origin || allowedOrigins.has(origin)) return true;

    // GitHub Codespaces forwards Live Server (port 5500) and the backend
    // (port 3000) under matching *.app.github.dev hostnames.
    try {
        const parsed = new URL(origin);
        return parsed.protocol === "https:" &&
            parsed.hostname.endsWith("-5500.app.github.dev") &&
            parsed.port === "";
    } catch {
        return false;
    }
}

const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (isAllowedOrigin(origin)) {
                callback(null, true);
            } else {
                callback(new Error("Origin not allowed by ASYMPTOTE."));
            }
        },
        methods: ["GET", "POST"]
    },
    allowRequest: (request, callback) => {
        const origin = request.headers.origin;
        callback(null, isAllowedOrigin(origin));
    }
});

// TestLab authentication is independent of guest nicknames and IDs. Only a
// client presenting the server-held secret during the Socket.IO handshake is
// marked as a controllable test bot.
function isValidTestBotToken(candidate) {
    const expected = process.env.TESTLAB_BOT_TOKEN;
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/i.test(expected)) return false;
    if (typeof candidate !== "string" || !/^[a-f0-9]{64}$/i.test(candidate)) return false;
    const expectedBytes = Buffer.from(expected, "hex");
    const candidateBytes = Buffer.from(candidate, "hex");
    return expectedBytes.length === candidateBytes.length &&
        crypto.timingSafeEqual(expectedBytes, candidateBytes);
}

io.use((socket, next) => {
    const suppliedToken = socket.handshake.auth?.testBotToken;
    if (suppliedToken === undefined) {
        socket.data.isTestBot = false;
        next();
        return;
    }
    if (!isValidTestBotToken(suppliedToken)) {
        next(new Error("TestLab authentication failed."));
        return;
    }
    socket.data.isTestBot = true;
    next();
});

// Temporary in-memory state for the prototype. Lobbies disappear when the server restarts.
const activeGuests = new Map();
const lobbies = new Map();
const developerSpawnedBots = new Map();
const MAX_DEVELOPER_SPAWNED_BOTS = 10;

const MAX_PLAYERS = 6;
const MATCH_ROLES = Object.freeze(["INNOCENT", "IMPOSTOR"]);
const WORLD_WIDTH = 960;
const WORLD_HEIGHT = 540;
const PLAYER_RADIUS = 18;
const PLAYER_SPEED = 180;
const MOVEMENT_TICK_MS = 50;
const STATE_BROADCAST_MS = 100;
const ACTIVE_GAMEPLAY_MS = 10 * 60 * 1000;
const MEETING_MS = 3 * 60 * 1000;
const TESTLAB_ACTIVE_GAMEPLAY_MS = readPositiveTestTimer("TESTLAB_ACTIVE_PHASE_MS", ACTIVE_GAMEPLAY_MS);
const TESTLAB_MEETING_MS = readPositiveTestTimer("TESTLAB_MEETING_PHASE_MS", MEETING_MS);
const WORLD_OBSTACLES = [
    { x: 170, y: 110, width: 160, height: 70 },
    { x: 630, y: 110, width: 160, height: 70 },
    { x: 390, y: 235, width: 180, height: 70 },
    { x: 170, y: 390, width: 160, height: 70 },
    { x: 630, y: 390, width: 160, height: 70 }
];
const LOBBY_CODE_LENGTH = 6;
const LOBBY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NICKNAME_PATTERN = /^[A-Za-z0-9 _-]{3,16}$/;
const GUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readPositiveTestTimer(name, fallback) {
    const raw = process.env[name];
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}


// GitHub OAuth developer authentication. Sessions are intentionally kept in
// memory for this prototype; a Render restart requires the developer to sign in again.
const developerSessions = new Map();
const DEVELOPER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function parseCookies(header = "") {
    const cookies = {};
    for (const part of header.split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0) continue;
        const key = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();
        try {
            cookies[key] = decodeURIComponent(value);
        } catch {
            cookies[key] = "";
        }
    }
    return cookies;
}

function setCookie(res, name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, "Path=" + (options.path || "/"), "HttpOnly", "Secure", "SameSite=Lax"];
    if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
    res.append("Set-Cookie", parts.join("; "));
}

function clearCookie(res, name, cookiePath = "/") {
    res.append("Set-Cookie", `${name}=; Path=${cookiePath}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}

function getDeveloperSession(req) {
    const token = parseCookies(req.headers.cookie)["asymptote_dev_session"];
    if (!token) return null;
    const session = developerSessions.get(token);
    if (!session) return null;
    if (Date.now() - session.createdAt > DEVELOPER_SESSION_TTL_MS) {
        developerSessions.delete(token);
        return null;
    }
    return { token, ...session };
}

function requireDeveloperSession(req, res, next) {
    const session = getDeveloperSession(req);
    if (!session) {
        res.status(401).json({ ok: false, error: "Developer authentication required." });
        return;
    }
    req.developer = session;
    next();
}

function requireSameOriginJson(req, res, next) {
    const origin = req.get("origin");
    const host = req.get("host");
    let validOrigin = false;
    try {
        const parsedOrigin = new URL(origin);
        validOrigin = Boolean(host) && parsedOrigin.host === host &&
            (parsedOrigin.protocol === "https:" || parsedOrigin.protocol === "http:");
    } catch {
        validOrigin = false;
    }
    if (!validOrigin || !req.is("application/json")) {
        res.status(403).json({ ok: false, error: "This developer action must come from the dashboard." });
        return;
    }
    next();
}

app.get("/auth/github", (req, res) => {
    const clientId = process.env.GITHUB_CLIENT_ID;
    if (!clientId) {
        res.status(503).send("GitHub sign-in is not configured yet. Add GITHUB_CLIENT_ID in Render.");
        return;
    }

    const state = crypto.randomBytes(32).toString("hex");
    setCookie(res, "asymptote_oauth_state", state, {
        path: "/auth/github/callback",
        maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000)
    });

    const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", "https://asymptote-backend.onrender.com/auth/github/callback");
    authorizeUrl.searchParams.set("scope", "read:user");
    authorizeUrl.searchParams.set("state", state);
    res.redirect(authorizeUrl.toString());
});

app.get("/auth/github/callback", async (req, res) => {
    const expectedState = parseCookies(req.headers.cookie)["asymptote_oauth_state"];
    const receivedState = typeof req.query.state === "string" ? req.query.state : "";
    clearCookie(res, "asymptote_oauth_state", "/auth/github/callback");

    const validState =
        typeof expectedState === "string" &&
        /^[a-f0-9]{64}$/i.test(expectedState) &&
        typeof receivedState === "string" &&
        /^[a-f0-9]{64}$/i.test(receivedState);

    if (!validState ||
        !crypto.timingSafeEqual(
            Buffer.from(expectedState, "hex"),
            Buffer.from(receivedState, "hex")
        )) {
        res.status(400).send("GitHub sign-in could not be verified. Please try again.");
        return;
    }

    if (typeof req.query.error === "string" || typeof req.query.code !== "string") {
        res.status(401).send("GitHub sign-in was cancelled or denied.");
        return;
    }

    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;
    const allowedUserId = process.env.GITHUB_ALLOWED_USER_ID;

    if (!clientId || !clientSecret || !allowedUserId) {
        res.status(503).send("Developer sign-in is not fully configured. Check Render environment variables.");
        return;
    }

    try {
        const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
            method: "POST",
            headers: {
                "Accept": "application/json",
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                client_id: clientId,
                client_secret: clientSecret,
                code: req.query.code
            })
        });
        const tokenData = await tokenResponse.json();
        if (!tokenResponse.ok || !tokenData.access_token) {
            console.error("GitHub OAuth token exchange failed:", tokenData.error || tokenResponse.status);
            res.status(502).send("GitHub sign-in failed during token exchange.");
            return;
        }

        const userResponse = await fetch("https://api.github.com/user", {
            headers: {
                "Accept": "application/vnd.github+json",
                "Authorization": `Bearer ${tokenData.access_token}`,
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "ASYMPTOTE-Developer-Panel"
            }
        });
        if (!userResponse.ok) {
            res.status(502).send("GitHub account verification failed.");
            return;
        }

        const githubUser = await userResponse.json();
        if (String(githubUser.id) !== String(allowedUserId)) {
            console.warn(`Rejected developer sign-in for GitHub account ID ${githubUser.id}.`);
            res.status(403).send("This GitHub account is not authorized to access the ASYMPTOTE developer panel.");
            return;
        }

        const sessionToken = crypto.randomBytes(32).toString("hex");
        developerSessions.set(sessionToken, {
            githubId: String(githubUser.id),
            login: String(githubUser.login || "developer"),
            avatarUrl: typeof githubUser.avatar_url === "string" ? githubUser.avatar_url : "",
            createdAt: Date.now()
        });
        setCookie(res, "asymptote_dev_session", sessionToken, {
            maxAge: Math.floor(DEVELOPER_SESSION_TTL_MS / 1000)
        });

        // The OAuth access token is deliberately not stored after identity verification.
        res.redirect("/developer/");
    } catch (error) {
        console.error("GitHub OAuth callback error:", error.message);
        res.status(502).send("GitHub sign-in could not be completed. Please try again.");
    }
});

app.get("/auth/me", requireDeveloperSession, (req, res) => {
    res.json({
        ok: true,
        user: {
            githubId: req.developer.githubId,
            login: req.developer.login,
            avatarUrl: req.developer.avatarUrl
        }
    });
});

app.post("/auth/logout", requireDeveloperSession, (req, res) => {
    developerSessions.delete(req.developer.token);
    clearCookie(res, "asymptote_dev_session");
    res.json({ ok: true });
});

app.use("/developer", express.static(path.join(__dirname, "developer")));

app.get("/", (req, res) => {
    res.json({
        message: "ASYMPTOTE backend is running!",
        status: "online"
    });
});

app.get("/health", (req, res) => {
    res.json({ status: "healthy" });
});

function makeLobbyCode() {
    let code;
    do {
        code = "";
        for (let i = 0; i < LOBBY_CODE_LENGTH; i++) {
            code += LOBBY_CODE_ALPHABET[
                crypto.randomInt(0, LOBBY_CODE_ALPHABET.length)
            ];
        }
    } while (lobbies.has(code));
    return code;
}

function getPublicLobbyList() {
    return [...lobbies.values()]
        .filter((lobby) => !lobby.isPrivate)
        .map((lobby) => ({
            code: lobby.code,
            name: lobby.name,
            playerCount: lobby.players.size,
            maxPlayers: MAX_PLAYERS,
            status: lobby.status || "WAITING",
            hostNickname: lobby.players.get(lobby.hostGuestId)?.nickname || "Unknown"
        }));
}

function broadcastPublicLobbyList() {
    io.emit("lobbies:public", getPublicLobbyList());
}


// Read-only developer overview. This endpoint includes private lobbies and is
// protected by the server-side GitHub-account allowlist session.
app.get("/developer/api/overview", requireDeveloperSession, (req, res) => {
    const connectedPlayers = [...activeGuests.entries()].map(([guestId, guest]) => ({
        guestId,
        nickname: guest.nickname,
        connectionCount: guest.sockets.size,
        isTestBot: guest.isTestBot === true
    }));

    const allLobbies = [...lobbies.values()].map((lobby) => ({
        code: lobby.code,
        name: lobby.name,
        visibility: lobby.isPrivate ? "PRIVATE" : "PUBLIC",
        status: lobby.status || "WAITING",
        playerCount: lobby.players.size,
        maxPlayers: MAX_PLAYERS,
        hostNickname: lobby.players.get(lobby.hostGuestId)?.nickname || "Unknown",
        players: [...lobby.players.values()].map((player) => ({
            nickname: player.nickname,
            isHost: player.guestId === lobby.hostGuestId
        }))
    }));

    res.json({
        ok: true,
        connectedPlayerCount: connectedPlayers.length,
        lobbyCount: allLobbies.length,
        connectedPlayers,
        lobbies: allLobbies
    });
});

function getConnectedTestBot(guestId) {
    if (typeof guestId !== "string" || !GUEST_ID_PATTERN.test(guestId)) return null;
    const guest = activeGuests.get(guestId);
    if (!guest || guest.isTestBot !== true) return null;

    const candidates = [...guest.sockets]
        .map((socketId) => io.sockets.sockets.get(socketId))
        .filter((candidate) => candidate && candidate.connected && candidate.data.isTestBot === true && candidate.data.guestId === guestId);
    const socket = candidates.find((candidate) => candidate.data.lobbyCode) || candidates[0];
    return socket ? { guest, socket } : null;
}

app.post("/developer/api/bots/spawn", requireDeveloperSession, requireSameOriginJson, async (req, res) => {
    const botToken = process.env.TESTLAB_BOT_TOKEN;
    if (typeof botToken !== "string" || !/^[a-f0-9]{64}$/i.test(botToken)) {
        res.status(503).json({ ok: false, error: "TestLab bot authentication is not configured on the server." });
        return;
    }
    if (developerSpawnedBots.size >= MAX_DEVELOPER_SPAWNED_BOTS) {
        res.status(429).json({ ok: false, error: `The developer spawn limit is ${MAX_DEVELOPER_SPAWNED_BOTS} active panel-spawned bots.` });
        return;
    }

    const guestId = crypto.randomUUID();
    let nickname;
    do {
        nickname = `TL-Panel${crypto.randomInt(100000, 1000000)}`;
    } while (findNicknameOwner(nickname));

    // The bot connects back to this same server. Its private token stays inside
    // the backend process and is never returned to the browser.
    const botSocket = createSocketClient(`http://127.0.0.1:${PORT}`, {
        autoConnect: false,
        reconnection: false,
        auth: { testBotToken: botToken },
        timeout: 5000,
        transports: ["websocket"]
    });
    developerSpawnedBots.set(guestId, botSocket);
    botSocket.once("disconnect", () => {
        if (developerSpawnedBots.get(guestId) === botSocket) developerSpawnedBots.delete(guestId);
    });

    const registration = await new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ ok: false, error: "The server-side bot connection timed out." }), 10000);
        botSocket.once("connect_error", (error) => finish({ ok: false, error: error.message || "The server-side bot could not connect." }));
        botSocket.once("connect", () => {
            botSocket.timeout(5000).emit("identity:register", { guestId, nickname }, (error, response) => {
                if (error) finish({ ok: false, error: "The server-side bot registration timed out." });
                else if (!response?.ok) finish({ ok: false, error: response?.error || "The server rejected the new bot." });
                else finish({ ok: true, nickname: response.nickname });
            });
        });
        botSocket.connect();
    });

    if (!registration.ok) {
        developerSpawnedBots.delete(guestId);
        botSocket.disconnect();
        res.status(502).json({ ok: false, error: registration.error });
        return;
    }

    console.log(`DEVELOPER ACTION: TestLab bot ${nickname} spawned by @${req.developer.login}`);
    res.status(201).json({ ok: true, guestId, nickname, message: `${nickname} spawned successfully.` });
});

app.get("/developer/api/bots", requireDeveloperSession, (req, res) => {
    const bots = [];
    for (const [guestId, guest] of activeGuests) {
        if (guest.isTestBot !== true) continue;
        let currentLobby = null;
        for (const lobby of lobbies.values()) {
            const player = lobby.players.get(guestId);
            if (player) {
                currentLobby = { code: lobby.code, name: lobby.name, status: lobby.status };
                break;
            }
        }
        bots.push({
            guestId,
            nickname: guest.nickname,
            connectionCount: guest.sockets.size,
            connected: getConnectedTestBot(guestId) !== null,
            currentLobby
        });
    }
    res.json({ ok: true, bots });
});

app.post("/developer/api/bots/:guestId/join", requireDeveloperSession, requireSameOriginJson, (req, res) => {
    const { guestId } = req.params;
    const bot = getConnectedTestBot(guestId);
    if (!bot) {
        res.status(404).json({ ok: false, error: "That authenticated TestLab bot is not connected." });
        return;
    }

    const code = typeof req.body?.lobbyCode === "string" ? req.body.lobbyCode.trim().toUpperCase() : "";
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
        res.status(400).json({ ok: false, error: "Choose a valid lobby." });
        return;
    }
    if (bot.socket.data.lobbyCode) {
        res.status(409).json({ ok: false, error: "The bot must leave its current lobby first." });
        return;
    }

    const lobby = lobbies.get(code);
    if (!lobby) {
        res.status(404).json({ ok: false, error: "That lobby does not exist or has closed." });
        return;
    }
    if (lobby.status !== "WAITING") {
        res.status(409).json({ ok: false, error: "Bots can only join lobbies that are waiting." });
        return;
    }
    if (lobby.players.has(guestId)) {
        res.status(409).json({ ok: false, error: "That bot is already listed in this lobby." });
        return;
    }
    if (lobby.players.size >= MAX_PLAYERS) {
        res.status(409).json({ ok: false, error: "That lobby is full." });
        return;
    }

    lobby.players.set(guestId, {
        guestId,
        nickname: bot.guest.nickname,
        socketId: bot.socket.id
    });
    bot.socket.data.lobbyCode = code;
    bot.socket.join(code);

    console.log(`DEVELOPER ACTION: TestLab bot ${bot.guest.nickname} joined lobby ${code} (by @${req.developer.login})`);
    broadcastLobbyState(lobby);
    broadcastPublicLobbyList();
    res.json({ ok: true, message: `${bot.guest.nickname} joined ${lobby.name} (${code}).` });
});

app.post("/developer/api/bots/:guestId/leave", requireDeveloperSession, requireSameOriginJson, (req, res) => {
    const { guestId } = req.params;
    const bot = getConnectedTestBot(guestId);
    if (!bot) {
        res.status(404).json({ ok: false, error: "That authenticated TestLab bot is not connected." });
        return;
    }
    if (!bot.socket.data.lobbyCode) {
        res.json({ ok: true, message: `${bot.guest.nickname} is not in a lobby.` });
        return;
    }

    const oldCode = bot.socket.data.lobbyCode;
    removePlayerFromLobby(bot.socket);
    console.log(`DEVELOPER ACTION: TestLab bot ${bot.guest.nickname} left lobby ${oldCode} (by @${req.developer.login})`);
    res.json({ ok: true, message: `${bot.guest.nickname} left lobby ${oldCode}.` });
});

app.post("/developer/api/bots/:guestId/disconnect", requireDeveloperSession, requireSameOriginJson, (req, res) => {
    const { guestId } = req.params;
    const bot = getConnectedTestBot(guestId);
    if (!bot) {
        res.status(404).json({ ok: false, error: "That authenticated TestLab bot is not connected." });
        return;
    }

    const sockets = [...bot.guest.sockets]
        .map((socketId) => io.sockets.sockets.get(socketId))
        .filter((candidate) => candidate && candidate.data.isTestBot === true && candidate.data.guestId === guestId);
    const nickname = bot.guest.nickname;
    const lobbyCodes = [...lobbies.values()]
        .filter((lobby) => lobby.players.has(guestId))
        .map((lobby) => lobby.code);

    removeGuestFromAllLobbies(guestId);
    for (const candidate of sockets) {
        for (const code of lobbyCodes) candidate.leave(code);
        candidate.data.lobbyCode = null;
        candidate.data.guestId = null;
        candidate.data.nickname = null;
    }
    activeGuests.delete(guestId);
    for (const candidate of sockets) candidate.disconnect(true);

    console.log(`DEVELOPER ACTION: TestLab bot ${nickname} disconnected (${sockets.length} connection(s)) by @${req.developer.login}`);
    res.json({ ok: true, message: `${nickname} disconnected.` });
});


function normalizeNickname(nickname) {
    return nickname.trim().toLowerCase();
}

function findNicknameOwner(nickname, exceptGuestId = null) {
    const normalized = normalizeNickname(nickname);

    for (const [guestId, guest] of activeGuests) {
        if (guestId !== exceptGuestId && normalizeNickname(guest.nickname) === normalized) {
            return guestId;
        }
    }

    return null;
}

function makeLobbyState(lobby) {
    return {
        code: lobby.code,
        name: lobby.name,
        isPrivate: lobby.isPrivate,
        maxPlayers: MAX_PLAYERS,
        status: lobby.status || "WAITING",
        players: [...lobby.players.values()].map((player) => ({
            nickname: player.nickname,
            isHost: player.guestId === lobby.hostGuestId
        }))
    };
}

function broadcastLobbyState(lobby) {
    io.to(lobby.code).emit("lobby:state", makeLobbyState(lobby));
}

function circleHitsRect(x, y, radius, rect) {
    const nearestX = Math.max(rect.x, Math.min(x, rect.x + rect.width));
    const nearestY = Math.max(rect.y, Math.min(y, rect.y + rect.height));
    const dx = x - nearestX;
    const dy = y - nearestY;
    return dx * dx + dy * dy < radius * radius;
}

function movePlayerTo(player, nextX, nextY) {
    const clampedX = Math.max(PLAYER_RADIUS, Math.min(WORLD_WIDTH - PLAYER_RADIUS, nextX));
    const clampedY = Math.max(PLAYER_RADIUS, Math.min(WORLD_HEIGHT - PLAYER_RADIUS, nextY));

    for (const obstacle of WORLD_OBSTACLES) {
        if (circleHitsRect(clampedX, player.y, PLAYER_RADIUS, obstacle)) {
            return [player.x, clampedY];
        }
        if (circleHitsRect(player.x, clampedY, PLAYER_RADIUS, obstacle)) {
            return [clampedX, player.y];
        }
    }

    return [clampedX, clampedY];
}

function makeSpawnPositions(count) {
    const spawns = [
        { x: 90, y: 90 }, { x: 870, y: 90 },
        { x: 90, y: 450 }, { x: 870, y: 450 },
        { x: 480, y: 90 }, { x: 480, y: 450 }
    ];
    return spawns.slice(0, count);
}

function beginActiveGameplayPeriod(lobby) {
    if (lobby.status !== "PLAYING" || !lobby.match) return;
    for (const player of lobby.match.players.values()) {
        player.inputX = 0;
        player.inputY = 0;
    }
    lobby.match.phase = "ACTIVE";
    lobby.match.markUsed = false;
    lobby.match.markedGuestId = null;
    lobby.match.phaseEndsAt = Date.now() + TESTLAB_ACTIVE_GAMEPLAY_MS;
    if (lobby.match.phaseTimer) clearTimeout(lobby.match.phaseTimer);
    lobby.match.phaseTimer = setTimeout(() => endActiveGameplayPeriod(lobby), TESTLAB_ACTIVE_GAMEPLAY_MS);
    io.to(lobby.code).emit("match:phase", {
        phase: "ACTIVE",
        phaseEndsAt: lobby.match.phaseEndsAt
    });
}

function endActiveGameplayPeriod(lobby) {
    const currentLobby = lobbies.get(lobby.code);
    if (currentLobby !== lobby || lobby.status !== "PLAYING" || !lobby.match) return;
    if (lobby.match.phase !== "ACTIVE") return;

    for (const player of lobby.match.players.values()) {
        player.inputX = 0;
        player.inputY = 0;
    }
    let eliminatedGuestId = null;
    if (lobby.match.markedGuestId) {
        const marked = lobby.match.players.get(lobby.match.markedGuestId);
        if (marked?.alive) {
            marked.alive = false;
            marked.inputX = 0;
            marked.inputY = 0;
            eliminatedGuestId = marked.guestId;
        }
    }
    lobby.match.markedGuestId = null;
    lobby.match.phase = "MEETING";
    lobby.match.phaseEndsAt = Date.now() + TESTLAB_MEETING_MS;
    if (eliminatedGuestId) {
        io.to(lobby.code).emit("match:eliminated", { guestId: eliminatedGuestId });
    }
    io.to(lobby.code).emit("match:phase", {
        phase: "MEETING",
        phaseEndsAt: lobby.match.phaseEndsAt
    });

    lobby.match.phaseTimer = setTimeout(() => beginActiveGameplayPeriod(lobby), TESTLAB_MEETING_MS);
}

function initializeMatch(lobby) {
    const spawns = makeSpawnPositions(lobby.players.size);
    const playerEntries = [...lobby.players.entries()];
    const impostorIndex = crypto.randomInt(0, playerEntries.length);
    lobby.match = {
        startedAt: Date.now(),
        phase: "ACTIVE",
        phaseEndsAt: 0,
        phaseTimer: null,
        players: new Map(),
        markedGuestId: null,
        markUsed: false,
        movementTimer: null,
        broadcastTimer: null
    };

    playerEntries.forEach(([guestId, lobbyPlayer], index) => {
        const spawn = spawns[index];
        lobby.match.players.set(guestId, {
            guestId,
            nickname: lobbyPlayer.nickname,
            role: index === impostorIndex ? "IMPOSTOR" : "INNOCENT",
            x: spawn.x,
            y: spawn.y,
            facingX: 0,
            facingY: 1,
            inputX: 0,
            inputY: 0,
            lastMovementAt: 0,
            alive: true
        });
    });

    lobby.match.movementTimer = setInterval(() => {
        const currentLobby = lobbies.get(lobby.code);
        if (currentLobby !== lobby || lobby.status !== "PLAYING") return;

        for (const player of lobby.match.players.values()) {
            if (!player.alive || lobby.match.phase !== "ACTIVE") continue;
            const magnitude = Math.hypot(player.inputX, player.inputY);
            if (magnitude === 0) continue;
            const dx = player.inputX / magnitude;
            const dy = player.inputY / magnitude;
            const [nextX, nextY] = movePlayerTo(
                player,
                player.x + dx * PLAYER_SPEED * MOVEMENT_TICK_MS / 1000,
                player.y + dy * PLAYER_SPEED * MOVEMENT_TICK_MS / 1000
            );
            player.x = nextX;
            player.y = nextY;
            player.facingX = dx;
            player.facingY = dy;
        }
    }, MOVEMENT_TICK_MS);

    lobby.match.broadcastTimer = setInterval(() => {
        const currentLobby = lobbies.get(lobby.code);
        if (currentLobby !== lobby || lobby.status !== "PLAYING") return;
        io.to(lobby.code).emit("match:state", {
            serverTime: Date.now(),
            phase: lobby.match.phase,
            phaseEndsAt: lobby.match.phaseEndsAt,
            world: {
                width: WORLD_WIDTH,
                height: WORLD_HEIGHT,
                obstacles: WORLD_OBSTACLES
            },
            players: [...lobby.match.players.values()].filter((player) => player.alive).map((player) => ({
                guestId: player.guestId,
                x: Math.round(player.x * 10) / 10,
                y: Math.round(player.y * 10) / 10,
                facingX: player.facingX,
                facingY: player.facingY
            }))
        });
    }, STATE_BROADCAST_MS);

    beginActiveGameplayPeriod(lobby);
}

function stopMatch(lobby) {
    if (lobby?.match?.movementTimer) clearInterval(lobby.match.movementTimer);
    if (lobby?.match?.broadcastTimer) clearInterval(lobby.match.broadcastTimer);
    if (lobby?.match?.phaseTimer) clearTimeout(lobby.match.phaseTimer);
    if (lobby?.match) lobby.match.phaseTimer = null;
}

function cancelLobbyCountdown(lobby, reason) {
    if (!lobby || lobby.status !== "COUNTDOWN") return;
    if (lobby.countdownTimer) clearTimeout(lobby.countdownTimer);
    lobby.countdownTimer = null;
    lobby.status = "WAITING";
    io.to(lobby.code).emit("match:countdown-cancelled", {
        reason: reason || "A player disconnected. The match start was cancelled."
    });
    broadcastLobbyState(lobby);
    broadcastPublicLobbyList();
    console.log(`Match countdown cancelled in lobby ${lobby.code}: ${reason || "cancelled"}`);
}

function removePlayerFromLobby(socket) {
    const code = socket.data.lobbyCode;
    const guestId = socket.data.guestId;
    socket.data.lobbyCode = null;
    if (!code || !guestId) return;

    const lobby = lobbies.get(code);
    if (!lobby) return;

    const player = lobby.players.get(guestId);
    // A stale socket must not remove a newer connection using the same guest ID.
    if (!player || player.socketId !== socket.id) return;

    lobby.players.delete(guestId);
    if (lobby.match?.players) {
        lobby.match.players.delete(guestId);
        if (lobby.match.markedGuestId === guestId) lobby.match.markedGuestId = null;
    }
    socket.leave(code);

    if (lobby.status === "COUNTDOWN") {
        cancelLobbyCountdown(lobby, "A player disconnected or left. The match start was cancelled.");
    }

    if (lobby.players.size === 0) {
        stopMatch(lobby);
        lobbies.delete(code);
        console.log(`Empty lobby destroyed: ${code}`);
    } else {
        if (lobby.hostGuestId === guestId) {
            lobby.hostGuestId = lobby.players.keys().next().value;
            console.log(`Host transferred in lobby ${code}`);
        }
        broadcastLobbyState(lobby);
    }
    broadcastPublicLobbyList();
}

// Remove a guest from every lobby before forgetting its identity. A guest can
// have more than one active socket, so cleaning only the requesting socket
// could leave another socket's player entry behind as a ghost.
function removeGuestFromAllLobbies(guestId) {
    if (!guestId) return;
    let publicListChanged = false;

    for (const [code, lobby] of lobbies) {
        if (!lobby.players.has(guestId)) continue;

        lobby.players.delete(guestId);
        if (lobby.match?.players) {
            lobby.match.players.delete(guestId);
            if (lobby.match.markedGuestId === guestId) lobby.match.markedGuestId = null;
        }
        publicListChanged = true;

        if (lobby.status === "COUNTDOWN") {
            cancelLobbyCountdown(lobby, "A player left. The match start was cancelled.");
        }

        if (lobby.players.size === 0) {
            stopMatch(lobby);
            lobbies.delete(code);
            console.log(`Empty lobby destroyed: ${code}`);
            continue;
        }

        if (lobby.hostGuestId === guestId) {
            lobby.hostGuestId = lobby.players.keys().next().value;
            console.log(`Host transferred in lobby ${code}`);
        }
        broadcastLobbyState(lobby);
    }

    if (publicListChanged) broadcastPublicLobbyList();
}

function requireRegisteredIdentity(socket, reply) {
    if (!socket.data.guestId || !socket.data.nickname) {
        reply({ ok: false, error: "Choose and save a nickname before using lobbies." });
        return false;
    }
    return true;
}

io.on("connection", (socket) => {
    console.log(`Player connected: ${socket.id}`);

    socket.emit("server:welcome", {
        message: "Welcome to ASYMPTOTE!"
    });
    socket.emit("lobbies:public", getPublicLobbyList());

    socket.on("identity:register", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        const guestId = typeof payload?.guestId === "string" ? payload.guestId : "";
        const nickname = typeof payload?.nickname === "string" ? payload.nickname.trim() : "";

        if (!GUEST_ID_PATTERN.test(guestId)) {
            reply({ ok: false, error: "Invalid guest ID." });
            return;
        }

        if (!NICKNAME_PATTERN.test(nickname)) {
            reply({ ok: false, error: "Nickname must be 3–16 permitted characters." });
            return;
        }

        const existingGuest = activeGuests.get(guestId);
        if (existingGuest && existingGuest.isTestBot !== (socket.data.isTestBot === true)) {
            reply({ ok: false, error: "This guest identity is already registered by a different client type." });
            return;
        }

        // Enforce nickname uniqueness across all active guests on this server.
        // A guest may keep or update its own nickname.
        const nicknameOwner = findNicknameOwner(nickname, guestId);
        if (nicknameOwner) {
            reply({
                ok: false,
                error: "That nickname is already in use on this server. Choose a different nickname."
            });
            return;
        }

        if (socket.data.guestId && socket.data.guestId !== guestId) {
            removePlayerFromLobby(socket);
            const previous = activeGuests.get(socket.data.guestId);
            if (previous) {
                previous.sockets.delete(socket.id);
                if (previous.sockets.size === 0) activeGuests.delete(socket.data.guestId);
            }
        }

        const existing = activeGuests.get(guestId) || {
            nickname,
            sockets: new Set(),
            isTestBot: socket.data.isTestBot === true
        };
        existing.nickname = nickname;
        existing.sockets.add(socket.id);
        activeGuests.set(guestId, existing);

        socket.data.guestId = guestId;
        socket.data.nickname = nickname;

        const lobby = socket.data.lobbyCode ? lobbies.get(socket.data.lobbyCode) : null;
        if (lobby && lobby.players.has(guestId)) {
            lobby.players.get(guestId).nickname = nickname;
            broadcastLobbyState(lobby);
        }

        console.log(`Guest registered: ${nickname} (${guestId})`);
        reply({ ok: true, guestId, nickname });
        broadcastPublicLobbyList();
    });

    socket.on("lobbies:request", () => {
        socket.emit("lobbies:public", getPublicLobbyList());
    });

    socket.on("lobby:create", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        if (!requireRegisteredIdentity(socket, reply)) return;

        if (socket.data.lobbyCode) {
            reply({ ok: false, error: "Leave your current lobby before creating another." });
            return;
        }

        const name = typeof payload?.name === "string" ? payload.name.trim() : "";
        if (name.length < 3 || name.length > 24) {
            reply({ ok: false, error: "Lobby names must be 3–24 characters." });
            return;
        }

        const code = makeLobbyCode();
        const lobby = {
            code,
            name,
            isPrivate: payload?.isPrivate === true,
            hostGuestId: socket.data.guestId,
            status: "WAITING",
            countdownTimer: null,
            players: new Map()
        };

        lobby.players.set(socket.data.guestId, {
            guestId: socket.data.guestId,
            nickname: socket.data.nickname,
            socketId: socket.id
        });

        lobbies.set(code, lobby);
        socket.data.lobbyCode = code;
        socket.join(code);

        console.log(`Lobby created [${lobby.isPrivate ? "PRIVATE" : "PUBLIC"}]: ${name} (${code})`);
        reply({ ok: true, lobby: makeLobbyState(lobby) });
        broadcastLobbyState(lobby);
        broadcastPublicLobbyList();
    });

    socket.on("lobby:join", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        if (!requireRegisteredIdentity(socket, reply)) return;

        if (socket.data.lobbyCode) {
            reply({ ok: false, error: "Leave your current lobby before joining another." });
            return;
        }

        const code = typeof payload?.code === "string"
            ? payload.code.trim().toUpperCase()
            : "";

        if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
            reply({ ok: false, error: "Enter a valid 6-character lobby code." });
            return;
        }

        const lobby = lobbies.get(code);
        if (!lobby) {
            reply({ ok: false, error: "That lobby does not exist or has closed." });
            return;
        }

        if (lobby.status !== "WAITING") {
            reply({ ok: false, error: "This lobby is starting or the match has already begun." });
            return;
        }

        if (lobby.players.has(socket.data.guestId)) {
            reply({ ok: false, error: "Your guest identity is already in this lobby." });
            return;
        }

        if (lobby.players.size >= MAX_PLAYERS) {
            reply({ ok: false, error: "That lobby is full." });
            return;
        }

        lobby.players.set(socket.data.guestId, {
            guestId: socket.data.guestId,
            nickname: socket.data.nickname,
            socketId: socket.id
        });

        socket.data.lobbyCode = code;
        socket.join(code);

        console.log(`Guest ${socket.data.nickname} joined lobby ${code}`);
        reply({ ok: true, lobby: makeLobbyState(lobby) });
        broadcastLobbyState(lobby);
        broadcastPublicLobbyList();
    });

    socket.on("match:start", (payload, acknowledge) => {
        const reply = typeof payload === "function"
            ? payload
            : (typeof acknowledge === "function" ? acknowledge : () => {});
        if (!requireRegisteredIdentity(socket, reply)) return;

        const code = socket.data.lobbyCode;
        const lobby = code ? lobbies.get(code) : null;
        if (!lobby) {
            reply({ ok: false, error: "You are not in a lobby." });
            return;
        }

        const player = lobby.players.get(socket.data.guestId);
        if (!player || player.socketId !== socket.id) {
            reply({ ok: false, error: "Your active lobby connection could not be verified." });
            return;
        }

        if (lobby.hostGuestId !== socket.data.guestId) {
            reply({ ok: false, error: "Only the host can start the match." });
            return;
        }

        if (lobby.status !== "WAITING") {
            reply({ ok: false, error: "This match is already starting or has started." });
            return;
        }

        if (lobby.players.size < 2) {
            reply({ ok: false, error: "At least 2 players are required to start." });
            return;
        }

        const countdownEndsAt = Date.now() + 3000;
        lobby.status = "COUNTDOWN";
        io.to(code).emit("match:countdown", { countdownEndsAt });
        broadcastLobbyState(lobby);
        broadcastPublicLobbyList();
        reply({ ok: true, countdownEndsAt });

        lobby.countdownTimer = setTimeout(() => {
            const currentLobby = lobbies.get(code);
            if (currentLobby !== lobby || lobby.status !== "COUNTDOWN") return;

            // Revalidate immediately before entering the match.
            const hostStillPresent = lobby.players.has(lobby.hostGuestId);
            if (!hostStillPresent || lobby.players.size < 2) {
                cancelLobbyCountdown(lobby, "The lobby is no longer ready. The match start was cancelled.");
                return;
            }

            lobby.status = "PLAYING";
            lobby.countdownTimer = null;
            initializeMatch(lobby);
            io.to(code).emit("match:started", {
                startedAt: Date.now(),
                players: [...lobby.players.values()].map((entry) => ({
                    guestId: entry.guestId,
                    isHost: entry.guestId === lobby.hostGuestId
                }))
            });
            for (const player of lobby.match.players.values()) {
                const lobbyPlayer = lobby.players.get(player.guestId);
                io.to(lobbyPlayer.socketId).emit("match:role", { role: player.role });
            }
            broadcastLobbyState(lobby);
            broadcastPublicLobbyList();
            console.log(`Match started in lobby ${code}`);
        }, 3000);
    });

    socket.on("game:move", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        const code = socket.data.lobbyCode;
        const lobby = code ? lobbies.get(code) : null;
        const guestId = socket.data.guestId;
        if (!lobby || lobby.status !== "PLAYING" || !lobby.match) {
            reply({ ok: false, error: "The match is not active." });
            return;
        }
        if (lobby.match.phase !== "ACTIVE") {
            reply({ ok: false, error: "Movement is only active during gameplay periods." });
            return;
        }

        const player = lobby.match.players.get(guestId);
        if (!player) {
            reply({ ok: false, error: "You are not a participant in this match." });
            return;
        }
        if (!player.alive) {
            reply({ ok: false, error: "Eliminated players cannot move." });
            return;
        }

        const inputX = typeof payload?.x === "number" ? payload.x : 0;
        const inputY = typeof payload?.y === "number" ? payload.y : 0;
        if (!Number.isFinite(inputX) || !Number.isFinite(inputY) ||
            Math.abs(inputX) > 1 || Math.abs(inputY) > 1) {
            reply({ ok: false, error: "Invalid movement input." });
            return;
        }

        const now = Date.now();
        if (now - player.lastMovementAt < 35) {
            reply({ ok: false, error: "Movement input is being sent too quickly." });
            return;
        }
        player.lastMovementAt = now;
        player.inputX = inputX;
        player.inputY = inputY;
        reply({ ok: true, x: player.x, y: player.y });
    });

    socket.on("match:impostor:mark", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        if (!requireRegisteredIdentity(socket, reply)) return;

        const code = socket.data.lobbyCode;
        const lobby = code ? lobbies.get(code) : null;
        const guestId = socket.data.guestId;
        if (!lobby || lobby.status !== "PLAYING" || !lobby.match) {
            reply({ ok: false, error: "The match is not active." });
            return;
        }
        if (lobby.match.phase !== "ACTIVE") {
            reply({ ok: false, error: "Marking is only available during active gameplay." });
            return;
        }

        const impostor = lobby.match.players.get(guestId);
        const lobbyImpostor = lobby.players.get(guestId);
        if (!lobbyImpostor || lobbyImpostor.socketId !== socket.id ||
            !impostor || !impostor.alive || impostor.role !== "IMPOSTOR") {
            reply({ ok: false, error: "Only the assigned living Impostor can mark a player." });
            return;
        }
        if (lobby.match.markUsed) {
            reply({ ok: false, error: "The Impostor has already marked one player this gameplay period." });
            return;
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
            typeof payload.targetGuestId !== "string" ||
            Object.keys(payload).length !== 1) {
            reply({ ok: false, error: "A valid targetGuestId is required." });
            return;
        }

        const targetGuestId = payload.targetGuestId;
        if (targetGuestId === guestId) {
            reply({ ok: false, error: "The Impostor cannot mark themselves." });
            return;
        }
        const target = lobby.match.players.get(targetGuestId);
        const lobbyTarget = lobby.players.get(targetGuestId);
        const targetSocket = lobbyTarget ? io.sockets.sockets.get(lobbyTarget.socketId) : null;
        if (!target || !target.alive || !lobbyTarget ||
            !targetSocket || targetSocket.data.guestId !== targetGuestId) {
            reply({ ok: false, error: "The target is not a valid connected living player." });
            return;
        }

        lobby.match.markUsed = true;
        lobby.match.markedGuestId = targetGuestId;
        reply({
            ok: true,
            targetGuestId,
            phaseEndsAt: lobby.match.phaseEndsAt
        });
    });

    socket.on("match:role:request", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        if (!requireRegisteredIdentity(socket, reply)) return;

        if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
            Object.keys(payload).length !== 0) {
            reply({ ok: false, error: "Invalid role request." });
            return;
        }

        const code = socket.data.lobbyCode;
        const lobby = code ? lobbies.get(code) : null;
        if (!lobby || lobby.status !== "PLAYING" || !lobby.match) {
            reply({ ok: false, error: "The match is not active." });
            return;
        }

        const guestId = socket.data.guestId;
        const lobbyPlayer = lobby.players.get(guestId);
        const matchPlayer = lobby.match.players.get(guestId);
        if (!lobbyPlayer || lobbyPlayer.socketId !== socket.id || !matchPlayer) {
            reply({ ok: false, error: "Your active match connection could not be verified." });
            return;
        }
        if (!MATCH_ROLES.includes(matchPlayer.role)) {
            reply({ ok: false, error: "Your role is unavailable." });
            return;
        }

        reply({ ok: true, role: matchPlayer.role });
    });

    socket.on("lobby:leave", (acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        if (!socket.data.lobbyCode) {
            reply({ ok: true });
            return;
        }

        removePlayerFromLobby(socket);
        reply({ ok: true });
    });

    socket.on("identity:forget", (payload, acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
        const guestId = typeof payload?.guestId === "string" ? payload.guestId : "";

        if (!guestId || guestId !== socket.data.guestId) {
            reply({ ok: false, error: "This connection does not own that guest identity." });
            return;
        }

        // Remove this identity from every lobby before clearing it from sockets.
        removeGuestFromAllLobbies(guestId);
        socket.data.lobbyCode = null;

        const guest = activeGuests.get(guestId);
        if (guest) {
            for (const socketId of guest.sockets) {
                const connectedSocket = io.sockets.sockets.get(socketId);
                if (connectedSocket) {
                    connectedSocket.data.guestId = null;
                    connectedSocket.data.nickname = null;
                }
            }
            activeGuests.delete(guestId);
        }

        socket.data.guestId = null;
        socket.data.nickname = null;

        console.log(`Guest identity forgotten: ${guestId}`);
        reply({ ok: true });
        broadcastPublicLobbyList();
    });

    socket.on("disconnect", () => {
        removePlayerFromLobby(socket);

        const guestId = socket.data.guestId;
        if (guestId) {
            const guest = activeGuests.get(guestId);
            if (guest) {
                guest.sockets.delete(socket.id);
                if (guest.sockets.size === 0) activeGuests.delete(guestId);
            }
        }

        console.log(`Player disconnected: ${socket.id}`);
    });
});

server.listen(PORT, "0.0.0.0", () => {
    console.log(`ASYMPTOTE server running on port ${PORT}`);
});
