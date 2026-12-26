const { io } = require("socket.io-client");
const { randomUUID, randomInt } = require("crypto");

const botToken = process.env.TESTLAB_BOT_TOKEN;
if (typeof botToken !== "string" || !/^[a-f0-9]{64}$/i.test(botToken)) {
    console.error("❌ TESTLAB_BOT_TOKEN is missing or invalid. Set it in the Codespaces environment before starting TestLab.");
    process.exit(1);
}

const SERVER_URL = "https://asymptote-backend.onrender.com";
const BOT_COUNT = 6;
const TIMEOUT_MS = 10000;

const bots = [];
const registered = new Set();

let finished = false;

function shutdown(code) {
    if (finished) return;
    finished = true;

    console.log("\n🧹 Disconnecting all test bots...");

    for (const bot of bots) {
        bot.socket.disconnect();
    }

    console.log(`📊 Registered successfully: ${registered.size}/${BOT_COUNT}`);
    process.exitCode = code;
}

const timer = setTimeout(() => {
    console.error("\n❌ Test timed out.");
    shutdown(1);
}, TIMEOUT_MS);

for (let i = 0; i < BOT_COUNT; i++) {
    const nickname = `TL-Bot${randomInt(1000, 10000)}-${i + 1}`;
    const guestId = randomUUID();

    const socket = io(SERVER_URL, {
        autoConnect: false,
        reconnection: false,
        auth: { testBotToken: botToken },
        timeout: 5000,
        transports: ["websocket"]
    });

    const bot = { socket, nickname, guestId };
    bots.push(bot);

    socket.on("connect", () => {
        console.log(`🟢 ${nickname} connected.`);

        socket.timeout(5000).emit(
            "identity:register",
            { guestId, nickname },
            (error, response) => {
                if (finished) return;

                if (error) {
                    console.error(`❌ ${nickname}: registration timed out.`);
                    clearTimeout(timer);
                    shutdown(1);
                    return;
                }

                if (!response?.ok) {
                    console.error(
                        `❌ ${nickname}: registration rejected:`,
                        response?.error
                    );
                    clearTimeout(timer);
                    shutdown(1);
                    return;
                }

                registered.add(guestId);
                console.log(`✅ ${nickname} registered (${registered.size}/${BOT_COUNT}).`);

                if (registered.size === BOT_COUNT) {
                    clearTimeout(timer);
                    console.log("\n🎉 ALL SIX BOTS REGISTERED SUCCESSFULLY!");
                    shutdown(0);
                }
            }
        );
    });

    socket.on("connect_error", (error) => {
        if (finished) return;

        console.error(`❌ ${nickname} connection failed: ${error.message}`);
        clearTimeout(timer);
        shutdown(1);
    });
}

for (const bot of bots) {
    bot.socket.connect();
}