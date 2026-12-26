const { io } = require("socket.io-client");
const { randomUUID, randomInt } = require("crypto");

const botToken = process.env.TESTLAB_BOT_TOKEN;
if (typeof botToken !== "string" || !/^[a-f0-9]{64}$/i.test(botToken)) {
    console.error("❌ TESTLAB_BOT_TOKEN is missing or invalid. Set it in the Codespaces environment before starting TestLab.");
    process.exit(1);
}

// Fixed Render address. Do not accept server URLs from input.
const SERVER_URL = "https://asymptote-backend.onrender.com";

const nickname = `TL-Bot${randomInt(1000, 10000)}`;
const guestId = randomUUID();

const socket = io(SERVER_URL, {
    autoConnect: false,
    reconnection: false,
    auth: { testBotToken: botToken },
    timeout: 5000,
    transports: ["websocket"]
});

let registered = false;
let finished = false;

function finish(code = 0) {
    if (finished) return;
    finished = true;

    console.log("\n🛑 Shutting down test bot...");
    socket.disconnect();
    process.exitCode = code;
}

const timeout = setTimeout(() => {
    console.error("❌ Test timed out.");
    finish(1);
}, 10000);

socket.on("connect", () => {
    console.log("🟢 Connected to Render ASYMPTOTE server.");
    console.log(`🤖 Test identity: ${nickname}`);

    socket.timeout(5000).emit(
        "identity:register",
        { guestId, nickname },
        (error, response) => {
            if (finished) return;

            if (error) {
                console.error("❌ Registration timed out.");
                clearTimeout(timeout);
                finish(1);
                return;
            }

            if (!response?.ok) {
                console.error("❌ Registration rejected:", response?.error);
                clearTimeout(timeout);
                finish(1);
                return;
            }

            registered = true;
            clearTimeout(timeout);

            console.log("✅ Server accepted the test identity!");
            console.log(`   Nickname: ${response.nickname}`);
            console.log(`   Guest ID: ${response.guestId}`);
            console.log("\n🟢 Bot is staying connected.");
            console.log("Press Ctrl+C to disconnect.");
        }
    );
});

socket.on("connect_error", (error) => {
    console.error("❌ Could not connect:", error.message);
    clearTimeout(timeout);
    finish(1);
});

socket.on("disconnect", (reason) => {
    if (registered && !finished) {
        console.log(`🔴 Disconnected: ${reason}`);
        finish(1);
    }
});

process.once("SIGINT", () => finish(0));

socket.connect();
