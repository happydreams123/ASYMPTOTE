const { io } = require("socket.io-client");
const { randomUUID, randomInt } = require("crypto");

// Fixed local-only address. Do not accept server URLs from input.
const SERVER_URL = "https://asymptote-backend.onrender.com";

const nickname = `TL-Bot${randomInt(1000, 10000)}`;
const guestId = randomUUID();

const socket = io(SERVER_URL, {
    autoConnect: false,
    reconnection: false,
    timeout: 5000,
    transports: ["websocket"]
});

let finished = false;

function finish(code) {
    if (finished) return;
    finished = true;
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

            console.log("✅ Server accepted the test identity!");
            console.log(`   Nickname: ${response.nickname}`);
            console.log(`   Guest ID: ${response.guestId}`);

            clearTimeout(timeout);
            finish(0);
        }
    );
});

socket.on("connect_error", (error) => {
    console.error("❌ Could not connect:", error.message);
    clearTimeout(timeout);
    finish(1);
});

socket.connect();