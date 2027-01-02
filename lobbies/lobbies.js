// ==========================================
// ASYMPTOTE - GUEST IDENTITY + MULTIPLAYER LOBBIES
// ==========================================

// All browser frontends use the single public Render backend.
// Localhost, Codespaces, and GitHub Pages never select a local backend.
const SERVER_URL = "https://asymptote-backend.onrender.com";

const connectionStatus = document.querySelector("#connection-status");
const lobbyMessage = document.querySelector("#lobby-message");
const createForm = document.querySelector("#create-lobby-form");
const joinForm = document.querySelector("#join-lobby-form");
const lobbyNameInput = document.querySelector("#lobby-name");
const privateCheckbox = document.querySelector("#lobby-private");
const lobbyCodeInput = document.querySelector("#lobby-code-input");
const lobbiesList = document.querySelector("#lobbies-list");
const lobbiesCounter = document.querySelector("#lobbies-counter");
const currentLobbyPanel = document.querySelector("#current-lobby");
const currentLobbyName = document.querySelector("#current-lobby-name");
const currentLobbyCode = document.querySelector("#current-lobby-code");
const currentLobbyPrivacy = document.querySelector("#current-lobby-privacy");
const currentPlayerCount = document.querySelector("#current-player-count");
const currentPlayerList = document.querySelector("#current-player-list");
const leaveLobbyButton = document.querySelector("#leave-lobby-button");
const startGameButton = document.querySelector("#start-game-button");
const matchTransition = document.querySelector("#match-transition");
const matchTransitionTitle = document.querySelector("#match-transition-title");
const matchCountdownNumber = document.querySelector("#match-countdown-number");
const matchTransitionSubtitle = document.querySelector("#match-transition-subtitle");
const matchScreen = document.querySelector("#match-screen");
const gameCanvas = document.querySelector("#game-canvas");
const gameStatus = document.querySelector("#game-status");
const gameRole = document.querySelector("#game-role");
const gameContext = gameCanvas?.getContext("2d");

let socket = null;
let identityReady = false;
let currentLobby = null;
let publicLobbies = [];
let countdownInterval = null;
let activeCountdownEndsAt = null;
let gameWorld = null;
let gamePlayers = new Map();
let pressedKeys = new Set();
let gameAnimationFrame = null;
let movementSendInterval = null;

const ACCEPTED_IDENTITY_KEY = "asymptote.acceptedIdentity";

function readAcceptedIdentity() {
    try {
        return JSON.parse(localStorage.getItem(ACCEPTED_IDENTITY_KEY) || "null");
    } catch {
        return null;
    }
}

function markIdentityAccepted(identity) {
    try {
        localStorage.setItem(ACCEPTED_IDENTITY_KEY, JSON.stringify({
            guestId: identity.guestId,
            nickname: identity.nickname
        }));
    } catch (error) {
        console.warn("Could not save accepted identity status:", error);
    }

    window.dispatchEvent(new CustomEvent("asymptote:identity-accepted"));
}

function handleIdentityRejected(identity, message) {
    identityReady = false;
    setLobbyControlsEnabled(false);

    // If this was a rejected rename, restore the previous server-accepted name.
    // If this was a first-time registration, clear the rejected nickname.
    const previouslyAccepted = readAcceptedIdentity();
    try {
        if (previouslyAccepted?.guestId === identity.guestId) {
            localStorage.setItem("asymptote.nickname", previouslyAccepted.nickname);
        } else {
            localStorage.removeItem("asymptote.nickname");
            localStorage.removeItem(ACCEPTED_IDENTITY_KEY);
        }
    } catch (error) {
        console.warn("Could not update saved nickname after rejection:", error);
    }

    window.dispatchEvent(new CustomEvent("asymptote:identity-rejected"));
    showLobbyMessage(message || "Guest registration failed.", true);
    console.error("Guest identity registration failed:", message);
}

function setConnectionStatus(message, state) {
    connectionStatus.textContent = message;
    connectionStatus.className = state;
}

function showLobbyMessage(message, isError = false) {
    lobbyMessage.textContent = message;
    lobbyMessage.className = isError ? "error-message" : "success-message";
}

function getSavedIdentity() {
    try {
        return {
            guestId: localStorage.getItem("asymptote.guestId") || "",
            nickname: localStorage.getItem("asymptote.nickname") || ""
        };
    } catch (error) {
        console.warn("Could not read saved guest identity:", error);
        return { guestId: "", nickname: "" };
    }
}

