const { spawn } = require("child_process");
const { randomUUID } = require("crypto");
const { io } = require("socket.io-client");
const path = require("path");

const token = "c".repeat(64);
const port = 3109;
const serverUrl = `http://127.0.0.1:${port}`;
const activeMs = 500;
const meetingMs = 300;
const server = spawn(process.execPath, [path.join(__dirname, "..", "backend", "server.js")], {
    cwd: path.join(__dirname, "..", "backend"),
    env: {
        ...process.env,
        PORT: String(port),
        TESTLAB_BOT_TOKEN: token,
        TESTLAB_ACTIVE_PHASE_MS: String(activeMs),
        TESTLAB_MEETING_PHASE_MS: String(meetingMs)
    },
    stdio: ["ignore", "pipe", "pipe"]
});

const bots = [];
let finished = false;
let timeout;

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

function onceEvent(socket, eventName, timeoutMs = 5000) {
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

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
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
        const bot = io(serverUrl, {
            transports: ["websocket"],
            auth: { testBotToken: token }
        });
        bots.push(bot);
        await new Promise((resolve, reject) => {
            bot.once("connect", resolve);
            bot.once("connect_error", reject);
        });
        const registered = await emitAck(bot, "identity:register", {
            guestId: randomUUID(),
            nickname: `MarkBot${i + 1}`
        });
        if (!registered?.ok) throw new Error(`Registration failed: ${registered?.error}`);
        bot.guestId = registered.guestId;
    }

    const created = await emitAck(bots[0], "lobby:create", {
        name: "Impostor Mark Test",
        isPrivate: true
    });
    if (!created?.ok) throw new Error(`Lobby creation failed: ${created?.error}`);
    for (let i = 1; i < bots.length; i++) {
        const joined = await emitAck(bots[i], "lobby:join", { code: created.lobby.code });
        if (!joined?.ok) throw new Error(`Lobby join failed: ${joined?.error}`);
    }

    const roles = bots.map((bot) => onceEvent(bot, "match:role"));
    const startedStates = bots.map((bot) => onceEvent(bot, "match:state"));
    const started = await emitAck(bots[0], "match:start", {});
    if (!started?.ok) throw new Error(`Match start failed: ${started?.error}`);
    const rolePayloads = await Promise.all(roles);
    await Promise.all(startedStates);

    const impostorIndex = rolePayloads.findIndex((payload) => payload?.role === "IMPOSTOR");
    if (impostorIndex < 0) throw new Error("Impostor role was not assigned");
    const impostor = bots[impostorIndex];
    const innocents = bots.filter((_, index) => index !== impostorIndex);
    const target = innocents[0];

    const nonImpostorResult = await emitAck(innocents[0], "match:impostor:mark", {
        targetGuestId: innocents[1].guestId
    });
    if (nonImpostorResult?.ok) throw new Error("A non-Impostor successfully marked a player");

    const validMark = await emitAck(impostor, "match:impostor:mark", {
        targetGuestId: target.guestId
    });
    if (!validMark?.ok) throw new Error(`Valid mark rejected: ${validMark?.error}`);

    const repeatedMark = await emitAck(impostor, "match:impostor:mark", {
        targetGuestId: innocents[1].guestId
    });
    if (repeatedMark?.ok) throw new Error("Impostor marked more than once in one gameplay period");

    const aliveStatePromise = bots.map((bot) => onceEvent(bot, "match:state"));
    await wait(150);
    const aliveStates = await Promise.all(aliveStatePromise);
    if (aliveStates.some((state) => !state.players.some((player) => player.guestId === target.guestId))) {
        throw new Error("Marked target was eliminated before the active period ended");
    }

    const meetingEvents = bots.map((bot) => onceEvent(bot, "match:phase"));
    const eliminatedEvents = bots.map((bot) => onceEvent(bot, "match:eliminated"));
    const meetingPayloads = await Promise.race([
        Promise.all(meetingEvents),
        wait(5000).then(() => { throw new Error("Meeting phase event timed out"); })
    ]);
    if (meetingPayloads.some((payload) => payload?.phase !== "MEETING")) {
        throw new Error("Match did not enter the meeting phase");
    }
    const meetingSeenAt = Date.now();
    const meetingMark = await emitAck(impostor, "match:impostor:mark", {
        targetGuestId: innocents[1].guestId
    });
    if (meetingMark?.ok) throw new Error("Impostor marked during the meeting phase");

    const eliminated = await Promise.race([
        Promise.all(eliminatedEvents),
        wait(5000).then(() => { throw new Error("Elimination event timed out"); })
    ]);
    if (eliminated.some((event) => event.guestId !== target.guestId)) {
        throw new Error("Wrong target was eliminated");
    }

    const eliminatedStatePromise = bots.map((bot) => onceEvent(bot, "match:state"));
    await Promise.race([
        Promise.all(eliminatedStatePromise),
        wait(5000).then(() => { throw new Error("Eliminated target state timed out"); })
    ]);
    const eliminatedStates = await Promise.all(eliminatedStatePromise);
    if (eliminatedStates.some((state) => state.players.some((player) => player.guestId === target.guestId))) {
        throw new Error("Eliminated target remained in the public match state");
    }

    const activeEvents = bots.map((bot) => onceEvent(bot, "match:phase"));
    const activePayloads = await Promise.race([
        Promise.all(activeEvents),
        wait(5000).then(() => { throw new Error("Next active gameplay phase timed out"); })
    ]);
    const meetingElapsed = Date.now() - meetingSeenAt;
    if (meetingElapsed < meetingMs - 100 || meetingElapsed > meetingMs + 500) {
        throw new Error(`Meeting phase lasted ${meetingElapsed}ms instead of approximately ${meetingMs}ms`);
    }
    if (activePayloads.some((payload) => payload?.phase !== "ACTIVE")) {
        throw new Error("Match did not return to active gameplay");
    }
    const resetMarkTarget = innocents.find((bot) => bot !== target) || innocents[0];
    const resetMark = await emitAck(impostor, "match:impostor:mark", {
        targetGuestId: resetMarkTarget.guestId
    });
    if (!resetMark?.ok) throw new Error(`Mark allowance did not reset in the next period: ${resetMark?.error}`);

    const eliminationAfterDisconnect = [];
    bots.forEach((bot) => bot.on("match:eliminated", (event) => eliminationAfterDisconnect.push(event)));
    resetMarkTarget.disconnect();
    await wait(meetingMs + activeMs + 200);
    if (eliminationAfterDisconnect.some((event) => event.guestId === resetMarkTarget.guestId)) {
        throw new Error("Disconnected marked target was eliminated");
    }

    finish(0, "Impostor mark test passed: valid and rejected marks, delayed elimination, meeting timing, allowance reset, and disconnect handling.");
}

timeout = setTimeout(() => finish(1, "Impostor mark test timed out."), 15000);
run().catch((error) => {
    console.error(`Impostor mark test failed: ${error.message}`);
    finish(1);
});
