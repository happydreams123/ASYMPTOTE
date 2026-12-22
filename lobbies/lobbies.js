
// ==========================================
// ASYMPTOTE - SERVER CONNECTION
// ==========================================

const SERVER_URL = "https://supreme-chainsaw-q7w9977545992967v-3000.app.github.dev";

const connectionStatus = document.querySelector("#connection-status");

function updateConnectionStatus(message, state) {
    connectionStatus.textContent = message;
    connectionStatus.className = state;
}

if (typeof io === "undefined") {
    updateConnectionStatus(
        "Could not load Socket.IO client.",
        "disconnected"
    );
} else {
    const socket = io(SERVER_URL);

    socket.on("connect", () => {
        updateConnectionStatus(
            "Connected to ASYMPTOTE server!",
            "connected"
        );

        console.log("Connected to server:", socket.id);
    });

    socket.on("server:welcome", (data) => {
        console.log("Server welcome:", data.message);
    });

    socket.on("disconnect", () => {
        updateConnectionStatus(
            "Disconnected from server. Reconnecting...",
            "disconnected"
        );

        console.log("Disconnected from server.");
    });

    socket.on("connect_error", (error) => {
        updateConnectionStatus(
            "Connection failed. Retrying...",
            "disconnected"
        );

        console.error("Connection error:", error.message);
    });
}


// ==========================================
// ASYMPTOTE - EXISTING LOBBY PASSWORD UI
// ==========================================

const joinButton = document.querySelector(".join-btn");
const passwordRow = document.querySelector("#lobby-password-row");
const lobbyInfo = joinButton.closest(".lobby-info");

const closePasswordRow = () => {
    joinButton.setAttribute("aria-expanded", "false");
    passwordRow.classList.remove("is-open");
    passwordRow.classList.remove("particles-visible");
    passwordRow.setAttribute("aria-hidden", "true");
    passwordRow.inert = true;
    lobbyInfo.classList.remove("is-expanded");
};

joinButton.addEventListener("click", (event) => {
    event.stopPropagation();

    if (joinButton.getAttribute("aria-expanded") === "true") {
        closePasswordRow();
        return;
    }

    joinButton.setAttribute("aria-expanded", "true");
    passwordRow.classList.add("is-open");
    passwordRow.setAttribute("aria-hidden", "false");
    passwordRow.inert = false;
    lobbyInfo.classList.add("is-expanded");

    passwordRow.querySelector("input").focus();
});

passwordRow.addEventListener("transitionend", (event) => {
    if (
        event.target === passwordRow &&
        event.propertyName === "max-height" &&
        passwordRow.classList.contains("is-open")
    ) {
        passwordRow.classList.add("particles-visible");
    }
});

document.addEventListener("click", (event) => {
    if (!passwordRow.contains(event.target)) {
        closePasswordRow();
    }
});