function setLobbyControlsEnabled(enabled) {
    createForm.querySelector("button[type='submit']").disabled = !enabled;
    joinForm.querySelector("button[type='submit']").disabled = !enabled;
}

function registerSavedIdentity() {
    const identity = getSavedIdentity();
    identityReady = false;

    if (!identity.guestId || !identity.nickname) {
        setLobbyControlsEnabled(false);
        showLobbyMessage("Choose and save a nickname in the top-right before creating or joining a lobby.", true);
        return;
    }

    socket.emit("identity:register", identity, (response) => {
        if (response?.ok) {
            identityReady = true;
            markIdentityAccepted({ guestId: response.guestId, nickname: response.nickname });
            setLobbyControlsEnabled(true);
            showLobbyMessage(`Welcome, ${response.nickname}. You're ready to use lobbies.`);
            socket.emit("lobbies:request");
            console.log("Guest identity registered:", response.nickname, response.guestId);
        } else {
            handleIdentityRejected(identity, response?.error || "Guest registration failed.");
        }
    });
}

function renderPublicLobbies() {
    lobbiesCounter.textContent = `Currently ${publicLobbies.length} public ${publicLobbies.length === 1 ? "lobby" : "lobbies"}`;
    lobbiesList.replaceChildren();

    if (publicLobbies.length === 0) {
        const empty = document.createElement("p");
        empty.className = "empty-state";
        empty.textContent = "No public lobbies yet. Create one and invite people with its code!";
        lobbiesList.append(empty);
        return;
    }

    for (const lobby of publicLobbies) {
        const card = document.createElement("article");
        card.className = "lobby-card";

        const details = document.createElement("div");
        details.className = "lobby-card-details";

        const name = document.createElement("h3");
        name.textContent = lobby.name;

        const meta = document.createElement("p");
        meta.textContent = `${lobby.playerCount}/${lobby.maxPlayers} players · Hosted by ${lobby.hostNickname}`;

        const code = document.createElement("p");
        code.className = "lobby-card-code";
        code.textContent = `Code: ${lobby.code}`;

        details.append(name, meta, code);

        const joinButton = document.createElement("button");
        joinButton.className = "primary-btn card-join-btn";
        joinButton.type = "button";
        joinButton.textContent = lobby.status === "PLAYING"
            ? "In Game"
            : lobby.status === "COUNTDOWN" ? "Starting..."
            : lobby.playerCount >= lobby.maxPlayers ? "Full" : "Join";
        joinButton.disabled = !identityReady || lobby.playerCount >= lobby.maxPlayers || lobby.status !== "WAITING" || Boolean(currentLobby);
        joinButton.addEventListener("click", () => joinLobby(lobby.code));

        card.append(details, joinButton);
        lobbiesList.append(card);
    }
}

function renderCurrentLobby(lobby) {
    currentLobby = lobby;

    if (!lobby) {
        currentLobbyPanel.hidden = true;
        renderPublicLobbies();
        return;
    }

    currentLobbyPanel.hidden = false;
    const isHost = lobby.players.some((player) => player.isHost && player.nickname === getSavedIdentity().nickname);
    startGameButton.hidden = !isHost;
    startGameButton.disabled = lobby.status !== "WAITING" || lobby.players.length < 2;
    startGameButton.textContent = lobby.status === "COUNTDOWN"
        ? "Starting..."
        : lobby.status === "PLAYING" ? "Match Started" : "Start Game";
    leaveLobbyButton.disabled = lobby.status === "PLAYING";
    currentLobbyName.textContent = lobby.name;
    currentLobbyCode.textContent = lobby.code;
    currentLobbyPrivacy.textContent = lobby.isPrivate
        ? "Private lobby · Share the code with people you want to invite."
        : "Public lobby · Anyone can find this in the public list.";

    currentPlayerCount.textContent = `(${lobby.players.length}/${lobby.maxPlayers})`;
    currentPlayerList.replaceChildren();

    for (const player of lobby.players) {
        const item = document.createElement("li");
        item.className = "player-list-item";

        const playerName = document.createElement("span");
        playerName.textContent = player.nickname;

        const role = document.createElement("span");
        role.className = player.isHost ? "host-label" : "player-label";
        role.textContent = player.isHost ? "HOST" : "PLAYER";

        item.append(playerName, role);
        currentPlayerList.append(item);
    }

    renderPublicLobbies();
}

