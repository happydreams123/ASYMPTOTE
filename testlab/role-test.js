const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const { io } = require("socket.io-client");
const path = require("path");

const token = "b".repeat(64);
const port = 3108;
const serverUrl = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [path.join(__dirname, "..", "backend", "server.js")], {
    cwd: path.join(__dirname, "..", "backend"),
    env: { ...process.env, PORT: String(port), TESTLAB_BOT_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"]
});

const clients = [];
const lobbyPlayers = 6;
let finished = false;
let timeout;

function finish(code, message) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    for (const client of clients) client.disconnect();
    server.kill("SIGTERM");
    if (message) console.log(message);
    process.exitCode = code;
}

function connectClient() {
    const socket = io(serverUrl, {
        transports: ["websocket"],
        auth: { testBotToken: token }
    });
    clients.push(socket);
    return new Promise((resolve, reject) => {
        socket.once("connect", () => resolve(socket));
        socket.once("connect_error", reject);
    });
}

function emitAck(socket, event, payload) {
    return new Promise((resolve, reject) => {
        socket.timeout(5000).emit(event, payload, (error, response) => {
            if (error) reject(new Error(`${event} acknowledgement timed out`));
            else resolve(response);
        });
    });
}

function onceEvent(socket, eventName, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off(eventName, handleEvent);
            reject(new Error(`${eventName} event timed out`));
        }, timeoutMs);
        const handleEvent = (event) => {
            clearTimeout(timer);
            socket.off(eventName, handleEvent);
            resolve(event);
        };
        socket.once(eventName, handleEvent);
    });
}

function containsRole(value) {
    if (!value || typeof value !== "object") return false;
    if (value.role !== undefined) return true;
    return Object.values(value).some((entry) => containsRole(entry));
}

async function register(socket, index) {
    const response = await emitAck(socket, "identity:register", {
        guestId: randomUUID(),
        nickname: `RoleBot${index + 1}`
    });
    if (!response?.ok) throw new Error(`Registration failed: ${response?.error}`);
    socket.guestId = response.guestId;
}

async function run() {
    await new Promise((resolve, reject) => {
        const ready = setTimeout(() => reject(new Error("Backend did not start")), 5000);
        server.stdout.on("data", (data) => {
            if (String(data).includes("ASYMPTOTE server running")) {
                clearTimeout(ready);
                resolve();
            }
        });
        server.stderr.on("data", (data) => process.stderr.write(data));
    });

    const bots = [];
    for (let index = 0; index < lobbyPlayers + 1; index++) {
        const bot = await connectClient();
        await register(bot, index);
        bots.push(bot);
    }
    const publicLobbyLists = bots.slice(0, lobbyPlayers).map(() => []);
    bots.slice(0, lobbyPlayers).forEach((bot, index) => {
        bot.on("lobbies:public", (list) => publicLobbyLists[index].push(list));
    });

    const unauthorized = await connectClient();
    const unauthenticatedRequest = await emitAck(unauthorized, "match:role:request", {});
    if (unauthenticatedRequest?.ok) throw new Error("Unregistered client received a role");

    const created = await emitAck(bots[0], "lobby:create", {
        name: "Role Assignment Test",
        isPrivate: true
    });
    if (!created?.ok) throw new Error(`Lobby creation failed: ${created?.error}`);

    for (let index = 1; index < lobbyPlayers; index++) {
        const joined = await emitAck(bots[index], "lobby:join", { code: created.lobby.code });
        if (!joined?.ok) throw new Error(`Lobby join failed: ${joined?.error}`);
    }

    const fullLobby = await emitAck(bots[lobbyPlayers], "lobby:join", { code: created.lobby.code });
    if (fullLobby?.ok || fullLobby?.error !== "That lobby is full.") {
        throw new Error("Six-player lobby limit was not enforced.");
    }

    const beforeStart = await emitAck(bots[0], "match:role:request", {});
    if (beforeStart?.ok) throw new Error("Role request succeeded before the match started");

    const receivedRoles = bots.map(() => []);
    const lobbyStates = bots.slice(0, lobbyPlayers).map(() => []);
    const startedEvents = bots.slice(0, lobbyPlayers).map((bot, index) => {
        bot.on("match:role", (payload) => receivedRoles[index].push(payload));
        bot.on("lobby:state", (state) => lobbyStates[index].push(state));
        return onceEvent(bot, "match:started");
    });
    const outsiderRoles = [];
    bots[lobbyPlayers].on("match:role", (payload) => outsiderRoles.push(payload));

    const privateRoleEvents = bots.slice(0, lobbyPlayers).map((bot) => onceEvent(bot, "match:role"));
    const snapshots = bots.slice(0, lobbyPlayers).map((bot) => onceEvent(bot, "match:state"));
    const started = await emitAck(bots[0], "match:start", {});
    if (!started?.ok) throw new Error(`Match start failed: ${started?.error}`);

    const [rolePayloads, startPayloads, worldSnapshots] = await Promise.all([
        Promise.all(privateRoleEvents),
        Promise.all(startedEvents),
        Promise.all(snapshots)
    ]);
    const assignedRoles = rolePayloads.map((payload) => payload?.role);
    if (assignedRoles.filter((role) => role === "IMPOSTOR").length !== 1 ||
        assignedRoles.filter((role) => role === "INNOCENT").length !== lobbyPlayers - 1) {
        throw new Error(`Expected one impostor and five innocents; received ${assignedRoles.join(", ")}`);
    }

    for (let index = 0; index < lobbyPlayers; index++) {
        if (receivedRoles[index].length !== 1 ||
            receivedRoles[index][0]?.role !== assignedRoles[index]) {
            throw new Error(`Player ${index + 1} did not receive exactly their own role event`);
        }
        if (containsRole(startPayloads[index]) || containsRole(worldSnapshots[index])) {
            throw new Error("Role information leaked into a shared match broadcast");
        }
        const selfRole = await emitAck(bots[index], "match:role:request", {});
        if (!selfRole?.ok || selfRole.role !== assignedRoles[index]) {
            throw new Error(`Player ${index + 1} could not securely retrieve their own role`);
        }
        const targetedRequest = await emitAck(bots[index], "match:role:request", {
            guestId: bots[(index + 1) % lobbyPlayers].guestId
        });
        if (targetedRequest?.ok) throw new Error("A client retrieved another player's role");
    }

    await new Promise((resolve) => setTimeout(resolve, 150));
    if (outsiderRoles.length !== 0) throw new Error("A non-member received a private role event");
    for (const states of lobbyStates) {
        if (states.some((state) => containsRole(state))) {
            throw new Error("Role information leaked into a lobby state broadcast");
        }
    }
    for (const lists of publicLobbyLists) {
        if (lists.some((list) => containsRole(list))) {
            throw new Error("Role information leaked into the public lobby list");
        }
    }
    const outsiderRequest = await emitAck(bots[lobbyPlayers], "match:role:request", {});
    if (outsiderRequest?.ok) throw new Error("A non-member retrieved a role");

    finish(0, "Role test passed: six-player assignment, one impostor, private role delivery, safe snapshots, and invalid-request rejection.");
}

timeout = setTimeout(() => finish(1, "Role test timed out."), 25000);
run().catch((error) => {
    console.error(`Role test failed: ${error.message}`);
    finish(1);
});
