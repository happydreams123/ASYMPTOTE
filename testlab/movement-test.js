const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const { io } = require("socket.io-client");
const path = require("path");

const token = "a".repeat(64);
const port = 3107;
const serverUrl = `http://127.0.0.1:${port}`;

const server = spawn(process.execPath, [path.join(__dirname, "..", "backend", "server.js")], {
    cwd: path.join(__dirname, "..", "backend"),
    env: { ...process.env, PORT: String(port), TESTLAB_BOT_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"]
});

let finished = false;
let timeout;
const bots = [];

function finish(code, message) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    for (const bot of bots) bot.disconnect();
    server.kill("SIGTERM");
    if (message) console.log(message);
    process.exitCode = code;
}

function emitAck(socket, event, payload) {
    return new Promise((resolve, reject) => {
        socket.timeout(5000).emit(event, payload, (error, response) => {
            if (error) reject(new Error(`${event} timed out`));
            else resolve(response);
        });
    });
}

function nextState(socket) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off("match:state", handleState);
            reject(new Error("Match state timed out"));
        }, 5000);
        const handleState = (state) => {
            clearTimeout(timer);
            socket.off("match:state", handleState);
            resolve(state);
        };
        socket.once("match:state", handleState);
    });
}

async function setMovement(socket, x, y, duration) {
    const reply = await emitAck(socket, "game:move", { x, y });
    if (!reply?.ok) throw new Error(`Movement input rejected: ${reply?.error}`);
    await new Promise((resolve) => setTimeout(resolve, duration));
    return await nextState(socket);
}

async function run() {
    await new Promise((resolve, reject) => {
        const ready = setTimeout(() => reject(new Error("Server did not start")), 5000);
        server.stdout.on("data", (data) => {
            if (String(data).includes("ASYMPTOTE server running")) {
                clearTimeout(ready);
                resolve();
            }
        });
        server.stderr.on("data", (data) => process.stderr.write(data));
    });

    for (let i = 0; i < 3; i++) {
        const socket = io(serverUrl, {
            transports: ["websocket"],
            auth: { testBotToken: token }
        });
        bots.push(socket);
        await new Promise((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("connect_error", reject);
        });
        const nickname = `MoveBot${i + 1}`;
        const response = await emitAck(socket, "identity:register", {
            guestId: randomUUID(),
            nickname
        });
        if (!response?.ok) throw new Error(`Registration failed: ${response?.error}`);
        socket.guestId = response.guestId;
    }

    const created = await emitAck(bots[0], "lobby:create", {
        name: "Movement Test",
        isPrivate: true
    });
    if (!created?.ok) throw new Error(`Lobby creation failed: ${created?.error}`);

    for (let i = 1; i < bots.length; i++) {
        const joined = await emitAck(bots[i], "lobby:join", { code: created.lobby.code });
        if (!joined?.ok) throw new Error(`Player ${i + 1} could not join: ${joined?.error}`);
    }

    let statePromiseResolve;
    const statePromise = new Promise((resolve) => { statePromiseResolve = resolve; });
    bots.forEach((socket) => socket.once("match:state", statePromiseResolve));

    const started = await emitAck(bots[0], "match:start", {});
    if (!started?.ok) throw new Error(`Match start failed: ${started?.error}`);

    const state = await Promise.race([
        statePromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("Match state timed out")), 5000))
    ]);
    if (state.players.length !== 3) throw new Error(`Expected 3 players, got ${state.players.length}`);
    if (state.players.some((player) => typeof player.nickname !== "undefined")) {
        throw new Error("Nickname data leaked in match state");
    }

    const initial = state.players.find((player) => player.guestId === bots[0].guestId);
    if (!initial) throw new Error("Host player missing from match state");

    const state2 = await setMovement(bots[0], 1, 0, 400);
    const moved = state2.players.find((player) => player.guestId === bots[0].guestId);
    if (!moved || moved.x <= initial.x) throw new Error("Server did not advance host position");

    const invalid = await emitAck(bots[0], "game:move", { x: 100, y: 0 });
    if (invalid?.ok) throw new Error("Server accepted out-of-range movement");

    const collisionState = await setMovement(bots[0], -1, 0, 900);
    const returnedToWest = collisionState.players.find((player) => player.guestId === bots[0].guestId);
    if (!returnedToWest || returnedToWest.x > 40) throw new Error("Player did not move toward the west side");
    await setMovement(bots[0], 0, 1, 350);
    const obstacleState = await setMovement(bots[0], 1, 0, 900);
    const obstaclePosition = obstacleState.players.find((player) => player.guestId === bots[0].guestId);
    if (!obstaclePosition || obstaclePosition.x >= 170 || obstaclePosition.x < 100) {
        throw new Error(`Player did not stop at the obstacle boundary (x=${obstaclePosition?.x})`);
    }

    const boundaryState = await setMovement(bots[0], 0, 1, 2500);
    const boundaryPosition = boundaryState.players.find((player) => player.guestId === bots[0].guestId);
    if (!boundaryPosition || boundaryPosition.y > 522 || boundaryPosition.y < 500) {
        throw new Error(`Player crossed or failed to reach the south world boundary (y=${boundaryPosition?.y})`);
    }

    finish(0, "Movement test passed: 3-player start, state sync, nickname privacy, movement, input validation, obstacle collision, and world boundary.");
}

timeout = setTimeout(() => finish(1, "Movement test timed out."), 15000);

run().catch((error) => {
    console.error(`Movement test failed: ${error.message}`);
    finish(1);
});