function stopCountdownDisplay() {
    if (countdownInterval) clearInterval(countdownInterval);
    countdownInterval = null;
    activeCountdownEndsAt = null;
}

function showCountdown(countdownEndsAt) {
    stopCountdownDisplay();
    activeCountdownEndsAt = countdownEndsAt;
    matchScreen.hidden = true;
    matchTransition.hidden = false;
    matchTransition.classList.remove("is-ending");
    matchTransitionTitle.textContent = "GAME STARTING";
    matchTransitionSubtitle.textContent = "Preparing the match...";
    const update = () => {
        const remainingMs = Math.max(0, activeCountdownEndsAt - Date.now());
        const seconds = Math.ceil(remainingMs / 1000);
        matchCountdownNumber.textContent = String(seconds);
        if (remainingMs <= 0) {
            clearInterval(countdownInterval);
            countdownInterval = null;
            matchTransitionTitle.textContent = "STARTING";
            matchCountdownNumber.textContent = "";
            matchTransitionSubtitle.textContent = "Entering the match...";
            matchTransition.classList.add("is-ending");
        }
    };
    update();
    countdownInterval = setInterval(update, 50);
}

function cancelCountdownDisplay(reason) {
    stopCountdownDisplay();
    matchTransition.hidden = true;
    matchTransition.classList.remove("is-ending");
    showLobbyMessage(reason || "The match start was cancelled.", true);
}

function showMatchScreen() {
    stopCountdownDisplay();
    matchTransition.hidden = true;
    matchScreen.hidden = false;
    startGameLoop();
}

function getOwnGuestId() {
    return getSavedIdentity().guestId;
}

function startGameLoop() {
    if (gameAnimationFrame) cancelAnimationFrame(gameAnimationFrame);
    if (movementSendInterval) clearInterval(movementSendInterval);

    const sendMovement = () => {
        if (!socket?.connected || matchScreen.hidden) return;
        let x = 0;
        let y = 0;
        if (pressedKeys.has("KeyA") || pressedKeys.has("ArrowLeft")) x -= 1;
        if (pressedKeys.has("KeyD") || pressedKeys.has("ArrowRight")) x += 1;
        if (pressedKeys.has("KeyW") || pressedKeys.has("ArrowUp")) y -= 1;
        if (pressedKeys.has("KeyS") || pressedKeys.has("ArrowDown")) y += 1;
        socket.emit("game:move", { x, y });
    };

    movementSendInterval = setInterval(sendMovement, 50);

    const draw = () => {
        if (matchScreen.hidden) return;
        renderGameWorld();
        gameAnimationFrame = requestAnimationFrame(draw);
    };
    draw();
}

function stopGameLoop() {
    if (gameAnimationFrame) cancelAnimationFrame(gameAnimationFrame);
    if (movementSendInterval) clearInterval(movementSendInterval);
    gameAnimationFrame = null;
    movementSendInterval = null;
    pressedKeys.clear();
}

function renderGameWorld() {
    if (!gameContext || !gameWorld) return;

    gameContext.clearRect(0, 0, gameCanvas.width, gameCanvas.height);
    gameContext.fillStyle = "#101010";
    gameContext.fillRect(0, 0, gameCanvas.width, gameCanvas.height);

    gameContext.strokeStyle = "#242424";
    gameContext.lineWidth = 1;
    for (let x = 0; x <= gameWorld.width; x += 60) {
        gameContext.beginPath();
        gameContext.moveTo(x, 0);
        gameContext.lineTo(x, gameWorld.height);
        gameContext.stroke();
    }
    for (let y = 0; y <= gameWorld.height; y += 60) {
        gameContext.beginPath();
        gameContext.moveTo(0, y);
        gameContext.lineTo(gameWorld.width, y);
        gameContext.stroke();
    }

    gameContext.fillStyle = "#454545";
    gameContext.strokeStyle = "#777";
    for (const obstacle of gameWorld.obstacles) {
        gameContext.fillRect(obstacle.x, obstacle.y, obstacle.width, obstacle.height);
        gameContext.strokeRect(obstacle.x, obstacle.y, obstacle.width, obstacle.height);
    }

    const ownGuestId = getOwnGuestId();
    for (const player of gamePlayers.values()) {
        player.renderX += (player.targetX - player.renderX) * 0.28;
        player.renderY += (player.targetY - player.renderY) * 0.28;

        gameContext.save();
        gameContext.globalAlpha = 1;
        gameContext.fillStyle = player.guestId === ownGuestId ? "#f5f5f5" : "#b9b9b9";
        gameContext.beginPath();
        gameContext.arc(player.renderX, player.renderY, 18, 0, Math.PI * 2);
        gameContext.fill();
        gameContext.strokeStyle = player.guestId === ownGuestId ? "#ff3333" : "#777";
        gameContext.lineWidth = 3;
        gameContext.stroke();

        gameContext.fillStyle = "#202020";
        gameContext.beginPath();
        gameContext.moveTo(player.renderX + player.facingX * 18, player.renderY + player.facingY * 18);
        gameContext.lineTo(
            player.renderX + player.facingX * 24 - player.facingY * 5,
            player.renderY + player.facingY * 24 + player.facingX * 5
        );
        gameContext.lineTo(
            player.renderX + player.facingX * 24 + player.facingY * 5,
            player.renderY + player.facingY * 24 - player.facingX * 5
        );
        gameContext.closePath();
        gameContext.fill();
        gameContext.restore();

    }
}

