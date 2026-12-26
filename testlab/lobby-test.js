const { io } = require("socket.io-client");
const { randomUUID, randomInt } = require("crypto");

const botToken = process.env.TESTLAB_BOT_TOKEN;
if (typeof botToken !== "string" || !/^[a-f0-9]{64}$/i.test(botToken)) {
    console.error("❌ TESTLAB_BOT_TOKEN is missing or invalid. Set it in the Codespaces environment before starting TestLab.");
    process.exit(1);
}

const SERVER_URL = "https://asymptote-backend.onrender.com";
const BOT_COUNT = 7;
const ACK_TIMEOUT_MS = 5000;

const bots = [];
let registeredCount = 0;
let scenarioStarted = false;
let finished = false;

function finish(code) {
    if (finished) return;
    finished = true;
    clearTimeout(testTimer);

    console.log("\n🧹 Disconnecting all test bots...");

    for (const bot of bots) {
        bot.socket.disconnect();
    }

    console.log(`📊 Registered: ${registeredCount}/${BOT_COUNT}`);
    process.exitCode = code;
}

const testTimer = setTimeout(() => {
    console.error("\n❌ Test timed out.");
    finish(1);
}, 30000);

function getPlayerCount(lobby) {
    const players = lobby?.players;

    if (Array.isArray(players)) return players.length;

    if (players && typeof players === "object") {
        return Object.keys(players).length;
    }

    return null;
}

function emitAck(socket, event, payload) {
    return new Promise((resolve, reject) => {
        socket.timeout(ACK_TIMEOUT_MS).emit(
            event,
            payload,
            (error, response) => {
                if (error) {
                    reject(new Error(`${event} acknowledgement timed out.`));
                    return;
                }

                resolve(response);
            }
        );
    });
}

async function runLobbyScenario() {
    if (scenarioStarted || finished) return;
    scenarioStarted = true;

    try {
        console.log("\n🏠 Creating a public test lobby...");

        const createResponse = await emitAck(
            bots[0].socket,
            "lobby:create",
            { name: "TestLab Lobby", isPrivate: false }
        );

        if (!createResponse?.ok || !createResponse.lobby?.code) {
            throw new Error(
                `Lobby creation failed: ${createResponse?.error || "Invalid response"}`
            );
        }

        const lobbyCode = createResponse.lobby.code;
        console.log(`✅ Lobby created. Code: ${lobbyCode}`);

        for (let i = 1; i < 6; i++) {
            const bot = bots[i];

            console.log(`➡️ ${bot.nickname} joining...`);

            const response = await emitAck(
                bot.socket,
                "lobby:join",
                { code: lobbyCode }
            );

            if (!response?.ok) {
                throw new Error(
                    `${bot.nickname} could not join: ${response?.error || "Unknown error"}`
                );
            }

            const count = getPlayerCount(response.lobby);

            if (count !== i + 1) {
                throw new Error(
                    `Expected ${i + 1} players after joining, but could not verify that count. Received: ${count}`
                );
            }

            console.log(`✅ ${bot.nickname} joined. Lobby size: ${count}/6`);
        }

        console.log("\n🚧 Testing the seventh-player limit...");

        const seventhResponse = await emitAck(
            bots[6].socket,
            "lobby:join",
            { code: lobbyCode }
        );

        if (seventhResponse?.ok) {
            throw new Error("SECURITY/LOGIC FAILURE: Seventh player was allowed in!");
        }

        console.log(`✅ Seventh player rejected: ${seventhResponse?.error}`);

        if (seventhResponse?.error !== "That lobby is full.") {
            throw new Error("Seventh player was rejected, but not with the expected full-lobby response.");
        }

        console.log("\n🎉 LOBBY TEST PASSED!");
        console.log("✅ Six players successfully occupied one lobby.");
        console.log("✅ Seventh player correctly rejected.");

        finish(0);
    } catch (error) {
        console.error(`\n❌ LOBBY TEST FAILED: ${error.message}`);
        finish(1);
    }
}

for (let i = 0; i < BOT_COUNT; i++) {
    const nickname = `TL-Bot${randomInt(1000, 10000)}-${i + 1}`;
    const guestId = randomUUID();

    const socket = io(SERVER_URL, {
        autoConnect: false,
        reconnection: false,
        auth: { testBotToken: botToken },
        timeout: ACK_TIMEOUT_MS,
        transports: ["websocket"]
    });

    const bot = { socket, nickname, guestId };
    bots.push(bot);

    socket.on("connect", () => {
        if (finished) return;

        console.log(`🟢 ${nickname} connected.`);

        socket.timeout(ACK_TIMEOUT_MS).emit(
            "identity:register",
            { guestId, nickname },
            (error, response) => {
                if (finished) return;

                if (error || !response?.ok) {
                    console.error(`❌ ${nickname} registration failed.`);
                    finish(1);
                    return;
                }

                registeredCount++;
                console.log(`✅ ${nickname} registered (${registeredCount}/${BOT_COUNT}).`);

                if (registeredCount === BOT_COUNT) {
                    runLobbyScenario();
                }
            }
        );
    });

    socket.on("connect_error", (error) => {
        if (finished) return;
        console.error(`❌ ${nickname} connection failed: ${error.message}`);
        finish(1);
    });
}

for (const bot of bots) {
    bot.socket.connect();
}
