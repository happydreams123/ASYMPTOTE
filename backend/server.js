require("dotenv").config();

const express = require("express");
const http = require("http");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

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

// Temporary in-memory state for the prototype. Lobbies disappear when the server restarts.
const activeGuests = new Map();
const lobbies = new Map();

const MAX_PLAYERS = 6;
const LOBBY_CODE_LENGTH = 6;
const LOBBY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const NICKNAME_PATTERN = /^[A-Za-z0-9 _-]{3,16}$/;
const GUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
    socket.leave(code);

    if (lobby.status === "COUNTDOWN") {
        cancelLobbyCountdown(lobby, "A player disconnected or left. The match start was cancelled.");
    }

    if (lobby.players.size === 0) {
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
        publicListChanged = true;

        if (lobby.status === "COUNTDOWN") {
            cancelLobbyCountdown(lobby, "A player left. The match start was cancelled.");
        }

        if (lobby.players.size === 0) {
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

        const existing = activeGuests.get(guestId) || { nickname, sockets: new Set() };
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

    socket.on("match:start", (acknowledge) => {
        const reply = typeof acknowledge === "function" ? acknowledge : () => {};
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
            io.to(code).emit("match:started", {
                startedAt: Date.now(),
                players: [...lobby.players.values()].map((entry) => ({
                    nickname: entry.nickname,
                    isHost: entry.guestId === lobby.hostGuestId
                }))
            });
            broadcastLobbyState(lobby);
            broadcastPublicLobbyList();
            console.log(`Match started in lobby ${code}`);
        }, 3000);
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

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
    console.log(`ASYMPTOTE server running on port ${PORT}`);
});