function createLobby(name, isPrivate) {
    if (!socket?.connected || !identityReady) {
        showLobbyMessage("Connect to the server and choose a nickname first.", true);
        return;
    }

    socket.emit("lobby:create", { name, isPrivate }, (response) => {
        if (!response?.ok) {
            showLobbyMessage(response?.error || "Could not create lobby.", true);
            return;
        }
        showLobbyMessage("Lobby created successfully.");
        renderCurrentLobby(response.lobby);
    });
}

function joinLobby(code) {
    if (!socket?.connected || !identityReady) {
        showLobbyMessage("Connect to the server and choose a nickname first.", true);
        return;
    }

    socket.emit("lobby:join", { code }, (response) => {
        if (!response?.ok) {
            showLobbyMessage(response?.error || "Could not join lobby.", true);
            return;
        }
        showLobbyMessage("You joined the lobby.");
        renderCurrentLobby(response.lobby);
        lobbyCodeInput.value = "";
    });
}

createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    createLobby(lobbyNameInput.value.trim(), privateCheckbox.checked);
});

joinForm.addEventListener("submit", (event) => {
    event.preventDefault();
    joinLobby(lobbyCodeInput.value.trim().toUpperCase());
});

lobbyCodeInput.addEventListener("input", () => {
    lobbyCodeInput.value = lobbyCodeInput.value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, "").slice(0, 6);
});

startGameButton.addEventListener("click", () => {
    if (!socket?.connected || !currentLobby) return;
    startGameButton.disabled = true;
    socket.emit("match:start", (response) => {
        if (!response?.ok) {
            startGameButton.disabled = false;
            showLobbyMessage(response?.error || "Could not start the match.", true);
            return;
        }
        showLobbyMessage("Match countdown started.");
    });
});

leaveLobbyButton.addEventListener("click", () => {
    if (!socket?.connected) return;
    socket.emit("lobby:leave", (response) => {
        if (response?.ok) {
            renderCurrentLobby(null);
            showLobbyMessage("You left the lobby.");
        }
    });
});

function connectToBackend() {
    socket = io(SERVER_URL);
    setLobbyControlsEnabled(false);

    socket.on("connect", () => {
        setConnectionStatus("Connected to ASYMPTOTE server!", "connected");
        console.log("Connected to server:", socket.id);
        registerSavedIdentity();
    });

    socket.on("server:welcome", (data) => {
        console.log("Server welcome:", data.message);
    });

    socket.on("disconnect", () => {
        stopCountdownDisplay();
        stopGameLoop();
        matchTransition.hidden = true;
        matchScreen.hidden = true;
        gameRole.textContent = "Role: unavailable";
        gameRole.classList.remove("is-impostor");
        identityReady = false;
        setConnectionStatus("Disconnected from server. Reconnecting...", "disconnected");
        setLobbyControlsEnabled(false);
        console.log("Disconnected from server.");
    });

    socket.on("connect_error", (error) => {
        setConnectionStatus("Connection failed. Retrying...", "disconnected");
        console.error("Connection error:", error.message);
    });

    socket.on("lobbies:public", (lobbies) => {
        publicLobbies = Array.isArray(lobbies) ? lobbies : [];
        renderPublicLobbies();
    });

    socket.on("lobby:state", (lobby) => {
        if (currentLobby && currentLobby.code === lobby.code) {
            renderCurrentLobby(lobby);
        }
    });

    socket.on("match:countdown", (data) => {
        if (Number.isFinite(data?.countdownEndsAt)) showCountdown(data.countdownEndsAt);
    });

    socket.on("match:countdown-cancelled", (data) => {
        cancelCountdownDisplay(data?.reason);
    });

    socket.on("match:started", () => {
        gameRole.textContent = "Role: assigning...";
        gameRole.classList.remove("is-impostor");
        showMatchScreen();
        showLobbyMessage("The match has started.");
    });

    socket.on("match:role", (data) => {
        if (data?.role === "IMPOSTOR") {
            gameRole.textContent = "Role: impostor";
            gameRole.classList.add("is-impostor");
        } else if (data?.role === "INNOCENT") {
            gameRole.textContent = "Role: innocent";
            gameRole.classList.remove("is-impostor");
        }
    });

    socket.on("match:phase", (phase) => {
        if (matchScreen.hidden) return;
        if (phase?.phase === "MEETING") {
            gameStatus.textContent = "Meeting phase";
        } else if (phase?.phase === "ACTIVE") {
            gameStatus.textContent = "Active gameplay";
        }
    });

    socket.on("match:state", (state) => {
        if (!matchScreen.hidden) {
            gameWorld = state.world;
            if (state.phase === "MEETING") {
                gameStatus.textContent = "Meeting phase";
            } else if (state.phase === "ACTIVE") {
                gameStatus.textContent = `Active gameplay · ${state.players.length} players in the match`;
            } else {
                gameStatus.textContent = `${state.players.length} players in the match`;
            }
            for (const snapshot of state.players) {
                const existing = gamePlayers.get(snapshot.guestId);
                if (existing) {
                    existing.targetX = snapshot.x;
                    existing.targetY = snapshot.y;
                    existing.facingX = snapshot.facingX;
                    existing.facingY = snapshot.facingY;
                } else {
                    gamePlayers.set(snapshot.guestId, {
                        guestId: snapshot.guestId,
                        targetX: snapshot.x,
                        targetY: snapshot.y,
                        renderX: snapshot.x,
                        renderY: snapshot.y,
                        facingX: snapshot.facingX,
                        facingY: snapshot.facingY
                    });
                }
            }
            for (const guestId of gamePlayers.keys()) {
                if (!state.players.some((player) => player.guestId === guestId)) {
                    gamePlayers.delete(guestId);
                }
            }
        }
    });

    window.addEventListener("asymptote:identity-updated", (event) => {
        if (!socket.connected) return;
        identityReady = false;
        setLobbyControlsEnabled(false);
        socket.emit("identity:register", event.detail, (response) => {
            if (response?.ok) {
                identityReady = true;
                markIdentityAccepted({ guestId: response.guestId, nickname: response.nickname });
                setLobbyControlsEnabled(true);
                showLobbyMessage(`Nickname updated to ${response.nickname}.`);
                socket.emit("lobbies:request");
            } else {
                handleIdentityRejected(event.detail, response?.error || "Guest identity update failed.");
            }
        });
    });

    window.addEventListener("asymptote:identity-forgotten", (event) => {
        identityReady = false;
        setLobbyControlsEnabled(false);
        if (!socket.connected) return;

        const guestId = event.detail?.guestId;
        if (!guestId) return;

        socket.emit("identity:forget", { guestId }, (response) => {
            if (response?.ok) {
                renderCurrentLobby(null);
                showLobbyMessage("Your guest identity was forgotten by the server.");
            } else {
                showLobbyMessage(response?.error || "The server could not forget this identity.", true);
            }
        });
    });
}

window.addEventListener("keydown", (event) => {
    if (!["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight"].includes(event.code)) return;
    if (!matchScreen.hidden) event.preventDefault();
    pressedKeys.add(event.code);
});

window.addEventListener("keyup", (event) => {
    pressedKeys.delete(event.code);
});

window.addEventListener("blur", () => {
    pressedKeys.clear();
});

const socketClientScript = document.createElement("script");
socketClientScript.src = SERVER_URL + "/socket.io/socket.io.js";
socketClientScript.onload = () => {
    if (typeof io === "function") {
        connectToBackend();
    } else {
        setConnectionStatus("Could not initialize Socket.IO client.", "disconnected");
        setLobbyControlsEnabled(false);
    }
};
socketClientScript.onerror = () => {
    setConnectionStatus("Could not load Socket.IO client.", "disconnected");
    setLobbyControlsEnabled(false);
};
document.head.appendChild(socketClientScript);
